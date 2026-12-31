use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::net::TcpListener;

use helix_core::app_control::mcp::AppControlMcpServer;
use helix_core::app_control::{save_app_control_config, AppControlConfig, AppControlManager};
use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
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

const VALID_YAML_WORKFLOW: &str = r#"apiVersion: helix.workflow/v1
id: custom-release
name: Custom Release Check
description: Run release build and verification check
version: 1
category: shipping
mode: strict
inputs:
  branch:
    type: string
    label: Release Branch
    default: main
    required: true
  notes:
    type: text
    label: Release Notes
    primary: true
    required: false
stages:
  - id: prepare
    name: Prepare Release
    steps:
      - id: draft_notes
        kind: agent
        title: Draft Release Notes
        role: release_engineer
        prompt: |
          Draft release notes for branch ${{ inputs.branch }}.
          Context: ${{ inputs.notes }}
        outputs:
          summary_path:
            type: file_path
            required: true
  - id: verify
    name: Deterministic Verification
    steps:
      - id: build_check
        kind: check
        title: Build Check
        dependsOn: [draft_notes]
        command: "cargo check --workspace"
        expect: exit_0
        timeoutSeconds: 300
"#;

const VALID_MARKDOWN_WORKFLOW: &str = r#"---
apiVersion: helix.workflow/v1
id: quick-triage
name: Quick Triage
description: Simple markdown shorthand workflow
version: 1
category: triage
mode: strict
inputs:
  issue:
    type: string
    required: true
---

## Step: analyze_issue
Analyze issue ${{ inputs.issue }} and summarize root cause.

## Step: verify_repro
```yaml
kind: check
command: cargo test
expect: exit_0
```
"#;

const INVALID_WORKFLOW_YAML: &str = r#"apiVersion: helix.workflow/v1
id: broken-workflow
name: Broken Workflow
version: 1
stages:
  - id: stage_a
    name: Stage A
    steps:
      - id: step_a
        kind: agent
        title: Step A
        dependsOn: [step_b]
        prompt: "Uses unknown ${{ inputs.nonexistent }}"
      - id: step_b
        kind: loop
        title: Step B
        dependsOn: [step_a]
        maxIterations: 99
        evaluator:
          prompt: "Evaluate"
        optimizer:
          prompt: "Fix"
"#;

async fn start_test_server() -> (String, String) {
    let db = init_memory_db().await.expect("init memory db");
    let store = Arc::new(SecretStore::with_master_key(
        [9u8; 32],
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
            "deviceId": "workflows-test-device",
            "deviceName": "Workflows Test"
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
        .header("X-Helix-Device-Id", "workflows-test-device")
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

async fn call_mcp_jsonrpc(
    client: &reqwest::Client,
    server: &AppControlMcpServer,
    body: Value,
) -> Value {
    let resp = client
        .post(server.url())
        .header("Authorization", format!("Bearer {}", server.bearer_token()))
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
async fn workflows_rpc_auth_and_builtins_discovery() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // Unauthenticated request is rejected
    let unauth = client
        .post(format!("{}/api/rpc/list_workflows", base_url))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // List built-in starter blueprints
    let listed = rpc(&client, &base_url, &token, "list_workflows", json!({})).await;
    let arr = listed.as_array().expect("workflows array");
    for slug in ["feature-ship", "pr-review-fix", "bug-repro-fix"] {
        let wf = arr
            .iter()
            .find(|w| w["slug"] == slug && w["sourceKind"] == "builtin")
            .unwrap_or_else(|| panic!("expected built-in blueprint '{}'", slug));
        assert_eq!(wf["valid"], true);
        assert_eq!(wf["isReadOnly"], true);
        assert!(wf["stageCount"].as_u64().unwrap_or(0) >= 3);
        assert!(wf["stepCount"].as_u64().unwrap_or(0) >= 3);
        assert!(wf["stages"].as_array().is_some_and(|s| !s.is_empty()));
    }

    // Fetch built-in by exact workflowId and by bare slug
    let fetched = rpc(
        &client,
        &base_url,
        &token,
        "get_workflow",
        json!({ "workflowId": "builtin:feature-ship" }),
    )
    .await;
    assert_eq!(fetched["summary"]["workflowId"], "builtin:feature-ship");
    assert_eq!(fetched["summary"]["sourceKind"], "builtin");
    assert!(fetched["rawContent"]
        .as_str()
        .unwrap()
        .contains("apiVersion: helix.workflow/v1"));
    assert_eq!(fetched["definition"]["id"], "feature-ship");

    let by_slug = rpc(
        &client,
        &base_url,
        &token,
        "get_workflow",
        json!({ "workflowId": "bug-repro-fix" }),
    )
    .await;
    assert_eq!(by_slug["summary"]["slug"], "bug-repro-fix");

    // Built-in blueprints are read-only and cannot be deleted
    let (del_status, del_body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "delete_workflow",
        json!({ "workflowId": "builtin:feature-ship" }),
    )
    .await;
    assert!(
        !del_status.is_success(),
        "deleting built-in blueprint must fail"
    );
    assert!(
        del_body.to_lowercase().contains("read-only")
            || del_body.to_lowercase().contains("cannot be deleted"),
        "unexpected delete error: {}",
        del_body
    );
}

#[tokio::test]
async fn workflows_rpc_validate_diagnostics() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // Valid YAML
    let valid_yaml = rpc(
        &client,
        &base_url,
        &token,
        "validate_workflow",
        json!({
            "rawContent": VALID_YAML_WORKFLOW,
            "format": "yaml"
        }),
    )
    .await;
    assert_eq!(valid_yaml["valid"], true);
    assert_eq!(valid_yaml["definition"]["id"], "custom-release");

    // Valid Markdown shorthand
    let valid_md = rpc(
        &client,
        &base_url,
        &token,
        "validate_workflow",
        json!({
            "rawContent": VALID_MARKDOWN_WORKFLOW,
            "format": "markdown"
        }),
    )
    .await;
    assert_eq!(valid_md["valid"], true);
    assert_eq!(valid_md["definition"]["id"], "quick-triage");

    // Invalid workflow surfaces structured diagnostics (cycle, over-cap loop, unknown input ref)
    let invalid = rpc(
        &client,
        &base_url,
        &token,
        "validate_workflow",
        json!({
            "rawContent": INVALID_WORKFLOW_YAML,
            "format": "yaml"
        }),
    )
    .await;
    assert_eq!(invalid["valid"], false);
    let diags = invalid["diagnostics"].as_array().expect("diagnostics array");
    assert!(
        diags.len() >= 3,
        "expected cycle + loop cap + unknown input diagnostics, got: {:?}",
        diags
    );
    assert!(diags.iter().all(|d| d["severity"].is_string()
        && d["code"].is_string()
        && d["message"].is_string()
        && d["path"].is_string()));
}

#[tokio::test]
async fn workflows_rpc_workspace_and_repo_crud_fork_and_path_traversal() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // Create a project pointing to a temp directory
    let temp_proj = TempDir::new("helix-rpc-workflows");
    let project = rpc(
        &client,
        &base_url,
        &token,
        "create_project",
        json!({
            "name": "Workflows RPC Project",
            "description": "Test project for workflows",
            "instructions": "",
            "workingDir": temp_proj.path.to_string_lossy()
        }),
    )
    .await;
    let project_id = project["id"].as_str().unwrap().to_string();

    // 1. Workspace CRUD (create -> get -> update -> delete)
    let ws_saved = rpc(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "format": "yaml",
                "rawContent": VALID_YAML_WORKFLOW
            }
        }),
    )
    .await;
    let ws_id = ws_saved["summary"]["workflowId"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(ws_id.starts_with("workspace:"));
    assert_eq!(ws_saved["summary"]["slug"], "custom-release");
    assert_eq!(ws_saved["summary"]["sourceKind"], "workspace");
    assert_eq!(ws_saved["summary"]["isReadOnly"], false);

    let ws_updated_yaml = VALID_YAML_WORKFLOW.replace("Custom Release Check", "Custom Release v2");
    let ws_updated = rpc(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "workspace",
                "projectId": project_id,
                "workflowId": ws_id,
                "format": "yaml",
                "rawContent": ws_updated_yaml
            }
        }),
    )
    .await;
    assert_eq!(ws_updated["summary"]["workflowId"], ws_id);
    assert_eq!(ws_updated["summary"]["name"], "Custom Release v2");

    let ws_fetched = rpc(
        &client,
        &base_url,
        &token,
        "get_workflow",
        json!({
            "workflowId": ws_id,
            "projectId": project_id
        }),
    )
    .await;
    assert_eq!(ws_fetched["summary"]["name"], "Custom Release v2");

    rpc(
        &client,
        &base_url,
        &token,
        "delete_workflow",
        json!({
            "workflowId": ws_id,
            "projectId": project_id
        }),
    )
    .await;

    let (missing_status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "get_workflow",
        json!({
            "workflowId": ws_id,
            "projectId": project_id
        }),
    )
    .await;
    assert!(!missing_status.is_success());

    // 2. Repo CRUD + shadowing precedence over built-in blueprint
    let repo_override_yaml = VALID_YAML_WORKFLOW.replace("id: custom-release", "id: feature-ship");
    let repo_saved = rpc(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "repo",
                "projectId": project_id,
                "format": "yaml",
                "rawContent": repo_override_yaml
            }
        }),
    )
    .await;
    assert_eq!(repo_saved["summary"]["workflowId"], "repo:feature-ship");
    assert_eq!(repo_saved["summary"]["sourceKind"], "repo");
    assert_eq!(
        repo_saved["summary"]["relativePath"],
        ".helix/workflows/feature-ship.yaml"
    );
    let expected_file = temp_proj
        .path
        .join(".helix")
        .join("workflows")
        .join("feature-ship.yaml");
    assert!(expected_file.is_file());

    let listed_with_shadow = rpc(
        &client,
        &base_url,
        &token,
        "list_workflows",
        json!({ "projectId": project_id }),
    )
    .await;
    let builtin_shadowed = listed_with_shadow
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["workflowId"] == "builtin:feature-ship")
        .expect("builtin feature-ship still listed");
    assert_eq!(builtin_shadowed["shadowedBy"], "repo:feature-ship");

    // Delete repo workflow and verify file removal
    rpc(
        &client,
        &base_url,
        &token,
        "delete_workflow",
        json!({
            "workflowId": "repo:feature-ship",
            "projectId": project_id
        }),
    )
    .await;
    assert!(!expected_file.exists());

    // 3. Fork built-in blueprint to Repo and to Workspace
    let forked_repo = rpc(
        &client,
        &base_url,
        &token,
        "fork_workflow",
        json!({
            "input": {
                "sourceWorkflowId": "builtin:pr-review-fix",
                "targetScope": "repo",
                "projectId": project_id
            }
        }),
    )
    .await;
    assert_eq!(forked_repo["summary"]["workflowId"], "repo:pr-review-fix");
    assert_eq!(forked_repo["summary"]["sourceKind"], "repo");
    assert_eq!(forked_repo["summary"]["isReadOnly"], false);
    assert!(temp_proj
        .path
        .join(".helix")
        .join("workflows")
        .join("pr-review-fix.yaml")
        .is_file());

    let forked_ws = rpc(
        &client,
        &base_url,
        &token,
        "fork_workflow",
        json!({
            "input": {
                "sourceWorkflowId": "builtin:bug-repro-fix",
                "targetScope": "workspace",
                "slug": "team-bug-fix",
                "projectId": project_id
            }
        }),
    )
    .await;
    assert!(forked_ws["summary"]["workflowId"]
        .as_str()
        .unwrap()
        .starts_with("workspace:"));
    assert_eq!(forked_ws["summary"]["slug"], "team-bug-fix");
    assert_eq!(forked_ws["definition"]["id"], "team-bug-fix");

    // 4. Path-traversal rejection across save, delete, and fork
    let (bad_save_status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "save_workflow",
        json!({
            "input": {
                "targetScope": "repo",
                "projectId": project_id,
                "slug": "../escape",
                "format": "yaml",
                "rawContent": VALID_YAML_WORKFLOW
            }
        }),
    )
    .await;
    assert!(
        !bad_save_status.is_success(),
        "path-traversal slug on save must be rejected"
    );
    assert!(!temp_proj.path.join(".helix").join("escape.yaml").exists());

    let (bad_delete_status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "delete_workflow",
        json!({
            "workflowId": "repo:../outside",
            "projectId": project_id
        }),
    )
    .await;
    assert!(
        !bad_delete_status.is_success(),
        "path-traversal workflowId on delete must be rejected"
    );

    let (bad_fork_status, _) = rpc_raw(
        &client,
        &base_url,
        &token,
        "fork_workflow",
        json!({
            "input": {
                "sourceWorkflowId": "builtin:feature-ship",
                "targetScope": "repo",
                "slug": "../../evil",
                "projectId": project_id
            }
        }),
    )
    .await;
    assert!(
        !bad_fork_status.is_success(),
        "path-traversal slug on fork must be rejected"
    );
}

#[tokio::test]
async fn workflows_mcp_tools_end_to_end() {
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

    let temp_proj = TempDir::new("helix-mcp-workflows");
    let project = service::create_project(
        &db,
        "MCP Workflows Project".to_string(),
        "Project for MCP workflow tool tests".to_string(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");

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

    // 1. tools/list exposes all 4 workflow MCP tools
    let tools_resp = call_mcp_jsonrpc(
        &client,
        &server,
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
    for expected in [
        "app_list_workflows",
        "app_get_workflow",
        "app_validate_workflow",
        "app_manage_workflow",
    ] {
        assert!(
            tool_names.contains(&expected),
            "expected MCP tool '{}' in tools/list",
            expected
        );
    }

    // 2. app_list_workflows (built-in filter + query)
    let list_resp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "app_list_workflows",
                "arguments": {
                    "projectId": project.id,
                    "sourceKind": "builtin",
                    "query": "bug"
                }
            }
        }),
    )
    .await;
    assert!(
        list_resp["result"].get("isError").is_none(),
        "unexpected MCP error: {}",
        list_resp
    );
    let list_payload = parse_mcp_tool_text(&list_resp);
    assert_eq!(list_payload["ok"], true);
    let listed_wfs = list_payload["data"]["workflows"]
        .as_array()
        .expect("workflows list");
    assert_eq!(listed_wfs.len(), 1);
    assert_eq!(listed_wfs[0]["slug"], "bug-repro-fix");

    // 3. app_get_workflow
    let get_resp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "app_get_workflow",
                "arguments": {
                    "workflowId": "builtin:feature-ship",
                    "projectId": project.id
                }
            }
        }),
    )
    .await;
    assert!(get_resp["result"].get("isError").is_none());
    let get_payload = parse_mcp_tool_text(&get_resp);
    assert_eq!(get_payload["ok"], true);
    assert_eq!(
        get_payload["data"]["workflow"]["summary"]["workflowId"],
        "builtin:feature-ship"
    );

    // 4. app_validate_workflow (valid + invalid)
    let val_ok_resp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "app_validate_workflow",
                "arguments": {
                    "rawContent": VALID_YAML_WORKFLOW,
                    "format": "yaml"
                }
            }
        }),
    )
    .await;
    assert!(val_ok_resp["result"].get("isError").is_none());
    let val_ok_payload = parse_mcp_tool_text(&val_ok_resp);
    assert_eq!(val_ok_payload["ok"], true);
    assert_eq!(val_ok_payload["data"]["valid"], true);

    let val_bad_resp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "app_validate_workflow",
                "arguments": {
                    "rawContent": INVALID_WORKFLOW_YAML,
                    "format": "yaml"
                }
            }
        }),
    )
    .await;
    assert!(val_bad_resp["result"].get("isError").is_none());
    let val_bad_payload = parse_mcp_tool_text(&val_bad_resp);
    assert_eq!(val_bad_payload["ok"], true);
    assert_eq!(val_bad_payload["data"]["valid"], false);
    assert!(!val_bad_payload["data"]["diagnostics"]
        .as_array()
        .unwrap()
        .is_empty());

    // 5. app_manage_workflow: save (repo) -> fork (workspace) -> delete (repo)
    let save_resp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "app_manage_workflow",
                "arguments": {
                    "action": "save",
                    "targetScope": "repo",
                    "projectId": project.id,
                    "format": "yaml",
                    "rawContent": VALID_YAML_WORKFLOW
                }
            }
        }),
    )
    .await;
    assert!(save_resp["result"].get("isError").is_none());
    let save_payload = parse_mcp_tool_text(&save_resp);
    assert_eq!(save_payload["ok"], true);
    assert_eq!(save_payload["data"]["action"], "save");
    assert_eq!(
        save_payload["data"]["workflow"]["summary"]["workflowId"],
        "repo:custom-release"
    );
    let repo_file = temp_proj
        .path
        .join(".helix")
        .join("workflows")
        .join("custom-release.yaml");
    assert!(repo_file.is_file());

    let fork_resp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "app_manage_workflow",
                "arguments": {
                    "action": "fork",
                    "sourceWorkflowId": "builtin:pr-review-fix",
                    "targetScope": "workspace",
                    "slug": "mcp-forked-pr",
                    "projectId": project.id
                }
            }
        }),
    )
    .await;
    assert!(fork_resp["result"].get("isError").is_none());
    let fork_payload = parse_mcp_tool_text(&fork_resp);
    assert_eq!(fork_payload["ok"], true);
    assert_eq!(fork_payload["data"]["action"], "fork");
    assert_eq!(
        fork_payload["data"]["workflow"]["summary"]["slug"],
        "mcp-forked-pr"
    );

    let del_resp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "app_manage_workflow",
                "arguments": {
                    "action": "delete",
                    "workflowId": "repo:custom-release",
                    "projectId": project.id
                }
            }
        }),
    )
    .await;
    assert!(del_resp["result"].get("isError").is_none());
    let del_payload = parse_mcp_tool_text(&del_resp);
    assert_eq!(del_payload["ok"], true);
    assert_eq!(del_payload["data"]["deleted"], true);
    assert!(!repo_file.exists());

    // 6. Path-traversal rejection via MCP returns isError=true
    let bad_mcp = call_mcp_jsonrpc(
        &client,
        &server,
        json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "app_manage_workflow",
                "arguments": {
                    "action": "save",
                    "targetScope": "repo",
                    "projectId": project.id,
                    "slug": "../escape",
                    "rawContent": VALID_YAML_WORKFLOW
                }
            }
        }),
    )
    .await;
    assert_eq!(bad_mcp["result"]["isError"], true);
    let bad_payload = parse_mcp_tool_text(&bad_mcp);
    assert_eq!(bad_payload["ok"], false);
}

#[tokio::test]
async fn rpc_generate_workflow_with_ai_accepts_wrapped_and_flat_payloads_and_validates() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    // 1. Wrapped { input: { ... } } with empty prompt fails fast with actionable error
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "generate_workflow_with_ai",
        json!({
            "input": {
                "prompt": "   ",
                "format": "yaml"
            }
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::BAD_REQUEST);
    assert!(
        body.contains("Describe the workflow"),
        "Expected actionable empty prompt error, got: {}",
        body
    );

    // 2. Flat payload (without outer "input" wrapper) with empty prompt, nullable history,
    // and requestId is also accepted & validated
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "generate_workflow_with_ai",
        json!({
            "prompt": "",
            "currentYaml": null,
            "requestId": null,
            "history": null
        }),
    )
    .await;
    assert_eq!(status, reqwest::StatusCode::BAD_REQUEST);
    assert!(
        body.contains("Describe the workflow"),
        "Expected actionable empty prompt error on flat payload, got: {}",
        body
    );

    // 3. Valid wrapped payload with no configured agent connection returns clear no-agent error
    let (status, body) = rpc_raw(
        &client,
        &base_url,
        &token,
        "generate_workflow_with_ai",
        json!({
            "input": {
                "prompt": "Create a CI checks and human approval gate workflow",
                "currentYaml": null,
                "format": "yaml",
                "agentConnectionId": null,
                "configOptions": { "model": "fast" },
                "requestId": "req-rpc-contract",
                "history": [
                    { "role": "user", "content": "Build a CI workflow" },
                    { "role": "assistant", "content": "Generated a CI workflow." }
                ]
            }
        }),
    )
    .await;
    assert!(!status.is_success());
    assert!(
        body.contains("No agent connection configured"),
        "Expected clear no-agent error, got ({}): {}",
        status,
        body
    );
}

#[tokio::test]
async fn workflows_rpc_validate_uses_db_aware_agent_and_model_validation() {
    let (base_url, token) = start_test_server().await;
    let client = reqwest::Client::new();

    let yaml = r#"apiVersion: helix.workflow/v1
id: rpc-binding-check
name: RPC Binding Check
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: do_work
        kind: agent
        title: Do Work
        role: implementer
        agentConnectionId: definitely-missing-agent
        model: some-model
        prompt: "Do the work"
"#;

    let result = rpc(
        &client,
        &base_url,
        &token,
        "validate_workflow",
        json!({
            "rawContent": yaml,
            "format": "yaml"
        }),
    )
    .await;
    assert_eq!(result["valid"], false);
    let diags = result["diagnostics"].as_array().expect("diagnostics array");
    let unknown = diags
        .iter()
        .find(|d| d["code"] == "UNKNOWN_AGENT_CONNECTION")
        .expect("validate_workflow RPC must resolve agent refs against the database");
    assert_eq!(unknown["path"], "stages[0].steps[0].agentConnectionId");
    assert_eq!(unknown["severity"], "error");
    assert!(unknown["line"].is_number());
}
