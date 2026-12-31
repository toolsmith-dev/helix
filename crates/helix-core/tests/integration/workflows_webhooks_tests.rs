use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::resolve_workflow_gate;
use helix_core::teamwork::{
    get_teamwork_run, get_teamwork_run_snapshot, list_teamwork_notes, ResolveWorkflowGateInput,
};
use helix_core::webhooks::{compute_hmac_sha256_hex, constant_time_eq};
use helix_core::workflows::{
    create_workflow_outbound_webhook, create_workflow_webhook_endpoint,
    delete_workflow_outbound_webhook, delete_workflow_webhook_endpoint,
    emit_workflow_outbound_event_with_retry_delay, extract_and_coerce_workflow_inputs,
    extract_json_path, is_denied_outbound_webhook_ip, list_workflow_outbound_deliveries,
    list_workflow_outbound_webhooks,
    list_workflow_webhook_deliveries, list_workflow_webhook_endpoints,
    process_inbound_workflow_webhook, redact_request_headers_for_log,
    replay_workflow_webhook_delivery, rotate_workflow_webhook_secret, save_workflow,
    set_outbound_retry_base_delay_ms, start_workflow_run, update_workflow_webhook_endpoint,
    validate_outbound_webhook_resolved_ips, validate_outbound_webhook_url, validate_workflow,
    CreateWorkflowOutboundWebhookInput, CreateWorkflowWebhookEndpointInput,
    SaveWorkflowInput, StartWorkflowRunInput, UpdateWorkflowWebhookEndpointInput, WorkflowFormat,
    WorkflowTargetScope, ALL_WORKFLOW_OUTBOUND_EVENTS, MAX_UNAUTHENTICATED_PAYLOAD_BYTES,
    OUTBOUND_DELIVERY_STATUS_DELIVERED,
    OUTBOUND_DELIVERY_STATUS_FAILED, SIGNATURE_STATUS_EXPIRED_TIMESTAMP, SIGNATURE_STATUS_INVALID,
    SIGNATURE_STATUS_MISSING, SIGNATURE_STATUS_REPLAYED, SIGNATURE_STATUS_VALID_BEARER,
    SIGNATURE_STATUS_VALID_HMAC, WORKFLOW_DELIVERY_STATUS_ACCEPTED,
    WORKFLOW_DELIVERY_STATUS_DUPLICATE, WORKFLOW_DELIVERY_STATUS_FILTERED,
    WORKFLOW_DELIVERY_STATUS_FAILED,
    WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS,
    WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS, WORKFLOW_DELIVERY_STATUS_REJECTED_REPLAY,
    WORKFLOW_EVENT_GATE_AWAITING,
    WORKFLOW_EVENT_GATE_RESOLVED, WORKFLOW_EVENT_RUN_COMPLETED, WORKFLOW_EVENT_RUN_FAILED,
    WORKFLOW_EVENT_RUN_STARTED, WORKFLOW_WEBHOOK_AUTH_BEARER, WORKFLOW_WEBHOOK_AUTH_EITHER,
    WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256,
};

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

fn new_test_acp_manager() -> Arc<AcpSessionManager> {
    let store = Arc::new(SecretStore::with_master_key(
        [0x42; 32],
        SecretKeySource::Ephemeral,
    ));
    Arc::new(AcpSessionManager::with_secret_store(store))
}

#[cfg(windows)]
fn cmd_echo_ok(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn cmd_echo_ok(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

#[cfg(windows)]
fn cmd_fail_exit_1() -> String {
    "exit 1".to_string()
}

#[cfg(not(windows))]
fn cmd_fail_exit_1() -> String {
    "exit 1".to_string()
}

async fn create_test_project(
    db: &helix_core::db::Db,
    name: &str,
    working_dir: &PathBuf,
) -> helix_core::models::Project {
    service::create_project(
        db,
        name.to_string(),
        String::new(),
        String::new(),
        working_dir.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project")
}

async fn count_teamwork_runs(db: &helix_core::db::Db) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(1) FROM teamwork_runs")
        .fetch_one(db)
        .await
        .expect("count teamwork_runs")
}

async fn count_sessions(db: &helix_core::db::Db) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(1) FROM sessions")
        .fetch_one(db)
        .await
        .expect("count sessions")
}

async fn count_webhook_sessions(db: &helix_core::db::Db) -> i64 {
    sqlx::query_scalar::<_, i64>("SELECT COUNT(1) FROM sessions WHERE title LIKE '[Webhook] %'")
        .fetch_one(db)
        .await
        .expect("count webhook sessions")
}

async fn wait_for_run_status(
    db: &helix_core::db::Db,
    run_id: &str,
    expected: &[&str],
    timeout_secs: u64,
) -> helix_core::teamwork::TeamworkRunSnapshot {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = get_teamwork_run_snapshot(db, run_id.to_string())
            .await
            .expect("get snapshot");
        if expected.contains(&snap.run.status.as_str()) {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for run {} to reach {:?}; current status={} tasks={:?}",
            run_id,
            expected,
            snap.run.status,
            snap.tasks
                .iter()
                .map(|t| (&t.task_key, &t.status))
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(35)).await;
    }
}

fn build_webhook_check_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Issue Triage Webhook Workflow
description: Triggered by inbound webhooks with typed JSONPath input mapping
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
    name: Automated Verification
    steps:
      - id: echo_inputs
        kind: check
        title: Echo Mapped Inputs
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        slug = slug,
        cmd = cmd_echo_ok("ISSUE=${{ inputs.issue_number }} TITLE=${{ inputs.issue_title }}")
            .replace('"', "\\\""),
    )
}

#[derive(Debug, Clone)]
struct RecordedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    raw_body: Vec<u8>,
}

struct MockWebhookReceiver {
    url: String,
    recorded: Arc<Mutex<Vec<RecordedHttpRequest>>>,
    _handle: tokio::task::JoinHandle<()>,
}

impl MockWebhookReceiver {
    async fn start(response_statuses: Vec<u16>, default_status: u16) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock webhook receiver");
        let addr = listener.local_addr().expect("local addr");
        let url = format!("http://127.0.0.1:{}/hook", addr.port());
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let queue = Arc::new(Mutex::new(VecDeque::from(response_statuses)));

        let recorded_bg = Arc::clone(&recorded);
        let queue_bg = Arc::clone(&queue);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let recorded_conn = Arc::clone(&recorded_bg);
                let queue_conn = Arc::clone(&queue_bg);
                tokio::spawn(async move {
                    let mut buf = Vec::with_capacity(4096);
                    let mut tmp = [0u8; 2048];
                    let header_end;
                    loop {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = pos;
                            break;
                        }
                    }

                    let header_text = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let mut lines = header_text.split("\r\n");
                    let request_line = lines.next().unwrap_or("");
                    let mut parts = request_line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("").to_string();

                    let mut headers = HashMap::new();
                    let mut content_len: usize = 0;
                    for line in lines {
                        if let Some((k, v)) = line.split_once(':') {
                            let key = k.trim().to_ascii_lowercase();
                            let val = v.trim().to_string();
                            if key == "content-length" {
                                content_len = val.parse::<usize>().unwrap_or(0);
                            }
                            headers.insert(key, val);
                        }
                    }

                    let body_start = header_end + 4;
                    while buf.len() < body_start + content_len {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    let raw_body = buf[body_start..(body_start + content_len).min(buf.len())].to_vec();

                    recorded_conn.lock().unwrap().push(RecordedHttpRequest {
                        method,
                        path,
                        headers,
                        raw_body,
                    });

                    let status = queue_conn
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or(default_status);
                    let reason = match status {
                        200 => "OK",
                        503 => "Service Unavailable",
                        _ => "Status",
                    };
                    let body = format!("{{\"status\":{}}}", status);
                    let resp = format!(
                        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status,
                        reason,
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        Self {
            url,
            recorded,
            _handle: handle,
        }
    }

    fn snapshot(&self) -> Vec<RecordedHttpRequest> {
        self.recorded.lock().unwrap().clone()
    }
}

#[test]
fn triggers_webhook_parsing_backward_compat_and_validation() {
    // 1. Legacy list syntax remains 100% backward compatible
    let legacy_yaml = r#"apiVersion: helix.workflow/v1
id: legacy-list-triggers
name: Legacy List Triggers
version: 1
inputs:
  issue_number:
    type: string
    required: true
triggers:
  - type: manual
    label: Run manually
  - type: webhook
    inputsMap:
      issue_number: $.issue.number
stages:
  - id: s1
    name: Stage 1
    steps:
      - id: step1
        kind: check
        title: Check
        command: echo ok
        expect: exit_0
"#;
    let res_legacy = validate_workflow(legacy_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        res_legacy.valid,
        "legacy triggers list should validate cleanly: {:?}",
        res_legacy.diagnostics
    );
    let def_legacy = res_legacy.definition.expect("parsed legacy def");
    assert_eq!(def_legacy.triggers.items.len(), 2);
    assert!(def_legacy.triggers.webhook.is_none());
    let synthesized = def_legacy
        .triggers
        .webhook_config()
        .expect("synthesized webhook trigger config");
    assert_eq!(
        synthesized.input_mapping.get("issue_number").map(String::as_str),
        Some("$.issue.number")
    );

    // 2. Declarative `triggers.webhook` object block with filterRules object
    let declarative_yaml = build_webhook_check_workflow_yaml("declarative-webhook-wf");
    let res_decl = validate_workflow(&declarative_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        res_decl.valid,
        "declarative triggers.webhook should validate cleanly: {:?}",
        res_decl.diagnostics
    );
    let def_decl = res_decl.definition.expect("parsed declarative def");
    let wh_cfg = def_decl.triggers.webhook.as_ref().expect("webhook config");
    assert!(wh_cfg.enabled);
    assert_eq!(wh_cfg.auth_mode.as_deref(), Some("hmac_sha256"));
    assert_eq!(wh_cfg.replay_window_seconds, Some(300));
    assert_eq!(
        wh_cfg.input_mapping.get("commit_sha").map(String::as_str),
        Some("$.commits[0].id")
    );
    assert_eq!(
        wh_cfg.filter_rules.as_ref().unwrap().rules[0].path,
        "$.issue.state"
    );

    // 3. Declarative `triggers.webhook` with `filters:` rule-list shorthand
    let shorthand_yaml = r#"apiVersion: helix.workflow/v1
id: shorthand-filters
name: Shorthand Filters
version: 1
inputs:
  pr_title:
    type: string
    required: true
triggers:
  webhook:
    authMode: either
    inputMapping:
      pr_title: $.pull_request.title
    filters:
      - path: $.action
        operator: in
        value: opened, synchronize
stages:
  - id: s1
    name: Stage 1
    steps:
      - id: step1
        kind: check
        title: Check
        command: echo ok
        expect: exit_0
"#;
    let res_short = validate_workflow(shorthand_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        res_short.valid,
        "shorthand filters list should validate cleanly: {:?}",
        res_short.diagnostics
    );
    let short_wh = res_short.definition.unwrap().triggers.webhook.unwrap();
    assert_eq!(short_wh.filter_rules.unwrap().rules.len(), 1);

    // 4. Invalid authMode, replayWindowSeconds, unknown inputMapping target, malformed JSONPath, invalid operator
    let invalid_yaml = r#"apiVersion: helix.workflow/v1
id: invalid-webhook-cfg
name: Invalid Webhook Config
version: 1
inputs:
  known_input:
    type: string
triggers:
  webhook:
    authMode: basic_auth
    replayWindowSeconds: 0
    inputMapping:
      unknown_target: $.issue.number
      known_input: $.commits[notanindex].id
    filterRules:
      rules:
        - path: $.bad..path
          operator: regex_match
          value: foo
stages:
  - id: s1
    name: Stage 1
    steps:
      - id: step1
        kind: check
        title: Check
        command: echo ok
        expect: exit_0
"#;
    let res_inv = validate_workflow(invalid_yaml, Some(WorkflowFormat::Yaml));
    assert!(!res_inv.valid);
    let codes: Vec<&str> = res_inv.diagnostics.iter().map(|d| d.code.as_str()).collect();
    assert!(codes.contains(&"INVALID_WEBHOOK_AUTH_MODE"), "{:?}", codes);
    assert!(codes.contains(&"INVALID_WEBHOOK_REPLAY_WINDOW"), "{:?}", codes);
    assert!(codes.contains(&"UNKNOWN_WEBHOOK_INPUT_TARGET"), "{:?}", codes);
    assert!(codes.contains(&"INVALID_WEBHOOK_JSONPATH"), "{:?}", codes);
    assert!(codes.contains(&"INVALID_WEBHOOK_FILTER_PATH"), "{:?}", codes);
    assert!(codes.contains(&"INVALID_WEBHOOK_FILTER_OPERATOR"), "{:?}", codes);
}

#[test]
fn jsonpath_extraction_type_coercion_and_header_redaction() {
    let payload = json!({
        "issue": {
            "number": 42,
            "title": "Fix webhook signing",
            "draft": "true"
        },
        "pull_request": {
            "title": "PR #99"
        },
        "commits": [
            { "id": "abc1234", "message": "init" },
            { "id": "def5678", "message": "fix" }
        ],
        "special.key": {
            "nested": ["zero", "one"]
        }
    });

    assert_eq!(
        extract_json_path(&payload, "$.issue.number").unwrap(),
        Some(&json!(42))
    );
    assert_eq!(
        extract_json_path(&payload, "$.pull_request.title").unwrap(),
        Some(&json!("PR #99"))
    );
    assert_eq!(
        extract_json_path(&payload, "$.commits[0].id").unwrap(),
        Some(&json!("abc1234"))
    );
    assert_eq!(
        extract_json_path(&payload, "$['special.key'].nested[1]").unwrap(),
        Some(&json!("one"))
    );
    assert_eq!(
        extract_json_path(&payload, "$.missing.field").unwrap(),
        None
    );
    assert!(extract_json_path(&payload, "$.commits[bad]").is_err());

    let yaml = build_webhook_check_workflow_yaml("coerce-test");
    let def = validate_workflow(&yaml, Some(WorkflowFormat::Yaml))
        .definition
        .unwrap();
    let mapping = def.triggers.webhook_config().unwrap().input_mapping;
    let mapped = extract_and_coerce_workflow_inputs(&def, &mapping, &payload, &HashMap::new())
        .expect("extract and coerce");
    assert_eq!(mapped.get("issue_number"), Some(&json!(42)));
    assert_eq!(mapped.get("issue_title"), Some(&json!("Fix webhook signing")));
    assert_eq!(mapped.get("commit_sha"), Some(&json!("abc1234")));
    assert_eq!(mapped.get("is_draft"), Some(&json!(true)));

    // Header redaction must strip all secret-bearing headers while retaining safe diagnostic headers
    let mut raw_headers = HashMap::new();
    raw_headers.insert("Authorization".to_string(), "Bearer super-secret-value".to_string());
    raw_headers.insert("X-Helix-Secret".to_string(), "whsec_raw_secret_value".to_string());
    raw_headers.insert("X-Api-Key".to_string(), "key-12345".to_string());
    raw_headers.insert("Cookie".to_string(), "session=abc".to_string());
    raw_headers.insert("X-Delivery-Id".to_string(), "deliv-1".to_string());
    raw_headers.insert("Content-Type".to_string(), "application/json".to_string());

    let sanitized_json = redact_request_headers_for_log(&raw_headers);
    assert!(!sanitized_json.contains("super-secret-value"));
    assert!(!sanitized_json.contains("whsec_raw_secret_value"));
    assert!(!sanitized_json.contains("key-12345"));
    assert!(!sanitized_json.contains("session=abc"));
    let parsed: Value = serde_json::from_str(&sanitized_json).unwrap();
    assert_eq!(parsed["authorization"], "[REDACTED]");
    assert_eq!(parsed["x-helix-secret"], "[REDACTED]");
    assert_eq!(parsed["x-api-key"], "[REDACTED]");
    assert_eq!(parsed["cookie"], "[REDACTED]");
    assert_eq!(parsed["x-delivery-id"], "deliv-1");
}

#[tokio::test]
async fn inbound_webhook_auth_modes_replay_window_secret_rotation_and_redaction() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-auth");
    let project = create_test_project(&db, "Webhook Auth Project", ws.path()).await;

    let wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("triage-auth".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_webhook_check_workflow_yaml("triage-auth"),
        },
    )
    .await
    .expect("save workflow");

    let created = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create endpoint");
    let endpoint = created.endpoint;
    let secret = created.signing_secret.expect("auto-generated secret");
    assert_eq!(endpoint.auth_mode, WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256);
    assert_eq!(endpoint.replay_window_seconds, 300);
    // Endpoint row must reference a secret name, NEVER store the raw secret
    assert!(endpoint.secret_ref.is_some());
    assert_ne!(endpoint.secret_ref.as_deref(), Some(secret.as_str()));

    let valid_body = serde_json::to_vec(&json!({
        "action": "opened",
        "issue": { "number": 101, "title": "Auth test issue", "state": "open", "draft": false },
        "commits": [{ "id": "deadbeef" }]
    }))
    .unwrap();

    // 1. Missing signature -> 401
    let missing_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        HashMap::new(),
        &valid_body,
    )
    .await;
    assert_eq!(missing_res.http_status, 401);
    assert_eq!(missing_res.status, WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH);
    assert_eq!(missing_res.signature_status, SIGNATURE_STATUS_MISSING);
    assert!(missing_res.run_id.is_none());

    // 2. Invalid HMAC signature -> 401
    let mut bad_sig_headers = HashMap::new();
    bad_sig_headers.insert(
        "X-Hub-Signature-256".to_string(),
        "sha256=0000000000000000000000000000000000000000000000000000000000000000".to_string(),
    );
    let bad_sig_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        bad_sig_headers,
        &valid_body,
    )
    .await;
    assert_eq!(bad_sig_res.http_status, 401);
    assert_eq!(bad_sig_res.signature_status, SIGNATURE_STATUS_INVALID);

    // 3. Valid X-Hub-Signature-256 + stale X-Helix-Timestamp (> 300s old) -> 401 rejected_replay
    let sig_hex = compute_hmac_sha256_hex(&secret, &valid_body);
    let mut stale_headers = HashMap::new();
    stale_headers.insert("X-Hub-Signature-256".to_string(), format!("sha256={}", sig_hex));
    stale_headers.insert(
        "X-Helix-Timestamp".to_string(),
        (Utc::now().timestamp() - 600).to_string(),
    );
    let stale_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        stale_headers,
        &valid_body,
    )
    .await;
    assert_eq!(stale_res.http_status, 401);
    assert_eq!(stale_res.status, WORKFLOW_DELIVERY_STATUS_REJECTED_REPLAY);
    assert_eq!(stale_res.signature_status, SIGNATURE_STATUS_EXPIRED_TIMESTAMP);
    assert!(stale_res.run_id.is_none());

    // 4. Future X-Helix-Timestamp (> 300s ahead) -> 401 rejected_replay
    let mut future_headers = HashMap::new();
    future_headers.insert("X-Helix-Signature-256".to_string(), format!("sha256={}", sig_hex));
    future_headers.insert(
        "X-Helix-Timestamp".to_string(),
        (Utc::now().timestamp() + 600).to_string(),
    );
    let future_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        future_headers,
        &valid_body,
    )
    .await;
    assert_eq!(future_res.http_status, 401);
    assert_eq!(future_res.status, WORKFLOW_DELIVERY_STATUS_REJECTED_REPLAY);

    // 5. Malformed X-Helix-Timestamp -> 400
    let mut malformed_ts = HashMap::new();
    malformed_ts.insert("X-Helix-Signature-256".to_string(), format!("sha256={}", sig_hex));
    malformed_ts.insert("X-Helix-Timestamp".to_string(), "not-a-timestamp".to_string());
    let malformed_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        malformed_ts,
        &valid_body,
    )
    .await;
    assert_eq!(malformed_res.http_status, 400);

    // 6. Valid X-Hub-Signature-256 + fresh X-Helix-Timestamp -> 202 accepted
    let mut ok_hub_headers = HashMap::new();
    ok_hub_headers.insert("X-Hub-Signature-256".to_string(), format!("sha256={}", sig_hex));
    ok_hub_headers.insert(
        "X-Helix-Timestamp".to_string(),
        Utc::now().timestamp().to_string(),
    );
    let ok_hub = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        ok_hub_headers,
        &valid_body,
    )
    .await;
    assert_eq!(ok_hub.http_status, 202, "error: {:?}", ok_hub.error);
    assert_eq!(ok_hub.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    assert_eq!(ok_hub.signature_status, SIGNATURE_STATUS_VALID_HMAC);
    let run_id_1 = ok_hub.run_id.clone().expect("run created");
    wait_for_run_status(&db, &run_id_1, &["completed"], 20).await;

    // 7. Valid X-Helix-Signature-256 -> 202 accepted
    let mut ok_helix_headers = HashMap::new();
    ok_helix_headers.insert("X-Helix-Signature-256".to_string(), format!("sha256={}", sig_hex));
    let ok_helix = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        ok_helix_headers,
        &valid_body,
    )
    .await;
    assert_eq!(ok_helix.http_status, 202);
    assert_eq!(ok_helix.signature_status, SIGNATURE_STATUS_VALID_HMAC);
    let run_id_2 = ok_helix.run_id.clone().expect("second run created");
    wait_for_run_status(&db, &run_id_2, &["completed"], 20).await;

    // 8. Switch to authMode = "bearer" -> accepts Authorization: Bearer & X-Helix-Secret, redacts headers in DB
    update_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        &endpoint.id,
        UpdateWorkflowWebhookEndpointInput {
            auth_mode: Some(WORKFLOW_WEBHOOK_AUTH_BEARER.to_string()),
            ..Default::default()
        },
    )
    .await
    .expect("update to bearer");

    let mut bearer_headers = HashMap::new();
    bearer_headers.insert("Authorization".to_string(), format!("Bearer {}", secret));
    let ok_bearer = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        bearer_headers,
        &valid_body,
    )
    .await;
    assert_eq!(ok_bearer.http_status, 202);
    assert_eq!(ok_bearer.signature_status, SIGNATURE_STATUS_VALID_BEARER);
    wait_for_run_status(&db, ok_bearer.run_id.as_deref().unwrap(), &["completed"], 20).await;

    let mut x_secret_headers = HashMap::new();
    x_secret_headers.insert("X-Helix-Secret".to_string(), secret.clone());
    let ok_x_secret = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        x_secret_headers,
        &valid_body,
    )
    .await;
    assert_eq!(ok_x_secret.http_status, 202);
    assert_eq!(ok_x_secret.signature_status, SIGNATURE_STATUS_VALID_BEARER);
    wait_for_run_status(&db, ok_x_secret.run_id.as_deref().unwrap(), &["completed"], 20).await;

    // Verify zero raw secrets leaked into persisted delivery rows!
    let deliveries = list_workflow_webhook_deliveries(&db, Some(&endpoint.id), None, Some(50))
        .await
        .expect("list deliveries");
    assert!(deliveries.len() >= 6);
    for d in &deliveries {
        assert!(
            !d.request_headers_json.contains(&secret),
            "raw secret leaked into request_headers_json: {}",
            d.request_headers_json
        );
        if let Some(ref err) = d.error_message {
            assert!(!err.contains(&secret), "raw secret leaked into error_message");
        }
    }

    // 9. Switch to authMode = "either" and rotate secret
    update_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        &endpoint.id,
        UpdateWorkflowWebhookEndpointInput {
            auth_mode: Some(WORKFLOW_WEBHOOK_AUTH_EITHER.to_string()),
            ..Default::default()
        },
    )
    .await
    .expect("update to either");

    let rotated = rotate_workflow_webhook_secret(&db, &acp.secret_store, &endpoint.id, None)
        .await
        .expect("rotate secret");
    assert_ne!(rotated.signing_secret, secret);

    // Old secret now fails with 401
    let mut old_bearer = HashMap::new();
    old_bearer.insert("Authorization".to_string(), format!("Bearer {}", secret));
    let old_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        old_bearer,
        &valid_body,
    )
    .await;
    assert_eq!(old_res.http_status, 401);

    // New secret succeeds via HMAC under "either"
    let new_sig = compute_hmac_sha256_hex(&rotated.signing_secret, &valid_body);
    let mut new_hmac = HashMap::new();
    new_hmac.insert("X-Helix-Signature-256".to_string(), format!("sha256={}", new_sig));
    let new_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-auth",
        Some(&project.id),
        new_hmac,
        &valid_body,
    )
    .await;
    assert_eq!(new_res.http_status, 202);
    wait_for_run_status(&db, new_res.run_id.as_deref().unwrap(), &["completed"], 20).await;

    // CRUD list & delete check
    let listed = list_workflow_webhook_endpoints(&db, Some(&project.id), Some("triage-auth"))
        .await
        .expect("list endpoints");
    assert_eq!(listed.len(), 1);
    delete_workflow_webhook_endpoint(&db, &acp.secret_store, &endpoint.id)
        .await
        .expect("delete endpoint");
    let listed_after = list_workflow_webhook_endpoints(&db, Some(&project.id), Some("triage-auth"))
        .await
        .expect("list endpoints after delete");
    assert!(listed_after.is_empty());
}

#[tokio::test]
async fn inbound_webhook_atomic_idempotency_filter_422_and_replay() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-idem");
    let project = create_test_project(&db, "Webhook Idempotency Project", ws.path()).await;

    let wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("triage-idem".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_webhook_check_workflow_yaml("triage-idem"),
        },
    )
    .await
    .expect("save workflow");

    let created = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create endpoint");
    let secret = created.signing_secret.expect("secret");
    let endpoint_id = created.endpoint.id.clone();

    let sign = |body: &[u8], extra: &[(&str, &str)]| -> HashMap<String, String> {
        let mut h = HashMap::new();
        h.insert(
            "X-Helix-Signature-256".to_string(),
            format!("sha256={}", compute_hmac_sha256_hex(&secret, body)),
        );
        for (k, v) in extra {
            h.insert((*k).to_string(), (*v).to_string());
        }
        h
    };

    // 1. Filter rejection (`$.issue.state` != "open") -> 200 filtered, 0 runs spawned
    let filtered_body = serde_json::to_vec(&json!({
        "action": "opened",
        "issue": { "number": 7, "title": "Closed issue", "state": "closed" }
    }))
    .unwrap();
    let filtered_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-idem",
        Some(&project.id),
        sign(&filtered_body, &[("X-Delivery-Id", "deliv-filtered-1")]),
        &filtered_body,
    )
    .await;
    assert_eq!(filtered_res.http_status, 200);
    assert_eq!(filtered_res.status, WORKFLOW_DELIVERY_STATUS_FILTERED);
    assert!(filtered_res.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);

    // 2. Missing required mapped input (`issue_title` absent) -> 422 rejected_inputs, 0 runs spawned
    let missing_input_body = serde_json::to_vec(&json!({
        "action": "opened",
        "issue": { "number": 8, "state": "open" }
    }))
    .unwrap();
    let missing_input_res = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-idem",
        Some(&project.id),
        sign(&missing_input_body, &[("X-Delivery-Id", "deliv-missing-input")]),
        &missing_input_body,
    )
    .await;
    assert_eq!(missing_input_res.http_status, 422);
    assert_eq!(missing_input_res.status, WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS);
    assert!(missing_input_res.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);

    // 3. Valid delivery with X-Delivery-Id -> 202 accepted, then sequential duplicate returns original runId
    let ok_body = serde_json::to_vec(&json!({
        "action": "opened",
        "issue": { "number": 12, "title": "Dedupe test", "state": "open", "draft": false },
        "commits": [{ "id": "cafe01" }]
    }))
    .unwrap();
    let first = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-idem",
        Some(&project.id),
        sign(&ok_body, &[("X-Delivery-Id", "deliv-abc-1")]),
        &ok_body,
    )
    .await;
    assert_eq!(first.http_status, 202);
    assert_eq!(first.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    assert!(!first.duplicate);
    let orig_run_id = first.run_id.clone().expect("orig run id");
    let orig_delivery_rec_id = first.delivery_record_id.clone().expect("orig delivery id");
    wait_for_run_status(&db, &orig_run_id, &["completed"], 20).await;

    let dup = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "triage-idem",
        Some(&project.id),
        sign(&ok_body, &[("X-Delivery-Id", "deliv-abc-1")]),
        &ok_body,
    )
    .await;
    assert_eq!(dup.http_status, 200);
    assert_eq!(dup.status, WORKFLOW_DELIVERY_STATUS_DUPLICATE);
    assert!(dup.duplicate);
    assert_eq!(dup.run_id.as_deref(), Some(orig_run_id.as_str()));
    assert_eq!(count_teamwork_runs(&db).await, 1);

    // 4. Concurrent duplicate race with Idempotency-Key -> atomic SQLite unique index allows exactly 1 run
    let (r1, r2) = tokio::join!(
        process_inbound_workflow_webhook(
            db.clone(),
            Arc::clone(&acp),
            None,
            "triage-idem",
            Some(&project.id),
            sign(&ok_body, &[("Idempotency-Key", "idem-race-1")]),
            &ok_body,
        ),
        process_inbound_workflow_webhook(
            db.clone(),
            Arc::clone(&acp),
            None,
            "triage-idem",
            Some(&project.id),
            sign(&ok_body, &[("Idempotency-Key", "idem-race-1")]),
            &ok_body,
        )
    );
    let accepted_count = [&r1, &r2]
        .iter()
        .filter(|r| r.status == WORKFLOW_DELIVERY_STATUS_ACCEPTED)
        .count();
    let dup_count = [&r1, &r2]
        .iter()
        .filter(|r| r.status == WORKFLOW_DELIVERY_STATUS_DUPLICATE)
        .count();
    assert_eq!(accepted_count, 1, "r1={:?} r2={:?}", r1, r2);
    assert_eq!(dup_count, 1, "r1={:?} r2={:?}", r1, r2);
    let race_run_id = [&r1, &r2]
        .iter()
        .find(|r| r.status == WORKFLOW_DELIVERY_STATUS_ACCEPTED)
        .and_then(|r| r.run_id.clone())
        .expect("race run id");
    wait_for_run_status(&db, &race_run_id, &["completed"], 20).await;
    assert_eq!(count_teamwork_runs(&db).await, 2);

    // 5. Replay original delivery -> creates linked delivery (`replayed_from_id`) and launches a new run!
    let replayed = replay_workflow_webhook_delivery(
        db.clone(),
        Arc::clone(&acp),
        None,
        &orig_delivery_rec_id,
    )
    .await
    .expect("replay delivery");
    assert_eq!(replayed.http_status, 202);
    assert_eq!(replayed.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    assert_eq!(replayed.signature_status, SIGNATURE_STATUS_REPLAYED);
    assert_eq!(
        replayed.replayed_from_id.as_deref(),
        Some(orig_delivery_rec_id.as_str())
    );
    let replayed_run_id = replayed.run_id.clone().expect("replayed run id");
    assert_ne!(replayed_run_id, orig_run_id);
    wait_for_run_status(&db, &replayed_run_id, &["completed"], 20).await;

    let all_deliveries = list_workflow_webhook_deliveries(&db, Some(&endpoint_id), None, Some(50))
        .await
        .expect("list deliveries");
    let replayed_row = all_deliveries
        .iter()
        .find(|d| d.id == replayed.delivery_record_id.as_deref().unwrap())
        .expect("replayed delivery row");
    assert_eq!(
        replayed_row.replayed_from_id.as_deref(),
        Some(orig_delivery_rec_id.as_str())
    );
    assert!(replayed_row.delivery_id.is_none());
    assert_eq!(
        replayed_row.run_id.as_deref(),
        Some(replayed_run_id.as_str())
    );
}

#[tokio::test]
async fn outbound_webhooks_all_5_lifecycle_events_hmac_retry_backoff_and_terminal_failure() {
    set_outbound_retry_base_delay_ms(15);

    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-outbound");
    let project = create_test_project(&db, "Outbound Webhooks Project", ws.path()).await;

    // -----------------------------------------------------------------------
    // Part A: End-to-end mock HTTP receiver verifying all 5 lifecycle events
    // -----------------------------------------------------------------------
    let receiver_all = MockWebhookReceiver::start(vec![], 200).await;
    let created_all = create_workflow_outbound_webhook(
        &db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(project.id.clone()),
            name: "Lifecycle Receiver".to_string(),
            url: receiver_all.url.clone(),
            events: ALL_WORKFLOW_OUTBOUND_EVENTS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            max_retries: Some(2),
            ..Default::default()
        },
    )
    .await
    .expect("create outbound webhook");
    let signing_secret = created_all.signing_secret.expect("outbound signing secret");
    let outbound_id = created_all.webhook.id.clone();

    // Workflow 1: check -> human_gate -> check (emits started, gate.awaiting, gate.resolved, completed)
    let gate_wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: outbound-gate-flow
name: Outbound Gate Flow
version: 1
mode: strict
stages:
  - id: s1
    name: Verify
    steps:
      - id: pre_check
        kind: check
        title: Pre Check
        command: "{cmd_ok}"
        expect: exit_0
        timeoutSeconds: 20
  - id: s2
    name: Approval
    steps:
      - id: approve_step
        kind: human_gate
        title: Approve Release
        prompt: Please approve this release.
        actions:
          approve:
            label: Approve
            next: continue
          reject:
            label: Abort
            next: cancel
  - id: s3
    name: Finish
    steps:
      - id: post_check
        kind: check
        title: Post Check
        command: "{cmd_done}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd_ok = cmd_echo_ok("PRE_OK").replace('"', "\\\""),
        cmd_done = cmd_echo_ok("POST_OK").replace('"', "\\\""),
    );

    let wf_gate = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("outbound-gate-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: gate_wf_yaml,
        },
    )
    .await
    .expect("save gate workflow");

    let session_1 = service::create_session(
        &db,
        Some(project.id.clone()),
        "Outbound Gate Run".to_string(),
        None,
    )
    .await
    .expect("create session 1");

    let run_1 = start_workflow_run(
        None,
        db.clone(),
        Arc::clone(&acp),
        StartWorkflowRunInput {
            session_id: session_1.id.clone(),
            workflow_id: wf_gate.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("start gate workflow run");

    let paused_snap = wait_for_run_status(&db, &run_1.id, &["awaiting_gate"], 20).await;
    let gate_task = paused_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_step")
        .expect("gate task");

    resolve_workflow_gate(
        None,
        db.clone(),
        Arc::clone(&acp),
        ResolveWorkflowGateInput {
            run_id: run_1.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "approve".to_string(),
            note: Some("Looks good!".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("resolve gate");

    wait_for_run_status(&db, &run_1.id, &["completed"], 20).await;

    // Workflow 2: failing shell check (emits started, failed)
    let fail_wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: outbound-fail-flow
name: Outbound Fail Flow
version: 1
mode: strict
stages:
  - id: s1
    name: Failing Check
    steps:
      - id: fail_check
        kind: check
        title: Always Fails
        command: "{cmd_fail}"
        expect: exit_0
        timeoutSeconds: 20
        onFail:
          action: fail
"#,
        cmd_fail = cmd_fail_exit_1(),
    );
    let wf_fail = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("outbound-fail-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: fail_wf_yaml,
        },
    )
    .await
    .expect("save fail workflow");

    let session_2 = service::create_session(
        &db,
        Some(project.id.clone()),
        "Outbound Fail Run".to_string(),
        None,
    )
    .await
    .expect("create session 2");

    let run_2 = start_workflow_run(
        None,
        db.clone(),
        Arc::clone(&acp),
        StartWorkflowRunInput {
            session_id: session_2.id.clone(),
            workflow_id: wf_fail.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("start fail workflow run");

    let fail_snap = wait_for_run_status(&db, &run_2.id, &["failed"], 20).await;
    assert_eq!(fail_snap.run.status, "failed");
    assert!(
        fail_snap
            .run
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Shell Check failed on fail_check"),
        "expected failed run error naming check, got: {:?}",
        fail_snap.run.error
    );
    assert!(
        fail_snap
            .run
            .completed_at
            .is_some(),
        "terminal failed run must persist completed_at"
    );
    let failed_check_task = fail_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "fail_check")
        .expect("fail_check task");
    assert_eq!(failed_check_task.status, "failed");
    assert!(failed_check_task
        .rework_feedback
        .as_deref()
        .unwrap_or("")
        .contains("onFail.action=fail"));

    // Wait for async fire-and-forget outbound HTTP deliveries to land for all 5 lifecycle events
    let expected_events = [
        WORKFLOW_EVENT_RUN_STARTED,
        WORKFLOW_EVENT_GATE_AWAITING,
        WORKFLOW_EVENT_GATE_RESOLVED,
        WORKFLOW_EVENT_RUN_COMPLETED,
        WORKFLOW_EVENT_RUN_FAILED,
    ];
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let reqs = receiver_all.snapshot();
        let seen_events: Vec<String> = reqs
            .iter()
            .filter_map(|r| r.headers.get("x-helix-event").cloned())
            .collect();
        if expected_events
            .iter()
            .all(|ev| seen_events.iter().any(|s| s == ev))
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for all 5 outbound lifecycle events; seen={:?}",
            seen_events
        );
        tokio::time::sleep(Duration::from_millis(35)).await;
    }

    let reqs = receiver_all.snapshot();
    let failed_req = reqs
        .iter()
        .find(|r| {
            r.headers.get("x-helix-event").map(String::as_str)
                == Some(WORKFLOW_EVENT_RUN_FAILED)
        })
        .expect("workflow.run.failed outbound request");
    let failed_payload: Value =
        serde_json::from_slice(&failed_req.raw_body).expect("parse failed event payload");
    assert_eq!(failed_payload["run"]["status"], "failed");
    assert_eq!(failed_payload["data"]["status"], "failed");
    assert_eq!(
        failed_payload["data"]["failedCheckKeys"],
        json!(["fail_check"])
    );
    for req in &reqs {
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/hook");
        let sig_header = req
            .headers
            .get("x-helix-signature-256")
            .expect("X-Helix-Signature-256 header present");
        let expected_sig = format!(
            "sha256={}",
            compute_hmac_sha256_hex(&signing_secret, &req.raw_body)
        );
        assert!(
            constant_time_eq(sig_header.as_bytes(), expected_sig.as_bytes()),
            "HMAC mismatch for event {:?}",
            req.headers.get("x-helix-event")
        );
        assert!(req.headers.contains_key("x-helix-delivery"));
        assert!(req.headers.contains_key("x-helix-timestamp"));
        let parsed: Value = serde_json::from_slice(&req.raw_body).expect("valid json payload");
        assert_eq!(
            parsed["event"].as_str(),
            req.headers.get("x-helix-event").map(String::as_str)
        );
        assert_eq!(
            parsed["deliveryId"].as_str(),
            req.headers.get("x-helix-delivery").map(String::as_str)
        );
    }

    let persisted_deliveries = list_workflow_outbound_deliveries(&db, Some(&outbound_id), None, Some(50))
        .await
        .expect("list outbound deliveries");
    assert!(persisted_deliveries.len() >= 5);
    assert!(persisted_deliveries
        .iter()
        .all(|d| d.status == OUTBOUND_DELIVERY_STATUS_DELIVERED && d.last_http_status == Some(200)));

    // Delete initial webhook so Part B/C only target their own mock receivers
    delete_workflow_outbound_webhook(&db, &acp.secret_store, &outbound_id)
        .await
        .expect("delete initial outbound webhook");

    // -----------------------------------------------------------------------
    // Part B: Transient 503 retry backoff succeeding on 3rd attempt
    // -----------------------------------------------------------------------
    let receiver_retry = MockWebhookReceiver::start(vec![503, 503, 200], 200).await;
    let created_retry = create_workflow_outbound_webhook(
        &db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(project.id.clone()),
            name: "Flaky Receiver".to_string(),
            url: receiver_retry.url.clone(),
            events: vec![WORKFLOW_EVENT_RUN_COMPLETED.to_string()],
            max_retries: Some(3),
            ..Default::default()
        },
    )
    .await
    .expect("create retry webhook");
    let retry_secret = created_retry.signing_secret.expect("retry secret");

    let deliveries_retry = emit_workflow_outbound_event_with_retry_delay(
        &db,
        &acp.secret_store,
        WORKFLOW_EVENT_RUN_COMPLETED,
        &run_1,
        None,
        json!({ "status": "completed" }),
        Duration::from_millis(15),
    )
    .await
    .expect("emit retry event");
    assert_eq!(deliveries_retry.len(), 1);
    let d_retry = &deliveries_retry[0];
    assert_eq!(d_retry.status, OUTBOUND_DELIVERY_STATUS_DELIVERED);
    assert_eq!(d_retry.attempt_count, 3);
    assert_eq!(d_retry.last_http_status, Some(200));
    assert!(d_retry.last_error.is_none());
    assert!(d_retry.completed_at.is_some());

    let retry_reqs = receiver_retry.snapshot();
    assert_eq!(retry_reqs.len(), 3);
    for r in &retry_reqs {
        let expected_sig = format!(
            "sha256={}",
            compute_hmac_sha256_hex(&retry_secret, &r.raw_body)
        );
        assert_eq!(
            r.headers.get("x-helix-signature-256").map(String::as_str),
            Some(expected_sig.as_str())
        );
        assert_eq!(
            r.headers.get("x-helix-delivery").map(String::as_str),
            Some(d_retry.id.as_str())
        );
    }

    delete_workflow_outbound_webhook(&db, &acp.secret_store, &created_retry.webhook.id)
        .await
        .expect("delete retry webhook");

    // -----------------------------------------------------------------------
    // Part C: Clean terminal failure after exhausting max_retries (503 always)
    // -----------------------------------------------------------------------
    let receiver_down = MockWebhookReceiver::start(vec![503, 503, 503, 503], 503).await;
    let _created_down = create_workflow_outbound_webhook(
        &db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(project.id.clone()),
            name: "Down Receiver".to_string(),
            url: receiver_down.url.clone(),
            events: vec![WORKFLOW_EVENT_RUN_FAILED.to_string()],
            max_retries: Some(2), // 1 initial + 2 retries = 3 total attempts
            ..Default::default()
        },
    )
    .await
    .expect("create down webhook");

    let deliveries_down = emit_workflow_outbound_event_with_retry_delay(
        &db,
        &acp.secret_store,
        WORKFLOW_EVENT_RUN_FAILED,
        &run_2,
        None,
        json!({ "status": "failed", "error": "boom" }),
        Duration::from_millis(10),
    )
    .await
    .expect("emit down event");
    assert_eq!(deliveries_down.len(), 1);
    let d_down = &deliveries_down[0];
    assert_eq!(d_down.status, OUTBOUND_DELIVERY_STATUS_FAILED);
    assert_eq!(d_down.attempt_count, 3);
    assert_eq!(d_down.last_http_status, Some(503));
    assert!(d_down
        .last_error
        .as_deref()
        .is_some_and(|e| e.contains("503")));
    assert!(d_down.completed_at.is_some());
    assert_eq!(receiver_down.snapshot().len(), 3);

    let webhooks_listed = list_workflow_outbound_webhooks(&db, Some(&project.id))
        .await
        .expect("list outbound webhooks");
    assert_eq!(webhooks_listed.len(), 1);
}

#[tokio::test]
async fn workflows_webhooks_multi_project_isolation_blocks_cross_project_fallthrough() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let dir_a = TempDir::new("wf-wh-iso-a");
    let dir_b = TempDir::new("wf-wh-iso-b");
    let proj_a = create_test_project(&db, "Project A", dir_a.path()).await;
    let proj_b = create_test_project(&db, "Project B", dir_b.path()).await;

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: shared-deploy
name: Shared Deploy
version: 1
mode: strict
stages:
  - id: s1
    name: Run
    steps:
      - id: ok_check
        kind: check
        title: Check
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd = cmd_echo_ok("DEPLOY_OK").replace('"', "\\\""),
    );

    let wf_a = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj_a.id.clone()),
            slug: Some("shared-deploy".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml.clone(),
        },
    )
    .await
    .expect("save workflow A");

    let created_a = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(proj_a.id.clone()),
            workflow_id: wf_a.summary.workflow_id.clone(),
            workflow_slug: Some("shared-deploy".to_string()),
            auth_mode: Some(WORKFLOW_WEBHOOK_AUTH_BEARER.to_string()),
            ..Default::default()
        },
    )
    .await
    .expect("create endpoint A");
    let secret_a = created_a.signing_secret.expect("secret A");

    // Request targeting Project B must NEVER fall through to Project A's endpoint.
    let mut headers_b = HashMap::new();
    headers_b.insert("authorization".to_string(), format!("Bearer {}", secret_a));
    let outcome_b = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "shared-deploy",
        Some(&proj_b.id),
        headers_b,
        br#"{"ref":"main"}"#,
    )
    .await;
    assert_eq!(outcome_b.http_status, 404);
    assert_eq!(outcome_b.status, "not_found");
    assert_eq!(count_teamwork_runs(&db).await, 0);

    // Adding a global (project_id = None) endpoint allows Project B to resolve the global endpoint
    // while Project A still resolves its own project-scoped endpoint first.
    let wf_global = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: None,
            slug: Some("shared-deploy".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml,
        },
    )
    .await
    .expect("save global workflow");

    let created_global = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: None,
            workflow_id: wf_global.summary.workflow_id.clone(),
            workflow_slug: Some("shared-deploy".to_string()),
            auth_mode: Some(WORKFLOW_WEBHOOK_AUTH_BEARER.to_string()),
            ..Default::default()
        },
    )
    .await
    .expect("create global endpoint");
    let secret_global = created_global.signing_secret.expect("global secret");

    let mut headers_global_for_b = HashMap::new();
    headers_global_for_b.insert(
        "authorization".to_string(),
        format!("Bearer {}", secret_global),
    );
    let outcome_b_global = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "shared-deploy",
        Some(&proj_b.id),
        headers_global_for_b,
        br#"{"ref":"main"}"#,
    )
    .await;
    assert_eq!(outcome_b_global.http_status, 202);
    assert_eq!(
        outcome_b_global.endpoint_id.as_deref(),
        Some(created_global.endpoint.id.as_str())
    );

    let mut headers_a = HashMap::new();
    headers_a.insert("authorization".to_string(), format!("Bearer {}", secret_a));
    let outcome_a = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "shared-deploy",
        Some(&proj_a.id),
        headers_a,
        br#"{"ref":"main"}"#,
    )
    .await;
    assert_eq!(outcome_a.http_status, 202);
    assert_eq!(
        outcome_a.endpoint_id.as_deref(),
        Some(created_a.endpoint.id.as_str())
    );
}

#[tokio::test]
async fn workflows_webhooks_unauthenticated_401_caps_persisted_payload_preview() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let dir = TempDir::new("wf-wh-401-cap");
    let project = create_test_project(&db, "Cap Project", dir.path()).await;

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: cap-check-flow
name: Cap Check Flow
version: 1
mode: strict
stages:
  - id: s1
    name: Run
    steps:
      - id: s1_check
        kind: check
        title: Check
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd = cmd_echo_ok("OK").replace('"', "\\\""),
    );

    let wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("cap-check-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml,
        },
    )
    .await
    .expect("save workflow");

    let created = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: wf.summary.workflow_id.clone(),
            workflow_slug: Some("cap-check-flow".to_string()),
            auth_mode: Some(WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256.to_string()),
            ..Default::default()
        },
    )
    .await
    .expect("create endpoint");

    // 24 KiB unauthenticated payload should be rejected with 401 and truncated to <= 4 KiB in SQLite.
    let big_body = format!(r#"{{"blob":"{}"}}"#, "x".repeat(24 * 1024));
    let mut bad_headers = HashMap::new();
    bad_headers.insert(
        "x-helix-signature-256".to_string(),
        "sha256=0000000000000000000000000000000000000000000000000000000000000000".to_string(),
    );
    let outcome = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "cap-check-flow",
        Some(&project.id),
        bad_headers,
        big_body.as_bytes(),
    )
    .await;
    assert_eq!(outcome.http_status, 401);
    assert_eq!(outcome.status, WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH);

    let deliveries = list_workflow_webhook_deliveries(&db, Some(&created.endpoint.id), None, Some(10))
        .await
        .expect("list deliveries");
    assert_eq!(deliveries.len(), 1);
    assert!(
        deliveries[0].payload_json.len() <= MAX_UNAUTHENTICATED_PAYLOAD_BYTES,
        "expected unauthenticated 401 payload_json <= {} bytes, got {}",
        MAX_UNAUTHENTICATED_PAYLOAD_BYTES,
        deliveries[0].payload_json.len()
    );
    assert_eq!(deliveries[0].payload_json.len(), MAX_UNAUTHENTICATED_PAYLOAD_BYTES);
}

#[tokio::test]
async fn workflows_webhooks_gate_abort_emits_gate_resolved_and_run_failed() {
    set_outbound_retry_base_delay_ms(10);

    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let dir = TempDir::new("wf-wh-gate-abort");
    let project = create_test_project(&db, "Gate Abort Project", dir.path()).await;

    let receiver = MockWebhookReceiver::start(Vec::new(), 200).await;
    let created_out = create_workflow_outbound_webhook(
        &db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(project.id.clone()),
            name: "Abort Watcher".to_string(),
            url: receiver.url.clone(),
            events: vec![
                WORKFLOW_EVENT_GATE_RESOLVED.to_string(),
                WORKFLOW_EVENT_RUN_FAILED.to_string(),
            ],
            max_retries: Some(1),
            ..Default::default()
        },
    )
    .await
    .expect("create outbound webhook");
    let signing_secret = created_out.signing_secret.expect("signing secret");

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: outbound-abort-flow
name: Outbound Abort Flow
version: 1
mode: strict
stages:
  - id: s1
    name: Prep & Gate
    steps:
      - id: prep
        kind: check
        title: Prep Check
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 20
      - id: approval_gate
        kind: human_gate
        title: Manual Approval
        dependsOn: [prep]
        prompt: "Approve or abort?"
        actions:
          approve:
            label: Approve
          reject:
            label: Abort
"#,
        cmd = cmd_echo_ok("PREP_OK").replace('"', "\\\""),
    );

    let wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("outbound-abort-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml,
        },
    )
    .await
    .expect("save workflow");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Gate Abort Run".to_string(),
        None,
    )
    .await
    .expect("create session");

    let run = start_workflow_run(
        None,
        db.clone(),
        Arc::clone(&acp),
        StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: wf.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("start run");

    let paused_snap = wait_for_run_status(&db, &run.id, &["awaiting_gate"], 20).await;
    let gate_task = paused_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "approval_gate")
        .expect("gate task");

    let res = resolve_workflow_gate(
        None,
        db.clone(),
        Arc::clone(&acp),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "abort".to_string(),
            note: Some("Stopping deployment".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("abort gate");
    assert_eq!(res.decision, "abort");
    assert_eq!(res.run_status, "cancelled");

    let expected_events = [WORKFLOW_EVENT_GATE_RESOLVED, WORKFLOW_EVENT_RUN_FAILED];
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let reqs = receiver.snapshot();
        let seen: Vec<String> = reqs
            .iter()
            .filter_map(|r| r.headers.get("x-helix-event").cloned())
            .collect();
        if expected_events
            .iter()
            .all(|ev| seen.iter().any(|s| s == ev))
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for gate.resolved + run.failed on gate abort; seen={:?}",
            seen
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    let reqs = receiver.snapshot();
    let mut saw_gate_resolved = false;
    let mut saw_run_failed = false;
    for req in &reqs {
        let sig = req
            .headers
            .get("x-helix-signature-256")
            .expect("signature header");
        let expected_sig = format!(
            "sha256={}",
            compute_hmac_sha256_hex(&signing_secret, &req.raw_body)
        );
        assert!(constant_time_eq(sig.as_bytes(), expected_sig.as_bytes()));
        let body: Value = serde_json::from_slice(&req.raw_body).expect("json body");
        match body["event"].as_str() {
            Some(WORKFLOW_EVENT_GATE_RESOLVED) => {
                saw_gate_resolved = true;
                assert_eq!(body["data"]["decision"], "abort");
                assert_eq!(body["data"]["runStatus"], "cancelled");
            }
            Some(WORKFLOW_EVENT_RUN_FAILED) => {
                saw_run_failed = true;
                assert_eq!(body["data"]["reason"], "aborted_at_gate");
                assert_eq!(body["data"]["decision"], "abort");
                assert_eq!(body["data"]["runStatus"], "cancelled");
                assert_eq!(body["run"]["id"], run.id);
            }
            _ => {}
        }
    }
    assert!(saw_gate_resolved, "expected workflow.gate.resolved event");
    assert!(saw_run_failed, "expected workflow.run.failed event on gate abort");
}

// ---------------------------------------------------------------------------
// Portable binding policy: strict 422 / rejected_bindings / replay re-resolves,
// and fallback run notes + bindingReport/bindingWarnings in workflow.run.started
// ---------------------------------------------------------------------------

fn binding_webhook_agent_workflow_yaml(slug: &str, policy: Option<&str>) -> String {
    let policy_line = policy
        .map(|p| format!("bindingPolicy: {}\n", p))
        .unwrap_or_default();
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Binding Webhook Flow
version: 1
mode: strict
{policy_line}roles:
  reviewer:
    agentKind: missing-webhook-kind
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

fn binding_webhook_gate_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Binding Webhook Fallback Flow
version: 1
mode: strict
bindingPolicy: fallback
roles:
  reviewer:
    agentKind: missing-fallback-kind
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

#[tokio::test]
async fn inbound_webhook_strict_binding_failure_422_rejected_bindings_and_replay_reresolves() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-bindings-strict");
    let project = create_test_project(&db, "Webhook Strict Binding Project", ws.path()).await;

    // Save while the referenced kind exists (save-time DB validation), then remove the
    // connection so the strict webhook launch hits an unresolved role binding on this host.
    let temporary_reviewer = service::create_agent_connection_with_kind(
        &db,
        "Temporary Reviewer".to_string(),
        "stdio".to_string(),
        json!({"command": "mock-agent", "args": []}).to_string(),
        None,
        Some("missing-webhook-kind".to_string()),
    )
    .await
    .expect("seed temporary reviewer");

    let wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("binding-strict-webhook".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: binding_webhook_agent_workflow_yaml("binding-strict-webhook", None),
        },
    )
    .await
    .expect("save strict binding workflow");

    service::delete_agent_connection(&db, &acp, temporary_reviewer.id.clone())
        .await
        .expect("remove temporary reviewer before webhook launch");

    let created = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create endpoint");
    let secret = created.signing_secret.expect("secret");
    let endpoint_id = created.endpoint.id.clone();

    let signed_headers = |body: &[u8], delivery_id: &str| -> HashMap<String, String> {
        let mut headers = HashMap::new();
        headers.insert(
            "X-Helix-Signature-256".to_string(),
            format!("sha256={}", compute_hmac_sha256_hex(&secret, body)),
        );
        headers.insert("X-Delivery-Id".to_string(), delivery_id.to_string());
        headers
    };

    let body = serde_json::to_vec(&json!({})).unwrap();

    // 1. Strict binding failure -> 422 + rejected_bindings + structured BINDING_UNRESOLVED.
    let rejected = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "binding-strict-webhook",
        Some(&project.id),
        signed_headers(&body, "strict-bind-delivery-1"),
        &body,
    )
    .await;
    assert_eq!(rejected.http_status, 422);
    assert_eq!(rejected.status, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS);
    assert_eq!(rejected.code.as_deref(), Some("BINDING_UNRESOLVED"));
    let error_text = rejected.error.as_deref().expect("error text");
    assert!(
        error_text.contains("missing-webhook-kind"),
        "error={}",
        error_text
    );
    let details = rejected.details.as_ref().expect("binding details");
    assert!(
        details.iter().any(|d| {
            d.code == "UNKNOWN_AGENT_KIND"
                && d.path.as_deref() == Some("roles.reviewer.agentKind")
                && d.actor.is_some()
        }),
        "details={:?}",
        details
    );
    assert!(rejected.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);
    let rejected_delivery_id = rejected
        .delivery_record_id
        .clone()
        .expect("delivery record id");

    let deliveries = list_workflow_webhook_deliveries(&db, Some(&endpoint_id), None, Some(20))
        .await
        .expect("list deliveries");
    let rejected_row = deliveries
        .iter()
        .find(|d| d.id == rejected_delivery_id)
        .expect("rejected delivery row");
    assert_eq!(
        rejected_row.status,
        WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS
    );
    assert!(rejected_row.run_id.is_none());
    let row_error = rejected_row.error_message.as_deref().unwrap_or("");
    assert!(
        row_error.contains("BINDING_UNRESOLVED") && row_error.contains("missing-webhook-kind"),
        "row_error={}",
        row_error
    );

    // 2. Replay on the same host still fails while the kind is missing (re-resolves).
    let replay_still_rejected = replay_workflow_webhook_delivery(
        db.clone(),
        Arc::clone(&acp),
        None,
        &rejected_delivery_id,
    )
    .await
    .expect("replay rejected delivery");
    assert_eq!(replay_still_rejected.http_status, 422);
    assert_eq!(
        replay_still_rejected.status,
        WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS
    );
    assert_eq!(
        replay_still_rejected.code.as_deref(),
        Some("BINDING_UNRESOLVED")
    );
    assert!(replay_still_rejected.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);
    let replay_delivery_id = replay_still_rejected
        .delivery_record_id
        .clone()
        .expect("replayed delivery id");
    let replay_row = list_workflow_webhook_deliveries(&db, Some(&endpoint_id), None, Some(20))
        .await
        .expect("list deliveries after replay")
        .into_iter()
        .find(|d| d.id == replay_delivery_id)
        .expect("replayed rejected row");
    assert_eq!(replay_row.status, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS);
    assert_eq!(
        replay_row.replayed_from_id.as_deref(),
        Some(rejected_delivery_id.as_str())
    );

    // 3. Replay re-resolves against current host state: once a matching connection
    //    exists, replaying the original rejected delivery launches normally (202).
    let rescue = service::create_agent_connection_with_kind(
        &db,
        "Rescue Reviewer".to_string(),
        "stdio".to_string(),
        json!({"command": "mock-agent", "args": []}).to_string(),
        None,
        Some("missing-webhook-kind".to_string()),
    )
    .await
    .expect("seed matching kind agent");
    assert_ne!(rescue.id, temporary_reviewer.id);

    let replayed = replay_workflow_webhook_delivery(
        db.clone(),
        Arc::clone(&acp),
        None,
        &rejected_delivery_id,
    )
    .await
    .expect("replay after host fix");
    assert_eq!(replayed.http_status, 202);
    assert_eq!(replayed.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    let run_id = replayed.run_id.clone().expect("run id");
    assert_eq!(count_teamwork_runs(&db).await, 1);
    let run = get_teamwork_run(&db, &run_id).await.expect("run row");
    let cfg: Value = serde_json::from_str(&run.config_json).expect("run config json");
    assert_eq!(
        cfg["bindingReport"][0]["agent"]["resolvedId"],
        json!(rescue.id)
    );
    assert_eq!(
        cfg["bindingReport"][0]["agent"]["source"],
        json!("workflowRole:reviewer")
    );
}

#[tokio::test]
async fn inbound_webhook_rejections_roll_back_orphan_session_and_accepted_keep_sessions() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-orphan-session");
    let project = create_test_project(&db, "Webhook Orphan Session Project", ws.path()).await;
    let baseline_sessions = count_sessions(&db).await;

    let sign_headers = |secret: &str,
                        body: &[u8],
                        delivery_id: Option<&str>|
     -> HashMap<String, String> {
        let mut headers = HashMap::new();
        headers.insert(
            "X-Helix-Signature-256".to_string(),
            format!("sha256={}", compute_hmac_sha256_hex(secret, body)),
        );
        if let Some(did) = delivery_id {
            headers.insert("X-Delivery-Id".to_string(), did.to_string());
        }
        headers
    };

    // 1. Strict binding rejection (BINDING_UNRESOLVED / UNKNOWN_AGENT_KIND) must
    //    roll back the synthetic `[Webhook] …` session created before launch validation.
    let temporary_reviewer = service::create_agent_connection_with_kind(
        &db,
        "Temporary Orphan Reviewer".to_string(),
        "stdio".to_string(),
        json!({"command": "mock-agent", "args": []}).to_string(),
        None,
        Some("missing-webhook-kind".to_string()),
    )
    .await
    .expect("seed temporary reviewer");
    let strict_wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("orphan-strict-webhook".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: binding_webhook_agent_workflow_yaml("orphan-strict-webhook", None),
        },
    )
    .await
    .expect("save strict binding workflow");
    service::delete_agent_connection(&db, &acp, temporary_reviewer.id.clone())
        .await
        .expect("remove temporary reviewer before webhook launch");
    let strict_endpoint = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: strict_wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create strict endpoint");
    let strict_secret = strict_endpoint.signing_secret.expect("strict secret");
    let strict_endpoint_id = strict_endpoint.endpoint.id.clone();
    let empty_body = serde_json::to_vec(&json!({})).unwrap();

    let rejected = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "orphan-strict-webhook",
        Some(&project.id),
        sign_headers(&strict_secret, &empty_body, Some("orphan-strict-delivery-1")),
        &empty_body,
    )
    .await;
    assert_eq!(rejected.http_status, 422);
    assert_eq!(rejected.status, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS);
    assert_eq!(rejected.code.as_deref(), Some("BINDING_UNRESOLVED"));
    assert!(
        rejected.session_id.is_none(),
        "rejected bindings leaked session {:?}",
        rejected.session_id
    );
    assert!(rejected.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);
    assert_eq!(count_sessions(&db).await, baseline_sessions);
    assert_eq!(count_webhook_sessions(&db).await, 0);
    let rejected_delivery_id = rejected.delivery_record_id.clone().expect("delivery id");
    let rejected_row = list_workflow_webhook_deliveries(&db, Some(&strict_endpoint_id), None, Some(20))
        .await
        .expect("list strict deliveries")
        .into_iter()
        .find(|d| d.id == rejected_delivery_id)
        .expect("rejected delivery row");
    assert_eq!(rejected_row.status, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS);
    assert!(rejected_row.session_id.is_none());
    assert!(rejected_row.run_id.is_none());

    // Replaying the rejected delivery still fails and must not leak a session.
    let replay_rejected = replay_workflow_webhook_delivery(
        db.clone(),
        Arc::clone(&acp),
        None,
        &rejected_delivery_id,
    )
    .await
    .expect("replay rejected delivery");
    assert_eq!(replay_rejected.http_status, 422);
    assert_eq!(replay_rejected.status, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS);
    assert!(replay_rejected.session_id.is_none());
    assert!(replay_rejected.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);
    assert_eq!(count_sessions(&db).await, baseline_sessions);
    assert_eq!(count_webhook_sessions(&db).await, 0);
    let replay_rejected_delivery_id = replay_rejected
        .delivery_record_id
        .clone()
        .expect("replay delivery id");
    let replay_rejected_row = list_workflow_webhook_deliveries(&db, Some(&strict_endpoint_id), None, Some(20))
        .await
        .expect("list strict deliveries after replay")
        .into_iter()
        .find(|d| d.id == replay_rejected_delivery_id)
        .expect("replayed rejected row");
    assert_eq!(replay_rejected_row.status, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS);
    assert!(replay_rejected_row.session_id.is_none());
    assert!(replay_rejected_row.run_id.is_none());

    // 2. Generic post-session launch failure (cloud transport rejected by preflight)
    //    must also roll back the synthetic session and return 500 failed.
    let _cloud_agent = service::create_agent_connection_with_kind(
        &db,
        "Cloud Only Agent".to_string(),
        "hermes-gateway".to_string(),
        json!({"url": "http://127.0.0.1:1"}).to_string(),
        None,
        Some("cloud-only-kind".to_string()),
    )
    .await
    .expect("seed cloud agent");
    let cloud_wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("orphan-cloud-webhook".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: r#"apiVersion: helix.workflow/v1
id: orphan-cloud-webhook
name: Orphan Cloud Webhook Flow
version: 1
mode: strict
roles:
  worker:
    agentKind: cloud-only-kind
stages:
  - id: work
    name: Work
    steps:
      - id: run
        kind: agent
        title: Run
        role: worker
        prompt: "Do the work"
"#
            .to_string(),
        },
    )
    .await
    .expect("save cloud workflow");
    let cloud_endpoint = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: cloud_wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create cloud endpoint");
    let cloud_secret = cloud_endpoint.signing_secret.expect("cloud secret");
    let cloud_endpoint_id = cloud_endpoint.endpoint.id.clone();

    let failed = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "orphan-cloud-webhook",
        Some(&project.id),
        sign_headers(&cloud_secret, &empty_body, Some("orphan-cloud-delivery-1")),
        &empty_body,
    )
    .await;
    assert_eq!(failed.http_status, 500);
    assert_eq!(failed.status, WORKFLOW_DELIVERY_STATUS_FAILED);
    assert!(failed.session_id.is_none());
    assert!(failed.run_id.is_none());
    assert!(
        failed
            .error
            .as_deref()
            .is_some_and(|err| err.contains("Cloud ACP")),
        "error={:?}",
        failed.error
    );
    assert_eq!(count_teamwork_runs(&db).await, 0);
    assert_eq!(count_sessions(&db).await, baseline_sessions);
    assert_eq!(count_webhook_sessions(&db).await, 0);
    let failed_delivery_id = failed.delivery_record_id.clone().expect("failed delivery id");
    let failed_row = list_workflow_webhook_deliveries(&db, Some(&cloud_endpoint_id), None, Some(20))
        .await
        .expect("list cloud deliveries")
        .into_iter()
        .find(|d| d.id == failed_delivery_id)
        .expect("failed delivery row");
    assert_eq!(failed_row.status, WORKFLOW_DELIVERY_STATUS_FAILED);
    assert!(failed_row.session_id.is_none());
    assert!(failed_row.run_id.is_none());

    // 3. Rejected inputs (missing required mapped input) must not create/leak a session.
    let input_wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("orphan-inputs-webhook".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: build_webhook_check_workflow_yaml("orphan-inputs-webhook"),
        },
    )
    .await
    .expect("save inputs workflow");
    let input_endpoint = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: input_wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create inputs endpoint");
    let input_secret = input_endpoint.signing_secret.expect("inputs secret");
    let input_endpoint_id = input_endpoint.endpoint.id.clone();
    let missing_input_body = serde_json::to_vec(&json!({
        "action": "opened",
        "issue": { "number": 8, "state": "open" }
    }))
    .unwrap();
    let rejected_inputs = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "orphan-inputs-webhook",
        Some(&project.id),
        sign_headers(&input_secret, &missing_input_body, Some("orphan-inputs-delivery-1")),
        &missing_input_body,
    )
    .await;
    assert_eq!(rejected_inputs.http_status, 422);
    assert_eq!(rejected_inputs.status, WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS);
    assert!(rejected_inputs.session_id.is_none());
    assert!(rejected_inputs.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);
    assert_eq!(count_sessions(&db).await, baseline_sessions);
    assert_eq!(count_webhook_sessions(&db).await, 0);
    let rejected_inputs_delivery_id = rejected_inputs
        .delivery_record_id
        .clone()
        .expect("rejected inputs delivery id");
    let rejected_inputs_row = list_workflow_webhook_deliveries(&db, Some(&input_endpoint_id), None, Some(20))
        .await
        .expect("list inputs deliveries")
        .into_iter()
        .find(|d| d.id == rejected_inputs_delivery_id)
        .expect("rejected inputs row");
    assert_eq!(rejected_inputs_row.status, WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS);
    assert!(rejected_inputs_row.session_id.is_none());
    assert!(rejected_inputs_row.run_id.is_none());

    // 4. Accepted delivery creates exactly one synthetic session linked to its run;
    //    duplicate delivery dedupes against that same session/run.
    let ok_body = serde_json::to_vec(&json!({
        "action": "opened",
        "issue": { "number": 12, "title": "Session lifecycle", "state": "open", "draft": false },
        "commits": [{ "id": "cafe01" }]
    }))
    .unwrap();
    let accepted = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "orphan-inputs-webhook",
        Some(&project.id),
        sign_headers(&input_secret, &ok_body, Some("orphan-accepted-1")),
        &ok_body,
    )
    .await;
    assert_eq!(accepted.http_status, 202);
    assert_eq!(accepted.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    assert!(!accepted.duplicate);
    let run_id = accepted.run_id.clone().expect("accepted run id");
    let session_id = accepted.session_id.clone().expect("accepted session id");
    assert_eq!(count_sessions(&db).await, baseline_sessions + 1);
    assert_eq!(count_webhook_sessions(&db).await, 1);
    assert_eq!(count_teamwork_runs(&db).await, 1);
    let accepted_session = service::get_session(&db, session_id.clone())
        .await
        .expect("accepted webhook session row");
    assert!(
        accepted_session.title.starts_with("[Webhook] "),
        "title={}",
        accepted_session.title
    );
    let accepted_run = get_teamwork_run(&db, &run_id).await.expect("accepted run row");
    assert_eq!(accepted_run.session_id, session_id);
    let accepted_delivery_id = accepted.delivery_record_id.clone().expect("accepted delivery id");
    let accepted_row = list_workflow_webhook_deliveries(&db, Some(&input_endpoint_id), None, Some(20))
        .await
        .expect("list inputs deliveries after accept")
        .into_iter()
        .find(|d| d.id == accepted_delivery_id)
        .expect("accepted delivery row");
    assert_eq!(accepted_row.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    assert_eq!(accepted_row.session_id.as_deref(), Some(session_id.as_str()));
    assert_eq!(accepted_row.run_id.as_deref(), Some(run_id.as_str()));
    wait_for_run_status(&db, &run_id, &["completed"], 20).await;

    let duplicate = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "orphan-inputs-webhook",
        Some(&project.id),
        sign_headers(&input_secret, &ok_body, Some("orphan-accepted-1")),
        &ok_body,
    )
    .await;
    assert_eq!(duplicate.http_status, 200);
    assert_eq!(duplicate.status, WORKFLOW_DELIVERY_STATUS_DUPLICATE);
    assert!(duplicate.duplicate);
    assert_eq!(duplicate.run_id.as_deref(), Some(run_id.as_str()));
    assert_eq!(duplicate.session_id.as_deref(), Some(session_id.as_str()));
    assert_eq!(count_sessions(&db).await, baseline_sessions + 1);
    assert_eq!(count_webhook_sessions(&db).await, 1);
    assert_eq!(count_teamwork_runs(&db).await, 1);

    // 5. Replaying an accepted delivery launches a new run + new session while
    //    retaining the original session/run pair.
    let replayed = replay_workflow_webhook_delivery(
        db.clone(),
        Arc::clone(&acp),
        None,
        &accepted_delivery_id,
    )
    .await
    .expect("replay accepted delivery");
    assert_eq!(replayed.http_status, 202);
    assert_eq!(replayed.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    assert_eq!(replayed.signature_status, SIGNATURE_STATUS_REPLAYED);
    let replayed_run_id = replayed.run_id.clone().expect("replayed run id");
    let replayed_session_id = replayed.session_id.clone().expect("replayed session id");
    assert_ne!(replayed_run_id, run_id);
    assert_ne!(replayed_session_id, session_id);
    assert_eq!(count_sessions(&db).await, baseline_sessions + 2);
    assert_eq!(count_webhook_sessions(&db).await, 2);
    assert_eq!(count_teamwork_runs(&db).await, 2);
    service::get_session(&db, session_id.clone())
        .await
        .expect("original session retained");
    let replayed_session = service::get_session(&db, replayed_session_id.clone())
        .await
        .expect("replayed webhook session row");
    assert!(
        replayed_session.title.starts_with("[Webhook] "),
        "title={}",
        replayed_session.title
    );
    let replayed_run = get_teamwork_run(&db, &replayed_run_id)
        .await
        .expect("replayed run row");
    assert_eq!(replayed_run.session_id, replayed_session_id);
    wait_for_run_status(&db, &replayed_run_id, &["completed"], 20).await;
}

#[tokio::test]
async fn inbound_webhook_strict_target_node_failure_is_422_rejected_bindings() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-target-node");
    let default_agent = service::create_agent_connection_with_kind(
        &db,
        "Target Mock Agent".to_string(),
        "stdio".to_string(),
        json!({"command": "mock-agent", "args": []}).to_string(),
        None,
        Some("mock-kind".to_string()),
    )
    .await
    .expect("seed default agent");
    let project = service::create_project(
        &db,
        "Webhook Target Project".to_string(),
        String::new(),
        String::new(),
        ws.path.to_string_lossy().to_string(),
        Some(default_agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let node = service::create_worker_node(
        &db,
        &acp,
        helix_core::worker_nodes::UpsertWorkerNodeInput {
            name: "Ghost Target".to_string(),
            kind: "remote_helix".to_string(),
            url: "http://127.0.0.1:49999".to_string(),
            auth_token: Some("tok".to_string()),
            enabled: true,
            ..Default::default()
        },
    )
    .await
    .expect("create temporary worker node");

    let yaml = r#"apiVersion: helix.workflow/v1
id: target-strict-webhook
name: Target Strict Webhook
version: 1
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: remote_step
        kind: agent
        title: Remote Step
        targetNodeName: Ghost Target
        prompt: "Do the work"
"#;
    let wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("target-strict-webhook".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml.to_string(),
        },
    )
    .await
    .expect("save target workflow while node exists");
    service::delete_worker_node(&db, node.id.clone())
        .await
        .expect("remove node before webhook launch");

    let created = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create endpoint");
    let secret = created.signing_secret.expect("secret");
    let body = serde_json::to_vec(&json!({})).unwrap();
    let mut headers = HashMap::new();
    headers.insert(
        "X-Helix-Signature-256".to_string(),
        format!("sha256={}", compute_hmac_sha256_hex(&secret, &body)),
    );
    headers.insert("X-Delivery-Id".to_string(), "target-strict-1".to_string());
    let rejected = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "target-strict-webhook",
        Some(&project.id),
        headers,
        &body,
    )
    .await;
    assert_eq!(rejected.http_status, 422);
    assert_eq!(rejected.status, WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS);
    assert_eq!(rejected.code.as_deref(), Some("TARGET_NODE_NOT_FOUND"));
    assert!(
        rejected
            .error
            .as_deref()
            .is_some_and(|msg| msg.contains("Ghost Target")),
        "error={:?}",
        rejected.error
    );
    let details = rejected.details.as_ref().expect("target details");
    assert!(
        details
            .iter()
            .any(|d| d.code == "TARGET_NODE_NOT_FOUND" && d.path.as_deref() == Some("stages[0].steps[0].targetNodeName")),
        "details={:?}",
        details
    );
    assert!(rejected.run_id.is_none());
    assert_eq!(count_teamwork_runs(&db).await, 0);
}

#[tokio::test]
async fn inbound_webhook_fallback_run_persists_binding_audit_and_started_event_payload() {
    set_outbound_retry_base_delay_ms(10);
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-bindings-fallback");

    let default_agent = service::create_agent_connection_with_kind(
        &db,
        "Fallback Mock Agent".to_string(),
        "stdio".to_string(),
        json!({"command": "mock-agent", "args": []}).to_string(),
        None,
        Some("mock-kind".to_string()),
    )
    .await
    .expect("seed default agent");
    let project = service::create_project(
        &db,
        "Webhook Fallback Binding Project".to_string(),
        String::new(),
        String::new(),
        ws.path.to_string_lossy().to_string(),
        Some(default_agent.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let receiver = MockWebhookReceiver::start(Vec::new(), 200).await;
    create_workflow_outbound_webhook(
        &db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(project.id.clone()),
            name: "Started Binding Receiver".to_string(),
            url: receiver.url.clone(),
            events: vec![WORKFLOW_EVENT_RUN_STARTED.to_string()],
            max_retries: Some(1),
            ..Default::default()
        },
    )
    .await
    .expect("create outbound webhook");

    let wf = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("binding-fallback-webhook".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: binding_webhook_gate_workflow_yaml("binding-fallback-webhook"),
        },
    )
    .await
    .expect("save fallback workflow");

    let created = create_workflow_webhook_endpoint(
        &db,
        &acp.secret_store,
        CreateWorkflowWebhookEndpointInput {
            project_id: Some(project.id.clone()),
            workflow_id: wf.summary.workflow_id.clone(),
            ..Default::default()
        },
    )
    .await
    .expect("create endpoint");
    let secret = created.signing_secret.expect("secret");

    let body = serde_json::to_vec(&json!({})).unwrap();
    let mut headers = HashMap::new();
    headers.insert(
        "X-Helix-Signature-256".to_string(),
        format!("sha256={}", compute_hmac_sha256_hex(&secret, &body)),
    );
    headers.insert("X-Delivery-Id".to_string(), "fallback-bind-1".to_string());

    let accepted = process_inbound_workflow_webhook(
        db.clone(),
        Arc::clone(&acp),
        None,
        "binding-fallback-webhook",
        Some(&project.id),
        headers,
        &body,
    )
    .await;
    assert_eq!(accepted.http_status, 202);
    assert_eq!(accepted.status, WORKFLOW_DELIVERY_STATUS_ACCEPTED);
    assert!(accepted.code.is_none());
    assert!(accepted.details.is_none());
    assert!(
        accepted.binding_report.iter().any(|entry| !entry.actor.is_empty()),
        "202 outcome must carry bindingReport"
    );
    assert!(
        accepted
            .binding_warnings
            .iter()
            .any(|warning| warning.code == "UNKNOWN_AGENT_KIND"),
        "202 outcome must carry bindingWarnings"
    );
    let run_id = accepted.run_id.clone().expect("run id");

    // Binding audit persisted in teamwork_runs.config_json (report + warnings).
    let run = get_teamwork_run(&db, &run_id).await.expect("run row");
    let cfg: Value = serde_json::from_str(&run.config_json).expect("run config json");
    assert!(
        cfg["bindingReport"].as_array().is_some_and(|r| !r.is_empty()),
        "config={}",
        cfg
    );
    let config_warnings = cfg["bindingWarnings"]
        .as_array()
        .expect("bindingWarnings array");
    assert!(
        config_warnings
            .iter()
            .any(|w| w["code"] == json!("UNKNOWN_AGENT_KIND")),
        "config={}",
        cfg
    );

    // Run notes: binding summary + per-fallback warning note.
    let notes = list_teamwork_notes(&db, &run_id).await.expect("notes");
    assert!(
        notes
            .iter()
            .any(|n| n.content.contains("Bindings resolved for")),
        "notes={:?}",
        notes.iter().map(|n| n.content.clone()).collect::<Vec<_>>()
    );
    assert!(
        notes.iter().any(|n| {
            n.content.contains("Binding [UNKNOWN_AGENT_KIND]")
                && n.content.contains("roles.reviewer")
        }),
        "notes={:?}",
        notes.iter().map(|n| n.content.clone()).collect::<Vec<_>>()
    );

    // workflow.run.started outbound payload carries bindingReport/bindingWarnings.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if !receiver.snapshot().is_empty() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for workflow.run.started outbound payload"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let requests = receiver.snapshot();
    let req = requests
        .iter()
        .find(|r| r.headers.get("x-helix-event").map(String::as_str) == Some(WORKFLOW_EVENT_RUN_STARTED))
        .expect("started request");
    let payload: Value = serde_json::from_slice(&req.raw_body).expect("payload json");
    assert_eq!(payload["event"], json!(WORKFLOW_EVENT_RUN_STARTED));
    assert!(
        payload["data"]["bindingReport"]
            .as_array()
            .is_some_and(|r| !r.is_empty()),
        "payload={}",
        payload
    );
    assert!(
        payload["data"]["bindingWarnings"]
            .as_array()
            .is_some_and(|w| w.iter().any(|item| item["code"] == json!("UNKNOWN_AGENT_KIND"))),
        "payload={}",
        payload
    );
}

#[test]
fn outbound_webhook_url_validation_denies_ssrf_ranges_but_allows_local_targets() {
    for raw in [
        "http://0.0.0.0/hook",
        "http://0.1.2.3/hook",
        "http://169.254.169.254/latest/meta-data/",
        "http://169.254.1.1/hook",
        "http://224.0.0.1/hook",
        "http://239.255.255.250/hook",
        "http://240.0.0.1/hook",
        "http://255.255.255.255/hook",
        "http://2852039166/hook",
        "http://0xA9FEA9FE/hook",
        "http://[::]/hook",
        "http://[fe80::1]/hook",
        "http://[febf::1]/hook",
        "http://[ff02::1]/hook",
        "http://[::ffff:169.254.169.254]/hook",
        "http://[fd00:ec2::254]/hook",
    ] {
        let err = validate_outbound_webhook_url(raw)
            .expect_err(&format!("expected denied outbound webhook URL: {}", raw));
        assert!(
            err.contains("denied"),
            "url={} error should explain denied range: {}",
            raw,
            err
        );
    }

    for raw in [
        "http://127.0.0.1:8080/hook",
        "http://localhost:4177/hook",
        "http://10.0.0.5/hook",
        "http://172.16.5.4/hook",
        "http://192.168.1.20/hook",
        "http://[::1]:8080/hook",
        "http://[fc00::1]/hook",
        "http://[fd12:3456::1]/hook",
        "http://[::ffff:192.168.1.5]/hook",
        "https://hooks.example.com/path",
    ] {
        let normalized = validate_outbound_webhook_url(raw)
            .unwrap_or_else(|e| panic!("expected allowed outbound webhook URL {}: {}", raw, e));
        assert_eq!(normalized, raw);
    }
}

#[test]
fn outbound_webhook_resolved_ip_classification_rejects_denied_ranges() {
    for raw in [
        "0.0.0.0",
        "0.255.255.255",
        "169.254.0.1",
        "169.254.169.254",
        "224.0.0.1",
        "239.255.255.255",
        "240.0.0.1",
        "255.255.255.255",
        "::",
        "fe80::1",
        "ff02::1",
        "::ffff:169.254.169.254",
        "fd00:ec2::254",
    ] {
        let ip: IpAddr = raw.parse().expect("parse denied ip");
        assert!(
            is_denied_outbound_webhook_ip(ip),
            "expected {} to be denied",
            raw
        );
    }
    for raw in [
        "127.0.0.1",
        "10.1.2.3",
        "172.16.2.3",
        "192.168.1.10",
        "8.8.8.8",
        "::1",
        "fc00::1",
        "fd00::1",
        "2606:4700::1111",
        "::ffff:127.0.0.1",
        "::ffff:192.168.1.10",
    ] {
        let ip: IpAddr = raw.parse().expect("parse allowed ip");
        assert!(
            !is_denied_outbound_webhook_ip(ip),
            "expected {} to be allowed",
            raw
        );
    }

    let err = validate_outbound_webhook_resolved_ips(
        "metadata.example.test",
        &[
            "10.0.0.1".parse().expect("parse private ip"),
            "169.254.169.254".parse().expect("parse metadata ip"),
        ],
    )
    .expect_err("resolved link-local address must be denied");
    assert!(err.contains("metadata.example.test"), "err={}", err);
    assert!(err.contains("169.254.169.254"), "err={}", err);

    validate_outbound_webhook_resolved_ips(
        "local.example.test",
        &[
            "127.0.0.1".parse().expect("parse loopback"),
            "::1".parse().expect("parse loopback v6"),
        ],
    )
    .expect("loopback resolved addresses must stay allowed");
}

#[tokio::test]
async fn outbound_webhook_delivery_rejects_denied_target_at_validation_and_delivery() {
    set_outbound_retry_base_delay_ms(1);
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let ws = TempDir::new("helix-wf-whk-ssrf");
    let project = create_test_project(&db, "SSRF Webhook Project", ws.path()).await;

    let denied_url = "http://169.254.169.254/latest/meta-data/";
    let create_err = create_workflow_outbound_webhook(
        &db,
        &acp.secret_store,
        CreateWorkflowOutboundWebhookInput {
            project_id: Some(project.id.clone()),
            name: "Metadata Target".to_string(),
            url: denied_url.to_string(),
            events: vec![WORKFLOW_EVENT_RUN_COMPLETED.to_string()],
            max_retries: Some(3),
            ..Default::default()
        },
    )
    .await
    .expect_err("denied metadata URL must be rejected on creation");
    assert!(create_err.contains("denied"), "err={}", create_err);

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: ssrf-delivery-flow
name: SSRF Delivery Flow
version: 1
mode: strict
stages:
  - id: s1
    name: Run
    steps:
      - id: echo_step
        kind: check
        title: Echo
        command: "{cmd}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd = cmd_echo_ok("SSRF_OK").replace('"', "\\\"")
    );
    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some("ssrf-delivery-flow".to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml,
        },
    )
    .await
    .expect("save workflow");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "SSRF Delivery Session".to_string(),
        None,
    )
    .await
    .expect("create session");
    let run = start_workflow_run(
        None,
        db.clone(),
        Arc::clone(&acp),
        StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("start workflow run");
    wait_for_run_status(&db, &run.id, &["completed"], 20).await;

    // Bypass create-time validation to simulate a legacy/corrupted stored endpoint row.
    let webhook_id = "wh-ssrf-denied";
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO workflow_outbound_webhooks (
            id, project_id, name, url, secret_ref, events_json, enabled, max_retries, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, 1, 3, ?, ?)",
    )
    .bind(webhook_id)
    .bind(&project.id)
    .bind("Corrupt Metadata Receiver")
    .bind(denied_url)
    .bind(json!([WORKFLOW_EVENT_RUN_COMPLETED]).to_string())
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .expect("insert corrupt outbound webhook row");

    let started = Instant::now();
    let deliveries = emit_workflow_outbound_event_with_retry_delay(
        &db,
        &acp.secret_store,
        WORKFLOW_EVENT_RUN_COMPLETED,
        &run,
        None,
        json!({ "status": "completed" }),
        Duration::from_millis(50),
    )
    .await
    .expect("emit outbound event");
    assert_eq!(deliveries.len(), 1);
    let delivery = &deliveries[0];
    assert_eq!(delivery.status, OUTBOUND_DELIVERY_STATUS_FAILED);
    assert_eq!(delivery.attempt_count, 1, "denied target must not be retried");
    assert!(delivery.last_http_status.is_none());
    let last_error = delivery.last_error.as_deref().unwrap_or("");
    assert!(
        last_error.contains("denied") && last_error.contains("169.254.169.254"),
        "expected clear denied-IP delivery error, got: {}",
        last_error
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "denied delivery must fail fast without retry backoff"
    );
}
