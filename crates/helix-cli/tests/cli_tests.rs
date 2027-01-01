use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use helix_cli::runner::{compose_prompt, execute_command};
use helix_cli::schema::{extract_json_value, validate_against_schema};
use helix_cli::{
    parse_args, CliCommand, OutputFormat, EXIT_AGENT_NOT_FOUND, EXIT_OK, EXIT_RUNTIME_ERROR,
    EXIT_SCHEMA_VALIDATION_FAILED, EXIT_USAGE_ERROR,
};
use helix_core::auth::seed_preauthorized_device_with_scopes;
use helix_core::db::init_db_at;
use helix_core::service::{self, AcpSessionManager, HeadlessPermissionPolicy};
use helix_server::{build_router, ServerState};
use serde_json::{json, Value};

fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
}

fn unique_temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{}_{}", prefix, uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn minimal_workflow_yaml(slug: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Test Workflow
description: Minimal test workflow
version: 1
category: shipping
mode: strict
stages:
  - id: work
    name: Work
    steps:
      - id: run_check
        kind: check
        title: Deterministic Check
        command: "echo ok"
        expect: exit_0
        timeoutSeconds: 60
"#
    )
}

/// Write a tiny cross-platform Node.js mock ACP agent script for headless CLI end-to-end tests.
fn write_mock_acp_script(dir: &std::path::Path, reply_text: &str) -> PathBuf {
    let script_path = dir.join("mock_acp_agent.js");
    let escaped = serde_json::to_string(reply_text).unwrap();
    let script = format!(
        r#"
const readline = require('readline');
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const REPLY = {escaped};

function send(obj) {{
  process.stdout.write(JSON.stringify(obj) + '\n');
}}

rl.on('line', (line) => {{
  if (!line.trim()) return;
  let msg;
  try {{ msg = JSON.parse(line); }} catch {{ return; }}
  if (msg.method === 'initialize') {{
    send({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{
        protocolVersion: 1,
        agentCapabilities: {{ loadSession: false }}
      }}
    }});
  }} else if (msg.method === 'session/new') {{
    send({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{ sessionId: 'mock-acp-sess-1', configOptions: [] }}
    }});
  }} else if (msg.method === 'session/prompt') {{
    send({{
      jsonrpc: '2.0',
      method: 'session/update',
      params: {{
        sessionId: 'mock-acp-sess-1',
        update: {{
          sessionUpdate: 'agent_message_chunk',
          content: {{ type: 'text', text: REPLY }}
        }}
      }}
    }});
    send({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{ stopReason: 'end_turn' }}
    }});
  }}
}});
"#
    );
    std::fs::write(&script_path, script).unwrap();
    script_path
}

#[test]
fn parses_cli_flags_subcommands_and_errors() {
    let cmd = parse_args(&args(&[
        "-a",
        "codex",
        "-p",
        "Review this diff",
        "--format",
        "ndjson",
        "--permission-policy",
        "read-only",
        "--config",
        "model=gpt-5",
        "--timeout",
        "45",
    ]))
    .unwrap();

    match cmd {
        CliCommand::Run(opts) => {
            assert_eq!(opts.agent.as_deref(), Some("codex"));
            assert_eq!(opts.prompt.as_deref(), Some("Review this diff"));
            assert_eq!(opts.format, OutputFormat::Ndjson);
            assert_eq!(opts.permission_policy, HeadlessPermissionPolicy::ReadOnly);
            assert_eq!(opts.config_overrides.get("model").map(String::as_str), Some("gpt-5"));
            assert_eq!(opts.timeout_secs, 45);
        }
        other => panic!("unexpected command: {other:?}"),
    }

    let agents_cmd = parse_args(&args(&["agents", "--format", "json"])).unwrap();
    assert!(matches!(agents_cmd, CliCommand::Agents(_)));

    let quota_cmd = parse_args(&args(&["quota", "--provider", "claude", "--refresh"])).unwrap();
    assert!(matches!(quota_cmd, CliCommand::Quota(_)));

    let err = parse_args(&args(&["--unknown-flag"])).unwrap_err();
    assert_eq!(err.exit_code, EXIT_USAGE_ERROR);

    let err2 = parse_args(&args(&["--timeout", "0"])).unwrap_err();
    assert_eq!(err2.exit_code, EXIT_USAGE_ERROR);
}

#[test]
fn composes_prompt_with_stdin_and_schema() {
    let schema = json!({
        "type": "object",
        "required": ["ok"]
    });
    let combined = compose_prompt(
        Some("Review this diff"),
        Some("+fn hello() {}"),
        Some(&schema),
    )
    .unwrap();
    assert!(combined.contains("Review this diff"));
    assert!(combined.contains("<stdin>\n+fn hello() {}\n</stdin>"));
    assert!(combined.contains("Return ONLY valid JSON"));

    let err = compose_prompt(None, None, None).unwrap_err();
    assert_eq!(err.exit_code, EXIT_USAGE_ERROR);
}

#[test]
fn extracts_and_validates_json_schema() {
    let fenced = "Here is the result:\n```json\n{\"status\":\"pass\",\"score\":95,\"tags\":[\"ci\"]}\n```";
    let val = extract_json_value(fenced).unwrap();
    let schema = json!({
        "type": "object",
        "required": ["status", "score"],
        "additionalProperties": false,
        "properties": {
            "status": { "type": "string", "enum": ["pass", "fail"] },
            "score": { "type": "integer", "minimum": 0, "maximum": 100 },
            "tags": { "type": "array", "items": { "type": "string" } }
        }
    });
    assert!(validate_against_schema(&val, &schema).is_ok());

    let bad = json!({ "status": "unknown", "score": 150, "extra": true });
    let errs = validate_against_schema(&bad, &schema).unwrap_err();
    assert!(errs.len() >= 3);
}

#[tokio::test]
async fn direct_local_run_streams_ndjson_and_validates_output_schema() {
    let tmp = unique_temp_dir("helix_cli_direct");
    let db_path = tmp.join("helix.db");
    let db = init_db_at(&db_path).await.unwrap();

    let valid_script = write_mock_acp_script(&tmp, r#"{"verdict":"approved","issues":0}"#);
    service::create_agent_connection(
        &db,
        "Mock Codex".to_string(),
        "stdio".to_string(),
        json!({
            "command": "node",
            "args": [valid_script.to_string_lossy()]
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    let schema_file = tmp.join("review.schema.json");
    std::fs::write(
        &schema_file,
        json!({
            "type": "object",
            "required": ["verdict", "issues"],
            "properties": {
                "verdict": { "type": "string", "enum": ["approved", "changes_requested"] },
                "issues": { "type": "integer", "minimum": 0 }
            }
        })
        .to_string(),
    )
    .unwrap();

    // 1. NDJSON + stdin + valid --output-schema => EXIT_OK
    let out_buf: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "--db",
        db_path.to_str().unwrap(),
        "-a",
        "Mock Codex",
        "-p",
        "Review diff",
        "--format",
        "ndjson",
        "--output-schema",
        schema_file.to_str().unwrap(),
    ]))
    .unwrap();

    let code = execute_command(cmd, Some("diff --git a/foo b/foo".to_string()), out_buf.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_OK);

    let output = String::from_utf8(out_buf.lock().unwrap().clone()).unwrap();
    let lines: Vec<Value> = output
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(lines.iter().any(|v| v["type"] == "start"));
    assert!(lines.iter().any(|v| v["type"] == "delta"));
    let done = lines.iter().find(|v| v["type"] == "done").unwrap();
    assert_eq!(done["ok"], true);
    assert_eq!(done["structuredOutput"]["verdict"], "approved");

    // 2. Schema mismatch => EXIT_SCHEMA_VALIDATION_FAILED (3)
    let bad_schema = json!({
        "type": "object",
        "required": ["verdict", "nonexistent_required_field"]
    })
    .to_string();
    let cmd_fail = parse_args(&args(&[
        "--db",
        db_path.to_str().unwrap(),
        "-a",
        "Mock Codex",
        "-p",
        "Review diff",
        "--format",
        "json",
        "--output-schema",
        &bad_schema,
    ]))
    .unwrap();
    let err = execute_command(cmd_fail, None, Arc::new(Mutex::new(Vec::new())))
        .await
        .unwrap_err();
    assert_eq!(err.exit_code, EXIT_SCHEMA_VALIDATION_FAILED);

    // 3. Unknown agent => EXIT_AGENT_NOT_FOUND (5)
    let cmd_missing = parse_args(&args(&[
        "--db",
        db_path.to_str().unwrap(),
        "-a",
        "nonexistent-agent",
        "-p",
        "Hello",
    ]))
    .unwrap();
    let err_missing = execute_command(cmd_missing, None, Arc::new(Mutex::new(Vec::new())))
        .await
        .unwrap_err();
    assert_eq!(err_missing.exit_code, EXIT_AGENT_NOT_FOUND);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn help_and_parse_workflow_validate_flags_and_errors() {
    let help = helix_cli::help_text();
    assert!(help.contains("workflow validate"));
    assert!(help.contains("--strict"));

    let help_cmd = parse_args(&args(&["workflow", "validate", "--help"])).unwrap();
    assert_eq!(help_cmd, CliCommand::Help);

    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        "a.yaml",
        "dir",
        "--format",
        "json",
        "--strict",
        "--db",
        "helix.db",
        "--project",
        "proj-1",
    ]))
    .unwrap();
    match cmd {
        CliCommand::WorkflowValidate(opts) => {
            assert_eq!(
                opts.paths,
                vec![PathBuf::from("a.yaml"), PathBuf::from("dir")]
            );
            assert_eq!(opts.format, OutputFormat::Json);
            assert!(opts.strict);
            assert_eq!(opts.db_path, Some(PathBuf::from("helix.db")));
            assert_eq!(opts.project_id.as_deref(), Some("proj-1"));
        }
        other => panic!("unexpected command: {other:?}"),
    }

    let defaults = parse_args(&args(&["workflow", "validate", "a.yaml"])).unwrap();
    match defaults {
        CliCommand::WorkflowValidate(opts) => {
            assert_eq!(opts.paths, vec![PathBuf::from("a.yaml")]);
            assert_eq!(opts.format, OutputFormat::Text);
            assert!(!opts.strict);
            assert!(opts.db_path.is_none());
            assert!(opts.project_id.is_none());
        }
        other => panic!("unexpected command: {other:?}"),
    }

    let ndjson = parse_args(&args(&[
        "workflow",
        "validate",
        "a.yaml",
        "--format",
        "ndjson",
    ]))
    .unwrap();
    match ndjson {
        CliCommand::WorkflowValidate(opts) => assert_eq!(opts.format, OutputFormat::Ndjson),
        other => panic!("unexpected command: {other:?}"),
    }

    let no_paths = parse_args(&args(&["workflow", "validate"])).unwrap_err();
    assert_eq!(no_paths.exit_code, EXIT_USAGE_ERROR);
    let project_without_db =
        parse_args(&args(&["workflow", "validate", "a.yaml", "--project", "p"])).unwrap_err();
    assert_eq!(project_without_db.exit_code, EXIT_USAGE_ERROR);
    let bad_format =
        parse_args(&args(&["workflow", "validate", "a.yaml", "--format", "xml"])).unwrap_err();
    assert_eq!(bad_format.exit_code, EXIT_USAGE_ERROR);
    let unknown_flag =
        parse_args(&args(&["workflow", "validate", "a.yaml", "--bogus"])).unwrap_err();
    assert_eq!(unknown_flag.exit_code, EXIT_USAGE_ERROR);
    let unknown_subcommand = parse_args(&args(&["workflow", "check", "a.yaml"])).unwrap_err();
    assert_eq!(unknown_subcommand.exit_code, EXIT_USAGE_ERROR);
    let missing_db_value =
        parse_args(&args(&["workflow", "validate", "a.yaml", "--db"])).unwrap_err();
    assert_eq!(missing_db_value.exit_code, EXIT_USAGE_ERROR);
}

#[tokio::test]
async fn workflow_validate_valid_and_invalid_files() {
    let tmp = unique_temp_dir("helix_cli_wf_basic");
    let valid_path = tmp.join("valid.yaml");
    std::fs::write(&valid_path, minimal_workflow_yaml("cli-valid")).unwrap();
    let invalid_path = tmp.join("invalid.yaml");
    std::fs::write(
        &invalid_path,
        r#"apiVersion: helix.workflow/v2
id: bad-workflow
name: Bad Workflow
version: 1
stages:
  - id: work
    name: Work
    steps:
      - id: check
        kind: check
        title: Bad Check
        command: ""
        expect: exit_0
"#,
    )
    .unwrap();

    let valid_text_out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        valid_path.to_str().unwrap(),
    ]))
    .unwrap();
    let code = execute_command(cmd, None, valid_text_out.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_OK);
    let valid_text = String::from_utf8(valid_text_out.lock().unwrap().clone()).unwrap();
    assert!(valid_text.contains("valid.yaml: OK (yaml)"), "text={valid_text}");
    assert!(
        valid_text.contains("Summary: 1 files, 1 valid, 0 invalid"),
        "text={valid_text}"
    );

    let valid_json_out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        valid_path.to_str().unwrap(),
        "--format",
        "json",
    ]))
    .unwrap();
    let code = execute_command(cmd, None, valid_json_out.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_OK);
    let valid_json: Value = serde_json::from_slice(&valid_json_out.lock().unwrap()).unwrap();
    assert_eq!(valid_json["valid"], true);
    assert_eq!(valid_json["strict"], false);
    assert_eq!(valid_json["files"][0]["format"], "yaml");
    assert_eq!(valid_json["files"][0]["valid"], true);
    assert_eq!(
        valid_json["files"][0]["file"],
        valid_path.to_string_lossy().as_ref()
    );
    assert_eq!(valid_json["files"][0]["diagnostics"], json!([]));
    assert_eq!(valid_json["diagnostics"], json!([]));

    let invalid_json_out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        invalid_path.to_str().unwrap(),
        "--format",
        "json",
    ]))
    .unwrap();
    let code = execute_command(cmd, None, invalid_json_out.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_SCHEMA_VALIDATION_FAILED);
    let invalid_json: Value = serde_json::from_slice(&invalid_json_out.lock().unwrap()).unwrap();
    assert_eq!(invalid_json["valid"], false);
    assert_eq!(invalid_json["files"][0]["valid"], false);
    let file_errors = invalid_json["files"][0]["diagnostics"].as_array().unwrap();
    assert!(file_errors.iter().any(|d| d["code"] == "INVALID_API_VERSION"));
    assert!(file_errors.iter().any(|d| d["code"] == "MISSING_CHECK_COMMAND"));
    let api_diag = file_errors
        .iter()
        .find(|d| d["code"] == "INVALID_API_VERSION")
        .unwrap();
    assert_eq!(api_diag["severity"], "error");
    assert_eq!(api_diag["path"], "apiVersion");
    assert_eq!(api_diag["line"], 1);
    assert!(api_diag["message"].as_str().unwrap().contains("apiVersion"));
    let flat_diags = invalid_json["diagnostics"].as_array().unwrap();
    assert!(!flat_diags.is_empty());
    assert!(flat_diags.iter().all(|d| d["file"] == invalid_path.to_string_lossy().as_ref()));
    assert!(flat_diags.iter().any(|d| d["code"] == "INVALID_API_VERSION"));

    let invalid_text_out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        invalid_path.to_str().unwrap(),
    ]))
    .unwrap();
    let code = execute_command(cmd, None, invalid_text_out.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_SCHEMA_VALIDATION_FAILED);
    let invalid_text = String::from_utf8(invalid_text_out.lock().unwrap().clone()).unwrap();
    assert!(
        invalid_text.contains("invalid.yaml: INVALID (yaml)"),
        "text={invalid_text}"
    );
    assert!(
        invalid_text.contains("error [INVALID_API_VERSION] line 1 at apiVersion:"),
        "text={invalid_text}"
    );
    assert!(
        invalid_text.contains("Summary: 1 files, 0 valid, 1 invalid"),
        "text={invalid_text}"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn workflow_validate_directory_scan_is_recursive_and_sorted() {
    let tmp = unique_temp_dir("helix_cli_wf_dir");
    let root = tmp.join("workflows");
    let nested = root.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    let a_path = root.join("a.yml");
    let b_path = root.join("b.yaml");
    let c_path = nested.join("c.md");
    std::fs::write(&a_path, minimal_workflow_yaml("dir-a")).unwrap();
    std::fs::write(&b_path, minimal_workflow_yaml("dir-b")).unwrap();
    std::fs::write(
        &c_path,
        "---\napiVersion: helix.workflow/v1\nid: dir-c\nname: Dir C\n---\n\n## Step: run (check)\ncommand: echo ok\nexpect: exit_0\n",
    )
    .unwrap();
    std::fs::write(root.join("notes.txt"), "not a workflow").unwrap();
    std::fs::write(nested.join("data.json"), "{}").unwrap();

    let out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        root.to_str().unwrap(),
        "--format",
        "json",
    ]))
    .unwrap();
    let code = execute_command(cmd, None, out.clone()).await.unwrap();
    assert_eq!(code, EXIT_OK);
    let payload: Value = serde_json::from_slice(&out.lock().unwrap()).unwrap();
    assert_eq!(payload["valid"], true);
    let files = payload["files"].as_array().unwrap();
    assert_eq!(files.len(), 3);
    let expected = vec![
        a_path.to_string_lossy().to_string(),
        b_path.to_string_lossy().to_string(),
        c_path.to_string_lossy().to_string(),
    ];
    let actual: Vec<&str> = files
        .iter()
        .map(|f| f["file"].as_str().unwrap())
        .collect();
    assert_eq!(actual, expected.iter().map(String::as_str).collect::<Vec<_>>());
    assert_eq!(files[0]["format"], "yaml");
    assert_eq!(files[1]["format"], "yaml");
    assert_eq!(files[2]["format"], "markdown");
    assert!(files.iter().all(|f| f["valid"] == true));

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn workflow_validate_strict_treats_db_warnings_as_failures() {
    let tmp = unique_temp_dir("helix_cli_wf_strict");
    let db_path = tmp.join("helix.db");
    let db = init_db_at(&db_path).await.unwrap();
    let wf_path = tmp.join("warning.yaml");
    std::fs::write(
        &wf_path,
        r#"apiVersion: helix.workflow/v1
id: strict-warning
name: Strict Warning
version: 1
mode: strict
bindingPolicy: fallback
stages:
  - id: work
    name: Work
    steps:
      - id: run_check
        kind: check
        title: Run Check
        targetNodeName: Ghost Node
        command: echo ok
        expect: exit_0
"#,
    )
    .unwrap();
    drop(db);

    let normal_out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        wf_path.to_str().unwrap(),
        "--db",
        db_path.to_str().unwrap(),
        "--format",
        "json",
    ]))
    .unwrap();
    let code = execute_command(cmd, None, normal_out.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_OK);
    let normal: Value = serde_json::from_slice(&normal_out.lock().unwrap()).unwrap();
    assert_eq!(normal["valid"], true);
    assert_eq!(normal["strict"], false);
    assert_eq!(normal["files"][0]["valid"], true);
    assert!(normal["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["code"] == "TARGET_NODE_FALLBACK_LOCAL" && d["severity"] == "warning"));

    let strict_out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        wf_path.to_str().unwrap(),
        "--db",
        db_path.to_str().unwrap(),
        "--format",
        "json",
        "--strict",
    ]))
    .unwrap();
    let code = execute_command(cmd, None, strict_out.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_SCHEMA_VALIDATION_FAILED);
    let strict: Value = serde_json::from_slice(&strict_out.lock().unwrap()).unwrap();
    assert_eq!(strict["valid"], false);
    assert_eq!(strict["strict"], true);
    assert_eq!(strict["files"][0]["valid"], false);
    assert!(strict["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["code"] == "TARGET_NODE_FALLBACK_LOCAL" && d["severity"] == "warning"));

    let strict_text_out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        wf_path.to_str().unwrap(),
        "--db",
        db_path.to_str().unwrap(),
        "--strict",
    ]))
    .unwrap();
    let code = execute_command(cmd, None, strict_text_out.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_SCHEMA_VALIDATION_FAILED);
    let strict_text = String::from_utf8(strict_text_out.lock().unwrap().clone()).unwrap();
    assert!(
        strict_text.contains("INVALID (strict: warnings treated as errors)"),
        "text={strict_text}"
    );
    assert!(
        strict_text.contains("warning [TARGET_NODE_FALLBACK_LOCAL]"),
        "text={strict_text}"
    );
    assert!(
        strict_text.contains("Summary: 1 files, 0 valid, 1 invalid"),
        "text={strict_text}"
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn workflow_validate_reports_usage_and_runtime_errors() {
    let tmp = unique_temp_dir("helix_cli_wf_errors");
    let unsupported = tmp.join("notes.txt");
    std::fs::write(&unsupported, "hello").unwrap();

    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        unsupported.to_str().unwrap(),
    ]))
    .unwrap();
    let err = execute_command(cmd, None, Arc::new(Mutex::new(Vec::new())))
        .await
        .unwrap_err();
    assert_eq!(err.exit_code, EXIT_USAGE_ERROR);

    let missing = tmp.join("missing.yaml");
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        missing.to_str().unwrap(),
    ]))
    .unwrap();
    let err = execute_command(cmd, None, Arc::new(Mutex::new(Vec::new())))
        .await
        .unwrap_err();
    assert_eq!(err.exit_code, EXIT_RUNTIME_ERROR);

    let valid = tmp.join("valid.yaml");
    std::fs::write(&valid, minimal_workflow_yaml("db-missing")).unwrap();
    let missing_db = tmp.join("missing.db");
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        valid.to_str().unwrap(),
        "--db",
        missing_db.to_str().unwrap(),
    ]))
    .unwrap();
    let err = execute_command(cmd, None, Arc::new(Mutex::new(Vec::new())))
        .await
        .unwrap_err();
    assert_eq!(err.exit_code, EXIT_RUNTIME_ERROR);
    assert!(err.message.contains("database not found"), "msg={}", err.message);

    let bad_db = tmp.join("bad.db");
    std::fs::write(&bad_db, "not a sqlite database").unwrap();
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        valid.to_str().unwrap(),
        "--db",
        bad_db.to_str().unwrap(),
    ]))
    .unwrap();
    let err = execute_command(cmd, None, Arc::new(Mutex::new(Vec::new())))
        .await
        .unwrap_err();
    assert_eq!(err.exit_code, EXIT_RUNTIME_ERROR);

    let only_ignored = tmp.join("ignored_dir");
    std::fs::create_dir_all(&only_ignored).unwrap();
    std::fs::write(only_ignored.join("readme.txt"), "ignore").unwrap();
    let out: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let cmd = parse_args(&args(&[
        "workflow",
        "validate",
        only_ignored.to_str().unwrap(),
        "--format",
        "json",
    ]))
    .unwrap();
    let code = execute_command(cmd, None, out.clone()).await.unwrap();
    assert_eq!(code, EXIT_OK);
    let payload: Value = serde_json::from_slice(&out.lock().unwrap()).unwrap();
    assert_eq!(payload["valid"], true);
    assert_eq!(payload["files"].as_array().unwrap().len(), 0);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn attaches_to_running_helix_server_for_agents_and_run() {
    let tmp = unique_temp_dir("helix_cli_server");
    let db_path = tmp.join("server.db");
    let db = init_db_at(&db_path).await.unwrap();

    let token = "cli-server-token";
    seed_preauthorized_device_with_scopes(
        &db,
        "helix-cli",
        "CLI Device",
        token,
        helix_core::auth::SCOPE_RPC_FULL,
    )
    .await
    .unwrap();

    let script = write_mock_acp_script(&tmp, "Hello from helix-server!");
    service::create_agent_connection(
        &db,
        "Server Mock Agent".to_string(),
        "stdio".to_string(),
        json!({
            "command": "node",
            "args": [script.to_string_lossy()]
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    let state = ServerState::with_shared(db, Arc::new(AcpSessionManager::default()));
    let router = build_router(state, None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let server_url = format!("http://{addr}");

    // 1. `helix-cli agents --server ... --format json`
    let agents_buf: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let agents_cmd = parse_args(&args(&[
        "agents",
        "--server",
        &server_url,
        "--token",
        token,
        "--format",
        "json",
    ]))
    .unwrap();
    let code = execute_command(agents_cmd, None, agents_buf.clone())
        .await
        .unwrap();
    assert_eq!(code, EXIT_OK);
    let agents_json: Value =
        serde_json::from_slice(&agents_buf.lock().unwrap()).unwrap();
    assert_eq!(agents_json[0]["name"], "Server Mock Agent");

    // 2. `helix-cli --server ... --token ... -p "Ping" --format json`
    let run_buf: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let run_cmd = parse_args(&args(&[
        "--server",
        &server_url,
        "--token",
        token,
        "-a",
        "Server Mock Agent",
        "-p",
        "Ping",
        "--format",
        "json",
    ]))
    .unwrap();
    let run_code = execute_command(run_cmd, None, run_buf.clone())
        .await
        .unwrap();
    assert_eq!(run_code, EXIT_OK);
    let run_json: Value = serde_json::from_slice(&run_buf.lock().unwrap()).unwrap();
    assert_eq!(run_json["ok"], true);
    assert_eq!(run_json["output"], "Hello from helix-server!");

    server_handle.abort();
    let _ = std::fs::remove_dir_all(&tmp);
}
