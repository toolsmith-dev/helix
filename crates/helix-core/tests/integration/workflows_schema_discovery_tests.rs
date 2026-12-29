use std::fs;
use std::path::PathBuf;
use std::process::Command;

use chrono::Utc;
use helix_core::db::init_memory_db;
use helix_core::service::{create_project, create_session};
use helix_core::teamwork::{get_teamwork_run, list_teamwork_tasks, TeamworkRun, TeamworkTask};
use helix_core::workflows::{
    delete_workflow_with_dirs, fork_workflow_with_dirs, get_workflow_with_dirs,
    list_workflows_with_dirs, parse_workflow, save_workflow_with_dirs, validate_workflow,
    validate_workflow_slug, CheckExpectation, ForkWorkflowInput, LoopExhaustedPolicy,
    SaveWorkflowInput, WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowSourceKind,
    WorkflowStepKind, WorkflowTargetScope, BUILTIN_BLUEPRINTS, WORKFLOW_API_VERSION,
};
use serde_json::json;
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
        let lower = bp.raw_yaml.to_ascii_lowercase();
        assert!(
            !lower.contains("0-token") && !lower.contains("0 token"),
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
                assert_eq!(counts.check_count, 1);
                assert_eq!(counts.loop_count, 1);
                assert_eq!(def.stages[1].steps.len(), 3);
            }
            "bug-repro-fix" => {
                assert_eq!(counts.stage_count, 6);
                assert_eq!(counts.check_count, 2);
                assert_eq!(counts.gate_count, 1);
                let repro_check = &def.stages[2].steps[0];
                assert_eq!(repro_check.expect, Some(CheckExpectation::ExitNonzero));
                let fix_check = &def.stages[4].steps[0];
                assert_eq!(fix_check.expect, Some(CheckExpectation::Exit0));
            }
            _ => unreachable!(),
        }
    }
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
