use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::{json, Value};
use sqlx::query;

use helix_core::acp::protocol::{ConfigOptionChoice, SessionConfigOption};
use helix_core::db::{init_memory_db, Db};
use helix_core::models::AgentConnection;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager};
use helix_core::teamwork::engine::{execute_teamwork_dag, resolve_workflow_gate};
use helix_core::teamwork::{
    get_teamwork_run_snapshot, ResolveWorkflowGateInput, TeamworkRunSnapshot,
    WorkflowGatePayload,
};
use helix_core::workflows::{
    compile_and_persist_workflow_run_detailed, discover_workflows, parse_workflow_node_config,
    preview_workflow_run, validate_and_resolve_inputs, validate_workflow_with_db_scoped,
    CheckExpectation, StartWorkflowRunInput, WorkflowBindingPolicy, WorkflowFormat,
    WorkflowSourceKind, WorkflowTargetScope,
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
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates dir")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn choice(value: &str, name: &str) -> ConfigOptionChoice {
    ConfigOptionChoice {
        value: value.to_string(),
        name: name.to_string(),
        description: None,
        group: None,
    }
}

const DSH_HOMELAB_AUTO: &str = r#"["homelab","auto"]"#;

fn dsh_catalog() -> Vec<SessionConfigOption> {
    vec![
        SessionConfigOption {
            id: "model".to_string(),
            name: "Model".to_string(),
            category: Some("model".to_string()),
            kind: "select".to_string(),
            current_value: DSH_HOMELAB_AUTO.to_string(),
            options: vec![
                choice(DSH_HOMELAB_AUTO, "Auto (Homelab)"),
                choice(r#"["nvidia","foo-x"]"#, "Nvidia Foo X"),
            ],
        },
        SessionConfigOption {
            id: "reasoning_effort".to_string(),
            name: "Reasoning effort".to_string(),
            category: Some("thought_level".to_string()),
            kind: "select".to_string(),
            current_value: "high".to_string(),
            options: vec![
                choice("off", "Off"),
                choice("low", "Low"),
                choice("high", "High"),
                choice("max", "Max"),
            ],
        },
    ]
}

async fn seed_dsh_agent(db: &Db) -> AgentConnection {
    let agent = service::create_agent_connection_with_kind(
        db,
        "DeepSeek Harness".to_string(),
        "stdio".to_string(),
        json!({ "command": "dsh", "args": ["--profile", "acp"] }).to_string(),
        None,
        Some("deepseek-harness".to_string()),
    )
    .await
    .expect("create DeepSeek Harness agent connection");
    let options_json = serde_json::to_string(&dsh_catalog()).expect("serialize DSH catalog");
    query(
        "INSERT INTO agent_config_catalogs \
         (agent_connection_id, options_json, available_commands_json, supports_images, supports_mcp_http, probe_cwd, fingerprint, fetched_at_ms) \
         VALUES (?, ?, '[]', 0, 0, '', 'test-fingerprint', 1) \
         ON CONFLICT(agent_connection_id) DO UPDATE SET \
         options_json = excluded.options_json, available_commands_json = excluded.available_commands_json, \
         supports_images = excluded.supports_images, supports_mcp_http = excluded.supports_mcp_http, \
         probe_cwd = excluded.probe_cwd, fingerprint = excluded.fingerprint, fetched_at_ms = excluded.fetched_at_ms",
    )
    .bind(&agent.id)
    .bind(&options_json)
    .execute(db)
    .await
    .expect("seed DSH catalog");
    agent
}

#[cfg(windows)]
fn cmd_echo_stdout(text: &str) -> String {
    format!("Write-Output '{}'", text.replace('\'', "''"))
}

#[cfg(not(windows))]
fn cmd_echo_stdout(text: &str) -> String {
    format!("printf '%s\\n' '{}'", text.replace('\'', "'\\''"))
}

fn new_test_acp_manager() -> Arc<AcpSessionManager> {
    let store = Arc::new(SecretStore::with_master_key(
        [0x66; 32],
        SecretKeySource::Ephemeral,
    ));
    Arc::new(AcpSessionManager::with_secret_store(store))
}

async fn wait_for_run_status(
    db: &Db,
    run_id: &str,
    expected: &[&str],
    timeout_secs: u64,
) -> TeamworkRunSnapshot {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let snap = get_teamwork_run_snapshot(db, run_id.to_string())
            .await
            .expect("get run snapshot");
        if expected.contains(&snap.run.status.as_str()) {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for run {} to reach {:?}; current status={}",
            run_id,
            expected,
            snap.run.status
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn repo_quality_workflows_validate_and_compile_on_deepseek_harness_homelab_stack() {
    let db = init_memory_db().await.expect("init memory db");
    let dsh = seed_dsh_agent(&db).await;
    let root = repo_root();
    let temp_home = TempDir::new("helix-quality-home");

    let project = service::create_project(
        &db,
        "Helix Quality Repo".to_string(),
        String::new(),
        String::new(),
        root.to_string_lossy().to_string(),
        Some(dsh.id.clone()),
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Quality Pipeline E2E".to_string(),
        Some(dsh.id.clone()),
    )
    .await
    .expect("create session");

    let discovered = discover_workflows(&db, Some(&project.id), Some(&root), Some(&temp_home.path))
        .await
        .expect("discover repo workflows");

    let cases: Vec<(&str, BTreeMap<String, Value>, Vec<&str>)> = vec![
        (
            "feature-development",
            BTreeMap::from([
                ("issue".to_string(), json!("#999")),
                (
                    "goal".to_string(),
                    json!("Add quality pipeline workflows and e2e coverage"),
                ),
                ("include_backend".to_string(), json!(true)),
                ("include_ui".to_string(), json!(true)),
                ("open_pr".to_string(), json!(true)),
                ("target_branch".to_string(), json!("main")),
            ]),
            vec![
                "draft_spec",
                "approve_spec",
                "impl_backend",
                "impl_frontend",
                "check_node_deps",
                "check_backend",
                "check_frontend_typecheck",
                "check_frontend_tests",
                "check_frontend_build",
                "review_fix",
                "approve_delivery",
                "open_pr",
            ],
        ),
        (
            "release-qa",
            BTreeMap::from([
                ("release_version".to_string(), json!("v0.1.147")),
                (
                    "release_notes".to_string(),
                    json!("Quality pipeline release verification"),
                ),
            ]),
            vec![
                "check_repo_root",
                "check_git_clean",
                "check_diff_hygiene",
                "check_node_deps",
                "check_frontend_typecheck",
                "check_frontend_tests",
                "check_frontend_build",
                "check_rust_core_server",
                "qa_dogfood",
                "qa_fix_loop",
                "approve_release",
                "release_handoff",
            ],
        ),
    ];

    for (slug, inputs, expected_task_keys) in cases {
        let path = root
            .join(".helix")
            .join("workflows")
            .join(format!("{}.yaml", slug));
        let raw = fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("read {}: {}", path.display(), e));

        // Repo-scope DB-aware validation against the documented DeepSeek Harness/homelab stack must
        // be completely clean: no errors, no portability warnings, no fallback warnings.
        let validation = validate_workflow_with_db_scoped(
            &db,
            &raw,
            Some(WorkflowFormat::Yaml),
            Some(&project.id),
            Some(WorkflowTargetScope::Repo),
            Some(WorkflowSourceKind::Repo),
        )
        .await;
        assert!(
            validation.valid,
            "repo-scope validation failed for '{}': {:?}",
            slug, validation.diagnostics
        );
        assert!(
            validation.diagnostics.is_empty(),
            "expected zero repo-scope diagnostics for '{}', got: {:?}",
            slug,
            validation.diagnostics
        );
        let def = validation
            .definition
            .expect("validated workflow must include a definition");

        let repo_id = format!("repo:{}", slug);
        let expected_rel = format!(".helix/workflows/{}.yaml", slug);
        let repo_rec = discovered
            .iter()
            .find(|r| r.summary.workflow_id == repo_id)
            .unwrap_or_else(|| panic!("expected discovered repo workflow '{}'", repo_id));
        assert_eq!(repo_rec.summary.source_kind, WorkflowSourceKind::Repo);
        assert!(repo_rec.summary.valid);
        assert!(
            repo_rec.summary.diagnostics.is_empty(),
            "'{}' discovery diagnostics: {:?}",
            slug,
            repo_rec.summary.diagnostics
        );
        assert_eq!(
            repo_rec.summary.binding_policy,
            WorkflowBindingPolicy::Fallback
        );
        assert_eq!(
            repo_rec.summary.relative_path.as_deref(),
            Some(expected_rel.as_str())
        );

        let resolved_inputs = validate_and_resolve_inputs(&def, &inputs, None)
            .unwrap_or_else(|e| panic!("input resolution failed for '{}': {}", slug, e));
        assert!(!resolved_inputs.is_empty());

        let launch_input = StartWorkflowRunInput {
            session_id: session.id.clone(),
            workflow_id: repo_id.clone(),
            inputs: inputs.clone(),
            project_id: Some(project.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        };

        let preview = preview_workflow_run(&db, &launch_input).await;
        assert_eq!(preview.policy, WorkflowBindingPolicy::Fallback);
        assert!(
            !preview.requires_fallback_confirmation,
            "'{}' preview must resolve cleanly on the DeepSeek Harness stack",
            slug
        );
        assert!(
            preview.errors.is_empty(),
            "'{}' preview errors: {:?}",
            slug,
            preview.errors
        );
        assert!(
            preview.binding_warnings.is_empty(),
            "'{}' preview warnings: {:?}",
            slug,
            preview.binding_warnings
        );
        assert!(!preview.binding_report.is_empty());
        for entry in &preview.binding_report {
            assert_eq!(
                entry.agent.resolved_id.as_deref(),
                Some(dsh.id.as_str()),
                "'{}' actor {} should resolve DeepSeek Harness",
                slug,
                entry.actor
            );
            assert_eq!(
                entry.agent.resolved_kind.as_deref(),
                Some("deepseek-harness"),
                "'{}' actor {} kind",
                slug,
                entry.actor
            );
            assert_eq!(
                entry.model.resolved_value.as_deref(),
                Some(DSH_HOMELAB_AUTO),
                "'{}' actor {} model",
                slug,
                entry.actor
            );
            assert!(
                entry.warnings.is_empty(),
                "'{}' actor {} warnings: {:?}",
                slug,
                entry.actor,
                entry.warnings
            );
        }

        let (_run, _tasks, plan) =
            compile_and_persist_workflow_run_detailed(None, &db, &launch_input)
                .await
                .unwrap_or_else(|e| panic!("compile failed for '{}': {:?}", slug, e));
        assert_eq!(plan.workflow_slug, slug);
        assert!(
            plan.binding_warnings.is_empty(),
            "'{}' compile binding warnings: {:?}",
            slug,
            plan.binding_warnings
        );

        let by_key: BTreeMap<&str, _> = plan
            .tasks
            .iter()
            .map(|task| (task.task_key.as_str(), task))
            .collect();
        for key in expected_task_keys {
            assert!(
                by_key.contains_key(key),
                "'{}' compiled plan missing task '{}'",
                slug,
                key
            );
        }

        // Every compiled agent/loop task must carry the resolved DeepSeek Harness
        // connection and the canonical DSH model config option (no silent drop during
        // compile) without pinning an unsupported thinking option.
        for task in &plan.tasks {
            if matches!(task.node_kind.as_str(), "agent" | "loop") {
                assert_eq!(
                    task.agent_connection_id.as_deref(),
                    Some(dsh.id.as_str()),
                    "'{}' task '{}' agent",
                    slug,
                    task.task_key
                );
                let opts: BTreeMap<String, String> =
                    serde_json::from_str(&task.config_options_json)
                        .expect("parse compiled task config options");
                assert_eq!(
                    opts.get("model").map(String::as_str),
                    Some(DSH_HOMELAB_AUTO),
                    "'{}' task '{}' model config option",
                    slug,
                    task.task_key
                );
                assert!(
                    opts.get("thinking").is_none() && opts.get("reasoning_effort").is_none(),
                    "'{}' task '{}' must not pin a thinking/reasoning option the DSH homelab model rejects",
                    slug,
                    task.task_key
                );
            }
        }

        let loop_task = plan
            .tasks
            .iter()
            .find(|task| task.node_kind == "loop")
            .expect("compiled plan must include a loop task");
        let loop_cfg = parse_workflow_node_config(Some(&loop_task.node_config_json))
            .expect("parse compiled loop node config");
        assert_eq!(loop_cfg.max_iterations, Some(3));
        let evaluator = loop_cfg.evaluator.as_ref().expect("resolved evaluator");
        let optimizer = loop_cfg.optimizer.as_ref().expect("resolved optimizer");
        assert_eq!(evaluator.model.as_deref(), Some(DSH_HOMELAB_AUTO));
        assert_eq!(optimizer.model.as_deref(), Some(DSH_HOMELAB_AUTO));
        assert!(
            evaluator.config_options.get("thinking").is_none()
                && evaluator.config_options.get("reasoning_effort").is_none()
        );
        assert!(
            optimizer.config_options.get("thinking").is_none()
                && optimizer.config_options.get("reasoning_effort").is_none()
        );
        assert!(loop_cfg.post_fix_check.is_some());

        match slug {
            "feature-development" => {
                let gate_cfg = parse_workflow_node_config(Some(
                    by_key["approve_delivery"].node_config_json.as_str(),
                ))
                .expect("parse feature-development final gate config");
                assert_eq!(
                    gate_cfg.preview_artifacts,
                    vec![
                        "${{ steps.draft_spec.outputs.spec_path }}".to_string(),
                        "${{ steps.impl_frontend.outputs.screenshots }}".to_string()
                    ]
                );
                let actions = gate_cfg.actions.expect("compiled final gate actions");
                assert_eq!(
                    actions.rework.and_then(|a| a.route_to).as_deref(),
                    Some("draft_spec")
                );
                assert_eq!(
                    by_key["check_frontend_typecheck"].depends_on,
                    vec!["check_node_deps".to_string()]
                );
                assert_eq!(
                    by_key["check_frontend_tests"].depends_on,
                    vec!["check_frontend_typecheck".to_string()]
                );
                assert_eq!(
                    by_key["check_frontend_build"].depends_on,
                    vec!["check_frontend_tests".to_string()]
                );
                assert!(by_key["open_pr"]
                    .depends_on
                    .contains(&"approve_delivery".to_string()));
                let open_pr_prompt = by_key["open_pr"].description.as_str();
                assert!(open_pr_prompt.contains("Do NOT auto-merge"));
            }
            "release-qa" => {
                let gate_cfg = parse_workflow_node_config(Some(
                    by_key["approve_release"].node_config_json.as_str(),
                ))
                .expect("parse release-qa final gate config");
                assert!(gate_cfg
                    .preview_artifacts
                    .contains(&"${{ steps.qa_dogfood.outputs.report_path }}".to_string()));
                assert!(gate_cfg
                    .preview_artifacts
                    .contains(&"${{ steps.qa_dogfood.outputs.evidence_paths }}".to_string()));
                let actions = gate_cfg.actions.expect("compiled release gate actions");
                assert_eq!(
                    actions.rework.and_then(|a| a.route_to).as_deref(),
                    Some("qa_dogfood")
                );
                assert_eq!(
                    by_key["check_frontend_typecheck"].depends_on,
                    vec!["check_node_deps".to_string()]
                );
                assert_eq!(
                    by_key["approve_release"].depends_on,
                    vec!["qa_fix_loop".to_string()]
                );
                assert_eq!(
                    by_key["release_handoff"].depends_on,
                    vec!["approve_release".to_string()]
                );
                assert!(
                    by_key["check_repo_root"].depends_on.is_empty(),
                    "check_repo_root must start the preflight stage with no deps"
                );
                assert_eq!(
                    by_key["check_git_clean"].depends_on,
                    vec!["check_repo_root".to_string()]
                );
                assert_eq!(
                    by_key["check_diff_hygiene"].depends_on,
                    vec!["check_repo_root".to_string()]
                );
                let clean_cfg = parse_workflow_node_config(Some(
                    by_key["check_git_clean"].node_config_json.as_str(),
                ))
                .expect("parse git-clean check config");
                assert_eq!(
                    clean_cfg.command.as_deref(),
                    Some("git status --porcelain --untracked-files=all")
                );
                assert_eq!(clean_cfg.expect, Some(CheckExpectation::OutputMatches));
                assert_eq!(clean_cfg.pattern.as_deref(), Some("^$"));
                // The QA dogfood prompt must embed the artifacts dir as a real template ref.
                assert!(by_key["qa_dogfood"].description.contains("${{ run.artifactsDir }}"));
            }
            _ => unreachable!(),
        }
    }
}

#[tokio::test]
async fn repo_scoped_workflow_gate_approval_completes_with_preview_and_handoff() {
    let db = init_memory_db().await.expect("init memory db");
    let acp = new_test_acp_manager();
    let workspace = TempDir::new("helix-quality-gate-smoke");
    let home = TempDir::new("helix-quality-gate-smoke-home");

    let workflows_dir = workspace.path.join(".helix").join("workflows");
    fs::create_dir_all(&workflows_dir).expect("create repo workflows dir");
    fs::write(
        workspace.path.join("qa-evidence.md"),
        "# QA Evidence\n\nPREVIEW_OK: all smoke paths passed.\n",
    )
    .expect("write QA evidence artifact");

    let preflight_cmd = cmd_echo_stdout("PREFLIGHT_OK");
    let silent_cmd = "exit 0".to_string();
    let handoff_cmd = cmd_echo_stdout(
        "DECISION=${{ steps.approve_release.outputs.decision }} TAG=${{ inputs.tag }}",
    );
    let yaml = format!(
        r#"apiVersion: helix.workflow/v1
id: qa-gate-smoke
name: Quality Gate Runtime Smoke
description: Preflight check -> durable human gate with preview artifact -> post-approval handoff
version: 1
category: release
mode: strict
inputs:
  tag:
    type: string
    label: Release Tag
    required: true
    primary: true
stages:
  - id: preflight
    name: Preflight
    steps:
      - id: preflight_check
        kind: check
        title: Preflight Check
        command: "{preflight_cmd}"
        expect: exit_0
        timeoutSeconds: 20
      - id: silent_clean_check
        kind: check
        title: Silent Clean Output Check
        command: "{silent_cmd}"
        expect: output_matches
        pattern: "^$"
        timeoutSeconds: 20
  - id: approval
    name: Release Approval
    steps:
      - id: approve_release
        kind: human_gate
        title: Approve Release ${{{{ inputs.tag }}}}
        prompt: |
          Preflight output: ${{{{ steps.preflight_check.outputs.stdout_tail }}}}
          Approve to complete the release handoff.
        previewArtifacts:
          - qa-evidence.md
        actions:
          approve:
            label: Approve Release
            next: continue
          rework:
            label: Re-run Preflight
            routeTo: preflight_check
          reject:
            label: Block Release
            next: cancel
        timeoutHours: 24
  - id: handoff
    name: Release Handoff
    steps:
      - id: handoff_check
        kind: check
        title: Post-Approval Handoff
        command: "{handoff_cmd}"
        expect: exit_0
        timeoutSeconds: 20
"#,
        preflight_cmd = preflight_cmd.replace('"', "\\\""),
        silent_cmd = silent_cmd.replace('"', "\\\""),
        handoff_cmd = handoff_cmd.replace('"', "\\\""),
    );
    fs::write(workflows_dir.join("qa-gate-smoke.yaml"), &yaml)
        .expect("write repo workflow file");

    let project = service::create_project(
        &db,
        "Quality Gate Smoke Project".to_string(),
        String::new(),
        String::new(),
        workspace.path.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let session = service::create_session(
        &db,
        Some(project.id.clone()),
        "Quality Gate Smoke Session".to_string(),
        None,
    )
    .await
    .expect("create session");

    let discovered = discover_workflows(
        &db,
        Some(&project.id),
        Some(&workspace.path),
        Some(&home.path),
    )
    .await
    .expect("discover temp repo workflows");
    let repo_rec = discovered
        .iter()
        .find(|r| r.summary.workflow_id == "repo:qa-gate-smoke")
        .expect("repo:qa-gate-smoke must be discovered from .helix/workflows");
    assert_eq!(repo_rec.summary.source_kind, WorkflowSourceKind::Repo);
    assert!(
        repo_rec.summary.valid && repo_rec.summary.diagnostics.is_empty(),
        "smoke workflow discovery diagnostics: {:?}",
        repo_rec.summary.diagnostics
    );

    let inputs = BTreeMap::from([("tag".to_string(), json!("v9.9.9"))]);
    let launch = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: "repo:qa-gate-smoke".to_string(),
        inputs,
        project_id: Some(project.id.clone()),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: None,
    };
    let (run, _tasks, _plan) = compile_and_persist_workflow_run_detailed(None, &db, &launch)
        .await
        .expect("compile repo-scoped smoke workflow");

    execute_teamwork_dag(None, db.clone(), acp.clone(), run.id.clone()).await;
    let paused = get_teamwork_run_snapshot(&db, run.id.clone())
        .await
        .expect("paused snapshot");
    assert_eq!(paused.run.status, "awaiting_gate");

    let preflight_task = paused
        .tasks
        .iter()
        .find(|t| t.task_key == "preflight_check")
        .expect("preflight_task");
    assert_eq!(preflight_task.status, "completed");
    let silent_task = paused
        .tasks
        .iter()
        .find(|t| t.task_key == "silent_clean_check")
        .expect("silent_clean_check");
    assert_eq!(
        silent_task.status, "completed",
        "output_matches with pattern ^$ must pass on empty stdout"
    );

    let gate_task = paused
        .tasks
        .iter()
        .find(|t| t.task_key == "approve_release")
        .expect("gate task");
    assert_eq!(gate_task.status, "awaiting_gate");
    let payload: WorkflowGatePayload = serde_json::from_str(
        gate_task
            .gate_payload_json
            .as_deref()
            .expect("persisted gate payload"),
    )
    .expect("parse gate payload");
    assert_eq!(payload.title, "Approve Release v9.9.9");
    assert!(
        payload.prompt.contains("PREFLIGHT_OK"),
        "gate prompt should interpolate upstream check output, got: {}",
        payload.prompt
    );
    assert_eq!(
        payload.available_actions.request_changes.route_to.as_deref(),
        Some("preflight_check")
    );
    assert_eq!(payload.preview_artifacts.len(), 1);
    let preview = &payload.preview_artifacts[0];
    assert!(preview.exists, "qa-evidence.md preview should resolve");
    assert_eq!(preview.kind, "markdown");
    assert!(preview
        .snippet
        .as_deref()
        .unwrap_or("")
        .contains("PREVIEW_OK"));

    let handoff_task = paused
        .tasks
        .iter()
        .find(|t| t.task_key == "handoff_check")
        .expect("handoff task");
    assert_eq!(
        handoff_task.status, "pending",
        "post-gate handoff must not run before approval"
    );

    let resolution = resolve_workflow_gate(
        None,
        db.clone(),
        acp.clone(),
        ResolveWorkflowGateInput {
            run_id: run.id.clone(),
            task_id: gate_task.id.clone(),
            decision: "approve".to_string(),
            note: Some("Release evidence verified".to_string()),
            route_to: None,
        },
    )
    .await
    .expect("approve release gate");
    assert_eq!(resolution.decision, "approve");
    assert!(!resolution.already_resolved);

    let completed = wait_for_run_status(&db, &run.id, &["completed"], 20).await;
    let handoff = completed
        .tasks
        .iter()
        .find(|t| t.task_key == "handoff_check")
        .expect("completed handoff task");
    assert_eq!(handoff.status, "completed");
    let outputs: Value = serde_json::from_str(
        handoff
            .outputs_json
            .as_deref()
            .expect("handoff outputs json"),
    )
    .expect("parse handoff outputs");
    assert_eq!(
        outputs["stdout_tail"].as_str().unwrap_or("").trim(),
        "DECISION=approve TAG=v9.9.9"
    );
    assert_eq!(outputs["passed"].as_bool(), Some(true));
    assert_eq!(completed.run.status, "completed");
}
