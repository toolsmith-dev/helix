use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::service::{create_project, create_session};
use helix_core::teamwork::{get_teamwork_run, list_teamwork_tasks, TeamworkRun, TeamworkTask};
use helix_core::workflows::{
    delete_workflow_with_dirs, detect_workflow_format, discover_workflows, find_builtin_blueprint,
    fork_workflow, fork_workflow_with_dirs, get_workflow_with_dirs, list_workflows_with_dirs,
    parse_workflow, save_workflow, save_workflow_with_dirs, validate_workflow,
    validate_workflow_slug, CheckExpectation, ForkWorkflowInput, LoopExhaustedPolicy,
    SaveWorkflowInput, WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowSourceKind,
    WorkflowStepKind, WorkflowTargetScope, BUILTIN_BLUEPRINTS, MAX_WORKFLOW_FILE_BYTES,
    WORKFLOW_API_VERSION,
};
use serde_json::json;
use sqlx::SqlitePool;
use uuid::Uuid;

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("helix-wf-test-{}-{}", label, Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn minimal_valid_yaml(slug: &str, name: &str) -> String {
    format!(
        r#"apiVersion: helix.workflow/v1
id: {slug}
name: {name}
description: Minimal test workflow
version: 1
category: shipping
mode: strict

inputs:
  goal:
    type: text
    label: Goal
    required: true
    primary: true

stages:
  - id: plan
    name: Plan
    steps:
      - id: draft
        kind: agent
        title: Draft Plan
        role: architect
        prompt: "Plan: ${{{{ inputs.goal }}}}"
        outputs:
          plan_summary:
            type: string
            required: true
  - id: verify
    name: Verify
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

#[tokio::test]
async fn migration_and_teamwork_backward_compatibility() {
    let db = init_memory_db().await.unwrap();
    let proj = create_project(
        &db,
        "WF Compat".into(),
        "".into(),
        "".into(),
        ".".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = create_session(&db, Some(proj.id.clone()), "WF Sess".into(), None)
        .await
        .unwrap();

    // Legacy INSERT without any new workflow columns succeeds and applies defaults
    let run_id = Uuid::new_v4().to_string();
    let task_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
         VALUES (?, ?, 'Legacy run', 'planning', '{}', ?, ?)",
    )
    .bind(&run_id)
    .bind(&sess.id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, created_at, updated_at)
         VALUES (?, ?, 'T1', 'Legacy task', ?, ?)",
    )
    .bind(&task_id)
    .bind(&run_id)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let run = get_teamwork_run(&db, &run_id).await.unwrap();
    assert_eq!(run.workflow_id, None);
    assert_eq!(run.workflow_slug, None);
    assert_eq!(run.workflow_version, None);
    assert_eq!(run.workflow_inputs_json, None);
    assert_eq!(run.execution_mode, "auto_dag");

    let tasks = list_teamwork_tasks(&db, &run_id).await.unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].node_kind, "agent");
    assert_eq!(tasks[0].node_config_json, None);
    assert_eq!(tasks[0].outputs_json, None);
    assert_eq!(tasks[0].output_schema_json, None);
    assert_eq!(tasks[0].loop_group_id, None);
    assert_eq!(tasks[0].loop_iteration, 0);
    assert_eq!(tasks[0].loop_max_iterations, None);
    assert_eq!(tasks[0].gate_payload_json, None);

    // Legacy JSON without new workflow fields deserializes with defaults
    let legacy_run: TeamworkRun = serde_json::from_value(json!({
        "id": "r1",
        "session_id": "s1",
        "preset_id": null,
        "goal_prompt": "hello",
        "status": "completed",
        "config_json": "{}",
        "error": null,
        "created_at": now,
        "updated_at": now
    }))
    .unwrap();
    assert_eq!(legacy_run.execution_mode, "auto_dag");
    assert_eq!(legacy_run.workflow_id, None);

    let legacy_task: TeamworkTask = serde_json::from_value(json!({
        "id": "t1",
        "run_id": "r1",
        "task_key": "T1",
        "title": "Legacy",
        "description": "",
        "acceptance_criteria": "",
        "assigned_role": "implementer",
        "agent_connection_id": null,
        "depends_on_json": "[]",
        "status": "completed",
        "use_worktree": false,
        "worker_session_id": null,
        "worktree_branch": null,
        "worktree_merged": false,
        "retry_count": 0,
        "max_retries": 2,
        "result_summary": null,
        "rework_feedback": null,
        "position": 0,
        "created_at": now,
        "updated_at": now
    }))
    .unwrap();
    assert_eq!(legacy_task.node_kind, "agent");
    assert_eq!(legacy_task.loop_iteration, 0);
    assert_eq!(legacy_task.gate_payload_json, None);

    // Partial unique indexes enforce uniqueness for both global (NULL) and project-scoped slugs
    let yaml = minimal_valid_yaml("dup-slug", "Dup Slug");
    sqlx::query(
        "INSERT INTO workflows (id, slug, project_id, name, definition_yaml, created_at, updated_at)
         VALUES (?, 'dup-slug', NULL, 'Global 1', ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&yaml)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    let dup_global = sqlx::query(
        "INSERT INTO workflows (id, slug, project_id, name, definition_yaml, created_at, updated_at)
         VALUES (?, 'dup-slug', NULL, 'Global 2', ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&yaml)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await;
    assert!(
        dup_global.is_err(),
        "Global slug uniqueness must reject duplicate NULL project_id rows"
    );

    // Same slug under a project is allowed
    sqlx::query(
        "INSERT INTO workflows (id, slug, project_id, name, definition_yaml, created_at, updated_at)
         VALUES (?, 'dup-slug', ?, 'Proj 1', ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&proj.id)
    .bind(&yaml)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await
    .unwrap();

    // Duplicate under the same project is rejected
    let dup_proj = sqlx::query(
        "INSERT INTO workflows (id, slug, project_id, name, definition_yaml, created_at, updated_at)
         VALUES (?, 'dup-slug', ?, 'Proj 2', ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&proj.id)
    .bind(&yaml)
    .bind(&now)
    .bind(&now)
    .execute(&db)
    .await;
    assert!(
        dup_proj.is_err(),
        "Project slug uniqueness must reject duplicate (project_id, slug) rows"
    );
}

#[test]
fn builtin_blueprints_parse_and_validate_cleanly_without_jargon() {
    assert_eq!(BUILTIN_BLUEPRINTS.len(), 3);
    let slugs: Vec<&str> = BUILTIN_BLUEPRINTS.iter().map(|b| b.slug).collect();
    assert_eq!(slugs, vec!["feature-ship", "pr-review-fix", "bug-repro-fix"]);

    for bp in BUILTIN_BLUEPRINTS {
        assert!(
            find_builtin_blueprint(bp.slug).is_some(),
            "find_builtin_blueprint should locate '{}'",
            bp.slug
        );
        let lower = bp.raw_yaml.to_ascii_lowercase();
        assert!(
            !lower.contains("0-token")
                && !lower.contains("0 token")
                && !lower.contains("zero-token")
                && !lower.contains("zero token"),
            "Blueprint '{}' must not contain internal '0-token' jargon",
            bp.slug
        );

        let res = validate_workflow(bp.raw_yaml, Some(WorkflowFormat::Yaml));
        assert!(
            res.valid,
            "Blueprint '{}' failed validation: {:?}",
            bp.slug, res.diagnostics
        );
        assert!(
            res.diagnostics.is_empty(),
            "Blueprint '{}' must have 0 errors and 0 warnings, got: {:?}",
            bp.slug,
            res.diagnostics
        );

        let def = res.definition.expect("definition should be present");
        assert_eq!(def.api_version, WORKFLOW_API_VERSION);
        assert_eq!(def.id, bp.slug);

        let primary_count = def.inputs.values().filter(|i| i.primary).count();
        assert_eq!(primary_count, 1, "Blueprint '{}' should have 1 primary input", bp.slug);

        let counts = def.compute_counts();
        match bp.slug {
            "feature-ship" => {
                assert_eq!(counts.stage_count, 6);
                assert_eq!(counts.step_count, 8);
                assert_eq!(counts.agent_count, 4);
                assert_eq!(counts.gate_count, 1);
                assert_eq!(counts.check_count, 2);
                assert_eq!(counts.loop_count, 1);
                let loop_step = &def.stages[4].steps[0];
                assert_eq!(loop_step.kind, WorkflowStepKind::Loop);
                assert_eq!(loop_step.max_iterations, Some(3));
                assert_eq!(loop_step.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
            }
            "pr-review-fix" => {
                assert_eq!(counts.stage_count, 4);
                assert_eq!(counts.step_count, 6);
                assert_eq!(counts.agent_count, 4);
                assert_eq!(counts.check_count, 1);
                assert_eq!(counts.gate_count, 0);
                assert_eq!(counts.loop_count, 1);
                assert_eq!(def.stages[1].steps.len(), 3);
            }
            "bug-repro-fix" => {
                assert_eq!(counts.stage_count, 6);
                assert_eq!(counts.step_count, 6);
                assert_eq!(counts.agent_count, 3);
                assert_eq!(counts.check_count, 2);
                assert_eq!(counts.gate_count, 1);
                assert_eq!(counts.loop_count, 0);
                let repro_check = &def.stages[2].steps[0];
                assert_eq!(repro_check.expect, Some(CheckExpectation::ExitNonzero));
                let fix_check = &def.stages[4].steps[0];
                assert_eq!(fix_check.expect, Some(CheckExpectation::Exit0));
            }
            _ => unreachable!(),
        }
    }
    assert!(find_builtin_blueprint("does-not-exist").is_none());
}

#[test]
fn markdown_shorthand_compiles_into_unified_workflow_ast() {
    let md = r#"---
apiVersion: helix.workflow/v1
id: quick-patch
name: Quick Patch Playbook
description: Investigate, patch, and run deterministic shell check
version: 1
category: maintenance
mode: strict
team:
  preset: full-stack-eng
  maxParallelWorkers: 2
inputs:
  issue:
    type: string
    label: Issue
    required: true
  details:
    type: text
    label: Details
    required: true
    primary: true
---

## Stage: investigate — Investigate Issue

## Step: diagnose (agent)
role: debugger
useWorktree: false
outputs:
  cause:
    type: string
    required: true

Investigate ${{ inputs.issue }} with context:
${{ inputs.details }}

## Stage: ship — Patch & Verify

## Step: apply_patch (agent)
role: implementer
useWorktree: true

Apply minimal fix for root cause: ${{ steps.diagnose.outputs.cause }}.

## Step: verify_build (check)
dependsOn: [apply_patch]
command: cargo check --workspace
expect: exit_0
timeoutSeconds: 300
onFail:
  routeTo: apply_patch
  maxIterations: 2
"#;

    let parsed = parse_workflow(md, None).expect("markdown workflow should auto-detect and parse");
    assert_eq!(parsed.format, WorkflowFormat::Markdown);
    assert_eq!(parsed.definition.id, "quick-patch");
    assert_eq!(parsed.definition.stages.len(), 2);
    assert_eq!(parsed.definition.stages[0].id, "investigate");
    assert_eq!(parsed.definition.stages[0].steps.len(), 1);
    assert_eq!(parsed.definition.stages[0].steps[0].id, "diagnose");
    assert_eq!(parsed.definition.stages[0].steps[0].kind, WorkflowStepKind::Agent);
    assert_eq!(parsed.definition.stages[1].steps.len(), 2);
    assert_eq!(parsed.definition.stages[1].steps[1].id, "verify_build");
    assert_eq!(parsed.definition.stages[1].steps[1].kind, WorkflowStepKind::Check);
    assert_eq!(
        parsed.definition.stages[1].steps[1].expect,
        Some(CheckExpectation::Exit0)
    );
    assert_eq!(
        parsed.definition.stages[1].steps[1].depends_on,
        vec!["apply_patch".to_string()]
    );

    let res = validate_workflow(md, Some(WorkflowFormat::Markdown));
    assert!(res.valid, "Expected valid markdown workflow: {:?}", res.diagnostics);
    assert!(res.diagnostics.is_empty());

    // Unclosed frontmatter reports line 1 diagnostic
    let broken_md = "---\napiVersion: helix.workflow/v1\nid: broken\n";
    let broken_res = validate_workflow(broken_md, Some(WorkflowFormat::Markdown));
    assert!(!broken_res.valid);
    assert!(broken_res
        .diagnostics
        .iter()
        .any(|d| d.code == "MARKDOWN_FRONTMATTER_UNCLOSED" && d.line == Some(1)));
}

#[test]
fn validator_catches_syntax_schema_cycles_bounds_and_template_errors() {
    // 1. Malformed YAML syntax with line number
    let bad_yaml = "apiVersion: helix.workflow/v1\nid: bad\nstages:\n  - id: [unclosed\n";
    let r1 = validate_workflow(bad_yaml, Some(WorkflowFormat::Yaml));
    assert!(!r1.valid);
    assert_eq!(r1.diagnostics[0].code, "YAML_SYNTAX_ERROR");
    assert!(r1.diagnostics[0].line.is_some());

    // 2. Invalid apiVersion, duplicate stage/step IDs, multiple primary inputs, cycle, bad routeTo, over-cap loop, bad template refs
    let invalid_workflow = r#"apiVersion: helix.workflow/v2
id: bad-workflow
name: Bad Workflow
version: 1
inputs:
  a:
    type: text
    primary: true
  b:
    type: text
    primary: true
stages:
  - id: s1
    name: Stage One
    steps:
      - id: step_a
        kind: agent
        title: Step A
        dependsOn: [step_b, unknown_step]
        prompt: "Bad ref ${{ inputs.missing_input }} and ${{ loop.iteration }} and ${{ steps.step_c.outputs.foo }}"
        outputs:
          result:
            type: string
            required: true
      - id: step_b
        kind: agent
        title: Step B
        dependsOn: [step_a]
        prompt: "Unclosed ${{ inputs.a"
  - id: s1
    name: Duplicate Stage
    steps:
      - id: step_a
        kind: check
        title: Duplicate Step ID & Empty Command
        command: ""
        expect: output_matches
        onFail:
          routeTo: nonexistent_step
          maxIterations: 15
      - id: step_c
        kind: human_gate
        title: Bad Gate
        prompt: "Approve ${{ steps.step_a.outputs.nonexistent }}"
        actions:
          rework:
            label: Redo
            routeTo: missing_target
      - id: bad_loop
        kind: loop
        title: Unbounded Loop
        maxIterations: 11
        evaluator:
          kind: agent
          prompt: ""
        optimizer:
          kind: agent
          prompt: "Fix ${{ loop.lastEvaluatorOutputs.missing }}"
"#;

    let res = validate_workflow(invalid_workflow, Some(WorkflowFormat::Yaml));
    assert!(!res.valid);
    let codes: Vec<&str> = res.diagnostics.iter().map(|d| d.code.as_str()).collect();
    assert!(codes.contains(&"INVALID_API_VERSION"), "codes={:?}", codes);
    assert!(codes.contains(&"MULTIPLE_PRIMARY_INPUTS"), "codes={:?}", codes);
    assert!(codes.contains(&"DUPLICATE_STAGE_ID"), "codes={:?}", codes);
    assert!(codes.contains(&"DUPLICATE_STEP_ID"), "codes={:?}", codes);
    assert!(codes.contains(&"UNKNOWN_DEPENDS_ON"), "codes={:?}", codes);
    assert!(codes.contains(&"DEPENDENCY_CYCLE"), "codes={:?}", codes);
    assert!(codes.contains(&"MISSING_CHECK_COMMAND"), "codes={:?}", codes);
    assert!(codes.contains(&"MISSING_CHECK_PATTERN"), "codes={:?}", codes);
    assert!(codes.contains(&"INVALID_ROUTE_TO_TARGET"), "codes={:?}", codes);
    assert!(codes.contains(&"INVALID_LOOP_MAX_ITERATIONS"), "codes={:?}", codes);
    assert!(codes.contains(&"UNKNOWN_INPUT_REFERENCE"), "codes={:?}", codes);
    assert!(codes.contains(&"INVALID_LOOP_REFERENCE"), "codes={:?}", codes);
    assert!(codes.contains(&"DOWNSTREAM_OUTPUT_REFERENCE"), "codes={:?}", codes);
    assert!(codes.contains(&"UNCLOSED_TEMPLATE_EXPR"), "codes={:?}", codes);
    assert!(codes.contains(&"UNKNOWN_OUTPUT_REFERENCE"), "codes={:?}", codes);

    for d in &res.diagnostics {
        assert_eq!(d.severity, WorkflowDiagnosticSeverity::Error);
        assert!(
            d.line.is_some(),
            "Expected line number on diagnostic: {:?}",
            d
        );
    }

    // 3. Invalid check expect & invalid loop onExhausted caught with exact codes and lines
    let bad_enums = r#"apiVersion: helix.workflow/v1
id: bad-enums
name: Bad Enums
stages:
  - id: verify
    name: Verify
    steps:
      - id: c1
        kind: check
        title: Check
        command: echo hi
        expect: exit_42
      - id: l1
        kind: loop
        title: Loop
        maxIterations: 2
        onExhausted: retry_forever
        evaluator:
          prompt: eval
        optimizer:
          prompt: opt
"#;
    let enum_res = validate_workflow(bad_enums, Some(WorkflowFormat::Yaml));
    assert!(!enum_res.valid);
    let enum_codes: Vec<&str> = enum_res.diagnostics.iter().map(|d| d.code.as_str()).collect();
    assert!(enum_codes.contains(&"INVALID_CHECK_EXPECT"), "codes={:?}", enum_codes);
    assert!(
        enum_codes.contains(&"INVALID_LOOP_ON_EXHAUSTED"),
        "codes={:?}",
        enum_codes
    );
    for d in &enum_res.diagnostics {
        assert!(d.line.is_some(), "Expected line on enum diagnostic: {:?}", d);
    }
}

#[tokio::test]
async fn discovery_precedence_shadowing_and_git_dirty_detection() {
    let db = init_memory_db().await.unwrap();
    let repo_dir = TempDirGuard(make_temp_dir("repo"));
    let home_dir = TempDirGuard(make_temp_dir("home"));

    // Initialize real git repo in repo_dir
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(&repo_dir.0)
            .args(args)
            .output()
            .expect("git command should execute");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&["init"]);
    run_git(&["config", "user.email", "test@helix.local"]);
    run_git(&["config", "user.name", "Helix Test"]);

    let repo_wf_dir = repo_dir.0.join(".helix").join("workflows");
    fs::create_dir_all(&repo_wf_dir).unwrap();

    // Committed repo override of `feature-ship`
    let repo_feature_ship = repo_wf_dir.join("feature-ship.yaml");
    fs::write(
        &repo_feature_ship,
        minimal_valid_yaml("feature-ship", "Repo Feature Ship"),
    )
    .unwrap();
    run_git(&["add", ".helix/workflows/feature-ship.yaml"]);
    run_git(&["commit", "-m", "Add repo workflow"]);

    // Untracked markdown repo workflow -> should be dirty
    let repo_md_path = repo_wf_dir.join("quick-md.md");
    fs::write(
        &repo_md_path,
        "---\napiVersion: helix.workflow/v1\nid: quick-md\nname: Quick MD\n---\n\n## Step: run (check)\ncommand: echo ok\nexpect: exit_0\n",
    )
    .unwrap();

    let proj = create_project(
        &db,
        "Repo Project".into(),
        "".into(),
        "".into(),
        repo_dir.0.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Save project-scoped workspace SQLite `feature-ship` AND `pr-review-fix`
    save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("feature-ship".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("feature-ship", "Project WS Feature Ship"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    let proj_pr_review = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("pr-review-fix".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("pr-review-fix", "Project WS PR Review"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    // Save global SQLite `pr-review-fix` AND `global-flow`
    let global_flow = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: None,
            slug: Some("pr-review-fix".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("pr-review-fix", "Global WS PR Review"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    let _ = global_flow;

    save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: None,
            slug: Some("global-flow".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("global-flow", "Global SQLite Flow"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    // Create ~/.helix/workflows/global-flow.yml (shadowed by global SQLite) and home-only.yaml (wins)
    let home_wf_dir = home_dir.0.join(".helix").join("workflows");
    fs::create_dir_all(&home_wf_dir).unwrap();
    fs::write(
        home_wf_dir.join("global-flow.yml"),
        minimal_valid_yaml("global-flow", "Home Global Flow"),
    )
    .unwrap();
    fs::write(
        home_wf_dir.join("home-only.yaml"),
        minimal_valid_yaml("home-only", "Home Only Flow"),
    )
    .unwrap();

    let list = list_workflows_with_dirs(
        &db,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    // Repo `feature-ship` wins and is clean
    let repo_fs = list
        .iter()
        .find(|w| w.workflow_id == "repo:feature-ship")
        .expect("repo:feature-ship should be listed");
    assert_eq!(repo_fs.source_kind, WorkflowSourceKind::Repo);
    assert_eq!(repo_fs.shadowed_by, None);
    assert!(!repo_fs.has_uncommitted_changes);
    assert_eq!(
        repo_fs.relative_path.as_deref(),
        Some(".helix/workflows/feature-ship.yaml")
    );

    // Untracked repo markdown workflow is marked dirty
    let repo_md = list
        .iter()
        .find(|w| w.workflow_id == "repo:quick-md")
        .expect("repo:quick-md should be listed");
    assert_eq!(repo_md.format, WorkflowFormat::Markdown);
    assert!(repo_md.has_uncommitted_changes);

    // Built-in `feature-ship` is shadowed by `repo:feature-ship`
    let builtin_fs = list
        .iter()
        .find(|w| w.workflow_id == "builtin:feature-ship")
        .expect("builtin:feature-ship should still be listed");
    assert_eq!(builtin_fs.source_kind, WorkflowSourceKind::Builtin);
    assert!(builtin_fs.is_read_only);
    assert_eq!(
        builtin_fs.shadowed_by.as_deref(),
        Some("repo:feature-ship")
    );

    // Project SQLite `pr-review-fix` wins over global SQLite and built-in
    let proj_pr = list
        .iter()
        .find(|w| w.workflow_id == proj_pr_review.summary.workflow_id)
        .unwrap();
    assert_eq!(proj_pr.shadowed_by, None);
    let builtin_pr = list
        .iter()
        .find(|w| w.workflow_id == "builtin:pr-review-fix")
        .unwrap();
    assert_eq!(
        builtin_pr.shadowed_by.as_deref(),
        Some(proj_pr_review.summary.workflow_id.as_str())
    );

    // Global SQLite `global-flow` shadows ~/.helix/workflows/global-flow.yml
    let home_global = list
        .iter()
        .find(|w| w.workflow_id == "workspace-file:global-flow")
        .unwrap();
    assert!(home_global
        .shadowed_by
        .as_deref()
        .is_some_and(|s| s.starts_with("workspace:")));

    // Unshadowed `~/.helix/workflows/home-only.yaml` and `builtin:bug-repro-fix`
    let home_only = list
        .iter()
        .find(|w| w.workflow_id == "workspace-file:home-only")
        .unwrap();
    assert_eq!(home_only.shadowed_by, None);
    let builtin_bug = list
        .iter()
        .find(|w| w.workflow_id == "builtin:bug-repro-fix")
        .unwrap();
    assert_eq!(builtin_bug.shadowed_by, None);

    // Bare slug resolution returns the winning Repo workflow
    let resolved = get_workflow_with_dirs(
        &db,
        "feature-ship",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(resolved.summary.workflow_id, "repo:feature-ship");

    // Mutate committed repo workflow without committing -> has_uncommitted_changes flips to true
    fs::write(
        &repo_feature_ship,
        minimal_valid_yaml("feature-ship", "Repo Feature Ship Edited"),
    )
    .unwrap();
    let refreshed = get_workflow_with_dirs(
        &db,
        "repo:feature-ship",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(refreshed.summary.has_uncommitted_changes);
}

#[tokio::test]
async fn store_crud_fork_readonly_and_path_traversal_protection() {
    let db = init_memory_db().await.unwrap();
    let repo_dir = TempDirGuard(make_temp_dir("store-repo"));
    let home_dir = TempDirGuard(make_temp_dir("store-home"));

    let proj = create_project(
        &db,
        "Store Proj".into(),
        "".into(),
        "".into(),
        repo_dir.0.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. Strict slug validation rejects path traversal and malformed slugs
    for bad in [
        "",
        "../evil",
        "a/b",
        "a\\b",
        "..",
        ".hidden",
        "-leading",
        "trailing-",
        "double--hyphen",
        "UpperCase",
        "has space",
    ] {
        assert!(
            validate_workflow_slug(bad).is_err(),
            "Slug '{}' must be rejected",
            bad
        );
    }

    // 2. save_workflow rejects traversal slugs & invalid workflow YAML
    let traversal_save = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Repo,
            project_id: Some(proj.id.clone()),
            slug: Some("../escape".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("valid-id", "Valid"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await;
    assert!(traversal_save.is_err());

    let invalid_save = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: None,
            slug: Some("invalid-wf".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: "apiVersion: wrong\nid: invalid-wf\nname: Bad\nstages: []\n".into(),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await;
    assert!(invalid_save.is_err());

    // 3. Reject deleting read-only Built-in blueprints (both prefixed and bare slug)
    let del_builtin = delete_workflow_with_dirs(
        &db,
        "builtin:feature-ship",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await;
    assert!(del_builtin.is_err());

    let del_builtin_bare = delete_workflow_with_dirs(
        &db,
        "feature-ship",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await;
    assert!(del_builtin_bare.is_err());

    // 4. Reject path traversal on delete_workflow("repo:../outside")
    let del_traversal = delete_workflow_with_dirs(
        &db,
        "repo:../outside",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await;
    assert!(del_traversal.is_err());

    // 5. Fork Built-in blueprint to Repo (keeps `feature-ship` slug and shadows builtin)
    let forked_repo = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: "builtin:feature-ship".into(),
            target_scope: WorkflowTargetScope::Repo,
            slug: None,
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(forked_repo.summary.workflow_id, "repo:feature-ship");
    assert_eq!(forked_repo.summary.source_kind, WorkflowSourceKind::Repo);
    assert!(forked_repo.summary.valid);
    let expected_file = repo_dir
        .0
        .join(".helix")
        .join("workflows")
        .join("feature-ship.yaml");
    assert!(expected_file.is_file());

    // 6. Fork Built-in blueprint to Workspace with custom slug (rewrites `id:` in YAML)
    let forked_ws = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: "builtin:bug-repro-fix".into(),
            target_scope: WorkflowTargetScope::Workspace,
            slug: Some("custom-bugfix".into()),
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(forked_ws.summary.workflow_id.starts_with("workspace:"));
    assert_eq!(forked_ws.summary.slug, "custom-bugfix");
    assert_eq!(
        forked_ws.definition.as_ref().unwrap().id,
        "custom-bugfix"
    );

    // 7. Update workspace workflow in place
    let updated_ws = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("custom-bugfix".into()),
            workflow_id: Some(forked_ws.summary.workflow_id.clone()),
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("custom-bugfix", "Updated Custom Bugfix"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(updated_ws.summary.workflow_id, forked_ws.summary.workflow_id);
    assert_eq!(updated_ws.summary.name, "Updated Custom Bugfix");

    // 8. Delete repo & workspace workflows cleanly
    delete_workflow_with_dirs(
        &db,
        &forked_repo.summary.workflow_id,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(!expected_file.exists());

    delete_workflow_with_dirs(
        &db,
        &updated_ws.summary.workflow_id,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(get_workflow_with_dirs(
        &db,
        &updated_ws.summary.workflow_id,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .is_err());
}

#[tokio::test]
async fn additive_migration_upgrades_existing_teamwork_runs_and_tasks_cleanly() {
    let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
    sqlx::query("PRAGMA foreign_keys = ON;")
        .execute(&pool)
        .await
        .unwrap();

    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut entries: Vec<PathBuf> = fs::read_dir(&migrations_dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("sql"))
        .collect();
    entries.sort();

    let wf_migration_name = "20261229040000_workflows.sql";
    let mut wf_migration_sql: Option<String> = None;

    // Apply all migrations strictly prior to 20261229040000_workflows.sql
    for path in &entries {
        let fname = path.file_name().and_then(|f| f.to_str()).unwrap();
        let sql = fs::read_to_string(path).unwrap();
        if fname == wf_migration_name {
            wf_migration_sql = Some(sql);
            break;
        }
        sqlx::raw_sql(&sql)
            .execute(&pool)
            .await
            .unwrap_or_else(|e| panic!("Pre-migration '{}' failed: {}", fname, e));
    }

    let wf_sql = wf_migration_sql.expect("20261229040000_workflows.sql must exist");

    // Seed pre-existing project, session, teamwork_run, and teamwork_task BEFORE running workflows migration
    let proj = create_project(
        &pool,
        "Existing Upgrade Proj".into(),
        "".into(),
        "".into(),
        ".".into(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    // Seed the session row with raw SQL against the historical schema: at this
    // pre-workflows migration point the sessions table predates later migrations
    // (e.g. fallback columns), so the current `create_session` model cannot read back.
    let session_id = Uuid::new_v4().to_string();
    let now = Utc::now();
    sqlx::query(
        "INSERT INTO sessions (id, project_id, title, created_at, updated_at) VALUES (?, ?, 'Existing Sess', ?, ?)",
    )
    .bind(&session_id)
    .bind(&proj.id)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    let run_id = Uuid::new_v4().to_string();
    let task_id = Uuid::new_v4().to_string();

    sqlx::query(
        "INSERT INTO teamwork_runs (id, session_id, goal_prompt, status, config_json, created_at, updated_at)
        VALUES (?, ?, 'Pre-migration run', 'completed', '{\"max_parallel_workers\":2}', ?, ?)",
    )
    .bind(&run_id)
    .bind(&session_id)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO teamwork_tasks (id, run_id, task_key, title, assigned_role, status, created_at, updated_at)
         VALUES (?, ?, 'T1', 'Pre-migration task', 'implementer', 'completed', ?, ?)",
    )
    .bind(&task_id)
    .bind(&run_id)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    // Now apply the additive workflows migration on top of the existing database
    sqlx::raw_sql(&wf_sql)
        .execute(&pool)
        .await
        .expect("Additive workflows migration must apply cleanly on existing DB");

    // Pre-existing run and task read cleanly with exact expected defaults
    let upgraded_run = get_teamwork_run(&pool, &run_id).await.unwrap();
    assert_eq!(upgraded_run.goal_prompt, "Pre-migration run");
    assert_eq!(upgraded_run.status, "completed");
    assert_eq!(upgraded_run.execution_mode, "auto_dag");
    assert_eq!(upgraded_run.workflow_id, None);
    assert_eq!(upgraded_run.workflow_slug, None);
    assert_eq!(upgraded_run.workflow_version, None);
    assert_eq!(upgraded_run.workflow_inputs_json, None);

    let upgraded_tasks = list_teamwork_tasks(&pool, &run_id).await.unwrap();
    assert_eq!(upgraded_tasks.len(), 1);
    assert_eq!(upgraded_tasks[0].title, "Pre-migration task");
    assert_eq!(upgraded_tasks[0].node_kind, "agent");
    assert_eq!(upgraded_tasks[0].loop_iteration, 0);
    assert_eq!(upgraded_tasks[0].node_config_json, None);
    assert_eq!(upgraded_tasks[0].outputs_json, None);
    assert_eq!(upgraded_tasks[0].output_schema_json, None);
    assert_eq!(upgraded_tasks[0].loop_group_id, None);
    assert_eq!(upgraded_tasks[0].loop_max_iterations, None);
    assert_eq!(upgraded_tasks[0].gate_payload_json, None);

    // Verify ON DELETE CASCADE removes project-scoped workflows while preserving global workflows
    let yaml = minimal_valid_yaml("cascade-test", "Cascade Test");
    sqlx::query(
        "INSERT INTO workflows (id, slug, project_id, name, definition_yaml, created_at, updated_at)
         VALUES (?, 'cascade-test', ?, 'Proj WF', ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&proj.id)
    .bind(&yaml)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query(
        "INSERT INTO workflows (id, slug, project_id, name, definition_yaml, created_at, updated_at)
         VALUES (?, 'cascade-test', NULL, 'Global WF', ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&yaml)
    .bind(&now)
    .bind(&now)
    .execute(&pool)
    .await
    .unwrap();

    sqlx::query("DELETE FROM projects WHERE id = ?")
        .bind(&proj.id)
        .execute(&pool)
        .await
        .unwrap();

    let (proj_wf_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM workflows WHERE project_id IS NOT NULL")
            .fetch_one(&pool)
            .await
            .unwrap();
    let (global_wf_count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM workflows WHERE project_id IS NULL")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(proj_wf_count, 0);
    assert_eq!(global_wf_count, 1);
}

#[test]
fn yaml_yml_and_markdown_parse_into_identical_workflow_definition_ast() {
    // Extension-based format detection for .yaml, .yml, and .md
    assert_eq!(
        detect_workflow_format("", Some(Path::new("ship.yaml"))),
        WorkflowFormat::Yaml
    );
    assert_eq!(
        detect_workflow_format("", Some(Path::new("ship.yml"))),
        WorkflowFormat::Yaml
    );
    assert_eq!(
        detect_workflow_format("", Some(Path::new("ship.md"))),
        WorkflowFormat::Markdown
    );

    let canonical_yaml = r#"apiVersion: helix.workflow/v1
id: full-parity
name: Full Parity Pipeline
description: Verifies YAML and Markdown compile to identical WorkflowDefinition AST
version: 2
category: shipping
mode: guided
team:
  preset: full-stack-eng
  maxParallelWorkers: 3
  autoMergeWorktrees: true
  autoApproveWorkers: false
inputs:
  issue:
    type: string
    label: Issue
    required: true
  goal:
    type: text
    label: Goal
    required: true
    primary: true
  env:
    type: enum
    label: Target Env
    values: [staging, prod]
    default: staging
  dry_run:
    type: boolean
    default: false
  retries:
    type: number
    default: 2
stages:
  - id: design
    name: Design & Gate
    steps:
      - id: draft_spec
        kind: agent
        title: Draft Spec
        role: architect
        skills: [repo-conventions, rust-testing]
        useWorktree: false
        prompt: |-
          Draft spec for ${{ inputs.issue }}:
          ${{ inputs.goal }}
        outputs:
          spec_path:
            type: file_path
            required: true
      - id: approve_spec
        kind: human_gate
        title: Approve Spec
        dependsOn: [draft_spec]
        prompt: "Review spec at ${{ steps.draft_spec.outputs.spec_path }} for ${{ inputs.env }}."
        previewArtifacts:
          - "${{ steps.draft_spec.outputs.spec_path }}"
        actions:
          approve:
            label: Approve
            next: continue
          rework:
            label: Revise
            routeTo: draft_spec
          reject:
            label: Cancel
            next: cancel
        timeoutHours: 24
  - id: verify
    name: Check & Loop
    steps:
      - id: shell_check
        kind: check
        title: Run Deterministic Check
        command: "echo PASS ${{ inputs.env }}"
        expect: output_matches
        outputPattern: "PASS"
        timeoutSeconds: 90
        onFail:
          routeTo: draft_spec
          maxIterations: 2
      - id: polish_loop
        kind: loop
        title: Review & Fix Loop
        dependsOn: [shell_check]
        maxIterations: 3
        onExhausted: fail
        evaluator:
          kind: agent
          role: reviewer
          useWorktree: false
          prompt: "Inspect output ${{ steps.shell_check.outputs.stdout_tail }}"
          outputs:
            verdict:
              type: enum
              values: [pass, needs_rework]
              required: true
            findings:
              type: string_array
              required: false
        optimizer:
          kind: agent
          role: implementer
          useWorktree: true
          prompt: "Fix iteration ${{ loop.iteration }}/${{ loop.maxIterations }}: ${{ loop.lastEvaluatorOutputs.findings }}"
        postFixCheck:
          kind: check
          title: Post-Fix Check
          command: "echo ok"
          expect: exit_0
          timeoutSeconds: 60
"#;

    let equivalent_md = r#"---
apiVersion: helix.workflow/v1
id: full-parity
name: Full Parity Pipeline
description: Verifies YAML and Markdown compile to identical WorkflowDefinition AST
version: 2
category: shipping
mode: guided
team:
  preset: full-stack-eng
  maxParallelWorkers: 3
  autoMergeWorktrees: true
  autoApproveWorkers: false
inputs:
  issue:
    type: string
    label: Issue
    required: true
  goal:
    type: text
    label: Goal
    required: true
    primary: true
  env:
    type: enum
    label: Target Env
    values: [staging, prod]
    default: staging
  dry_run:
    type: boolean
    default: false
  retries:
    type: number
    default: 2
---

## Stage: design — Design & Gate

## Step: draft_spec — Draft Spec (agent)
role: architect
skills: [repo-conventions, rust-testing]
useWorktree: false
outputs:
  spec_path:
    type: file_path
    required: true

Draft spec for ${{ inputs.issue }}:
${{ inputs.goal }}

## Step: approve_spec — Approve Spec (human_gate)
```yaml
dependsOn: [draft_spec]
previewArtifacts:
  - "${{ steps.draft_spec.outputs.spec_path }}"
actions:
  approve:
    label: Approve
    next: continue
  rework:
    label: Revise
    routeTo: draft_spec
  reject:
    label: Cancel
    next: cancel
timeoutHours: 24
```

Review spec at ${{ steps.draft_spec.outputs.spec_path }} for ${{ inputs.env }}.

## Stage: verify — Check & Loop

## Step: shell_check — Run Deterministic Check (check)
command: "echo PASS ${{ inputs.env }}"
expect: output_matches
outputPattern: "PASS"
timeoutSeconds: 90
onFail:
  routeTo: draft_spec
  maxIterations: 2

## Step: polish_loop — Review & Fix Loop (loop)
```yaml
dependsOn: [shell_check]
maxIterations: 3
onExhausted: fail
evaluator:
  kind: agent
  role: reviewer
  useWorktree: false
  prompt: "Inspect output ${{ steps.shell_check.outputs.stdout_tail }}"
  outputs:
    verdict:
      type: enum
      values: [pass, needs_rework]
      required: true
    findings:
      type: string_array
      required: false
optimizer:
  kind: agent
  role: implementer
  useWorktree: true
  prompt: "Fix iteration ${{ loop.iteration }}/${{ loop.maxIterations }}: ${{ loop.lastEvaluatorOutputs.findings }}"
postFixCheck:
  kind: check
  title: Post-Fix Check
  command: "echo ok"
  expect: exit_0
  timeoutSeconds: 60
```
"#;

    let parsed_yaml = parse_workflow(canonical_yaml, Some(WorkflowFormat::Yaml)).unwrap();
    let parsed_yml_auto = parse_workflow(canonical_yaml, None).unwrap();
    let parsed_md = parse_workflow(equivalent_md, Some(WorkflowFormat::Markdown)).unwrap();
    let parsed_md_auto = parse_workflow(equivalent_md, None).unwrap();

    assert_eq!(parsed_yaml.format, WorkflowFormat::Yaml);
    assert_eq!(parsed_yml_auto.format, WorkflowFormat::Yaml);
    assert_eq!(parsed_md.format, WorkflowFormat::Markdown);
    assert_eq!(parsed_md_auto.format, WorkflowFormat::Markdown);

    // Exact AST equality across YAML and Markdown!
    assert_eq!(parsed_yaml.definition, parsed_yml_auto.definition);
    assert_eq!(parsed_yaml.definition, parsed_md.definition);
    assert_eq!(parsed_yaml.definition, parsed_md_auto.definition);

    let val_yaml = validate_workflow(canonical_yaml, Some(WorkflowFormat::Yaml));
    let val_md = validate_workflow(equivalent_md, Some(WorkflowFormat::Markdown));
    assert!(val_yaml.valid, "YAML diags: {:?}", val_yaml.diagnostics);
    assert!(val_md.valid, "MD diags: {:?}", val_md.diagnostics);
    assert_eq!(val_yaml.definition, val_md.definition);

    // Implicit-stage Markdown (`## Step:` without `## Stage:`), CRLF + UTF-8 BOM, and code fence containing `## Step:`
    let implicit_md_crlf = "\u{FEFF}---\r\napiVersion: helix.workflow/v1\r\nid: implicit-md\r\nname: Implicit Stage MD\r\n---\r\n\r\n## Step: first_step (agent)\r\nrole: implementer\r\n\r\nExplain example:\r\n```markdown\r\n## Step: not_a_real_step (check)\r\n```\r\n\r\n## Step: second_step (check)\r\ncommand: echo done\r\nexpect: exit_0\r\n";
    let implicit_parsed = parse_workflow(implicit_md_crlf, None).unwrap();
    assert_eq!(implicit_parsed.format, WorkflowFormat::Markdown);
    assert_eq!(implicit_parsed.definition.stages.len(), 2);
    assert_eq!(implicit_parsed.definition.stages[0].id, "stage_first_step");
    assert_eq!(implicit_parsed.definition.stages[0].steps.len(), 1);
    assert!(implicit_parsed.definition.stages[0].steps[0]
        .prompt
        .as_deref()
        .unwrap()
        .contains("## Step: not_a_real_step (check)"));
    assert_eq!(implicit_parsed.definition.stages[1].id, "stage_second_step");

    // Markdown error cases with structured diagnostics & line numbers
    let missing_fm = "## Step: s1 (agent)\nDo work\n";
    let r_missing = validate_workflow(missing_fm, Some(WorkflowFormat::Markdown));
    assert!(!r_missing.valid);
    assert!(r_missing
        .diagnostics
        .iter()
        .any(|d| d.code == "MARKDOWN_FRONTMATTER_MISSING" && d.line == Some(1)));

    let unclosed_fence = "---\napiVersion: helix.workflow/v1\nid: unclosed-fence\nname: Unclosed\n---\n\n## Step: s1 (agent)\n```yaml\nrole: coder\n";
    let r_fence = validate_workflow(unclosed_fence, Some(WorkflowFormat::Markdown));
    assert!(!r_fence.valid);
    assert!(r_fence
        .diagnostics
        .iter()
        .any(|d| d.code == "MARKDOWN_PARSE_ERROR" && d.line.is_some()));

    let bad_kind_heading = "---\napiVersion: helix.workflow/v1\nid: bad-kind\nname: Bad Kind\n---\n\n## Step: s1 (robot)\nDo work\n";
    let r_kind = validate_workflow(bad_kind_heading, Some(WorkflowFormat::Markdown));
    assert!(!r_kind.valid);
    assert!(r_kind
        .diagnostics
        .iter()
        .any(|d| d.code == "INVALID_STEP_KIND" && d.line == Some(7)));
}

#[test]
fn validator_catches_all_cycle_route_bounds_check_and_input_failure_modes() {
    // 1. Self-dependency, self-routeTo, missing/zero/negative loop bounds, check expect/pattern/timeout, gate actions, enum/default errors
    let yaml_bounds_and_checks = r#"apiVersion: helix.workflow/v1
id: bounds-checks
name: Bounds & Checks
version: 0
team:
  maxParallelWorkers: 9
inputs:
  bad_enum:
    type: enum
    values: []
  bad_default:
    type: number
    default: "not-a-number"
stages:
  - id: s1
    name: Stage One
    steps:
      - id: self_dep
        kind: agent
        title: Self Dep
        dependsOn: [self_dep]
        prompt: "hi"
      - id: check_missing_expect
        kind: check
        title: Missing Expect
        command: echo hi
        timeoutSeconds: 0
        onFail:
          routeTo: check_missing_expect
          maxIterations: 0
          action: explode
      - id: gate_bad
        kind: human_gate
        title: Bad Gate
        prompt: ""
        timeoutHours: 0
        actions:
          approve:
            next: teleport
          rework:
            routeTo: gate_bad
          reject:
            next: vanish
      - id: loop_zero
        kind: loop
        title: Zero Cap Loop
        maxIterations: 0
        evaluator:
          prompt: "eval"
        optimizer:
          prompt: "opt"
        postFixCheck:
          command: ""
          expect: output_matches
          timeoutSeconds: 0
      - id: loop_missing_cap
        kind: loop
        title: Missing Cap Loop
  - id: empty_stage
    name: Empty Stage
    steps: []
"#;
    let res = validate_workflow(yaml_bounds_and_checks, Some(WorkflowFormat::Yaml));
    assert!(!res.valid);
    let codes: Vec<&str> = res.diagnostics.iter().map(|d| d.code.as_str()).collect();
    for expected in [
        "INVALID_WORKFLOW_VERSION",
        "INVALID_MAX_PARALLEL_WORKERS",
        "EMPTY_ENUM_VALUES",
        "INVALID_INPUT_DEFAULT",
        "SELF_DEPENDENCY",
        "MISSING_CHECK_EXPECT",
        "INVALID_TIMEOUT",
        "SELF_ROUTE_TO",
        "INVALID_LOOP_MAX_ITERATIONS",
        "INVALID_ON_FAIL_ACTION",
        "MISSING_STEP_PROMPT",
        "INVALID_GATE_ACTION_NEXT",
        "MISSING_CHECK_COMMAND",
        "MISSING_CHECK_PATTERN",
        "MISSING_LOOP_MAX_ITERATIONS",
        "MISSING_LOOP_EVALUATOR",
        "MISSING_LOOP_OPTIMIZER",
        "EMPTY_STAGE_STEPS",
    ] {
        assert!(
            codes.contains(&expected),
            "Expected diagnostic code '{}', got: {:?}",
            expected,
            res.diagnostics
        );
    }
    for d in &res.diagnostics {
        assert_eq!(d.severity, WorkflowDiagnosticSeverity::Error);
        assert!(d.line.is_some(), "Diagnostic missing line number: {:?}", d);
    }

    // 2. Negative maxIterations (< 1) in YAML & Markdown emits INVALID_LOOP_MAX_ITERATIONS with line info
    let neg_yaml = r#"apiVersion: helix.workflow/v1
id: neg-loop
name: Neg Loop
stages:
  - id: s1
    name: S1
    steps:
      - id: c1
        kind: check
        title: C1
        command: echo hi
        expect: exit_0
        onFail:
          maxIterations: -2
      - id: l1
        kind: loop
        title: L1
        maxIterations: -1
        evaluator:
          prompt: eval
        optimizer:
          prompt: opt
"#;
    let neg_res = validate_workflow(neg_yaml, Some(WorkflowFormat::Yaml));
    assert!(!neg_res.valid);
    assert_eq!(
        neg_res
            .diagnostics
            .iter()
            .filter(|d| d.code == "INVALID_LOOP_MAX_ITERATIONS" && d.line.is_some())
            .count(),
        2,
        "Expected 2 negative maxIterations diagnostics with line numbers, got: {:?}",
        neg_res.diagnostics
    );

    let neg_md = "---\napiVersion: helix.workflow/v1\nid: neg-md\nname: Neg MD\n---\n\n## Step: l1 (loop)\nmaxIterations: -1\n";
    let neg_md_res = validate_workflow(neg_md, Some(WorkflowFormat::Markdown));
    assert!(!neg_md_res.valid);
    assert!(neg_md_res
        .diagnostics
        .iter()
        .any(|d| d.code == "INVALID_LOOP_MAX_ITERATIONS" && d.line == Some(8)));

    // 3. Boundary values: maxIterations = 1 and maxIterations = 10 are VALID
    let valid_bounds = r#"apiVersion: helix.workflow/v1
id: valid-bounds
name: Valid Bounds
stages:
  - id: s1
    name: S1
    steps:
      - id: l_min
        kind: loop
        title: Min Cap
        maxIterations: 1
        onExhausted: fail
        evaluator:
          prompt: eval
        optimizer:
          prompt: opt
      - id: l_max
        kind: loop
        title: Max Cap
        maxIterations: 10
        onExhausted: human_gate
        evaluator:
          prompt: eval
        optimizer:
          prompt: opt
      - id: c_pattern
        kind: check
        title: Pattern Alias Check
        command: echo ok
        expect: output_matches
        outputPattern: "ok"
"#;
    let valid_res = validate_workflow(valid_bounds, Some(WorkflowFormat::Yaml));
    assert!(
        valid_res.valid && valid_res.diagnostics.is_empty(),
        "Boundary values 1, 10, and outputPattern alias must validate cleanly: {:?}",
        valid_res.diagnostics
    );

    // 4. Three-node cycle (a -> b -> c -> a) and implicit stage-ordering cycle
    let three_cycle = r#"apiVersion: helix.workflow/v1
id: three-cycle
name: Three Cycle
stages:
  - id: s1
    name: S1
    steps:
      - id: a
        kind: agent
        title: A
        dependsOn: [b]
        prompt: a
      - id: b
        kind: agent
        title: B
        dependsOn: [c]
        prompt: b
      - id: c
        kind: agent
        title: C
        dependsOn: [a]
        prompt: c
"#;
    let r_three = validate_workflow(three_cycle, Some(WorkflowFormat::Yaml));
    assert!(!r_three.valid);
    assert!(r_three
        .diagnostics
        .iter()
        .any(|d| d.code == "DEPENDENCY_CYCLE" && d.line.is_some()));

    let stage_order_cycle = r#"apiVersion: helix.workflow/v1
id: stage-cycle
name: Stage Order Cycle
stages:
  - id: early
    name: Early
    steps:
      - id: first
        kind: agent
        title: First
        dependsOn: [second]
        prompt: first
  - id: late
    name: Late
    steps:
      - id: second
        kind: agent
        title: Second
        prompt: second
"#;
    let r_stage_cycle = validate_workflow(stage_order_cycle, Some(WorkflowFormat::Yaml));
    assert!(!r_stage_cycle.valid);
    assert!(r_stage_cycle
        .diagnostics
        .iter()
        .any(|d| d.code == "DEPENDENCY_CYCLE"));

    // 5. Empty stages array
    let empty_stages = "apiVersion: helix.workflow/v1\nid: empty\nname: Empty\nstages: []\n";
    let r_empty = validate_workflow(empty_stages, Some(WorkflowFormat::Yaml));
    assert!(!r_empty.valid);
    assert!(r_empty.diagnostics.iter().any(|d| d.code == "EMPTY_STAGES"));
}

#[test]
fn validator_enforces_template_input_step_output_and_upstream_rules() {
    // 1. Valid upstream references across stages, same-stage explicit dependsOn, builtin check/gate/loop outputs, and run.* fields
    let valid_templates = r#"apiVersion: helix.workflow/v1
id: valid-templates
name: Valid Templates
inputs:
  goal:
    type: text
    required: true
    primary: true
  flag:
    type: boolean
    default: true
stages:
  - id: s1
    name: S1
    steps:
      - id: producer
        kind: agent
        title: Producer
        prompt: "Run ${{ run.id }} branch ${{ run.integrationBranch }} dir ${{ run.artifactsDir }} wd ${{ run.workingDir }} wf ${{ run.workflowId }}/${{ run.workflowSlug }}: ${{ inputs.goal }}"
        outputs:
          plan:
            type: string
            required: true
      - id: same_stage_consumer
        kind: check
        title: Same Stage Consumer
        dependsOn: [producer]
        when: "${{ inputs.flag == true }}"
        command: "echo ${{ steps.producer.outputs.plan }}"
        expect: exit_0
  - id: s2
    name: S2
    steps:
      - id: gate
        kind: human_gate
        title: Gate
        prompt: "Check exited ${{ steps.same_stage_consumer.outputs.exit_code }} passed=${{ steps.same_stage_consumer.outputs.passed }} tail=${{ steps.same_stage_consumer.outputs.stdout_tail }} err=${{ steps.same_stage_consumer.outputs.stderr_tail }} ms=${{ steps.same_stage_consumer.outputs.duration_ms }}"
      - id: quality
        kind: loop
        title: Quality
        dependsOn: [gate]
        maxIterations: 2
        evaluator:
          prompt: "Gate decision=${{ steps.gate.outputs.decision }} note=${{ steps.gate.outputs.note }}"
          outputs:
            verdict:
              type: enum
              values: [pass, needs_rework]
              required: true
        optimizer:
          prompt: "Iter ${{ loop.iteration }}/${{ loop.maxIterations }} verdict=${{ loop.lastEvaluatorOutputs.verdict }} postExit=${{ loop.lastPostFixCheck.exit_code }}"
        postFixCheck:
          command: echo ok
          expect: exit_0
  - id: s3
    name: S3
    steps:
      - id: final_step
        kind: agent
        title: Final
        prompt: "Loop verdict=${{ steps.quality.outputs.verdict }} iters=${{ steps.quality.outputs.iterations }} findings=${{ steps.quality.outputs.findings }}"
"#;
    let valid_res = validate_workflow(valid_templates, Some(WorkflowFormat::Yaml));
    assert!(
        valid_res.valid && valid_res.diagnostics.is_empty(),
        "Expected all valid template expressions to pass: {:?}",
        valid_res.diagnostics
    );

    // 2. Reject forward refs, non-upstream same-stage sibling refs, self output refs, unknown step/input/output/run/namespace refs, empty expr
    let invalid_templates = r#"apiVersion: helix.workflow/v1
id: invalid-templates
name: Invalid Templates
inputs:
  goal:
    type: text
    primary: true
stages:
  - id: s1
    name: S1
    steps:
      - id: sibling_a
        kind: agent
        title: Sibling A
        prompt: "Self=${{ steps.sibling_a.outputs.x }} Sibling=${{ steps.sibling_b.outputs.y }} Forward=${{ steps.later.outputs.z }} UnknownStep=${{ steps.ghost.outputs.a }} BadFmt=${{ steps.sibling_b.bad.y }} BadInput=${{ inputs.missing }} BadRun=${{ run.unknownField }} BadRoot=${{ secret.key }} Empty=${{ }}"
        outputs:
          x:
            type: string
            required: true
      - id: sibling_b
        kind: agent
        title: Sibling B
        prompt: "No dependsOn on sibling_a: ${{ steps.sibling_a.outputs.x }}"
        outputs:
          y:
            type: string
            required: true
  - id: s2
    name: S2
    steps:
      - id: later
        kind: agent
        title: Later
        prompt: "Bad output field: ${{ steps.sibling_a.outputs.does_not_exist }}"
        outputs:
          z:
            type: string
            required: true
"#;
    let inv_res = validate_workflow(invalid_templates, Some(WorkflowFormat::Yaml));
    assert!(!inv_res.valid);
    let codes: Vec<&str> = inv_res.diagnostics.iter().map(|d| d.code.as_str()).collect();
    for expected in [
        "SELF_OUTPUT_REFERENCE",
        "DOWNSTREAM_OUTPUT_REFERENCE",
        "UNKNOWN_STEP_REFERENCE",
        "INVALID_STEP_REFERENCE",
        "UNKNOWN_INPUT_REFERENCE",
        "UNKNOWN_RUN_REFERENCE",
        "UNKNOWN_TEMPLATE_ROOT",
        "EMPTY_TEMPLATE_EXPR",
        "UNKNOWN_OUTPUT_REFERENCE",
    ] {
        assert!(
            codes.contains(&expected),
            "Expected template diagnostic '{}', got: {:?}",
            expected,
            inv_res.diagnostics
        );
    }
    // Verify BOTH forward ref (sibling_a -> later) AND same-stage non-upstream sibling refs (sibling_a -> sibling_b, sibling_b -> sibling_a) produced DOWNSTREAM_OUTPUT_REFERENCE
    let downstream_count = inv_res
        .diagnostics
        .iter()
        .filter(|d| d.code == "DOWNSTREAM_OUTPUT_REFERENCE")
        .count();
    assert_eq!(
        downstream_count, 3,
        "Expected 3 DOWNSTREAM_OUTPUT_REFERENCE diagnostics (2 same-stage siblings + 1 forward stage), got: {:?}",
        inv_res.diagnostics
    );
}

#[test]
fn check_on_fail_human_gate_gate_outputs_validate_but_plain_checks_reject_them() {
    let human_gate_check_yaml = r#"apiVersion: helix.workflow/v1
id: check-human-gate-outputs
name: Check Human Gate Outputs
version: 1
mode: strict
stages:
  - id: verify
    name: Verify
    steps:
      - id: failing_check
        kind: check
        title: Failing Check
        command: "exit 4"
        expect: exit_0
        onFail:
          action: human_gate
  - id: consume
    name: Consume
    steps:
      - id: consume_check
        kind: check
        title: Consume Gate Outputs
        command: "echo ${{ steps.failing_check.outputs.decision }} ${{ steps.failing_check.outputs.note }} ${{ steps.failing_check.outputs.resolvedAt }} ${{ steps.failing_check.outputs.approvedByHuman }}"
        expect: exit_0
"#;
    let valid = validate_workflow(human_gate_check_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        valid.valid && valid.diagnostics.is_empty(),
        "Expected onFail human_gate check gate outputs to validate: {:?}",
        valid.diagnostics
    );

    let plain_check_yaml = r#"apiVersion: helix.workflow/v1
id: plain-check-outputs
name: Plain Check Outputs
version: 1
mode: strict
stages:
  - id: verify
    name: Verify
    steps:
      - id: plain_check
        kind: check
        title: Plain Check
        command: "exit 4"
        expect: exit_0
  - id: consume
    name: Consume
    steps:
      - id: consume_check
        kind: check
        title: Consume Plain Check Outputs
        command: "echo ${{ steps.plain_check.outputs.decision }} ${{ steps.plain_check.outputs.note }}"
        expect: exit_0
"#;
    let rejected = validate_workflow(plain_check_yaml, Some(WorkflowFormat::Yaml));
    assert!(!rejected.valid);
    let unknown: Vec<&helix_core::workflows::WorkflowValidationDiagnostic> = rejected
        .diagnostics
        .iter()
        .filter(|d| d.code == "UNKNOWN_OUTPUT_REFERENCE")
        .collect();
    assert_eq!(
        unknown.len(),
        2,
        "Expected decision and note to be rejected for a plain check: {:?}",
        rejected.diagnostics
    );
    assert!(unknown.iter().any(|d| d.message.contains("'decision'")));
    assert!(unknown.iter().any(|d| d.message.contains("'note'")));
}

#[test]
fn validator_allows_runtime_loop_and_human_gate_outputs_and_rejects_unknown_keys() {
    let valid_yaml = r#"apiVersion: helix.workflow/v1
id: runtime-outputs-valid
name: Runtime Outputs Valid
version: 1
mode: strict
stages:
  - id: gate
    name: Gate
    steps:
      - id: approve
        kind: human_gate
        title: Approve
        prompt: "Approve?"
  - id: loop
    name: Loop
    steps:
      - id: review
        kind: loop
        title: Review Loop
        maxIterations: 2
        evaluator:
          prompt: "Evaluate"
          outputs:
            confidence:
              type: string
              required: false
        fixer:
          prompt: "Fix"
  - id: fail_loop
    name: Fail Loop
    steps:
      - id: review_fail
        kind: loop
        title: Review Fail Loop
        maxIterations: 2
        onExhausted: fail
        evaluator:
          prompt: "Evaluate"
        fixer:
          prompt: "Fix"
  - id: consume
    name: Consume
    steps:
      - id: consume_check
        kind: check
        title: Consume Runtime Outputs
        command: "echo ${{ steps.approve.outputs.decision }} ${{ steps.approve.outputs.note }} ${{ steps.approve.outputs.resolvedAt }} ${{ steps.review.outputs.verdict }} ${{ steps.review.outputs.passed }} ${{ steps.review.outputs.exhausted }} ${{ steps.review.outputs.maxIterations }} ${{ steps.review.outputs.telemetry }} ${{ steps.review.outputs.totalDurationMs }} ${{ steps.review.outputs.lastPostFixCheck }} ${{ steps.review.outputs.confidence }} ${{ steps.review.outputs.decision }} ${{ steps.review.outputs.note }} ${{ steps.review.outputs.resolvedAt }} ${{ steps.review.outputs.approvedByHuman }} ${{ steps.review_fail.outputs.exhausted }} ${{ steps.review_fail.outputs.passed }} ${{ steps.review_fail.outputs.maxIterations }} ${{ steps.review_fail.outputs.telemetry }} ${{ steps.review_fail.outputs.totalDurationMs }} ${{ steps.review_fail.outputs.lastPostFixCheck }}"
        expect: exit_0
"#;
    let valid = validate_workflow(valid_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        valid.valid && valid.diagnostics.is_empty(),
        "runtime-emitted loop/human_gate outputs must validate: {:?}",
        valid.diagnostics
    );

    let invalid_yaml = r#"apiVersion: helix.workflow/v1
id: runtime-outputs-invalid
name: Runtime Outputs Invalid
version: 1
mode: strict
stages:
  - id: gate
    name: Gate
    steps:
      - id: approve
        kind: human_gate
        title: Approve
        prompt: "Approve?"
  - id: loop
    name: Loop
    steps:
      - id: review
        kind: loop
        title: Review Loop
        maxIterations: 2
        onExhausted: fail
        evaluator:
          prompt: "Evaluate"
        fixer:
          prompt: "Fix"
  - id: consume
    name: Consume
    steps:
      - id: consume_check
        kind: check
        title: Consume Unknown Outputs
        command: "echo ${{ steps.approve.outputs.approvedByHuman }} ${{ steps.review.outputs.unknownField }} ${{ steps.review.outputs.decision }} ${{ steps.review.outputs.approvedByHuman }}"
        expect: exit_0
"#;
    let invalid = validate_workflow(invalid_yaml, Some(WorkflowFormat::Yaml));
    assert!(!invalid.valid);
    let unknown: Vec<_> = invalid
        .diagnostics
        .iter()
        .filter(|d| d.code == "UNKNOWN_OUTPUT_REFERENCE")
        .collect();
    assert_eq!(
        unknown.len(),
        4,
        "expected 4 UNKNOWN_OUTPUT_REFERENCE diagnostics, got: {:?}",
        invalid.diagnostics
    );
    assert!(unknown
        .iter()
        .any(|d| d.message.contains("'approvedByHuman'") && d.message.contains("'approve'")));
    assert!(unknown
        .iter()
        .any(|d| d.message.contains("'unknownField'")));
    assert!(unknown
        .iter()
        .filter(|d| d.message.contains("'review'"))
        .any(|d| d.message.contains("'decision'")));
    assert!(unknown
        .iter()
        .filter(|d| d.message.contains("'review'"))
        .any(|d| d.message.contains("'approvedByHuman'")));
}

#[test]
fn validator_rejects_on_fail_route_to_with_fail_or_human_gate_action() {
    let conflict_yaml = r#"apiVersion: helix.workflow/v1
id: onfail-conflict
name: OnFail Conflict
version: 1
mode: strict
stages:
  - id: fix
    name: Fix
    steps:
      - id: prepare_fix
        kind: check
        title: Prepare Fix
        command: echo fix
        expect: exit_0
  - id: verify
    name: Verify
    steps:
      - id: verify_fail
        kind: check
        title: Verify Fail
        command: echo verify
        expect: exit_0
        onFail:
          routeTo: prepare_fix
          action: fail
      - id: verify_gate
        kind: check
        title: Verify Gate
        command: echo verify
        expect: exit_0
        onFail:
          routeTo: prepare_fix
          action: human_gate
"#;
    let res = validate_workflow(conflict_yaml, Some(WorkflowFormat::Yaml));
    assert!(!res.valid);
    let conflicts: Vec<_> = res
        .diagnostics
        .iter()
        .filter(|d| d.code == "CONFLICTING_ON_FAIL_ROUTE_TO_ACTION")
        .collect();
    assert_eq!(
        conflicts.len(),
        2,
        "expected both fail and human_gate combinations to be rejected: {:?}",
        res.diagnostics
    );
    for d in &conflicts {
        assert_eq!(d.severity, WorkflowDiagnosticSeverity::Error);
        assert!(d.path.ends_with(".onFail.routeTo"), "path={}", d.path);
        assert!(d.message.contains("routeTo"));
    }
    assert!(conflicts.iter().any(|d| d.message.contains("'fail'")));
    assert!(conflicts.iter().any(|d| d.message.contains("'human_gate'")));

    let continue_yaml = r#"apiVersion: helix.workflow/v1
id: onfail-route-continue
name: OnFail Route Continue
version: 1
mode: strict
stages:
  - id: fix
    name: Fix
    steps:
      - id: prepare_fix
        kind: check
        title: Prepare Fix
        command: echo fix
        expect: exit_0
  - id: verify
    name: Verify
    steps:
      - id: verify_ok
        kind: check
        title: Verify OK
        command: echo verify
        expect: exit_0
        onFail:
          routeTo: prepare_fix
          action: continue
"#;
    let dirs = validate_workflow(continue_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        dirs.valid && dirs.diagnostics.is_empty(),
        "routeTo with action: continue must stay valid: {:?}",
        dirs.diagnostics
    );
}

#[tokio::test]
async fn discovery_five_tier_precedence_counts_and_untracked_first_workflow() {
    let db = init_memory_db().await.unwrap();
    let repo_dir = TempDirGuard(make_temp_dir("five-tier-repo"));
    let home_dir = TempDirGuard(make_temp_dir("five-tier-home"));
    let non_git_dir = TempDirGuard(make_temp_dir("non-git"));

    // Initialize brand-new git repo with ZERO prior commits in `.helix/workflows/`
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(&repo_dir.0)
            .args(args)
            .output()
            .expect("git should run");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&["init"]);
    run_git(&["config", "user.email", "test@helix.local"]);
    run_git(&["config", "user.name", "Helix Test"]);
    fs::write(repo_dir.0.join("README.md"), "init\n").unwrap();
    run_git(&["add", "README.md"]);
    run_git(&["commit", "-m", "Initial commit"]);

    let repo_wf_dir = repo_dir.0.join(".helix").join("workflows");
    fs::create_dir_all(&repo_wf_dir).unwrap();

    // Brand-new untracked workflow inside an untracked `.helix/workflows/` directory MUST be dirty!
    fs::write(
        repo_wf_dir.join("first-untracked.yaml"),
        minimal_valid_yaml("first-untracked", "First Untracked"),
    )
    .unwrap();

    // Repo extension precedence: .yaml > .yml > .md for same slug
    fs::write(
        repo_wf_dir.join("ext-race.yaml"),
        minimal_valid_yaml("ext-race", "Ext YAML"),
    )
    .unwrap();
    fs::write(
        repo_wf_dir.join("ext-race.yml"),
        minimal_valid_yaml("ext-race", "Ext YML"),
    )
    .unwrap();
    fs::write(
        repo_wf_dir.join("ext-race.md"),
        "---\napiVersion: helix.workflow/v1\nid: ext-race\nname: Ext MD\n---\n\n## Step: s1 (check)\ncommand: echo ok\nexpect: exit_0\n",
    )
    .unwrap();

    // Invalid YAML file and oversized file (> 256 KiB) surface with structured diagnostics without breaking discovery
    fs::write(
        repo_wf_dir.join("broken-file.yaml"),
        "apiVersion: helix.workflow/v1\nid: [unclosed\n",
    )
    .unwrap();
    let oversized_blob = "a".repeat((MAX_WORKFLOW_FILE_BYTES as usize) + 64);
    fs::write(repo_wf_dir.join("too-big.yaml"), oversized_blob).unwrap();

    // Hand-edited file whose filename stem differs from its `id:` -> shadowing follows `summary.slug`
    fs::write(
        repo_wf_dir.join("file-alias.yaml"),
        minimal_valid_yaml("custom-alias-id", "Custom Alias"),
    )
    .unwrap();

    // Tier 4 (`~/.helix/workflows/`) shadows Tier 5 (Built-in `bug-repro-fix`)
    let home_wf_dir = home_dir.0.join(".helix").join("workflows");
    fs::create_dir_all(&home_wf_dir).unwrap();
    fs::write(
        home_wf_dir.join("bug-repro-fix.yaml"),
        minimal_valid_yaml("bug-repro-fix", "Home Bug Repro"),
    )
    .unwrap();

    let proj = create_project(
        &db,
        "Five Tier Proj".into(),
        "".into(),
        "".into(),
        repo_dir.0.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Save workspace workflow with slug `custom-alias-id` -> should be shadowed by `repo:file-alias`!
    let ws_alias = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("custom-alias-id".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("custom-alias-id", "WS Custom Alias"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    let list = list_workflows_with_dirs(
        &db,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    // 1. Untracked file in brand-new untracked `.helix/workflows/` is dirty (`-uall`)
    let first = list
        .iter()
        .find(|w| w.workflow_id == "repo:first-untracked")
        .expect("repo:first-untracked must be discovered");
    assert!(
        first.has_uncommitted_changes,
        "Untracked file in brand-new .helix/workflows/ directory must report has_uncommitted_changes=true"
    );
    assert_eq!(first.stage_count, 2);
    assert_eq!(first.step_count, 2);
    assert_eq!(first.agent_count, 1);
    assert_eq!(first.check_count, 1);
    assert_eq!(first.gate_count, 0);
    assert_eq!(first.loop_count, 0);
    assert_eq!(first.stages.len(), 2);
    assert_eq!(first.stages[0].id, "plan");
    assert_eq!(first.stages[1].step_kinds, vec![WorkflowStepKind::Check]);

    // 2. Repo extension precedence: .yaml wins over .yml and .md
    let ext_yaml = list.iter().find(|w| w.workflow_id == "repo:ext-race").unwrap();
    let ext_yml = list
        .iter()
        .find(|w| w.workflow_id == "repo:ext-race.yml")
        .unwrap();
    let ext_md = list
        .iter()
        .find(|w| w.workflow_id == "repo:ext-race.md")
        .unwrap();
    assert_eq!(ext_yaml.shadowed_by, None);
    assert_eq!(ext_yml.shadowed_by.as_deref(), Some("repo:ext-race"));
    assert_eq!(ext_md.shadowed_by.as_deref(), Some("repo:ext-race"));

    // 3. Invalid & oversized repo files surface cleanly with valid=false and structured diagnostics
    let broken = list
        .iter()
        .find(|w| w.workflow_id == "repo:broken-file")
        .unwrap();
    assert!(!broken.valid);
    assert!(broken
        .diagnostics
        .iter()
        .any(|d| d.code == "YAML_SYNTAX_ERROR"));

    let oversized = list
        .iter()
        .find(|w| w.workflow_id == "repo:too-big")
        .unwrap();
    assert!(!oversized.valid);
    assert!(oversized
        .diagnostics
        .iter()
        .any(|d| d.code == "FILE_TOO_LARGE"));

    // 4. `~/.helix/workflows/bug-repro-fix.yaml` (Tier 4) shadows Built-in `bug-repro-fix` (Tier 5)
    let home_bug = list
        .iter()
        .find(|w| w.workflow_id == "workspace-file:bug-repro-fix")
        .unwrap();
    assert_eq!(home_bug.shadowed_by, None);
    let builtin_bug = list
        .iter()
        .find(|w| w.workflow_id == "builtin:bug-repro-fix")
        .unwrap();
    assert_eq!(
        builtin_bug.shadowed_by.as_deref(),
        Some("workspace-file:bug-repro-fix")
    );
    // Built-in summary counts remain populated even when shadowed
    assert_eq!(builtin_bug.stage_count, 6);
    assert_eq!(builtin_bug.check_count, 2);
    assert_eq!(builtin_bug.gate_count, 1);

    // 5. Shadowing consistency when filename stem != YAML id
    let ws_alias_summary = list
        .iter()
        .find(|w| w.workflow_id == ws_alias.summary.workflow_id)
        .unwrap();
    assert_eq!(
        ws_alias_summary.shadowed_by.as_deref(),
        Some("repo:file-alias")
    );
    let resolved_alias = get_workflow_with_dirs(
        &db,
        "custom-alias-id",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(resolved_alias.summary.workflow_id, "repo:file-alias");

    // 6. Non-git directory gracefully reports has_uncommitted_changes = false
    let non_git_wf_dir = non_git_dir.0.join(".helix").join("workflows");
    fs::create_dir_all(&non_git_wf_dir).unwrap();
    fs::write(
        non_git_wf_dir.join("plain-dir.yaml"),
        minimal_valid_yaml("plain-dir", "Plain Dir"),
    )
    .unwrap();
    let non_git_list =
        list_workflows_with_dirs(&db, None, Some(&non_git_dir.0), Some(&home_dir.0))
            .await
            .unwrap();
    let plain = non_git_list
        .iter()
        .find(|w| w.workflow_id == "repo:plain-dir")
        .unwrap();
    assert!(!plain.has_uncommitted_changes);
}

#[tokio::test]
async fn store_cross_scope_forks_repo_updates_and_traversal_defense() {
    let db = init_memory_db().await.unwrap();
    let repo_dir = TempDirGuard(make_temp_dir("store-adv-repo"));
    let home_dir = TempDirGuard(make_temp_dir("store-adv-home"));

    let proj = create_project(
        &db,
        "Store Adv Proj".into(),
        "".into(),
        "".into(),
        repo_dir.0.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. Extended bad-slug & path-traversal rejection (absolute Unix/Windows paths, UNC, over-length >64)
    let long_slug = "a".repeat(65);
    for bad in [
        "/etc/passwd",
        "C:\\Windows\\System32\\evil",
        "C:/temp/evil",
        "\\\\server\\share\\evil",
        "nested/sub/flow",
        "nested\\sub\\flow",
        "../outside",
        long_slug.as_str(),
    ] {
        assert!(
            validate_workflow_slug(bad).is_err(),
            "Bad slug '{}' must be rejected",
            bad
        );
    }

    // Create real `.helix/workflows/` AND a sentinel file outside it (`.helix/outside.yaml`)
    let helix_dir = repo_dir.0.join(".helix");
    let repo_wf_dir = helix_dir.join("workflows");
    fs::create_dir_all(&repo_wf_dir).unwrap();
    let outside_sentinel = helix_dir.join("outside.yaml");
    fs::write(&outside_sentinel, "sentinel: true\n").unwrap();

    // Attempt delete, save, rename-via-workflowId, fork, and home-delete traversal against sentinel
    assert!(delete_workflow_with_dirs(
        &db,
        "repo:../outside",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .is_err());

    assert!(save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Repo,
            project_id: Some(proj.id.clone()),
            slug: Some("safe-slug".into()),
            workflow_id: Some("repo:../outside".into()),
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("safe-slug", "Safe"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .is_err());

    assert!(fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: "builtin:feature-ship".into(),
            target_scope: WorkflowTargetScope::Repo,
            slug: Some("../outside".into()),
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .is_err());

    assert!(delete_workflow_with_dirs(
        &db,
        "workspace-file:../outside",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .is_err());

    // Sentinel file outside `.helix/workflows/` must remain completely untouched
    assert_eq!(
        fs::read_to_string(&outside_sentinel).unwrap(),
        "sentinel: true\n"
    );

    // 2. Public `save_workflow` / `fork_workflow` reject Repo scope when `project_id` is None
    assert!(save_workflow(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Repo,
            project_id: None,
            slug: Some("no-proj".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("no-proj", "No Proj"),
        },
    )
    .await
    .is_err());

    assert!(fork_workflow(
        &db,
        ForkWorkflowInput {
            source_workflow_id: "builtin:feature-ship".into(),
            target_scope: WorkflowTargetScope::Repo,
            slug: None,
            project_id: None,
        },
    )
    .await
    .is_err());

    // 3. Fork Built-in -> Repo twice: first keeps `feature-ship`, second allocates `feature-ship-2`
    let fork1 = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: "builtin:feature-ship".into(),
            target_scope: WorkflowTargetScope::Repo,
            slug: None,
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(fork1.summary.workflow_id, "repo:feature-ship");

    let fork2 = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: "builtin:feature-ship".into(),
            target_scope: WorkflowTargetScope::Repo,
            slug: None,
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(fork2.summary.workflow_id, "repo:feature-ship-2");
    assert_eq!(fork2.definition.as_ref().unwrap().id, "feature-ship-2");

    // 4. Fork Workspace -> Repo (Export to Repo) and Workspace -> Workspace (auto-suffix `-2`)
    let ws_orig = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("team-flow".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("team-flow", "Team Flow"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    // Bare UUID lookup resolves the workspace workflow
    let bare_uuid = ws_orig
        .summary
        .workflow_id
        .strip_prefix("workspace:")
        .unwrap();
    let by_uuid = get_workflow_with_dirs(
        &db,
        bare_uuid,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(by_uuid.summary.workflow_id, ws_orig.summary.workflow_id);

    let ws_dup = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: ws_orig.summary.workflow_id.clone(),
            target_scope: WorkflowTargetScope::Workspace,
            slug: None,
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(ws_dup.summary.slug, "team-flow-2");
    assert_eq!(ws_dup.definition.as_ref().unwrap().id, "team-flow-2");

    let exported_repo = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: ws_orig.summary.workflow_id.clone(),
            target_scope: WorkflowTargetScope::Repo,
            slug: None,
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(exported_repo.summary.workflow_id, "repo:team-flow");

    // 5. Fork Markdown Repo workflow -> Workspace preserves Markdown format & rewrites frontmatter `id:`
    let md_repo_path = repo_wf_dir.join("md-flow.md");
    fs::write(
        &md_repo_path,
        "---\napiVersion: helix.workflow/v1\nid: md-flow\nname: MD Flow\n---\n\n## Step: check_ok (check)\ncommand: echo ok\nexpect: exit_0\n",
    )
    .unwrap();
    let forked_md_ws = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: "repo:md-flow".into(),
            target_scope: WorkflowTargetScope::Workspace,
            slug: Some("md-flow-copy".into()),
            project_id: Some(proj.id.clone()),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(forked_md_ws.summary.format, WorkflowFormat::Markdown);
    assert_eq!(forked_md_ws.summary.slug, "md-flow-copy");
    assert_eq!(forked_md_ws.definition.as_ref().unwrap().id, "md-flow-copy");

    // 6. Max-length (64-char) slug fork to same scope allocates valid <=64-char `-2` slug
    let max_slug = "a".repeat(64);
    let max_ws = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: None,
            slug: Some(max_slug.clone()),
            workflow_id: None,
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml(&max_slug, "Max Len"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    let max_fork = fork_workflow_with_dirs(
        &db,
        ForkWorkflowInput {
            source_workflow_id: max_ws.summary.workflow_id.clone(),
            target_scope: WorkflowTargetScope::Workspace,
            slug: None,
            project_id: None,
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(max_fork.summary.slug.len() <= 64);
    assert!(max_fork.summary.slug.ends_with("-2"));

    // 7. Repo update replacing `.yml` with `.yaml` removes the old `.yml` file cleanly
    let old_yml = repo_wf_dir.join("legacy-ext.yml");
    fs::write(&old_yml, minimal_valid_yaml("legacy-ext", "Old YML")).unwrap();
    let upgraded_repo = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Repo,
            project_id: Some(proj.id.clone()),
            slug: Some("legacy-ext".into()),
            workflow_id: Some("repo:legacy-ext".into()),
            format: Some(WorkflowFormat::Yaml),
            raw_content: minimal_valid_yaml("legacy-ext", "New YAML"),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert_eq!(upgraded_repo.summary.name, "New YAML");
    assert!(!old_yml.exists(), "Old .yml file should be removed");
    assert!(repo_wf_dir.join("legacy-ext.yaml").is_file());

    // 8. Delete `~/.helix/workflows/` file via `workspace-file:<slug>` and SQLite workflow via bare UUID
    let home_wf_dir = home_dir.0.join(".helix").join("workflows");
    fs::create_dir_all(&home_wf_dir).unwrap();
    let home_file = home_wf_dir.join("home-del.yaml");
    fs::write(&home_file, minimal_valid_yaml("home-del", "Home Del")).unwrap();
    delete_workflow_with_dirs(
        &db,
        "workspace-file:home-del",
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(!home_file.exists());

    delete_workflow_with_dirs(
        &db,
        bare_uuid,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(get_workflow_with_dirs(
        &db,
        &ws_orig.summary.workflow_id,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .is_err());
}

fn create_dir_link_for_test(target: &std::path::Path, link: &std::path::Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(target, link).is_ok() {
            return true;
        }
        // Fallback to an NTFS directory junction (requires no elevation) when Developer Mode is off.
        // Only works when target exists.
        if target.exists() {
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .output();
            if let Ok(out) = status {
                return out.status.success();
            }
        }
        false
    }
}

#[tokio::test]
async fn discovery_refuses_symlinked_helix_and_workflows_dirs_escaping_root() {
    let db = init_memory_db().await.unwrap();
    let repo_dir = TempDirGuard(make_temp_dir("wf-symlink-repo"));
    let home_dir = TempDirGuard(make_temp_dir("wf-symlink-home"));
    let outside_dir = TempDirGuard(make_temp_dir("wf-symlink-outside"));

    let outside_wf_dir = outside_dir.0.join("workflows");
    fs::create_dir_all(&outside_wf_dir).unwrap();
    fs::write(
        outside_wf_dir.join("escaped-repo.yaml"),
        minimal_valid_yaml("escaped-repo", "Escaped Repo"),
    )
    .unwrap();
    fs::write(
        outside_wf_dir.join("escaped-home.yaml"),
        minimal_valid_yaml("escaped-home", "Escaped Home"),
    )
    .unwrap();

    // 1. Repo `.helix/workflows` points outside `repo_dir`
    let repo_helix = repo_dir.0.join(".helix");
    fs::create_dir_all(&repo_helix).unwrap();
    let repo_wf_link = repo_helix.join("workflows");
    let linked_repo = create_dir_link_for_test(&outside_wf_dir, &repo_wf_link);

    // 2. Home `.helix` itself points outside `home_dir`
    let home_helix_link = home_dir.0.join(".helix");
    let linked_home = create_dir_link_for_test(&outside_dir.0, &home_helix_link);

    assert!(
        linked_repo && linked_home,
        "Expected test environment to support directory symlinks or NTFS junctions"
    );

    let discovered = discover_workflows(&db, None, Some(&repo_dir.0), Some(&home_dir.0))
        .await
        .unwrap();
    assert!(
        !discovered.iter().any(|r| r.summary.slug == "escaped-repo"),
        "Discovery must refuse repo .helix/workflows symlink/junction escaping working_dir"
    );
    assert!(
        !discovered.iter().any(|r| r.summary.slug == "escaped-home"),
        "Discovery must refuse home .helix symlink/junction escaping home_dir"
    );

    // Clean up directory links before TempDirGuard drops on Windows
    let _ = fs::remove_dir(&repo_wf_link);
    let _ = fs::remove_dir(&home_helix_link);

    // 3. Dangling symlink on `.helix` must trigger explicit refusal on save (Nit 5)
    let dangling_repo = TempDirGuard(make_temp_dir("wf-dangling-repo"));
    let missing_target = outside_dir.0.join("does-not-exist");
    let dangling_link = dangling_repo.0.join(".helix");
    #[cfg(unix)]
    let created_dangling = std::os::unix::fs::symlink(&missing_target, &dangling_link).is_ok();
    #[cfg(windows)]
    let created_dangling = std::os::windows::fs::symlink_dir(&missing_target, &dangling_link).is_ok();

    if created_dangling {
        let proj = create_project(
            &db,
            "WF Dangling".into(),
            "".into(),
            "".into(),
            dangling_repo.0.to_string_lossy().to_string(),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        let err = save_workflow_with_dirs(
            &db,
            SaveWorkflowInput {
                target_scope: WorkflowTargetScope::Repo,
                project_id: Some(proj.id.clone()),
                slug: Some("dangling-test".into()),
                workflow_id: None,
                format: Some(WorkflowFormat::Yaml),
                raw_content: minimal_valid_yaml("dangling-test", "Dangling Test"),
            },
            Some(&dangling_repo.0),
            Some(&home_dir.0),
        )
        .await
        .expect_err("Saving through dangling .helix symlink must be refused");
        assert!(
            err.to_ascii_lowercase().contains("symlink"),
            "Expected explicit symlink refusal error, got: {}",
            err
        );
        let _ = fs::remove_dir(&dangling_link);
    }
}

#[tokio::test]
async fn workspace_sqlite_markdown_h3_headings_roundtrip_and_bom_stripping() {
    let db = init_memory_db().await.unwrap();
    let repo_dir = TempDirGuard(make_temp_dir("wf-md-h3-repo"));
    let home_dir = TempDirGuard(make_temp_dir("wf-md-h3-home"));
    let proj = create_project(
        &db,
        "WF MD H3".into(),
        "".into(),
        "".into(),
        repo_dir.0.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let md_with_h3_and_bom = "\u{FEFF}---\r\napiVersion: helix.workflow/v1\r\nid: md-h3-flow\r\nname: H3 Markdown Flow\r\ndescription: Uses h3 stage and step headings\r\n---\r\n\r\n### Stage: Verify\r\n\r\n### Step: run_check (check)\r\ncommand: echo ok\r\nexpect: exit_0\r\n";

    let saved = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Workspace,
            project_id: Some(proj.id.clone()),
            slug: Some("md-h3-flow".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Markdown),
            raw_content: md_with_h3_and_bom.to_string(),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    assert!(
        saved.summary.valid,
        "Diagnostics: {:?}",
        saved.summary.diagnostics
    );
    assert_eq!(saved.summary.format, WorkflowFormat::Markdown);
    assert!(
        !saved.raw_content.starts_with('\u{FEFF}'),
        "Saved raw_content should have leading UTF-8 BOM stripped"
    );
    assert!(!saved.raw_content.contains('\r'));

    // Read back via list_workflows and get_workflow (format is auto-detected from DB text)
    let listed = list_workflows_with_dirs(
        &db,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    let summary = listed
        .iter()
        .find(|w| w.workflow_id == saved.summary.workflow_id)
        .expect("H3 markdown workflow should appear in list_workflows");
    assert!(summary.valid);
    assert_eq!(summary.format, WorkflowFormat::Markdown);
    assert_eq!(summary.stage_count, 1);
    assert_eq!(summary.check_count, 1);

    let fetched = get_workflow_with_dirs(
        &db,
        &saved.summary.workflow_id,
        Some(&proj.id),
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();
    assert!(
        fetched.summary.valid,
        "Diagnostics: {:?}",
        fetched.summary.diagnostics
    );
    assert_eq!(fetched.summary.format, WorkflowFormat::Markdown);
    let def = fetched.definition.expect("Definition should parse on readback");
    assert_eq!(def.stages.len(), 1);
    assert_eq!(def.stages[0].steps.len(), 1);
    assert_eq!(def.stages[0].steps[0].id, "run_check");
}

#[test]
fn validator_catches_cross_stage_depends_on_cycle_and_mutual_outputs() {
    let cyclic_cross_stage = r#"
apiVersion: helix.workflow/v1
id: cross-stage-cycle
name: Cross-Stage Cycle
stages:
  - id: stage_0
    name: Stage 0
    steps:
      - id: a1
        kind: agent
        title: Step A1
        dependsOn: [b1]
        prompt: "Consume ${{ steps.b1.outputs.out_b }}"
        outputs:
          out_a: { type: string, required: true }
      - id: a2
        kind: agent
        title: Step A2
        prompt: "Independent step A2"
  - id: stage_1
    name: Stage 1
    steps:
      - id: b1
        kind: agent
        title: Step B1
        dependsOn: [a2]
        prompt: "Consume ${{ steps.a1.outputs.out_a }}"
        outputs:
          out_b: { type: string, required: true }
"#;

    let res = validate_workflow(cyclic_cross_stage, Some(WorkflowFormat::Yaml));
    assert!(!res.valid, "Cross-stage dependency inversion must be rejected");
    assert!(
        res.diagnostics.iter().any(|d| d.code == "DEPENDENCY_CYCLE"),
        "Expected DEPENDENCY_CYCLE diagnostic, got: {:?}",
        res.diagnostics
    );

    // Valid cross-stage explicit dependsOn (Stage 1 depending on Stage 0) must still pass
    let valid_cross_stage = r#"
apiVersion: helix.workflow/v1
id: cross-stage-valid
name: Cross-Stage Valid
stages:
  - id: stage_0
    name: Stage 0
    steps:
      - id: a1
        kind: agent
        title: Step A1
        prompt: "Produce A1"
        outputs:
          out_a: { type: string, required: true }
      - id: a2
        kind: agent
        title: Step A2
        prompt: "Produce A2"
  - id: stage_1
    name: Stage 1
    steps:
      - id: b1
        kind: agent
        title: Step B1
        dependsOn: [a2]
        prompt: "Consume ${{ steps.a1.outputs.out_a }}"
"#;

    let ok_res = validate_workflow(valid_cross_stage, Some(WorkflowFormat::Yaml));
    assert!(
        ok_res.valid,
        "Valid forward cross-stage dependsOn should pass, got: {:?}",
        ok_res.diagnostics
    );
}

#[tokio::test]
async fn save_repo_md_alongside_existing_yaml_returns_exact_saved_md_record() {
    let db = init_memory_db().await.unwrap();
    let repo_dir = TempDirGuard(make_temp_dir("wf-dual-ext-repo"));
    let home_dir = TempDirGuard(make_temp_dir("wf-dual-ext-home"));
    let proj = create_project(
        &db,
        "WF Dual Ext".into(),
        "".into(),
        "".into(),
        repo_dir.0.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let repo_wf_dir = repo_dir.0.join(".helix").join("workflows");
    fs::create_dir_all(&repo_wf_dir).unwrap();
    fs::write(
        repo_wf_dir.join("dual.yaml"),
        minimal_valid_yaml("dual", "Dual YAML Version"),
    )
    .unwrap();

    let md_content = "---\napiVersion: helix.workflow/v1\nid: dual\nname: Dual Markdown Version\n---\n\n## Step: verify (check)\ncommand: echo md\nexpect: exit_0\n";
    let saved_md = save_workflow_with_dirs(
        &db,
        SaveWorkflowInput {
            target_scope: WorkflowTargetScope::Repo,
            project_id: Some(proj.id.clone()),
            slug: Some("dual".into()),
            workflow_id: None,
            format: Some(WorkflowFormat::Markdown),
            raw_content: md_content.to_string(),
        },
        Some(&repo_dir.0),
        Some(&home_dir.0),
    )
    .await
    .unwrap();

    assert_eq!(saved_md.summary.workflow_id, "repo:dual.md");
    assert_eq!(saved_md.summary.format, WorkflowFormat::Markdown);
    assert_eq!(saved_md.summary.name, "Dual Markdown Version");
    assert!(
        saved_md
            .summary
            .file_path
            .as_deref()
            .is_some_and(|p| p.ends_with("dual.md")),
        "Expected saved record file_path to point to dual.md, got: {:?}",
        saved_md.summary.file_path
    );
    assert_eq!(saved_md.summary.shadowed_by.as_deref(), Some("repo:dual"));
}

#[test]
fn loop_fixer_alias_pass_when_and_loop_template_references_validate_cleanly() {
    let valid_fixer_yaml = r#"apiVersion: helix.workflow/v1
id: review-fixer-loop
name: Review and Fix Loop
version: 1
mode: strict
stages:
  - id: quality
    name: Review and Fix Loop
    steps:
      - id: review_cycle
        kind: loop
        title: Review & Fix Cycle
        maxIterations: 4
        passWhen: "${{ loop.lastEvaluatorOutputs.verdict == 'APPROVE' }}"
        onExhausted: human_gate
        evaluator:
          role: reviewer
          prompt: |
            Iteration ${{ loop.iteration }}/${{ loop.maxIterations }}.
            Previous findings: ${{ loop.previousFindings }}
            Previous check stderr: ${{ loop.previousCheckStderr }}
            Last check exit code: ${{ loop.lastCheckExitCode }}
            Post-fix stderr: ${{ loop.lastPostFixCheck.stderrTail }}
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
          prompt: |
            Fix findings (${{ loop.iteration }}/${{ loop.max_iterations }}):
            ${{ loop.lastEvaluatorOutputs.findings }}
            Stderr: ${{ loop.lastCheckStderr }}
            Exit: ${{ loop.lastPostFixCheck.exitCode }}
        postFixCheck:
          command: "cargo check"
          expect: exit_0
  - id: report
    name: Report
    steps:
      - id: summarize
        kind: agent
        title: Summarize Loop
        prompt: |
          Verdict: ${{ steps.review_cycle.outputs.verdict }}
          Iterations used: ${{ steps.review_cycle.outputs.iterationsUsed }}
          Iterations snake: ${{ steps.review_cycle.outputs.iterations_used }}
          History: ${{ steps.review_cycle.outputs.history }}
"#;

    let res = validate_workflow(valid_fixer_yaml, Some(WorkflowFormat::Yaml));
    assert!(
        res.valid,
        "Expected valid loop workflow with fixer alias and passWhen, got: {:?}",
        res.diagnostics
    );
    assert!(res.diagnostics.is_empty());
    let def = res.definition.expect("parsed definition");
    let loop_step = &def.stages[0].steps[0];
    assert_eq!(loop_step.kind, WorkflowStepKind::Loop);
    assert!(loop_step.optimizer.is_some(), "fixer alias must populate optimizer");
    assert_eq!(
        loop_step.pass_when.as_deref(),
        Some("${{ loop.lastEvaluatorOutputs.verdict == 'APPROVE' }}")
    );

    // Snake_case pass_when bare expression (without ${{ ... }}) and invalid field detection
    let bad_pass_when_yaml = r#"apiVersion: helix.workflow/v1
id: bad-pass-when
name: Bad Pass When
stages:
  - id: quality
    name: Quality
    steps:
      - id: cycle
        kind: loop
        title: Cycle
        maxIterations: 2
        pass_when: "loop.lastEvaluatorOutputs.unknown_field == 'APPROVE'"
        evaluator:
          prompt: "Evaluate"
          outputs:
            verdict:
              type: enum
              values: [APPROVE, NEEDS_FIX]
              required: true
        fixer:
          prompt: "Fix"
"#;
    let bad_pw_res = validate_workflow(bad_pass_when_yaml, Some(WorkflowFormat::Yaml));
    assert!(!bad_pw_res.valid);
    assert!(
        bad_pw_res
            .diagnostics
            .iter()
            .any(|d| d.code == "UNKNOWN_OUTPUT_REFERENCE" && d.path.ends_with(".passWhen")),
        "Expected UNKNOWN_OUTPUT_REFERENCE on passWhen, got: {:?}",
        bad_pw_res.diagnostics
    );

    // Missing fixer/optimizer reports clear diagnostic
    let missing_fixer_yaml = r#"apiVersion: helix.workflow/v1
id: missing-fixer
name: Missing Fixer
stages:
  - id: quality
    name: Quality
    steps:
      - id: cycle
        kind: loop
        title: Cycle
        maxIterations: 2
        evaluator:
          prompt: "Evaluate"
"#;
    let missing_res = validate_workflow(missing_fixer_yaml, Some(WorkflowFormat::Yaml));
    assert!(!missing_res.valid);
    let missing_diag = missing_res
        .diagnostics
        .iter()
        .find(|d| d.code == "MISSING_LOOP_OPTIMIZER")
        .expect("expected MISSING_LOOP_OPTIMIZER");
    assert!(
        missing_diag.message.contains("fixer"),
        "expected diagnostic message to mention fixer/optimizer, got: {}",
        missing_diag.message
    );
}
