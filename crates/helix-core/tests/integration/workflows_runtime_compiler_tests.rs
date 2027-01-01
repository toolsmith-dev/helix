use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

use helix_core::db::init_memory_db;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{
    build_worker_prompt_checked, evaluate_shell_check_expectation, execute_teamwork_dag,
    handle_worker_rework_or_failure, match_output_pattern, run_shell_check_command,
    select_ready_tasks, teamwork_run_artifacts_dir,
};
use helix_core::teamwork::mcp::{
    peek_output_validation_error, take_output_validation_error, TeamworkMcpServer,
};
use helix_core::teamwork::{
    create_team_preset, get_teamwork_run_snapshot, get_teamwork_run_stats, TeamPresetInput,
    TeamRoleConfig, TeamworkRunConfig,
};
use helix_core::worker_nodes::{create_worker_node, UpsertWorkerNodeInput};
use helix_core::workflows::{
    clamp_loop_max_iterations, compile_and_persist_workflow_run, evaluate_when_expr,
    interpolate_template, parse_workflow_node_config, save_workflow, validate_and_resolve_inputs,
    validate_step_outputs, validate_workflow, CheckExpectation, LoopExhaustedPolicy,
    SaveWorkflowInput, StartWorkflowRunInput, TemplateContext, TemplateLoopContext,
    TemplateRunContext, WorkflowFormat, WorkflowOutputField, WorkflowOutputType,
    WorkflowTargetScope, EXECUTION_MODE_GUIDED_WORKFLOW, EXECUTION_MODE_STRICT_WORKFLOW,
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

// ---------------------------------------------------------------------------
// Portable shell command helpers (Windows PowerShell 5.1 + POSIX sh)
// ---------------------------------------------------------------------------

fn cmd_exit(code: i32) -> String {
    format!("exit {}", code)
}

#[cfg(windows)]
fn cmd_echo_stdout(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn cmd_echo_stdout(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

#[cfg(windows)]
fn cmd_echo_stdout_and_exit(text: &str, code: i32) -> String {
    format!("Write-Output '{}'; exit {}", text.replace('\'', "''"), code)
}

#[cfg(not(windows))]
fn cmd_echo_stdout_and_exit(text: &str, code: i32) -> String {
    format!(
        "printf '%s\\n' '{}'; exit {}",
        text.replace('\'', "'\\''"),
        code
    )
}

#[cfg(windows)]
fn cmd_echo_stderr_and_exit(text: &str, code: i32) -> String {
    format!(
        "[Console]::Error.WriteLine('{}'); exit {}",
        text.replace('\'', "''"),
        code
    )
}

#[cfg(not(windows))]
fn cmd_echo_stderr_and_exit(text: &str, code: i32) -> String {
    format!(
        "printf '%s\\n' '{}' >&2; exit {}",
        text.replace('\'', "'\\''"),
        code
    )
}

#[cfg(windows)]
fn cmd_sleep_secs(secs: u64) -> String {
    format!("Start-Sleep -Seconds {}", secs)
}

#[cfg(not(windows))]
fn cmd_sleep_secs(secs: u64) -> String {
    format!("sleep {}", secs)
}

/// First invocation creates `attempt1.flag`; second invocation creates `fixed.marker`.
#[cfg(windows)]
fn cmd_prepare_fix_on_second_try() -> String {
    "if (Test-Path 'attempt1.flag') { Set-Content -Path 'fixed.marker' -Value 'ok'; Write-Output 'CREATED_MARKER' } else { Set-Content -Path 'attempt1.flag' -Value '1'; Write-Output 'FIRST_TRY' }".to_string()
}

#[cfg(not(windows))]
fn cmd_prepare_fix_on_second_try() -> String {
    "if [ -f attempt1.flag ]; then echo ok > fixed.marker; echo CREATED_MARKER; else echo 1 > attempt1.flag; echo FIRST_TRY; fi".to_string()
}

/// Fails with stderr message until `fixed.marker` exists in cwd.
#[cfg(windows)]
fn cmd_verify_marker_or_fail(err_msg: &str) -> String {
    format!(
        "if (Test-Path 'fixed.marker') {{ Write-Output 'MARKER_VERIFIED'; exit 0 }} else {{ [Console]::Error.WriteLine('{}'); exit 1 }}",
        err_msg.replace('\'', "''")
    )
}

#[cfg(not(windows))]
fn cmd_verify_marker_or_fail(err_msg: &str) -> String {
    format!(
        "if [ -f fixed.marker ]; then echo MARKER_VERIFIED; exit 0; else printf '%s\\n' '{}' >&2; exit 1; fi",
        err_msg.replace('\'', "'\\''")
    )
}

async fn post_teamwork_mcp(port: u16, token: &str, path: &str, payload: Value) -> Value {
    let mut stream = TcpStream::connect(format!("127.0.0.1:{}", port))
        .await
        .expect("connect teamwork mcp");
    let body = payload.to_string();
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        path,
        token,
        body.len(),
        body
    );
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut reader = BufReader::new(stream);
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await.unwrap();
        if n == 0 || line.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut buf = vec![0u8; content_length];
    reader.read_exact(&mut buf).await.unwrap();
    serde_json::from_slice(&buf).unwrap()
}

async fn create_dummy_agent(db: &helix_core::db::Db, name: &str) -> String {
    let agent = service::create_agent_connection(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create dummy agent");
    agent.id
}

async fn seed_model_catalog(db: &helix_core::db::Db, agent_id: &str, choices: &[(&str, &str)]) {
    let options = vec![
        helix_core::acp::protocol::SessionConfigOption {
            id: "model".to_string(),
            name: "Model".to_string(),
            category: Some("model".to_string()),
            kind: "select".to_string(),
            current_value: choices
                .first()
                .map(|(value, _)| value.to_string())
                .unwrap_or_default(),
            options: choices
                .iter()
                .map(|(value, name)| helix_core::acp::protocol::ConfigOptionChoice {
                    value: value.to_string(),
                    name: name.to_string(),
                    description: None,
                    group: None,
                })
                .collect(),
        },
        helix_core::acp::protocol::SessionConfigOption {
            id: "mode".to_string(),
            name: "Mode".to_string(),
            category: Some("mode".to_string()),
            kind: "select".to_string(),
            current_value: "default".to_string(),
            options: vec![
                helix_core::acp::protocol::ConfigOptionChoice {
                    value: "default".to_string(),
                    name: "Default".to_string(),
                    description: None,
                    group: None,
                },
                helix_core::acp::protocol::ConfigOptionChoice {
                    value: "auto".to_string(),
                    name: "Auto".to_string(),
                    description: None,
                    group: None,
                },
                helix_core::acp::protocol::ConfigOptionChoice {
                    value: "architect".to_string(),
                    name: "Architect".to_string(),
                    description: None,
                    group: None,
                },
            ],
        },
    ];
    let options_json = serde_json::to_string(&options).expect("serialize catalog");
    sqlx::query(
        "INSERT INTO agent_config_catalogs \
         (agent_connection_id, options_json, available_commands_json, supports_images, supports_mcp_http, probe_cwd, fingerprint, fetched_at_ms) \
         VALUES (?, ?, '[]', 0, 0, '', 'test-fingerprint', 1) \
         ON CONFLICT(agent_connection_id) DO UPDATE SET \
         options_json = excluded.options_json, available_commands_json = excluded.available_commands_json, \
         supports_images = excluded.supports_images, supports_mcp_http = excluded.supports_mcp_http, \
         probe_cwd = excluded.probe_cwd, fingerprint = excluded.fingerprint, fetched_at_ms = excluded.fetched_at_ms",
    )
    .bind(agent_id)
    .bind(&options_json)
    .execute(db)
    .await
    .expect("seed model catalog");
}

// ---------------------------------------------------------------------------
// 1. Stage-DAG Compilation (YAML, Markdown, Starter Blueprints)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stage_dag_compiler_yaml_markdown_and_starter_blueprints() {
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-compile");
    let agent_id = create_dummy_agent(&db, "Compiler Agent").await;

    let project = service::create_project(
        &db,
        "Workflow Compile Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Compile Session".into(),
        Some(agent_id.clone()),
    )
    .await
    .expect("create session");

    // 1A. Multi-stage YAML with parallel lanes & explicit dependsOn narrowing
    let yaml_wf = r#"apiVersion: helix.workflow/v1
id: parallel-ship
name: Parallel Ship Pipeline
description: Multi-stage DAG with parallel lanes and explicit dependsOn override
version: 2
category: shipping
mode: strict
team:
  maxParallelWorkers: 4
  autoMergeWorktrees: true
inputs:
  goal:
    type: text
    required: true
    primary: true
  env:
    type: enum
    values: [staging, prod]
    default: staging
stages:
  - id: design
    name: Design
    steps:
      - id: draft_plan
        kind: agent
        title: Draft Plan
        role: architect
        prompt: "Design for ${{ inputs.goal }} in ${{ inputs.env }}"
  - id: build
    name: Parallel Build
    steps:
      - id: impl_api
        kind: agent
        title: Build API
        role: backend_engineer
        useWorktree: true
        prompt: "Implement API"
      - id: impl_web
        kind: agent
        title: Build Web
        role: frontend_engineer
        useWorktree: true
        prompt: "Implement Web"
  - id: verify
    name: Verify
    steps:
      - id: verify_api_only
        kind: check
        title: Verify API Only
        dependsOn: [impl_api]
        command: "exit 0"
        expect: exit_0
      - id: verify_all
        kind: check
        title: Verify All Parallel Lanes
        command: "exit 0"
        expect: exit_0
"#;

    let saved_yaml = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml_wf.to_string(),
        },
    )
    .await
    .expect("save yaml workflow");

    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved_yaml.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: Some("Ship OAuth2 login".into()),
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("compile strict yaml workflow");

    // Zero Planner LLM turn: run goes straight to 'running' with exact compiled tasks
    assert_eq!(run.status, "running");
    assert_eq!(run.execution_mode, EXECUTION_MODE_STRICT_WORKFLOW);
    assert_eq!(run.workflow_slug.as_deref(), Some("parallel-ship"));
    assert_eq!(run.workflow_version, Some(2));
    assert_eq!(run.goal_prompt, "Ship OAuth2 login");

    let persisted_inputs: Value =
        serde_json::from_str(run.workflow_inputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(persisted_inputs["goal"], "Ship OAuth2 login");
    assert_eq!(persisted_inputs["env"], "staging");

    let run_cfg: TeamworkRunConfig = serde_json::from_str(&run.config_json).unwrap();
    assert_eq!(run_cfg.max_parallel_workers, 4);
    assert!(run_cfg.auto_run_plan);

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot");
    assert!(
        snap.notes
            .iter()
            .any(|n| n.content.contains("without a planner turn")),
        "expected Orchestrator note confirming zero Planner LLM turn, got: {:?}",
        snap.notes
    );

    assert_eq!(tasks.len(), 5);
    let by_key: HashMap<&str, _> = tasks.iter().map(|t| (t.task_key.as_str(), t)).collect();

    // Stage 0: draft_plan has no deps
    let deps_of = |key: &str| -> Vec<String> {
        serde_json::from_str(&by_key[key].depends_on_json).unwrap()
    };
    assert!(deps_of("draft_plan").is_empty());
    // Stage 1: both parallel lanes depend on Stage 0
    assert_eq!(deps_of("impl_api"), vec!["draft_plan"]);
    assert_eq!(deps_of("impl_web"), vec!["draft_plan"]);
    assert!(by_key["impl_api"].use_worktree);
    assert!(by_key["impl_web"].use_worktree);
    // Stage 2: explicit dependsOn narrows verify_api_only to [impl_api],
    // while verify_all defaults to all steps in Stage 1 [impl_api, impl_web]
    assert_eq!(deps_of("verify_api_only"), vec!["impl_api"]);
    assert_eq!(deps_of("verify_all"), vec!["impl_api", "impl_web"]);
    assert_eq!(by_key["verify_api_only"].node_kind, "check");
    assert_eq!(by_key["verify_all"].node_kind, "check");

    // Wave scheduling: initially only draft_plan is ready
    let wave0 = select_ready_tasks(&tasks, run_cfg.max_parallel_workers as usize);
    assert_eq!(wave0.len(), 1);
    assert_eq!(wave0[0].task_key, "draft_plan");

    // Once draft_plan completes, BOTH parallel lanes (impl_api, impl_web) become ready together
    let mut wave1_tasks = tasks.clone();
    wave1_tasks
        .iter_mut()
        .find(|t| t.task_key == "draft_plan")
        .unwrap()
        .status = "completed".to_string();
    let wave1 = select_ready_tasks(&wave1_tasks, run_cfg.max_parallel_workers as usize);
    let wave1_keys: Vec<&str> = wave1.iter().map(|t| t.task_key.as_str()).collect();
    assert_eq!(wave1_keys, vec!["impl_api", "impl_web"]);

    // 1B. Markdown shorthand with `mode: guided` -> `execution_mode = "guided_workflow"`
    let md_wf = r#"---
apiVersion: helix.workflow/v1
id: guided-triage
name: Guided Triage Flow
description: Markdown shorthand workflow in guided mode
version: 1
mode: guided
inputs:
  ticket:
    type: string
    required: true
---

## Step: inspect_bug
Investigate ticket ${{ inputs.ticket }}.

## Step: smoke_check
```yaml
kind: check
command: exit 0
expect: exit_0
```
"#;
    let saved_md = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Markdown),
            raw_content: md_wf.to_string(),
        },
    )
    .await
    .expect("save markdown workflow");

    let mut md_inputs = BTreeMap::new();
    md_inputs.insert("ticket".to_string(), json!("BUG-404"));
    let (md_run, md_tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved_md.summary.workflow_id.clone(),
            inputs: md_inputs,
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
    .expect("compile guided markdown workflow");

    assert_eq!(md_run.execution_mode, EXECUTION_MODE_GUIDED_WORKFLOW);
    assert_eq!(md_run.workflow_slug.as_deref(), Some("guided-triage"));
    assert_eq!(md_tasks.len(), 2);
    assert_eq!(md_tasks[0].task_key, "inspect_bug");
    assert_eq!(md_tasks[0].node_kind, "agent");
    assert_eq!(md_tasks[1].task_key, "smoke_check");
    assert_eq!(md_tasks[1].node_kind, "check");
    let smoke_deps: Vec<String> = serde_json::from_str(&md_tasks[1].depends_on_json).unwrap();
    assert_eq!(smoke_deps, vec!["inspect_bug"]);

    // 1C. All three built-in starter blueprints compile cleanly
    let mut fs_inputs = BTreeMap::new();
    fs_inputs.insert("issue".into(), json!("#367"));
    fs_inputs.insert("goal".into(), json!("Add workflow runtime"));
    let (fs_run, fs_tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: "builtin:feature-ship".into(),
            inputs: fs_inputs,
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
    .expect("compile builtin:feature-ship");
    assert_eq!(fs_run.execution_mode, EXECUTION_MODE_STRICT_WORKFLOW);
    assert_eq!(fs_run.workflow_slug.as_deref(), Some("feature-ship"));
    assert!(fs_tasks.iter().any(|t| t.task_key == "draft_spec" && t.output_schema_json.is_some()));
    assert!(fs_tasks.iter().any(|t| t.task_key == "approve_spec" && t.node_kind == "human_gate"));
    assert!(fs_tasks.iter().any(|t| {
        t.task_key == "impl_frontend"
            && parse_workflow_node_config(t.node_config_json.as_deref())
                .and_then(|c| c.when)
                .is_some()
    }));
    assert!(fs_tasks.iter().any(|t| t.task_key == "check_backend" && t.node_kind == "check"));
    assert!(fs_tasks.iter().any(|t| {
        t.task_key == "review_fix"
            && t.node_kind == "loop"
            && t.loop_group_id.as_deref() == Some("review_fix")
            && t.loop_max_iterations.unwrap_or(0) >= 1
    }));

    let mut pr_inputs = BTreeMap::new();
    pr_inputs.insert("pr_number".into(), json!("#373"));
    let (pr_run, pr_tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: "builtin:pr-review-fix".into(),
            inputs: pr_inputs,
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
    .expect("compile builtin:pr-review-fix");
    assert_eq!(pr_run.workflow_slug.as_deref(), Some("pr-review-fix"));
    assert!(pr_tasks.len() >= 3);

    let mut bug_inputs = BTreeMap::new();
    bug_inputs.insert("issue".into(), json!("#99"));
    bug_inputs.insert("symptoms".into(), json!("Crashes when empty input is submitted"));
    bug_inputs.insert("test_command".into(), json!("cargo test repro"));
    let (bug_run, bug_tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: "builtin:bug-repro-fix".into(),
            inputs: bug_inputs,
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
    .expect("compile builtin:bug-repro-fix");
    assert_eq!(bug_run.workflow_slug.as_deref(), Some("bug-repro-fix"));
    assert!(bug_tasks.iter().any(|t| {
        t.node_kind == "check"
            && parse_workflow_node_config(t.node_config_json.as_deref())
                .and_then(|c| c.expect)
                == Some(CheckExpectation::ExitNonzero)
    }));
}

// ---------------------------------------------------------------------------
// 2. Preset, Role, Model & Worker Node Bindings
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stage_dag_compiler_resolves_preset_role_model_and_worker_bindings() {
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-bindings");
    let secret_store = SecretStore::with_master_key([7u8; 32], SecretKeySource::Ephemeral);

    let agent_default = create_dummy_agent(&db, "Default Agent").await;
    let agent_reviewer = create_dummy_agent(&db, "Reviewer Agent").await;
    let agent_step_override = create_dummy_agent(&db, "Step Override Agent").await;
    seed_model_catalog(
        &db,
        &agent_step_override,
        &[("step-specific-model", "Step Specific Model")],
    )
    .await;

    let remote_node = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "gpu-worker-1".into(),
            kind: "remote_helix".into(),
            url: "http://127.0.0.1:49999".into(),
            auth_token: Some("tok-123".into()),
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["gpu".into()],
            default_agent_connection_id: None,
            config_json: "{}".into(),
            propagate_skills: false,
            enabled: true,
        },
    )
    .await
    .expect("create remote worker node");

    let project = service::create_project(
        &db,
        "Bindings Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_default.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Bindings Session".into(),
        Some(agent_default.clone()),
    )
    .await
    .expect("create session");

    let mut reviewer_opts = HashMap::new();
    reviewer_opts.insert("model".to_string(), "preset-review-model".to_string());
    reviewer_opts.insert("thought_level".to_string(), "high".to_string());

    let default_preset = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Full Stack Eng".into(),
            description: "Default workflow preset".into(),
            project_id: Some(project.id.clone()),
            roles: vec![TeamRoleConfig {
                role: "reviewer".into(),
                label: "Reviewer".into(),
                agent_connection_id: Some(agent_reviewer.clone()),
                agent_kind: None,
                agent_name: None,
                config_options: reviewer_opts,
                instructions: "Review carefully.".into(),
                enabled: true,
                target_node_id: Some(remote_node.id.clone()),
            }],
            max_parallel_workers: 5,
            max_retries: 4,
            auto_run_plan: true,
            auto_approve_workers: true,
            auto_merge_worktrees: true,
            is_default: false,
        },
    )
    .await
    .expect("create default preset");

    let override_preset = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Override Squad".into(),
            description: "Launch override preset".into(),
            project_id: Some(project.id.clone()),
            roles: vec![TeamRoleConfig {
                role: "reviewer".into(),
                label: "Override Reviewer".into(),
                agent_connection_id: Some(agent_reviewer.clone()),
                agent_kind: None,
                agent_name: None,
                config_options: HashMap::from([(
                    "model".to_string(),
                    "override-preset-model".to_string(),
                )]),
                instructions: "Strict override review.".into(),
                enabled: true,
                target_node_id: None,
            }],
            max_parallel_workers: 6,
            max_retries: 2,
            auto_run_plan: true,
            auto_approve_workers: true,
            auto_merge_worktrees: true,
            is_default: false,
        },
    )
    .await
    .expect("create override preset");

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: bindings-test
name: Bindings Test
version: 1
mode: strict
team:
  preset: full-stack-eng
stages:
  - id: work
    name: Work
    steps:
      - id: review_step
        kind: agent
        title: Review
        role: reviewer
        prompt: "Review the diff"
      - id: custom_step
        kind: agent
        title: Custom Agent Step
        role: implementer
        agentConnectionId: "{}"
        targetNodeId: "local"
        configOptions:
          model: step-specific-model
        prompt: "Implement with explicit step override"
      - id: remote_check
        kind: check
        title: Remote Shell Check
        targetNodeId: "gpu-worker-1"
        command: "exit 0"
        expect: exit_0
"#,
        agent_step_override
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml,
        },
    )
    .await
    .expect("save bindings workflow");

    // 2A. Resolves `def.team.preset` by slug ("full-stack-eng" -> "Full Stack Eng")
    let (run_a, tasks_a) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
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
    .expect("compile with default preset");

    assert_eq!(run_a.preset_id.as_deref(), Some(default_preset.id.as_str()));
    let cfg_a: TeamworkRunConfig = serde_json::from_str(&run_a.config_json).unwrap();
    assert_eq!(cfg_a.max_parallel_workers, 5);

    let a_by_key: HashMap<&str, _> = tasks_a.iter().map(|t| (t.task_key.as_str(), t)).collect();
    // Remote-target task: coordinator-local preset pin is converted to logical refs
    // and never forwarded to the worker as a coordinator UUID.
    assert_eq!(a_by_key["review_step"].agent_connection_id, None);
    assert_eq!(
        a_by_key["review_step"].target_node_id.as_deref(),
        Some(remote_node.id.as_str())
    );
    let rev_opts: HashMap<String, String> =
        serde_json::from_str(&a_by_key["review_step"].config_options_json).unwrap();
    // review_step targets a remote worker via the preset role: logical refs/model are
    // preserved in node_config and NOT resolved/canonicalized against the coordinator catalog.
    assert_eq!(rev_opts.get("model"), None);
    assert_eq!(
        rev_opts.get("thought_level").map(String::as_str),
        Some("high")
    );
    let rev_node_cfg =
        parse_workflow_node_config(a_by_key["review_step"].node_config_json.as_deref())
            .expect("review node config");
    assert_eq!(rev_node_cfg.agent_connection_id, None);
    assert_eq!(rev_node_cfg.agent_name.as_deref(), Some("Reviewer Agent"));
    assert_eq!(rev_node_cfg.model.as_deref(), Some("preset-review-model"));
    assert_eq!(rev_node_cfg.binding_policy.as_deref(), Some("strict"));

    // Step override wins for agent, model, and local targetNodeId
    assert_eq!(
        a_by_key["custom_step"].agent_connection_id.as_deref(),
        Some(agent_step_override.as_str())
    );
    assert_eq!(a_by_key["custom_step"].target_node_id, None);
    let custom_opts: HashMap<String, String> =
        serde_json::from_str(&a_by_key["custom_step"].config_options_json).unwrap();
    assert_eq!(
        custom_opts.get("model").map(String::as_str),
        Some("step-specific-model")
    );

    // Check step resolves worker node name -> node ID
    assert_eq!(
        a_by_key["remote_check"].target_node_id.as_deref(),
        Some(remote_node.id.as_str())
    );

    // 2B. Launch `input.preset_id` overrides `def.team.preset`, and run-level `worker_node_id` + `config_options` apply
    let mut run_opts = BTreeMap::new();
    run_opts.insert("mode".to_string(), "architect".to_string());
    let (run_b, tasks_b) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: Some(override_preset.id.clone()),
            worker_node_id: Some("gpu-worker-1".into()),
            goal_override: None,
            agent_connection_id: None,
            config_options: Some(run_opts),
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("compile with override preset");

    assert_eq!(
        run_b.preset_id.as_deref(),
        Some(override_preset.id.as_str())
    );
    let cfg_b: TeamworkRunConfig = serde_json::from_str(&run_b.config_json).unwrap();
    assert_eq!(cfg_b.max_parallel_workers, 6);

    let b_by_key: HashMap<&str, _> = tasks_b.iter().map(|t| (t.task_key.as_str(), t)).collect();
    assert_eq!(
        b_by_key["review_step"].target_node_id.as_deref(),
        Some(remote_node.id.as_str())
    );
    // Explicit `targetNodeId: "local"` on custom_step still stays local even with run-level remote worker override
    assert_eq!(b_by_key["custom_step"].target_node_id, None);
    let rev_b_opts: HashMap<String, String> =
        serde_json::from_str(&b_by_key["review_step"].config_options_json).unwrap();
    assert_eq!(rev_b_opts.get("model"), None);
    assert_eq!(rev_b_opts.get("mode").map(String::as_str), Some("architect"));
    let rev_b_node_cfg =
        parse_workflow_node_config(b_by_key["review_step"].node_config_json.as_deref())
            .expect("review node config");
    assert_eq!(rev_b_node_cfg.model.as_deref(), Some("override-preset-model"));
}

// ---------------------------------------------------------------------------
// 3. Typed Template Interpolation, Input Validation & Worker Prompt Building
// ---------------------------------------------------------------------------

#[tokio::test]
async fn template_interpolation_input_validation_and_worker_prompt_builder() {
    // 3A. Input validation (required, defaults, types, enum, goal_override)
    let def = validate_workflow(
        r#"apiVersion: helix.workflow/v1
id: input-val
name: Input Val
version: 1
inputs:
  goal:
    type: text
    required: true
    primary: true
  retries:
    type: number
    default: 2
  strict:
    type: boolean
    default: true
  tier:
    type: enum
    values: [fast, balanced, thorough]
    default: balanced
stages:
  - id: s1
    name: S1
    steps:
      - id: c1
        kind: check
        title: C1
        command: "exit 0"
        expect: exit_0
"#,
        Some(WorkflowFormat::Yaml),
    )
    .definition
    .expect("valid definition");

    // Missing required input
    let missing_err = validate_and_resolve_inputs(&def, &BTreeMap::new(), None)
        .expect_err("missing required goal should fail");
    assert!(
        missing_err.contains("goal"),
        "unexpected missing error: {}",
        missing_err
    );

    // Empty required string
    let mut empty_goal = BTreeMap::new();
    empty_goal.insert("goal".into(), json!("   "));
    assert!(validate_and_resolve_inputs(&def, &empty_goal, None).is_err());

    // Wrong type for number
    let mut bad_num = BTreeMap::new();
    bad_num.insert("goal".into(), json!("Ok"));
    bad_num.insert("retries".into(), json!("three"));
    let num_err = validate_and_resolve_inputs(&def, &bad_num, None).unwrap_err();
    assert!(num_err.contains("number"), "got: {}", num_err);

    // Invalid enum value
    let mut bad_enum = BTreeMap::new();
    bad_enum.insert("goal".into(), json!("Ok"));
    bad_enum.insert("tier".into(), json!("turbo"));
    let enum_err = validate_and_resolve_inputs(&def, &bad_enum, None).unwrap_err();
    assert!(enum_err.contains("not allowed"), "got: {}", enum_err);

    // Valid with goal_override and defaults applied
    let resolved =
        validate_and_resolve_inputs(&def, &BTreeMap::new(), Some("Ship typed templates"))
            .expect("valid inputs with goal_override");
    assert_eq!(resolved["goal"], "Ship typed templates");
    assert_eq!(resolved["retries"], 2);
    assert_eq!(resolved["strict"], true);
    assert_eq!(resolved["tier"], "balanced");

    // 3B. Interpolation across inputs.*, steps.<id>.outputs.* (including aliases), run.*, loop.*
    let mut ctx = TemplateContext::new(
        resolved,
        TemplateRunContext {
            id: "run-xyz".into(),
            integration_branch: "helix/tw-xyz".into(),
            artifacts_dir: "/tmp/helix-artifacts/run-xyz".into(),
            working_dir: "/repo/work".into(),
            workflow_id: "workspace:input-val".into(),
            workflow_slug: "input-val".into(),
        },
    );
    ctx.insert_step_outputs_value(
        "build_check",
        &json!({
            "exit_code": 0,
            "stdout_tail": "ALL_GREEN",
            "stderr_tail": "",
            "duration_ms": 42,
            "passed": true,
            "files": ["a.rs", "b.rs"],
            "nested": { "count": 7 }
        }),
    );
    ctx.loop_ctx = Some(TemplateLoopContext {
        iteration: 2,
        max_iterations: 4,
        last_evaluator_outputs: BTreeMap::from([("verdict".into(), json!("needs_fix"))]),
        last_post_fix_check: BTreeMap::from([("exit_code".into(), json!(1))]),
        ..Default::default()
    });

    let rendered = interpolate_template(
        "Goal=${{ inputs.goal }} Tier=${{ inputs.tier }} Run=${{ run.id }} Branch=${{ run.integrationBranch }} Art=${{ run.artifactsDir }} Exit=${{ steps.build_check.outputs.exitCode }} Out=${{ steps.build_check.outputs.stdout }} Dur=${{ steps.build_check.outputs.durationMs }} Files=${{ steps.build_check.outputs.files }} Nested=${{ steps.build_check.outputs.nested.count }} Loop=${{ loop.iteration }}/${{ loop.maxIterations }} Verdict=${{ loop.lastEvaluatorOutputs.verdict }} PostExit=${{ loop.lastPostFixCheck.exitCode }}",
        &ctx,
    )
    .expect("interpolate all namespaces");
    assert_eq!(
        rendered,
        "Goal=Ship typed templates Tier=balanced Run=run-xyz Branch=helix/tw-xyz Art=/tmp/helix-artifacts/run-xyz Exit=0 Out=ALL_GREEN Dur=42 Files=a.rs, b.rs Nested=7 Loop=2/4 Verdict=needs_fix PostExit=1"
    );

    // Error reporting for unresolved / malformed references
    assert!(interpolate_template("${{ inputs.missing_var }}", &ctx)
        .unwrap_err()
        .contains("missing_var"));
    assert!(interpolate_template("${{ steps.ghost.outputs.foo }}", &ctx)
        .unwrap_err()
        .contains("ghost"));
    assert!(interpolate_template("${{ steps.build_check.outputs.nope }}", &ctx)
        .unwrap_err()
        .contains("nope"));
    assert!(interpolate_template("${{ unknown.ns }}", &ctx)
        .unwrap_err()
        .contains("Unknown template namespace"));
    assert!(interpolate_template("${{ inputs.goal", &ctx)
        .unwrap_err()
        .contains("Unclosed"));
    assert!(interpolate_template("${{   }}", &ctx)
        .unwrap_err()
        .contains("Empty template expression"));

    ctx.loop_ctx = None;
    assert!(interpolate_template("${{ loop.iteration }}", &ctx)
        .unwrap_err()
        .contains("only available inside a loop step"));

    // 3C. build_worker_prompt_checked interpolates prompts, attaches $skills, renders Structured Output Contract,
    //     and tolerates optional outputs from skipped upstream steps
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-prompt");
    let skill_dir = temp_proj.path.join(".agents").join("skills").join("rust-qa");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: rust-qa\ndescription: Rust verification skill\n---\nAlways run cargo test cleanly.\n",
    )
    .unwrap();

    let agent_id = create_dummy_agent(&db, "Prompt Agent").await;
    let project = service::create_project(
        &db,
        "Prompt Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Prompt Session".into(),
        Some(agent_id.clone()),
    )
    .await
    .unwrap();

    let prompt_wf = r#"apiVersion: helix.workflow/v1
id: prompt-builder
name: Prompt Builder Test
version: 1
inputs:
  feature:
    type: string
    required: true
stages:
  - id: s1
    name: S1
    steps:
      - id: optional_ui
        kind: agent
        title: Optional UI
        when: "false"
        prompt: "Build UI"
        outputs:
          screenshot_path:
            type: file_path
            required: false
  - id: s2
    name: S2
    steps:
      - id: review_step
        kind: agent
        title: "Review ${{ inputs.feature }}"
        skills: [rust-qa]
        prompt: |
          Review feature ${{ inputs.feature }} in ${{ run.artifactsDir }}.
          Optional screenshot: [${{ steps.optional_ui.outputs.screenshot_path }}]
        outputs:
          verdict:
            type: enum
            values: [pass, fail]
            required: true
"#;
    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: prompt_wf.into(),
        },
    )
    .await
    .unwrap();

    let mut inputs = BTreeMap::new();
    inputs.insert("feature".into(), json!("Dark Mode"));
    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id,
            inputs,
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
    .unwrap();

    // Mark optional_ui skipped so its optional field seeds as Null
    sqlx::query("UPDATE teamwork_tasks SET status = 'skipped' WHERE id = ?")
        .bind(&tasks[0].id)
        .execute(&db)
        .await
        .unwrap();

    let rendered_prompt = build_worker_prompt_checked(&db, &run, &tasks[1], None)
        .await
        .expect("build worker prompt");
    assert!(rendered_prompt.contains("Review Dark Mode"));
    assert!(rendered_prompt.contains("Optional screenshot: []"));
    assert!(rendered_prompt.contains("<attached_skill name=\"rust-qa\""));
    assert!(rendered_prompt.contains("Always run cargo test cleanly."));
    assert!(rendered_prompt.contains("Structured Output Contract"));
    assert!(rendered_prompt.contains("`verdict` (enum [pass | fail], required)"));
}

// ---------------------------------------------------------------------------
// 4. `when:` Conditional Guards (Expressions + End-to-End DAG Skipping)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn when_guards_evaluate_expressions_and_skip_cleanly_in_runtime_dag() {
    // 4A. Expression evaluator matrix
    let mut ctx = TemplateContext::default()
        .with_input("include_ui", json!(true))
        .with_input("skip_flag", json!(false))
        .with_input("env", json!("prod"))
        .with_input("count", json!(3))
        .with_input("empty_str", json!(""))
        .with_input("non_empty", json!("hello"));
    ctx.insert_step_outputs_value("prev", &json!({ "exit_code": 0, "passed": true }));

    assert!(evaluate_when_expr("${{ inputs.include_ui == true }}", &ctx).unwrap());
    assert!(!evaluate_when_expr("${{ inputs.include_ui == false }}", &ctx).unwrap());
    assert!(evaluate_when_expr("inputs.env == 'prod' && inputs.count >= 3", &ctx).unwrap());
    assert!(evaluate_when_expr("inputs.env != 'staging' and !inputs.skip_flag", &ctx).unwrap());
    assert!(evaluate_when_expr("inputs.non_empty", &ctx).unwrap());
    assert!(!evaluate_when_expr("inputs.empty_str", &ctx).unwrap());
    // Short-circuit `&&`: RHS references nonexistent step but LHS is false -> evaluates cleanly to false
    assert!(
        !evaluate_when_expr("inputs.skip_flag && steps.unrun.outputs.passed == true", &ctx)
            .unwrap()
    );
    // Short-circuit `||`: LHS is true -> evaluates cleanly to true without evaluating RHS
    assert!(
        evaluate_when_expr("inputs.include_ui || steps.unrun.outputs.passed == true", &ctx)
            .unwrap()
    );
    assert!(evaluate_when_expr(
        "(steps.prev.outputs.exit_code == 0) && (inputs.count < 10)",
        &ctx
    )
    .unwrap());

    // 4B. End-to-end DAG runtime: `when: false` skips without stalling downstream stage
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-when");
    let project = service::create_project(
        &db,
        "When Guard Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let session = service::create_session(&db, Some(project.id.clone()), "When Session".into(), None)
        .await
        .unwrap();

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: when-runtime
name: When Runtime Test
version: 1
mode: strict
inputs:
  run_middle:
    type: boolean
    default: false
stages:
  - id: s1
    name: Stage 1
    steps:
      - id: first_check
        kind: check
        title: First Check
        command: "{}"
        expect: exit_0
  - id: s2
    name: Optional Stage
    steps:
      - id: guarded_check
        kind: check
        title: Guarded Check
        when: "${{{{ inputs.run_middle == true }}}}"
        command: "{}"
        expect: exit_0
  - id: s3
    name: Final Stage
    steps:
      - id: final_check
        kind: check
        title: Final Check
        command: "{}"
        expect: exit_0
"#,
        cmd_echo_stdout("STAGE1_OK").replace('"', "\\\""),
        cmd_echo_stdout("OPTIONAL_RAN").replace('"', "\\\""),
        cmd_echo_stdout("STAGE3_OK").replace('"', "\\\""),
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml,
        },
    )
    .await
    .expect("save when workflow");

    let acp_manager = Arc::new(AcpSessionManager::default());

    // Run 1: run_middle = false -> guarded_check transitions to 'skipped', final_check completes
    let mut false_inputs = BTreeMap::new();
    false_inputs.insert("run_middle".into(), json!(false));
    let (run_skip, _) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: false_inputs,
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
    .expect("compile skip run");

    execute_teamwork_dag(None, db.clone(), Arc::clone(&acp_manager), run_skip.id.clone()).await;

    let snap_skip = get_teamwork_run_snapshot(&db, run_skip.id.clone())
        .await
        .expect("skip snapshot");
    assert_eq!(snap_skip.run.status, "completed");
    let skip_by_key: HashMap<&str, _> = snap_skip
        .tasks
        .iter()
        .map(|t| (t.task_key.as_str(), t))
        .collect();
    assert_eq!(skip_by_key["first_check"].status, "completed");
    assert_eq!(skip_by_key["guarded_check"].status, "skipped");
    assert!(skip_by_key["guarded_check"].outputs_json.is_none());
    assert_eq!(skip_by_key["final_check"].status, "completed");

    // Run 2: run_middle = true -> all 3 steps execute and complete
    let mut true_inputs = BTreeMap::new();
    true_inputs.insert("run_middle".into(), json!(true));
    let (run_exec, _) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: true_inputs,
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
    .expect("compile exec run");

    execute_teamwork_dag(None, db.clone(), Arc::clone(&acp_manager), run_exec.id.clone()).await;

    let snap_exec = get_teamwork_run_snapshot(&db, run_exec.id.clone())
        .await
        .expect("exec snapshot");
    assert_eq!(snap_exec.run.status, "completed");
    for key in ["first_check", "guarded_check", "final_check"] {
        let task = snap_exec
            .tasks
            .iter()
            .find(|t| t.task_key == key)
            .unwrap();
        assert_eq!(task.status, "completed", "step {} should complete", key);
    }
}

// ---------------------------------------------------------------------------
// 5. Shell Check Expectations, Timeout, Outputs JSON & 0 LLM Token Stats
// ---------------------------------------------------------------------------

#[tokio::test]
async fn shell_check_expectations_timeout_outputs_and_zero_llm_token_stats() {
    let temp_dir = TempDir::new("helix-wf-checks");
    let cwd = temp_dir.path.to_string_lossy().to_string();

    // 5A. Direct runner & expectation verification (exit_0, exit_nonzero, output_matches, timeout)
    let ok_res = run_shell_check_command(&cmd_exit(0), Some(&cwd), 10).await;
    assert_eq!(ok_res.exit_code, Some(0));
    assert!(!ok_res.timed_out);
    assert!(evaluate_shell_check_expectation(CheckExpectation::Exit0, None, &ok_res).0);
    assert!(!evaluate_shell_check_expectation(CheckExpectation::ExitNonzero, None, &ok_res).0);

    let fail_res = run_shell_check_command(&cmd_echo_stderr_and_exit("BUG_REPRODUCED", 3), Some(&cwd), 10).await;
    assert_eq!(fail_res.exit_code, Some(3));
    assert!(fail_res.stderr_tail.contains("BUG_REPRODUCED"));
    assert!(!evaluate_shell_check_expectation(CheckExpectation::Exit0, None, &fail_res).0);
    // Inverted repro check: non-zero exit PASSES `exit_nonzero`
    assert!(evaluate_shell_check_expectation(CheckExpectation::ExitNonzero, None, &fail_res).0);

    let out_res = run_shell_check_command(&cmd_echo_stdout("Passed: 12 tests in 4ms"), Some(&cwd), 10).await;
    assert_eq!(out_res.exit_code, Some(0));
    assert!(
        evaluate_shell_check_expectation(
            CheckExpectation::OutputMatches,
            Some(r"(?i)passed:\s+\d+\s+tests"),
            &out_res
        )
        .0
    );
    assert!(
        evaluate_shell_check_expectation(
            CheckExpectation::OutputMatches,
            Some("12 tests"),
            &out_res
        )
        .0
    );
    assert!(
        !evaluate_shell_check_expectation(
            CheckExpectation::OutputMatches,
            Some("0 failures"),
            &out_res
        )
        .0
    );

    // output_matches MUST fail if exit code is non-zero even when stdout matches
    let nonzero_match =
        run_shell_check_command(&cmd_echo_stdout_and_exit("Passed: 12 tests", 2), Some(&cwd), 10)
            .await;
    assert!(
        !evaluate_shell_check_expectation(
            CheckExpectation::OutputMatches,
            Some("Passed: 12 tests"),
            &nonzero_match
        )
        .0
    );

    // timeoutSeconds enforcement
    let t0 = Instant::now();
    let timed_out_res = run_shell_check_command(&cmd_sleep_secs(15), Some(&cwd), 1).await;
    let elapsed = t0.elapsed();
    assert!(timed_out_res.timed_out, "expected command to time out");
    assert!(
        elapsed < Duration::from_secs(10),
        "timeout enforcement took too long: {:?}",
        elapsed
    );
    // Timed-out command MUST fail both exit_0 AND inverted exit_nonzero
    assert!(!evaluate_shell_check_expectation(CheckExpectation::Exit0, None, &timed_out_res).0);
    assert!(
        !evaluate_shell_check_expectation(CheckExpectation::ExitNonzero, None, &timed_out_res).0
    );

    // 5B. Full DAG execution of check steps -> verify persisted outputs_json, 0 LLM tokens, clean wording
    let db = init_memory_db().await.expect("init db");
    let project = service::create_project(
        &db,
        "Checks Project".into(),
        String::new(),
        String::new(),
        cwd.clone(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let session = service::create_session(&db, Some(project.id.clone()), "Checks Session".into(), None)
        .await
        .unwrap();

    let wf_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: all-checks
name: Deterministic Checks Pipeline
version: 1
mode: strict
inputs:
  marker:
    type: string
    default: "HELIX_OK_42"
stages:
  - id: s1
    name: Parallel Checks
    steps:
      - id: repro_check
        kind: check
        title: Inverted Repro Check
        command: "{}"
        expect: exit_nonzero
        timeoutSeconds: 15
      - id: match_check
        kind: check
        title: Output Pattern Check
        command: "{}"
        expect: output_matches
        pattern: "HELIX_OK_\\d+"
        timeoutSeconds: 15
  - id: s2
    name: Interpolated Downstream Check
    steps:
      - id: consume_check
        kind: check
        title: Consume Upstream Output
        command: "{}"
        expect: output_matches
        pattern: "PREV=HELIX_OK_42"
        timeoutSeconds: 15
"#,
        cmd_echo_stderr_and_exit("REPRO_FAIL_SIGNAL", 5).replace('"', "\\\""),
        cmd_echo_stdout("${{ inputs.marker }}").replace('"', "\\\""),
        cmd_echo_stdout("PREV=${{ steps.match_check.outputs.stdout_tail }}").replace('"', "\\\""),
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml,
        },
    )
    .await
    .expect("save checks workflow");

    let (run, _) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id,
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
    .expect("compile checks run");

    let acp_manager = Arc::new(AcpSessionManager::default());
    execute_teamwork_dag(None, db.clone(), acp_manager, run.id.clone()).await;

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("checks snapshot");
    assert_eq!(snap.run.status, "completed");

    for task in &snap.tasks {
        assert_eq!(task.status, "completed");
        assert!(task.worker_session_id.is_none());
        let out: Value = serde_json::from_str(
            task.outputs_json
                .as_deref()
                .expect("check must persist outputs_json"),
        )
        .unwrap();
        assert_eq!(out["passed"], true);
        assert!(out["exit_code"].is_i64());
        assert!(out["stdout_tail"].is_string());
        assert!(out["stderr_tail"].is_string());
        assert!(out["duration_ms"].is_u64());
    }

    let repro_task = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "repro_check")
        .unwrap();
    let repro_out: Value = serde_json::from_str(repro_task.outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(repro_out["exit_code"], 5);
    assert!(repro_out["stderr_tail"]
        .as_str()
        .unwrap()
        .contains("REPRO_FAIL_SIGNAL"));

    // Verify 0 LLM tokens in TeamworkTaskStats for all check steps
    let stats = get_teamwork_run_stats(&db, &run.id).await.expect("stats");
    assert_eq!(stats.total_tokens, 0);
    assert_eq!(stats.total_turns, 0);
    assert_eq!(stats.total_llm_ms, 0);
    for task in &snap.tasks {
        let ts = stats
            .by_task
            .get(&task.id)
            .expect("check task must have TeamworkTaskStats entry");
        assert_eq!(ts.turns, 0);
        assert_eq!(ts.total_tokens, 0);
        assert_eq!(ts.input_tokens, 0);
        assert_eq!(ts.output_tokens, 0);
        assert_eq!(ts.llm_ms, 0);
        assert!(ts.tool_ms >= 0);
    }

    // Verify clean user-facing wording (no internal jargon like "0-token")
    for note in &snap.notes {
        assert!(
            !note.content.to_ascii_lowercase().contains("0-token"),
            "note must not contain internal jargon: {}",
            note.content
        );
    }
    for task in &snap.tasks {
        if let Some(ref s) = task.result_summary {
            assert!(s.contains("Shell Check"), "expected Shell Check wording: {}", s);
            assert!(!s.to_ascii_lowercase().contains("0-token"));
        }
    }
}

// ---------------------------------------------------------------------------
// 6. Shell Check `onFail.routeTo` Rework Routing & `maxIterations` Cap
// ---------------------------------------------------------------------------

#[tokio::test]
async fn shell_check_on_fail_route_to_recovers_and_enforces_max_iterations_cap() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    // 6A. Recovery path: check fails on iteration 1 -> routes to upstream step -> passes on iteration 2
    let temp_recover = TempDir::new("helix-wf-rework-ok");
    let proj_recover = service::create_project(
        &db,
        "Rework Recover Project".into(),
        String::new(),
        String::new(),
        temp_recover.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess_recover = service::create_session(
        &db,
        Some(proj_recover.id.clone()),
        "Rework Recover Session".into(),
        None,
    )
    .await
    .unwrap();

    let recover_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: rework-recover
name: Rework Recover Test
version: 1
mode: strict
stages:
  - id: fix
    name: Prepare Fix
    steps:
      - id: prepare_fix
        kind: check
        title: Prepare Fix Marker
        command: "{}"
        expect: exit_0
  - id: verify
    name: Verify Fix
    steps:
      - id: verify_fix
        kind: check
        title: Verify Fix Marker
        command: "{}"
        expect: exit_0
        onFail:
          routeTo: prepare_fix
          maxIterations: 2
"#,
        cmd_prepare_fix_on_second_try().replace('"', "\\\""),
        cmd_verify_marker_or_fail("ERR_MARKER_NOT_READY").replace('"', "\\\""),
    );

    let saved_recover = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj_recover.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: recover_yaml,
        },
    )
    .await
    .expect("save recover workflow");

    let (run_recover, _) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: sess_recover.id.clone(),
            workflow_id: saved_recover.summary.workflow_id,
            inputs: BTreeMap::new(),
            project_id: Some(proj_recover.id.clone()),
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
    .expect("compile recover run");

    execute_teamwork_dag(None, db.clone(), Arc::clone(&acp_manager), run_recover.id.clone()).await;

    let snap_recover = get_teamwork_run_snapshot(&db, run_recover.id.clone())
        .await
        .expect("recover snapshot");
    assert_eq!(snap_recover.run.status, "completed");

    let rec_by_key: HashMap<&str, _> = snap_recover
        .tasks
        .iter()
        .map(|t| (t.task_key.as_str(), t))
        .collect();
    assert_eq!(rec_by_key["prepare_fix"].status, "completed");
    assert_eq!(rec_by_key["prepare_fix"].retry_count, 1);
    assert_eq!(rec_by_key["verify_fix"].status, "completed");
    assert_eq!(rec_by_key["verify_fix"].loop_iteration, 1);
    assert!(
        snap_recover
            .notes
            .iter()
            .any(|n| n.content.contains("ERR_MARKER_NOT_READY")
                && n.content.contains("Routing back to `prepare_fix` (rework iteration 1/2)")),
        "expected structured stderr_tail rework note, got: {:?}",
        snap_recover.notes
    );
    assert!(
        snap_recover.notes.iter().any(|n| n
            .content
            .starts_with("Auto-routing verify_fix back to prepare_fix (retry 1/2):")),
        "expected auto-routing note to use configured maxIterations cap (1/2), got: {:?}",
        snap_recover.notes
    );

    // 6B. Cap exhaustion path: check always fails -> routes exactly `maxIterations` (2) times, then fails cleanly
    let temp_exhaust = TempDir::new("helix-wf-rework-cap");
    let proj_exhaust = service::create_project(
        &db,
        "Rework Cap Project".into(),
        String::new(),
        String::new(),
        temp_exhaust.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess_exhaust = service::create_session(
        &db,
        Some(proj_exhaust.id.clone()),
        "Rework Cap Session".into(),
        None,
    )
    .await
    .unwrap();

    let exhaust_yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: rework-cap
name: Rework Cap Test
version: 1
mode: strict
stages:
  - id: fix
    name: Attempt Fix
    steps:
      - id: broken_fix
        kind: check
        title: Broken Fix Attempt
        command: "{}"
        expect: exit_0
  - id: verify
    name: Verify Broken Fix
    steps:
      - id: verify_broken
        kind: check
        title: Verify Broken Fix
        command: "{}"
        expect: exit_0
        onFail:
          routeTo: broken_fix
          maxIterations: 2
"#,
        cmd_echo_stdout("NOOP_ATTEMPT").replace('"', "\\\""),
        cmd_echo_stderr_and_exit("ERR_PERMANENT_FAILURE", 1).replace('"', "\\\""),
    );

    let saved_exhaust = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj_exhaust.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: exhaust_yaml,
        },
    )
    .await
    .expect("save exhaust workflow");

    let (run_exhaust, _) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: sess_exhaust.id.clone(),
            workflow_id: saved_exhaust.summary.workflow_id,
            inputs: BTreeMap::new(),
            project_id: Some(proj_exhaust.id.clone()),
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
    .expect("compile exhaust run");

    execute_teamwork_dag(None, db.clone(), Arc::clone(&acp_manager), run_exhaust.id.clone()).await;

    let snap_exhaust = get_teamwork_run_snapshot(&db, run_exhaust.id.clone())
        .await
        .expect("exhaust snapshot");
    assert_eq!(snap_exhaust.run.status, "paused");
    assert!(
        snap_exhaust
            .run
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Shell Check failed on verify_broken"),
        "expected pause reason mentioning failed check, got: {:?}",
        snap_exhaust.run.error
    );

    let exh_by_key: HashMap<&str, _> = snap_exhaust
        .tasks
        .iter()
        .map(|t| (t.task_key.as_str(), t))
        .collect();
    assert_eq!(exh_by_key["broken_fix"].retry_count, 2);
    assert_eq!(exh_by_key["verify_broken"].status, "failed");
    assert_eq!(exh_by_key["verify_broken"].loop_iteration, 2);
    assert!(exh_by_key["verify_broken"]
        .rework_feedback
        .as_deref()
        .unwrap_or("")
        .contains("Maximum Shell Check rework iterations (2/2) exhausted"));
    assert!(exh_by_key["verify_broken"]
        .rework_feedback
        .as_deref()
        .unwrap_or("")
        .contains("ERR_PERMANENT_FAILURE"));
    assert!(
        snap_exhaust.notes.iter().any(|n| n
            .content
            .starts_with("Auto-routing verify_broken back to broken_fix (retry 1/2):")),
        "expected auto-routing note retry 1/2, got: {:?}",
        snap_exhaust.notes
    );
    assert!(
        snap_exhaust.notes.iter().any(|n| n
            .content
            .starts_with("Auto-routing verify_broken back to broken_fix (retry 2/2):")),
        "expected auto-routing note retry 2/2, got: {:?}",
        snap_exhaust.notes
    );
}

async fn run_failing_route_to_check_workflow(
    db: &helix_core::db::Db,
    max_iterations: u32,
) -> helix_core::teamwork::TeamworkRunSnapshot {
    let temp_dir = TempDir::new(&format!("helix-wf-route-note-cap-{}", max_iterations));
    let project = service::create_project(
        db,
        format!("Route Note Cap Project {}", max_iterations),
        String::new(),
        String::new(),
        temp_dir.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        db,
        Some(project.id.clone()),
        format!("Route Note Cap Session {}", max_iterations),
        None,
    )
    .await
    .expect("create session");
    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: route-note-cap-{n}
name: Route Note Cap {n}
version: 1
mode: strict
stages:
  - id: fix
    name: Attempt Fix
    steps:
      - id: attempt_fix
        kind: check
        title: Attempt Fix
        command: "{attempt}"
        expect: exit_0
  - id: verify
    name: Verify Failure
    steps:
      - id: verify_failure
        kind: check
        title: Verify Failure
        command: "{verify}"
        expect: exit_0
        onFail:
          routeTo: attempt_fix
          maxIterations: {n}
"#,
        n = max_iterations,
        attempt = cmd_echo_stdout("NOOP_ATTEMPT").replace('"', "\\\""),
        verify = cmd_echo_stderr_and_exit("ERR_ROUTE_NOTE_CAP", 1).replace('"', "\\\""),
    );
    let saved = save_workflow(
        db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: Some(format!("route-note-cap-{}", max_iterations)),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml,
        },
    )
    .await
    .expect("save route note workflow");
    let (run, _) = compile_and_persist_workflow_run(
        None,
        db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id,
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
    .expect("compile route note workflow");
    let acp_manager = Arc::new(AcpSessionManager::default());
    execute_teamwork_dag(None, db.clone(), Arc::clone(&acp_manager), run.id.clone()).await;
    get_teamwork_run_snapshot(db, run.id)
        .await
        .expect("route note snapshot")
}

#[tokio::test]
async fn shell_check_on_fail_route_to_note_uses_configured_max_iterations() {
    let db = init_memory_db().await.expect("init db");

    for max_iters in [1u32, 3] {
        let snap = run_failing_route_to_check_workflow(&db, max_iters).await;
        let by_key: HashMap<&str, _> = snap
            .tasks
            .iter()
            .map(|t| (t.task_key.as_str(), t))
            .collect();
        assert_eq!(by_key["attempt_fix"].retry_count, max_iters as i64);
        assert_eq!(by_key["verify_failure"].status, "failed");
        assert_eq!(by_key["verify_failure"].loop_iteration, max_iters as i64);

        let auto_route_notes: Vec<&str> = snap
            .notes
            .iter()
            .map(|n| n.content.as_str())
            .filter(|c| c.starts_with("Auto-routing verify_failure back to attempt_fix "))
            .collect();
        assert_eq!(
            auto_route_notes.len(),
            max_iters as usize,
            "expected {} auto-routing notes for maxIterations={}, got: {:?}",
            max_iters,
            max_iters,
            auto_route_notes
        );
        for retry in 1..=max_iters {
            let expected = format!(
                "Auto-routing verify_failure back to attempt_fix (retry {}/{}):",
                retry, max_iters
            );
            assert!(
                auto_route_notes.iter().any(|c| c.starts_with(&expected)),
                "expected auto-routing note '{}' for maxIterations={}, got: {:?}",
                expected,
                max_iters,
                auto_route_notes
            );
        }
        assert!(
            auto_route_notes.iter().all(|c| !c.contains("/10)")),
            "auto-routing note must use configured cap {} instead of default max_retries for maxIterations={}: {:?}",
            max_iters,
            max_iters,
            auto_route_notes
        );
    }
}

async fn compile_shell_check_onfail_workflow(
    db: &helix_core::db::Db,
    project_id: &str,
    session_id: &str,
    slug: &str,
    action: Option<&str>,
) -> helix_core::teamwork::TeamworkRun {
    let on_fail_block = match action {
        Some(action) => format!("        onFail:\n          action: {}\n", action),
        None => String::new(),
    };
    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: Shell Check OnFail Semantics ({slug})
version: 1
mode: strict
stages:
  - id: verify
    name: Verify
    steps:
      - id: failing_check
        kind: check
        title: Failing Check
        command: "{}"
        expect: exit_0
        timeoutSeconds: 20
{on_fail_block}  - id: after
    name: After
    steps:
      - id: downstream_check
        kind: check
        title: Downstream After Check
        command: "{}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        cmd_echo_stderr_and_exit("CHECK_FAIL_DETAIL", 3).replace('"', "\\\""),
        cmd_echo_stdout("DOWNSTREAM_RAN").replace('"', "\\\""),
    );

    let saved = save_workflow(
        db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project_id.to_string()),
            slug: Some(slug.to_string()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml,
        },
    )
    .await
    .expect("save onFail workflow");

    let (run, _) = compile_and_persist_workflow_run(
        None,
        db,
        &StartWorkflowRunInput {
            session_id: session_id.to_string(),
            workflow_id: saved.summary.workflow_id,
            inputs: BTreeMap::new(),
            project_id: Some(project_id.to_string()),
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
    .expect("compile onFail workflow");
    run
}

#[tokio::test]
async fn shell_check_on_fail_action_fail_continue_and_omitted_semantics() {
    let db = init_memory_db().await.expect("init db");
    let temp_dir = TempDir::new("helix-wf-onfail-actions");
    let project = service::create_project(
        &db,
        "OnFail Actions Project".into(),
        String::new(),
        String::new(),
        temp_dir.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "OnFail Actions Session".into(),
        None,
    )
    .await
    .expect("create session");
    let acp_manager = Arc::new(AcpSessionManager::default());

    // 6C. `onFail.action: fail` -> task failed, terminal failed run (no Retry/Skip pause).
    let fail_run = compile_shell_check_onfail_workflow(
        &db,
        &project.id,
        &session.id,
        "onfail-fail-action",
        Some("fail"),
    )
    .await;
    execute_teamwork_dag(
        None,
        db.clone(),
        Arc::clone(&acp_manager),
        fail_run.id.clone(),
    )
    .await;

    let fail_snap = get_teamwork_run_snapshot(&db, fail_run.id.clone())
        .await
        .expect("fail snapshot");
    assert_eq!(
        fail_snap.run.status, "failed",
        "onFail.action=fail must terminate the run as failed"
    );
    assert!(
        fail_snap.run.completed_at.is_some(),
        "terminal failed run must persist completed_at"
    );
    let fail_err = fail_snap.run.error.as_deref().unwrap_or("");
    assert!(
        fail_err.contains("Shell Check failed on failing_check")
            && fail_err.contains("CHECK_FAIL_DETAIL")
            && fail_err.contains("onFail.action=fail"),
        "expected clear terminal error with check failure details, got: {:?}",
        fail_snap.run.error
    );
    let fail_task = fail_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "failing_check")
        .expect("failing_check");
    assert_eq!(fail_task.status, "failed");
    assert!(fail_task
        .result_summary
        .as_deref()
        .unwrap_or("")
        .contains("onFail.action=fail"));
    assert!(fail_task
        .rework_feedback
        .as_deref()
        .unwrap_or("")
        .contains("CHECK_FAIL_DETAIL"));
    let fail_out: Value =
        serde_json::from_str(fail_task.outputs_json.as_deref().expect("check outputs"))
            .expect("parse check outputs");
    assert_eq!(fail_out["passed"], false);
    assert_eq!(fail_out["exit_code"], 3);
    let fail_downstream = fail_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream_check");
    assert_eq!(fail_downstream.status, "pending");

    // 6D. `onFail.action: continue` -> check marked completed despite failure; downstream runs.
    let continue_run = compile_shell_check_onfail_workflow(
        &db,
        &project.id,
        &session.id,
        "onfail-continue-action",
        Some("continue"),
    )
    .await;
    execute_teamwork_dag(
        None,
        db.clone(),
        Arc::clone(&acp_manager),
        continue_run.id.clone(),
    )
    .await;

    let continue_snap = get_teamwork_run_snapshot(&db, continue_run.id.clone())
        .await
        .expect("continue snapshot");
    assert_eq!(continue_snap.run.status, "completed");
    let continue_task = continue_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "failing_check")
        .expect("failing_check");
    assert_eq!(continue_task.status, "completed");
    assert!(continue_task
        .result_summary
        .as_deref()
        .unwrap_or("")
        .contains("continuing per onFail.action=continue"));
    let continue_out: Value =
        serde_json::from_str(continue_task.outputs_json.as_deref().expect("check outputs"))
            .expect("parse check outputs");
    assert_eq!(continue_out["passed"], false);
    assert_eq!(continue_out["exit_code"], 3);
    let continue_downstream = continue_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream_check");
    assert_eq!(continue_downstream.status, "completed");

    // 6E. Omitted `onFail` -> legacy paused run with Retry/Skip message.
    let omitted_run = compile_shell_check_onfail_workflow(
        &db,
        &project.id,
        &session.id,
        "onfail-omitted",
        None,
    )
    .await;
    execute_teamwork_dag(
        None,
        db.clone(),
        Arc::clone(&acp_manager),
        omitted_run.id.clone(),
    )
    .await;

    let omitted_snap = get_teamwork_run_snapshot(&db, omitted_run.id.clone())
        .await
        .expect("omitted snapshot");
    assert_eq!(omitted_snap.run.status, "paused");
    assert!(omitted_snap
        .run
        .error
        .as_deref()
        .unwrap_or("")
        .contains("Paused: Shell Check failed on failing_check"));
    let omitted_task = omitted_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "failing_check")
        .expect("failing_check");
    assert_eq!(omitted_task.status, "failed");
    let omitted_downstream = omitted_snap
        .tasks
        .iter()
        .find(|t| t.task_key == "downstream_check")
        .expect("downstream_check");
    assert_eq!(omitted_downstream.status, "pending");
}

// ---------------------------------------------------------------------------
// 7. Worker MCP `teamwork_report_task_result` Structured Outputs & Validation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn worker_mcp_structured_outputs_validation_nudge_and_downstream_interpolation() {
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-mcp-outputs");
    let agent_id = create_dummy_agent(&db, "Output Agent").await;

    let project = service::create_project(
        &db,
        "MCP Outputs Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "MCP Outputs Session".into(),
        Some(agent_id.clone()),
    )
    .await
    .unwrap();

    let wf_yaml = r#"apiVersion: helix.workflow/v1
id: structured-outputs
name: Structured Outputs Contract
version: 1
mode: strict
stages:
  - id: produce
    name: Produce Spec
    steps:
      - id: draft_spec
        kind: agent
        title: Draft Spec
        role: architect
        prompt: "Write a spec and report structured outputs."
        outputs:
          summary_text:
            type: string
            required: true
          score:
            type: number
            required: true
          approved:
            type: boolean
            required: true
          risk_level:
            type: enum
            values: [low, medium, high]
            required: true
          pr_url:
            type: url
            required: true
          spec_path:
            type: file_path
            required: true
          changed_files:
            type: string_array
            required: true
          evidence_files:
            type: file_path_array
            required: true
          metadata:
            type: json
            required: false
  - id: consume
    name: Consume Spec
    steps:
      - id: impl_step
        kind: agent
        title: Implement Spec
        role: implementer
        prompt: |
          Spec: ${{ steps.draft_spec.outputs.spec_path }}
          Risk: ${{ steps.draft_spec.outputs.risk_level }} (score=${{ steps.draft_spec.outputs.score }})
          PR: ${{ steps.draft_spec.outputs.pr_url }}
          Files: ${{ steps.draft_spec.outputs.changed_files }}
"#;

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: wf_yaml.into(),
        },
    )
    .await
    .expect("save structured outputs workflow");

    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id,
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
    .expect("compile structured outputs run");

    let draft_task = &tasks[0];
    let impl_task = &tasks[1];

    // Transition draft_spec to in_progress as the DAG executor would before invoking the worker
    sqlx::query("UPDATE teamwork_tasks SET status = 'in_progress' WHERE id = ?")
        .bind(&draft_task.id)
        .execute(&db)
        .await
        .unwrap();

    let srv = TeamworkMcpServer::start(db.clone()).await.expect("start mcp");
    let token = srv.bearer_token();
    let worker_path = format!("/mcp/run/{}/task/{}", run.id, draft_task.id);

    // 7A. Missing required outputs -> rejected, task stays in_progress, continuation nudge recorded
    let missing_resp = post_teamwork_mcp(
        srv.port,
        token,
        &worker_path,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Forgot outputs"
                }
            }
        }),
    )
    .await;
    assert_eq!(missing_resp["result"]["isError"], true);
    let err_text = missing_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(err_text.contains("Missing required output field 'spec_path'"));
    assert!(err_text.contains("Missing required output field 'risk_level'"));

    let snap_after_missing = get_teamwork_run_snapshot(&db, run.id.clone()).await.unwrap();
    assert_eq!(snap_after_missing.tasks[0].status, "in_progress");
    let nudged = peek_output_validation_error(&draft_task.id)
        .expect("validation error should be recorded for continuation nudge");
    assert!(nudged.contains("Missing required output field 'spec_path'"));

    // 7B. Type mismatches, enum violation, invalid URL, and nonexistent file_path / file_path_array
    let invalid_resp = post_teamwork_mcp(
        srv.port,
        token,
        &worker_path,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Invalid field types",
                    "outputs": {
                        "summary_text": 123,
                        "score": "not-a-number",
                        "approved": "yes",
                        "risk_level": "extreme",
                        "pr_url": "ftp://invalid.example",
                        "spec_path": "docs/does-not-exist.md",
                        "changed_files": ["ok.rs", 99],
                        "evidence_files": ["missing-shot.png"]
                    }
                }
            }
        }),
    )
    .await;
    assert_eq!(invalid_resp["result"]["isError"], true);
    let inv_text = invalid_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(inv_text.contains("summary_text") && inv_text.contains("string"));
    assert!(inv_text.contains("score") && inv_text.contains("number"));
    assert!(inv_text.contains("approved") && inv_text.contains("boolean"));
    assert!(inv_text.contains("risk_level") && inv_text.contains("extreme"));
    assert!(inv_text.contains("pr_url") && inv_text.contains("http(s) URL"));
    assert!(inv_text.contains("spec_path") && inv_text.contains("does not exist on disk"));
    assert!(inv_text.contains("changed_files") && inv_text.contains("string"));
    assert!(inv_text.contains("evidence_files") && inv_text.contains("does not exist on disk"));

    // Task must remain in_progress and take_output_validation_error surfaces the exact violations
    let snap_after_invalid = get_teamwork_run_snapshot(&db, run.id.clone()).await.unwrap();
    assert_eq!(snap_after_invalid.tasks[0].status, "in_progress");
    let taken_nudge = take_output_validation_error(&draft_task.id)
        .expect("executor continuation nudge should receive validation violations");
    assert!(taken_nudge.contains("risk_level"));
    assert!(taken_nudge.contains("does not exist on disk"));
    // Taking clears it until next rejection
    assert!(peek_output_validation_error(&draft_task.id).is_none());

    // 7C. Invalid artifacts payload is also rejected cleanly
    let bad_art_resp = post_teamwork_mcp(
        srv.port,
        token,
        &worker_path,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Bad artifact",
                    "artifacts": [{ "name": "spec" }]
                }
            }
        }),
    )
    .await;
    assert_eq!(bad_art_resp["result"]["isError"], true);
    assert!(bad_art_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .contains("artifacts"));
    assert!(peek_output_validation_error(&draft_task.id).is_some());

    // 7D. Create real files (one in project dir, one in run artifacts dir) and submit valid outputs + artifacts
    let spec_rel = "docs/spec.md";
    fs::create_dir_all(temp_proj.path.join("docs")).unwrap();
    fs::write(temp_proj.path.join(spec_rel), "# Spec\n").unwrap();

    let run_art_dir = teamwork_run_artifacts_dir(&run.id);
    fs::create_dir_all(&run_art_dir).unwrap();
    let evidence_file = run_art_dir.join("proof.txt");
    fs::write(&evidence_file, "ok\n").unwrap();

    let ok_resp = post_teamwork_mcp(
        srv.port,
        token,
        &worker_path,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "teamwork_report_task_result",
                "arguments": {
                    "outcome": "completed",
                    "summary": "Drafted technical spec cleanly",
                    "outputs": {
                        "summary_text": "Technical spec ready",
                        "score": 9.5,
                        "approved": true,
                        "risk_level": "medium",
                        "pr_url": "https://github.com/toolsmith-dev/helix/pull/376",
                        "spec_path": spec_rel,
                        "changed_files": ["src/a.rs", "src/b.rs"],
                        "evidence_files": ["proof.txt"],
                        "metadata": { "reviewer": "architect" }
                    },
                    "artifacts": [
                        { "name": "Technical Spec", "path": spec_rel, "kind": "markdown" }
                    ]
                }
            }
        }),
    )
    .await;
    assert!(
        ok_resp["result"]["isError"].is_null(),
        "expected valid structured outputs to succeed, got: {}",
        ok_resp
    );

    // Validation error cleared; task completed; outputs_json persisted with artifacts
    assert!(peek_output_validation_error(&draft_task.id).is_none());
    let snap_done = get_teamwork_run_snapshot(&db, run.id.clone()).await.unwrap();
    assert_eq!(snap_done.tasks[0].status, "completed");
    let persisted: Value =
        serde_json::from_str(snap_done.tasks[0].outputs_json.as_deref().unwrap()).unwrap();
    assert_eq!(persisted["risk_level"], "medium");
    assert_eq!(persisted["score"], 9.5);
    assert_eq!(persisted["spec_path"], "docs/spec.md");
    assert_eq!(persisted["artifacts"][0]["name"], "Technical Spec");

    // Downstream step interpolates persisted structured outputs deterministically
    let downstream_prompt = build_worker_prompt_checked(&db, &snap_done.run, impl_task, None)
        .await
        .expect("downstream prompt interpolation");
    assert!(downstream_prompt.contains("Spec: docs/spec.md"));
    assert!(downstream_prompt.contains("Risk: medium (score=9.5)"));
    assert!(downstream_prompt.contains("PR: https://github.com/toolsmith-dev/helix/pull/376"));
    assert!(downstream_prompt.contains("Files: src/a.rs, src/b.rs"));

    let _ = fs::remove_dir_all(&run_art_dir);
}

// ---------------------------------------------------------------------------
// 8. Regression Tests for PR #378 Code Review Blockers & Hardening
// ---------------------------------------------------------------------------

#[test]
fn validate_step_outputs_enforces_root_containment_and_regular_files() {
    let parent = TempDir::new("helix-wf-path-contain");
    let workspace_root = parent.path.join("workspace");
    let artifacts_root = parent.path.join("artifacts");
    let outside_root = parent.path.join("outside");
    fs::create_dir_all(workspace_root.join("docs")).unwrap();
    fs::create_dir_all(&artifacts_root).unwrap();
    fs::create_dir_all(&outside_root).unwrap();

    let rel_spec = workspace_root.join("docs").join("spec.md");
    fs::write(&rel_spec, "# Spec\n").unwrap();

    let abs_artifact = artifacts_root.join("report.md");
    fs::write(&abs_artifact, "# Report\n").unwrap();

    let outside_secret = outside_root.join("secret.txt");
    fs::write(&outside_secret, "top-secret\n").unwrap();

    let search_roots = vec![workspace_root.clone(), artifacts_root.clone()];

    let mut schema = BTreeMap::new();
    schema.insert(
        "spec_path".to_string(),
        WorkflowOutputField {
            output_type: WorkflowOutputType::FilePath,
            required: true,
            values: vec![],
            description: None,
        },
    );
    schema.insert(
        "artifacts".to_string(),
        WorkflowOutputField {
            output_type: WorkflowOutputType::FilePathArray,
            required: false,
            values: vec![],
            description: None,
        },
    );

    // 1. Legitimate relative file inside root + legitimate absolute file inside artifacts root pass
    let valid_outputs = json!({
        "spec_path": "docs/spec.md",
        "artifacts": [abs_artifact.to_string_lossy().to_string()]
    });
    assert!(
        validate_step_outputs(&valid_outputs, &schema, &search_roots).is_ok(),
        "valid in-root relative and absolute files must pass"
    );

    // 2. Relative `../` traversal must be rejected (both direct and nested)
    let traversal_outputs = json!({
        "spec_path": "../outside/secret.txt",
        "artifacts": ["docs/../../outside/secret.txt"]
    });
    let traversal_errs = validate_step_outputs(&traversal_outputs, &schema, &search_roots)
        .expect_err("relative parent-dir traversal must be rejected");
    assert_eq!(traversal_errs.len(), 2);

    // 3. Absolute path outside all search_roots must be rejected
    let abs_outside_outputs = json!({
        "spec_path": outside_secret.to_string_lossy().to_string()
    });
    assert!(
        validate_step_outputs(&abs_outside_outputs, &schema, &search_roots).is_err(),
        "absolute path outside search_roots must be rejected"
    );

    // 4. Directories (`.`, `docs`, and absolute root dir) must be rejected (regular files only)
    for dir_candidate in [
        ".".to_string(),
        "docs".to_string(),
        workspace_root.to_string_lossy().to_string(),
    ] {
        let dir_outputs = json!({ "spec_path": dir_candidate });
        assert!(
            validate_step_outputs(&dir_outputs, &schema, &search_roots).is_err(),
            "directory '{}' must not satisfy file_path",
            dir_candidate
        );
    }

    // 5. Symlink inside root pointing outside root must be rejected
    let escape_link = workspace_root.join("docs").join("escape_link.txt");
    #[cfg(unix)]
    let symlink_created = std::os::unix::fs::symlink(&outside_secret, &escape_link).is_ok();
    #[cfg(windows)]
    let symlink_created = std::os::windows::fs::symlink_file(&outside_secret, &escape_link).is_ok();
    #[cfg(not(any(unix, windows)))]
    let symlink_created = false;

    if symlink_created {
        let symlink_outputs = json!({ "spec_path": "docs/escape_link.txt" });
        assert!(
            validate_step_outputs(&symlink_outputs, &schema, &search_roots).is_err(),
            "symlink escaping allowed search_roots must be rejected"
        );
    }
}

#[test]
fn template_and_when_handle_escaped_multibyte_utf8_without_panicking() {
    let ctx = TemplateContext::new(
        BTreeMap::from([
            ("accent".to_string(), json!("é")),
            ("win_path".to_string(), json!("C:Üserfile")),
            ("jp".to_string(), json!("日本")),
            ("emoji".to_string(), json!("🚀")),
        ]),
        TemplateRunContext {
            id: "run-utf8".to_string(),
            ..Default::default()
        },
    );

    // Single- and double-quoted escaped multi-byte UTF-8 scalars must never panic
    assert!(evaluate_when_expr(r#"${{ inputs.accent == '\é' }}"#, &ctx).unwrap());
    assert!(evaluate_when_expr(r#"${{ inputs.win_path == 'C:\Üser\file' }}"#, &ctx).unwrap());
    assert!(evaluate_when_expr(r#"${{ inputs.jp == "\日\本" }}"#, &ctx).unwrap());
    assert!(evaluate_when_expr(r#"${{ inputs.emoji == '\🚀' }}"#, &ctx).unwrap());
    assert!(!evaluate_when_expr(r#"${{ inputs.accent == '\ö' }}"#, &ctx).unwrap());

    // Also exercise `find_closing_template_braces` via `interpolate_template`
    let rendered = interpolate_template(
        r#"Match=${{ inputs.accent == '\é' }} Path=${{ 'C:\Üser\file' }}"#,
        &ctx,
    )
    .expect("interpolate escaped UTF-8");
    assert_eq!(rendered, "Match=true Path=C:Üserfile");
}

#[tokio::test]
async fn template_context_handles_omitted_optional_outputs_and_skipped_steps() {
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-skipped-outputs");
    let agent_id = create_dummy_agent(&db, "Skipped Outputs Agent").await;

    let project = service::create_project(
        &db,
        "Skipped Outputs Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Skipped Outputs Session".into(),
        Some(agent_id.clone()),
    )
    .await
    .expect("create session");

    // 1. Unit check via TemplateContext::from_run_and_tasks for:
    //    (a) completed agent step omitting optional `screenshots` (like feature-ship `impl_frontend`)
    //    (b) skipped agent step declaring both required + optional outputs
    //    (c) skipped check step referencing standard check output keys
    let yaml_wf = format!(
        r#"apiVersion: helix.workflow/v1
id: skipped-and-optional-outputs
name: Skipped And Optional Outputs
version: 1
mode: strict
inputs:
  include_ui:
    type: boolean
    default: false
stages:
  - id: stage1
    name: Stage 1
    steps:
      - id: impl_frontend
        kind: agent
        title: Implement UI
        role: frontend_engineer
        when: "${{{{ inputs.include_ui == true }}}}"
        prompt: "Build UI"
        outputs:
          changed_files:
            type: string_array
            required: true
          screenshots:
            type: file_path_array
            required: false
      - id: check_frontend
        kind: check
        title: Frontend Shell Check
        when: "${{{{ inputs.include_ui == true }}}}"
        command: "{echo_ui}"
        expect: exit_0
        onFail:
          action: human_gate
  - id: stage2
    name: Stage 2
    steps:
      - id: check_after_skip
        kind: check
        title: Downstream After Skip
        when: "${{{{ !steps.check_frontend.outputs.passed && steps.impl_frontend.outputs.changed_files == null }}}}"
        command: "{echo_after}"
        expect: exit_0
"#,
        echo_ui = cmd_echo_stdout("UI_CHECK"),
        echo_after = cmd_echo_stdout("AFTER_SKIP_OK"),
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml_wf,
        },
    )
    .await
    .expect("save workflow");

    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::from([("include_ui".to_string(), json!(false))]),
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
    .expect("compile workflow");

    // First verify omitted optional outputs on a completed `impl_frontend` step
    let mut completed_tasks = tasks.clone();
    completed_tasks[0].status = "completed".to_string();
    completed_tasks[0].outputs_json = Some(json!({ "changed_files": ["src/App.tsx"] }).to_string());
    let ctx_completed = TemplateContext::from_run_and_tasks(&run, &completed_tasks, None);
    assert_eq!(
        interpolate_template(
            "Shots=${{ steps.impl_frontend.outputs.screenshots }} Files=${{ steps.impl_frontend.outputs.changed_files }}",
            &ctx_completed,
        )
        .expect("omitted optional output must interpolate cleanly"),
        "Shots= Files=src/App.tsx"
    );
    assert!(evaluate_when_expr(
        "${{ steps.impl_frontend.outputs.screenshots == null }}",
        &ctx_completed
    )
    .unwrap());
    assert!(!evaluate_when_expr(
        "${{ steps.impl_frontend.outputs.screenshots }}",
        &ctx_completed
    )
    .unwrap());

    // Now verify skipped agent + skipped check steps expose null fields & aliases cleanly
    let mut skipped_tasks = tasks.clone();
    skipped_tasks[0].status = "skipped".to_string();
    skipped_tasks[1].status = "skipped".to_string();
    let ctx_skipped = TemplateContext::from_run_and_tasks(&run, &skipped_tasks, None);
    assert!(evaluate_when_expr(
        "${{ steps.impl_frontend.outputs.changed_files == null && steps.impl_frontend.outputs.screenshots == null }}",
        &ctx_skipped
    )
    .unwrap());
    assert!(evaluate_when_expr(
        "${{ steps.check_frontend.outputs.passed == null && !steps.check_frontend.outputs.passed && steps.check_frontend.outputs.exitCode == null && steps.check_frontend.outputs.timedOut == null }}",
        &ctx_skipped
    )
    .unwrap());
    assert!(
        evaluate_when_expr(
            "${{ steps.check_frontend.outputs.decision == null && steps.check_frontend.outputs.note == null && steps.check_frontend.outputs.resolvedAt == null && steps.check_frontend.outputs.approvedByHuman == null }}",
            &ctx_skipped
        )
        .unwrap()
    );

    // A completed passed onFail=human_gate check that never gated resolves gate output
    // refs to null instead of failing template lookup.
    let mut passed_check_tasks = tasks.clone();
    passed_check_tasks[1].status = "completed".to_string();
    passed_check_tasks[1].outputs_json = Some(
        json!({
            "exit_code": 0,
            "passed": true,
            "stdout_tail": "UI_CHECK",
        })
        .to_string(),
    );
    let ctx_passed = TemplateContext::from_run_and_tasks(&run, &passed_check_tasks, None);
    assert!(
        evaluate_when_expr(
            "${{ steps.check_frontend.outputs.passed == true && steps.check_frontend.outputs.decision == null && steps.check_frontend.outputs.approvedByHuman == null }}",
            &ctx_passed
        )
        .unwrap()
    );

    // End-to-end DAG execution: Stage 1 steps skip cleanly, Stage 2 `when:` evaluates
    // against both skipped steps' outputs without error and executes `check_after_skip`!
    let mgr = Arc::new(AcpSessionManager::with_secret_store(Arc::new(
        SecretStore::ephemeral(),
    )));
    execute_teamwork_dag(None, db.clone(), mgr, run.id.clone()).await;

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot");
    assert_eq!(snap.run.status, "completed");
    let t_fe = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "impl_frontend")
        .unwrap();
    let t_chk_fe = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "check_frontend")
        .unwrap();
    let t_after = snap
        .tasks
        .iter()
        .find(|t| t.task_key == "check_after_skip")
        .unwrap();
    assert_eq!(t_fe.status, "skipped");
    assert_eq!(t_chk_fe.status, "skipped");
    assert_eq!(t_after.status, "completed");
    let after_out: Value = serde_json::from_str(t_after.outputs_json.as_deref().unwrap()).unwrap();
    assert!(after_out["stdout_tail"]
        .as_str()
        .unwrap_or("")
        .contains("AFTER_SKIP_OK"));
}

#[tokio::test]
async fn template_context_seeds_loop_outputs_for_skipped_and_completed_loops() {
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-loop-output-seeding");
    let agent_id = create_dummy_agent(&db, "Loop Output Seeding Agent").await;

    let project = service::create_project(
        &db,
        "Loop Output Seeding Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Loop Output Seeding Session".into(),
        Some(agent_id.clone()),
    )
    .await
    .expect("create session");

    let yaml_wf = r#"apiVersion: helix.workflow/v1
id: loop-output-seeding-parity
name: Loop Output Seeding Parity
version: 1
mode: strict
stages:
  - id: review
    name: Review
    steps:
      - id: review_loop
        kind: loop
        title: Review Loop
        maxIterations: 1
        onExhausted: human_gate
        outputs:
          change_note:
            type: string
            required: false
        evaluator:
          prompt: "Review"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            confidence:
              type: string
              required: false
        fixer:
          prompt: "Fix"
"#;

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml_wf.to_string(),
        },
    )
    .await
    .expect("save workflow");

    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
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
    .expect("compile workflow");

    let loop_idx = tasks
        .iter()
        .position(|t| t.task_key == "review_loop")
        .expect("review_loop task");
    let builtin_keys = [
        "verdict",
        "passed",
        "exhausted",
        "findings",
        "iterations",
        "iterationsUsed",
        "iterations_used",
        "maxIterations",
        "history",
        "telemetry",
        "totalDurationMs",
        "lastPostFixCheck",
    ];
    let gate_keys = ["decision", "note", "resolvedAt", "approvedByHuman"];

    // Skipped loop: every validator-allowed built-in/gate output plus schema fields seed Null.
    let mut skipped_tasks = tasks.clone();
    skipped_tasks[loop_idx].status = "skipped".to_string();
    skipped_tasks[loop_idx].outputs_json = None;
    let ctx_skipped = TemplateContext::from_run_and_tasks(&run, &skipped_tasks, None);
    for key in builtin_keys.iter().chain(gate_keys.iter()) {
        let rendered = interpolate_template(
            &format!("${{{{ steps.review_loop.outputs.{} }}}}", key),
            &ctx_skipped,
        )
        .unwrap_or_else(|e| panic!("skipped loop output '{}' must resolve: {}", key, e));
        assert_eq!(
            rendered, "",
            "skipped loop output '{}' should render empty for null",
            key
        );
    }
    assert!(
        evaluate_when_expr(
            "${{ steps.review_loop.outputs.lastPostFixCheck == null && steps.review_loop.outputs.lastPostFixCheck.passed == null && steps.review_loop.outputs.confidence == null }}",
            &ctx_skipped
        )
        .unwrap()
    );

    // Completed loop whose persisted outputs omit lastPostFixCheck/gate fields still resolves
    // those allowed references as Null via template seeding.
    let mut completed_tasks = tasks.clone();
    completed_tasks[loop_idx].status = "completed".to_string();
    completed_tasks[loop_idx].outputs_json = Some(
        json!({
            "verdict": "APPROVE",
            "passed": true,
            "exhausted": false,
            "findings": [],
            "iterations": 1,
            "iterationsUsed": 1,
            "iterations_used": 1,
            "maxIterations": 1,
            "history": [],
            "telemetry": {},
            "totalDurationMs": 0
        })
        .to_string(),
    );
    let ctx_completed = TemplateContext::from_run_and_tasks(&run, &completed_tasks, None);
    assert_eq!(
        interpolate_template(
            "Verdict=${{ steps.review_loop.outputs.verdict }} Passed=${{ steps.review_loop.outputs.passed }} Confidence=[${{ steps.review_loop.outputs.confidence }}] Note=[${{ steps.review_loop.outputs.change_note }}]",
            &ctx_completed,
        )
        .unwrap(),
        "Verdict=APPROVE Passed=true Confidence=[] Note=[]"
    );
    assert!(
        evaluate_when_expr(
            "${{ steps.review_loop.outputs.lastPostFixCheck == null && steps.review_loop.outputs.lastPostFixCheck.passed == null && steps.review_loop.outputs.decision == null && steps.review_loop.outputs.note == null && steps.review_loop.outputs.resolvedAt == null && steps.review_loop.outputs.approvedByHuman == null && steps.review_loop.outputs.confidence == null && steps.review_loop.outputs.change_note == null }}",
            &ctx_completed
        )
        .unwrap()
    );

    // Seeded key parity between skipped and completed loop contexts.
    let skipped_map = ctx_skipped
        .steps
        .get("review_loop")
        .expect("skipped loop outputs");
    let completed_map = ctx_completed
        .steps
        .get("review_loop")
        .expect("completed loop outputs");
    for key in builtin_keys.iter().chain(gate_keys.iter()) {
        assert!(
            skipped_map.contains_key(*key),
            "skipped loop context missing key '{}'",
            key
        );
        assert!(
            completed_map.contains_key(*key),
            "completed loop context missing key '{}'",
            key
        );
    }
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    // Query the process directly instead of spawning `tasklist`, which is slow and
    // unreliable when the host is saturated by the rest of the integration suite.
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;
        fn GetExitCodeProcess(h_process: *mut c_void, lp_exit_code: *mut u32) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(p) = i32::try_from(pid) else {
        return false;
    };
    if p <= 0 {
        return false;
    }
    // `kill(pid, 0)` returns 0 if process exists (or -1 with EPERM); ESRCH means dead.
    let rc = unsafe { kill(p, 0) };
    if rc == 0 {
        return true;
    }
    let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
    // ESRCH is 3 on Linux & macOS
    errno != 3
}

#[cfg(windows)]
fn cmd_spawn_grandchild_sleep(pid_file: &std::path::Path) -> String {
    let escaped = pid_file.to_string_lossy().replace('\'', "''");
    format!(
        "$p = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 30' -WindowStyle Hidden -PassThru; Set-Content -Path '{}' -Value $p.Id; Start-Sleep -Seconds 30",
        escaped
    )
}

#[cfg(not(windows))]
fn cmd_spawn_grandchild_sleep(pid_file: &std::path::Path) -> String {
    let escaped = pid_file.to_string_lossy().replace('\'', "'\\''");
    format!("sleep 30 & echo $! > '{}'; wait", escaped)
}

async fn wait_for_pid_file(pid_file: &std::path::Path, max_wait: Duration) -> u32 {
    let deadline = Instant::now() + max_wait;
    loop {
        if let Ok(raw) = fs::read_to_string(pid_file) {
            if let Ok(pid) = raw.trim().parse::<u32>() {
                if pid > 0 {
                    return pid;
                }
            }
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for grandchild PID file {}",
            pid_file.display()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn assert_pid_terminated(pid: u32, context: &str) {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if !is_pid_alive(pid) {
            return;
        }
        if Instant::now() >= deadline {
            panic!(
                "grandchild PID {} is still alive after {} (orphan process leak)",
                pid, context
            );
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
async fn shell_check_terminates_grandchild_process_tree_on_timeout_and_abort() {
    let temp = TempDir::new("helix-wf-proc-tree");

    // Case A: Timeout kills both the shell AND its grandchild process
    let timeout_pid_file = temp.path.join("grandchild-timeout.pid");
    let timeout_cmd = cmd_spawn_grandchild_sleep(&timeout_pid_file);
    let cwd_str = temp.path.to_string_lossy().to_string();
    // Give the shell 2s so PowerShell has time to spawn the grandchild and write its PID before timeout
    let timeout_res = run_shell_check_command(&timeout_cmd, Some(&cwd_str), 2).await;
    assert!(timeout_res.timed_out, "expected shell check to time out");
    if let Ok(raw) = fs::read_to_string(&timeout_pid_file) {
        if let Ok(gc_pid) = raw.trim().parse::<u32>() {
            assert_pid_terminated(gc_pid, "shell check timeout").await;
        }
    }

    // Case B: Future abort/drop (simulating cancel_teamwork_run / retry_teamwork_task) kills grandchild
    let abort_pid_file = temp.path.join("grandchild-abort.pid");
    let abort_cmd = cmd_spawn_grandchild_sleep(&abort_pid_file);
    let cwd_clone = cwd_str.clone();
    let handle = tokio::spawn(async move {
        run_shell_check_command(&abort_cmd, Some(&cwd_clone), 120).await
    });
    let gc_pid = wait_for_pid_file(&abort_pid_file, Duration::from_secs(60)).await;
    handle.abort();
    let _ = handle.await;
    assert_pid_terminated(gc_pid, "shell check future abort/drop").await;
}

#[tokio::test]
async fn rework_clears_downstream_outputs_persists_worker_node_id_and_caps_nfa() {
    // 1. NFA instruction cap prevents exponential nested quantifier amplification
    let started = Instant::now();
    let hostile_pattern = "(((a{0,64}){0,64}){0,64})";
    assert!(!match_output_pattern(hostile_pattern, "aaaaaaaaaa"));
    assert!(
        match_output_pattern(hostile_pattern, hostile_pattern),
        "exceeded NFA cap should fall back cleanly to literal substring matching"
    );
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "NFA cap fallback must complete immediately, took {:?}",
        started.elapsed()
    );

    // 2. worker_node_id is persisted on teamwork_runs & downstream rework reset clears outputs_json
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-hardening");
    let agent_id = create_dummy_agent(&db, "Hardening Agent").await;

    let project = service::create_project(
        &db,
        "Hardening Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Hardening Session".into(),
        Some(agent_id.clone()),
    )
    .await
    .expect("create session");

    let secret_store = SecretStore::with_master_key([9u8; 32], SecretKeySource::Ephemeral);
    let worker = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "Linux Hardening Node".into(),
            kind: "remote_helix".into(),
            url: "http://127.0.0.1:49999".into(),
            auth_token: Some("tok".into()),
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec![],
            default_agent_connection_id: None,
            config_json: "{}".into(),
            propagate_skills: false,
            enabled: true,
        },
    )
    .await
    .expect("create worker node");

    let yaml_wf = format!(
        r#"apiVersion: helix.workflow/v1
id: hardening-flow
name: Hardening Flow
version: 1
mode: strict
stages:
  - id: s1
    name: Step 1
    steps:
      - id: build
        kind: agent
        title: Build
        role: implementer
        prompt: "Build it"
  - id: s2
    name: Step 2
    steps:
      - id: verify
        kind: check
        title: Verify
        command: "{echo_ok}"
        expect: exit_0
        onFail:
          routeTo: build
          maxIterations: 2
"#,
        echo_ok = cmd_echo_stdout("OK"),
    );

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: yaml_wf,
        },
    )
    .await
    .expect("save workflow");

    let (run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: None,
            worker_node_id: Some(worker.name.clone()),
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("compile workflow");

    // `worker_node_id` must be persisted on `teamwork_runs`
    assert_eq!(
        run.worker_node_id.as_deref(),
        Some(worker.id.as_str()),
        "teamwork_runs.worker_node_id must persist the resolved run-level worker node ID"
    );

    // Seed stale `outputs_json` on downstream `verify` task and trigger rework routing back to `build`
    let build_task = tasks.iter().find(|t| t.task_key == "build").unwrap();
    let verify_task = tasks.iter().find(|t| t.task_key == "verify").unwrap();
    sqlx::query("UPDATE teamwork_tasks SET status = 'completed' WHERE id = ?")
        .bind(&build_task.id)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE teamwork_tasks SET status = 'needs_rework', outputs_json = ?, rework_feedback = ? WHERE id = ?",
    )
    .bind(json!({ "passed": true, "exit_code": 0 }).to_string())
    .bind(json!({ "targetTaskKey": "build", "feedback": "Fix build" }).to_string())
    .bind(&verify_task.id)
    .execute(&db)
    .await
    .unwrap();

    let rerouted = handle_worker_rework_or_failure(&db, None, &verify_task.id)
        .await
        .expect("rework routing");
    assert!(rerouted);

    let snap = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("snapshot");
    let reset_verify = snap.tasks.iter().find(|t| t.task_key == "verify").unwrap();
    assert_eq!(reset_verify.status, "pending");
    assert!(
        reset_verify.outputs_json.is_none(),
        "stale downstream outputs_json must be cleared to NULL on rework reset, got: {:?}",
        reset_verify.outputs_json
    );
}

#[tokio::test]
async fn loop_compiler_resolves_fixer_pass_when_clamping_bindings_and_blueprints() {
    let db = init_memory_db().await.expect("init db");
    let temp_proj = TempDir::new("helix-wf-loop-compile");
    let secret_store = SecretStore::with_master_key([9u8; 32], SecretKeySource::Ephemeral);

    let agent_default = create_dummy_agent(&db, "Loop Default Agent").await;
    let agent_reviewer = create_dummy_agent(&db, "Loop Reviewer Agent").await;
    let agent_fixer = create_dummy_agent(&db, "Loop Fixer Agent").await;

    let remote_node = create_worker_node(
        &db,
        &secret_store,
        UpsertWorkerNodeInput {
            name: "loop-remote-1".into(),
            kind: "remote_helix".into(),
            url: "http://127.0.0.1:49998".into(),
            auth_token: Some("tok-loop".into()),
            device_id: None,
            pairing_code: None,
            environment_id: None,
            max_permission_mode: None,
            labels: vec!["linux".into()],
            default_agent_connection_id: None,
            config_json: "{}".into(),
            propagate_skills: false,
            enabled: true,
        },
    )
    .await
    .expect("create remote worker node");

    let project = service::create_project(
        &db,
        "Loop Compile Project".into(),
        String::new(),
        String::new(),
        temp_proj.path.to_string_lossy().to_string(),
        Some(agent_default.clone()),
        None,
        None,
    )
    .await
    .expect("create project");

    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Loop Compile Session".into(),
        Some(agent_default.clone()),
    )
    .await
    .expect("create session");

    let preset = create_team_preset(
        &db,
        TeamPresetInput {
            name: "Loop Squad".into(),
            description: "Role bindings for loop evaluator & fixer".into(),
            project_id: Some(project.id.clone()),
            roles: vec![
                TeamRoleConfig {
                    role: "reviewer".into(),
                    label: "Reviewer".into(),
                    agent_connection_id: Some(agent_reviewer.clone()),
                    agent_kind: None,
                    agent_name: None,
                    config_options: HashMap::from([(
                        "model".to_string(),
                        "reviewer-model".to_string(),
                    )]),
                    instructions: "Review carefully.".into(),
                    enabled: true,
                    target_node_id: Some(remote_node.id.clone()),
                },
                TeamRoleConfig {
                    role: "implementer".into(),
                    label: "Implementer".into(),
                    agent_connection_id: Some(agent_fixer.clone()),
                    agent_kind: None,
                    agent_name: None,
                    config_options: HashMap::from([(
                        "model".to_string(),
                        "fixer-model".to_string(),
                    )]),
                    instructions: "Fix findings cleanly.".into(),
                    enabled: true,
                    target_node_id: None,
                },
            ],
            max_parallel_workers: 3,
            max_retries: 2,
            auto_run_plan: true,
            auto_approve_workers: true,
            auto_merge_worktrees: true,
            is_default: false,
        },
    )
    .await
    .expect("create loop preset");

    let loop_yaml = r#"apiVersion: helix.workflow/v1
id: bounded-loop-compile
name: Bounded Loop Compile
version: 1
mode: strict
bindingPolicy: fallback
team:
  preset: loop-squad
stages:
  - id: review_stage
    name: Review & Fix Loop
    steps:
      - id: review_fix_step
        kind: loop
        title: Review & Fix Cycle
        maxIterations: 4
        passWhen: "${{ loop.lastEvaluatorOutputs.verdict == 'APPROVE' }}"
        evaluator:
          role: reviewer
          configOptions:
            thought_level: high
          prompt: "Evaluate iter ${{ loop.iteration }}/${{ loop.maxIterations }} prev=${{ loop.previousFindings }}"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
            findings:
              type: string_array
              required: false
        fixer:
          role: implementer
          prompt: "Fix iter ${{ loop.iteration }}: ${{ loop.previousFindings }} stderr=${{ loop.previousCheckStderr }}"
        postFixCheck:
          title: Build Shell Check
          command: "exit 0"
          expect: exit_0
          targetNodeId: "loop-remote-1"
"#;

    let saved = save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(project.id.clone()),
            slug: None,
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: loop_yaml.to_string(),
        },
    )
    .await
    .expect("save loop workflow");

    let mut run_opts = BTreeMap::new();
    run_opts.insert("effort".to_string(), "medium".to_string());

    let (_run, tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: saved.summary.workflow_id.clone(),
            inputs: BTreeMap::new(),
            project_id: Some(project.id.clone()),
            preset_id: Some(preset.id.clone()),
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: Some(run_opts),
            binding_policy_override: None,
            working_dir: None,
        },
    )
    .await
    .expect("compile loop workflow");

    assert_eq!(tasks.len(), 1);
    let task = &tasks[0];
    assert_eq!(task.task_key, "review_fix_step");
    assert_eq!(task.node_kind, "loop");
    assert!(!task.use_worktree, "parent loop task must keep use_worktree = false");
    assert_eq!(task.loop_group_id.as_deref(), Some("review_fix_step"));
    assert_eq!(task.loop_iteration, 0);
    assert_eq!(task.loop_max_iterations, Some(4));

    let cfg = parse_workflow_node_config(task.node_config_json.as_deref())
        .expect("parse loop WorkflowNodeConfig");
    assert_eq!(cfg.loop_group_id.as_deref(), Some("review_fix_step"));
    assert_eq!(cfg.max_iterations, Some(4));
    assert_eq!(
        cfg.pass_when.as_deref(),
        Some("${{ loop.lastEvaluatorOutputs.verdict == 'APPROVE' }}")
    );
    assert_eq!(cfg.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));

    let ev = cfg.evaluator.expect("resolved evaluator");
    assert_eq!(ev.role.as_deref(), Some("reviewer"));
    assert_eq!(ev.use_worktree, Some(false));
    // Preset role target is remote: coordinator-local pin converts to logical name, model
    // is preserved raw with no local canonicalization; non-model options still merge.
    assert_eq!(ev.agent_connection_id, None);
    assert_eq!(ev.agent_name.as_deref(), Some("Loop Reviewer Agent"));
    assert_eq!(ev.target_node_id.as_deref(), Some(remote_node.id.as_str()));
    assert_eq!(ev.model.as_deref(), Some("reviewer-model"));
    assert_eq!(ev.config_options.get("model"), None);
    assert_eq!(ev.config_options.get("thought_level").map(String::as_str), Some("high"));
    assert_eq!(ev.config_options.get("effort").map(String::as_str), Some("medium"));

    let fixer = cfg.optimizer.expect("resolved optimizer/fixer");
    assert_eq!(fixer.role.as_deref(), Some("implementer"));
    assert_eq!(fixer.use_worktree, Some(true));
    assert_eq!(fixer.agent_connection_id.as_deref(), Some(agent_fixer.as_str()));
    assert_eq!(fixer.target_node_id, None);
    assert_eq!(fixer.config_options.get("model").map(String::as_str), Some("fixer-model"));
    assert_eq!(fixer.config_options.get("effort").map(String::as_str), Some("medium"));

    let pfc = cfg.post_fix_check.expect("resolved post_fix_check");
    assert_eq!(pfc.target_node_id.as_deref(), Some(remote_node.id.as_str()));

    // Verify WorkflowNodeConfig JSON deserializes `"fixer"` and `"pass_when"` aliases too
    let aliased_cfg = parse_workflow_node_config(Some(
        &json!({
            "stageId": "s",
            "stageName": "S",
            "pass_when": "loop.lastEvaluatorOutputs.verdict == 'APPROVE'",
            "fixer": { "prompt": "Fix it" }
        })
        .to_string(),
    ))
    .expect("aliased WorkflowNodeConfig");
    assert_eq!(
        aliased_cfg.pass_when.as_deref(),
        Some("loop.lastEvaluatorOutputs.verdict == 'APPROVE'")
    );
    assert_eq!(
        aliased_cfg.optimizer.as_ref().map(|o| o.prompt.as_str()),
        Some("Fix it")
    );

    // Clamping invariants (1..=10, default 3)
    assert_eq!(clamp_loop_max_iterations(None), 3);
    assert_eq!(clamp_loop_max_iterations(Some(0)), 1);
    assert_eq!(clamp_loop_max_iterations(Some(1)), 1);
    assert_eq!(clamp_loop_max_iterations(Some(10)), 10);
    assert_eq!(clamp_loop_max_iterations(Some(99)), 10);

    // Built-in feature-ship & pr-review-fix blueprints compile with loop_max_iterations = Some(3)
    let mut pr_inputs = BTreeMap::new();
    pr_inputs.insert("pr_number".into(), json!("#369"));
    let (_pr_run, pr_tasks) = compile_and_persist_workflow_run(
        None,
        &db,
        &StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: "builtin:pr-review-fix".into(),
            inputs: pr_inputs,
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
    .expect("compile builtin:pr-review-fix");
    let pr_loop = pr_tasks
        .iter()
        .find(|t| t.task_key == "resolve_findings")
        .expect("pr-review-fix loop task");
    assert_eq!(pr_loop.node_kind, "loop");
    assert_eq!(pr_loop.loop_group_id.as_deref(), Some("resolve_findings"));
    assert_eq!(pr_loop.loop_iteration, 0);
    assert_eq!(pr_loop.loop_max_iterations, Some(3));
    assert!(!pr_loop.use_worktree);
    let pr_loop_cfg = parse_workflow_node_config(pr_loop.node_config_json.as_deref()).unwrap();
    assert_eq!(pr_loop_cfg.max_iterations, Some(3));
    assert_eq!(pr_loop_cfg.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
    assert_eq!(
        pr_loop_cfg.evaluator.as_ref().and_then(|e| e.use_worktree),
        Some(false)
    );
    assert_eq!(
        pr_loop_cfg.optimizer.as_ref().and_then(|o| o.use_worktree),
        Some(true)
    );

    // TemplateLoopContext iteration 1 defaults (empty array / empty string / null) vs iteration 2+
    let mut iter1_ctx = TemplateContext::new(BTreeMap::new(), TemplateRunContext::default());
    iter1_ctx.loop_ctx = Some(TemplateLoopContext {
        iteration: 1,
        max_iterations: 3,
        ..Default::default()
    });
    let rendered_iter1 = interpolate_template(
        "iter=${{ loop.iteration }}/${{ loop.maxIterations }} prev=[${{ loop.previousFindings }}] stderr=[${{ loop.previousCheckStderr }}] lastStderr=[${{ loop.lastCheckStderr }}] exit=[${{ loop.lastCheckExitCode }}] evFindings=[${{ loop.lastEvaluatorOutputs.findings }}] pfcStderr=[${{ loop.lastPostFixCheck.stderr_tail }}]",
        &iter1_ctx,
    )
    .expect("iteration 1 loop context should interpolate cleanly without errors");
    assert_eq!(
        rendered_iter1,
        "iter=1/3 prev=[] stderr=[] lastStderr=[] exit=[] evFindings=[] pfcStderr=[]"
    );
    assert!(!evaluate_when_expr("loop.previousFindings", &iter1_ctx).unwrap());
    assert!(!evaluate_when_expr("loop.previousCheckStderr", &iter1_ctx).unwrap());
    assert!(!evaluate_when_expr("loop.lastCheckExitCode != null", &iter1_ctx).unwrap());

    // Iteration 2+ populates findings, stderr, exit code, and evaluates passWhen cleanly
    let mut iter2_ctx = TemplateContext::new(BTreeMap::new(), TemplateRunContext::default());
    iter2_ctx.loop_ctx = Some(TemplateLoopContext {
        iteration: 2,
        max_iterations: 3,
        last_evaluator_outputs: BTreeMap::from([
            ("verdict".into(), json!("APPROVE")),
            ("findings".into(), json!(["src/lib.rs:10 missing check"])),
        ]),
        last_post_fix_check: BTreeMap::from([
            ("exit_code".into(), json!(1)),
            ("stderr_tail".into(), json!("error[E0308]: mismatched types")),
        ]),
        ..Default::default()
    });
    let rendered_iter2 = interpolate_template(
        "prev=${{ loop.previousFindings }}|stderr=${{ loop.previousCheckStderr }}|lastStderr=${{ loop.lastCheckStderr }}|exit=${{ loop.lastCheckExitCode }}",
        &iter2_ctx,
    )
    .expect("iteration 2 loop context interpolation");
    assert_eq!(
        rendered_iter2,
        "prev=src/lib.rs:10 missing check|stderr=error[E0308]: mismatched types|lastStderr=error[E0308]: mismatched types|exit=1"
    );
    assert!(evaluate_when_expr(
        "${{ loop.lastEvaluatorOutputs.verdict == 'APPROVE' }}",
        &iter2_ctx
    )
    .unwrap());
    assert!(evaluate_when_expr("loop.lastCheckExitCode == 1", &iter2_ctx).unwrap());
}
