use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use helix_core::db::init_memory_db;
use helix_core::service::{create_project, create_session};
use helix_core::workflows::{
    compile_workflow_plan, discover_workflows, parse_workflow_yaml, validate_and_resolve_inputs,
    validate_workflow, CheckExpectation, LoopExhaustedPolicy, StartWorkflowRunInput,
    WorkflowBindingPolicy, WorkflowFormat, WorkflowInputType, WorkflowOutputType,
    WorkflowSourceKind, WorkflowStepKind, WORKFLOW_API_VERSION,
};
use serde_json::json;
use uuid::Uuid;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates dir")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn make_empty_temp_dir(label: &str) -> TempDirGuard {
    let dir = std::env::temp_dir().join(format!("helix-repo-wf-{}-{}", label, Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    TempDirGuard(dir)
}

#[test]
fn repo_helix_workflows_parse_and_validate_with_zero_errors() {
    let root = repo_root();
    let workflows_dir = root.join(".helix").join("workflows");
    assert!(
        workflows_dir.is_dir(),
        "Expected repo workflows directory at {}",
        workflows_dir.display()
    );

    let expected_slugs = [
        "feature-ship",
        "pr-review-fix",
        "feature-development",
        "release-qa",
        "ux-world-class-iteration",
        "ui-screen-feedback-audit",
        "ui-feedback-remediation",
        "feature-promo-video",
    ];
    for slug in expected_slugs {
        let path = workflows_dir.join(format!("{}.yaml", slug));
        assert!(
            path.is_file(),
            "Expected git-tracked workflow file at {}",
            path.display()
        );

        let raw = fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("Failed to read {}: {}", path.display(), e));

        // Ensure zero internal jargon in repo workflows
        let lower = raw.to_ascii_lowercase();
        assert!(
            !lower.contains("0-token")
                && !lower.contains("0 token")
                && !lower.contains("zero-token")
                && !lower.contains("zero token"),
            "Workflow '{}' must not contain internal '0-token' jargon",
            slug
        );

        // 1. Direct YAML parse check
        let parsed = parse_workflow_yaml(&raw)
            .unwrap_or_else(|e| panic!("parse_workflow_yaml failed for '{}': {:?}", slug, e.diagnostics));
        assert_eq!(parsed.format, WorkflowFormat::Yaml);
        assert_eq!(parsed.definition.api_version, WORKFLOW_API_VERSION);
        assert_eq!(parsed.definition.id, slug);

        // 2. Full schema + DAG + template expression validation
        let validation = validate_workflow(&raw, Some(WorkflowFormat::Yaml));
        assert!(
            validation.valid,
            "validate_workflow failed for '{}': {:?}",
            slug, validation.diagnostics
        );
        assert!(
            validation.diagnostics.is_empty(),
            "Expected 0 errors and 0 warnings for '{}', got: {:?}",
            slug,
            validation.diagnostics
        );

        let def = validation
            .definition
            .expect("validated workflow should return parsed definition");
        let primary_count = def.inputs.values().filter(|i| i.primary).count();
        assert_eq!(
            primary_count, 1,
            "Workflow '{}' should declare exactly 1 primary input",
            slug
        );

        match slug {
            "feature-ship" => {
                // Parallel backend/frontend worktrees
                let impl_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "implement")
                    .expect("feature-ship must have an 'implement' stage");
                let backend_step = impl_stage
                    .steps
                    .iter()
                    .find(|s| s.id == "impl_backend")
                    .expect("implement stage must include impl_backend");
                let frontend_step = impl_stage
                    .steps
                    .iter()
                    .find(|s| s.id == "impl_frontend")
                    .expect("implement stage must include impl_frontend");
                assert_eq!(backend_step.use_worktree, Some(true));
                assert_eq!(frontend_step.use_worktree, Some(true));

                // Deterministic shell checks tailored to toolsmith-dev/helix
                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                let check_commands: Vec<&str> = all_steps
                    .iter()
                    .filter(|s| s.kind == WorkflowStepKind::Check)
                    .map(|s| {
                        assert_eq!(s.expect, Some(CheckExpectation::Exit0));
                        s.command.as_deref().unwrap_or("")
                    })
                    .collect();
                assert!(
                    check_commands
                        .iter()
                        .any(|c| c.contains("cargo nextest run -p helix-core -p helix-server")),
                    "feature-ship must check Rust core & server tests; got {:?}",
                    check_commands
                );
                assert!(
                    check_commands
                        .iter()
                        .any(|c| c.contains("pnpm exec tsc --noEmit")),
                    "feature-ship must run frontend typecheck; got {:?}",
                    check_commands
                );
                assert!(
                    check_commands.iter().any(|c| c.contains("pnpm test")),
                    "feature-ship must run frontend tests; got {:?}",
                    check_commands
                );
                assert!(
                    check_commands.iter().any(|c| c.contains("pnpm run build")),
                    "feature-ship must run frontend build; got {:?}",
                    check_commands
                );

                // Durable human approval gate
                assert!(
                    all_steps
                        .iter()
                        .any(|s| s.kind == WorkflowStepKind::HumanGate),
                    "feature-ship must include a durable human_gate step"
                );

                // Bounded Review-Fix loop
                let loop_step = all_steps
                    .iter()
                    .find(|s| s.kind == WorkflowStepKind::Loop)
                    .expect("feature-ship must include a bounded review-fix loop step");
                assert_eq!(loop_step.max_iterations, Some(3));
                assert_eq!(loop_step.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
                assert!(loop_step.evaluator.is_some());
                assert!(loop_step.optimizer.is_some());
                assert!(loop_step.post_fix_check.is_some());

                // PR creation stage
                let ship_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "ship")
                    .expect("feature-ship must have a 'ship' stage");
                assert!(
                    ship_stage.steps.iter().any(|s| s.id == "open_pr"),
                    "ship stage must contain open_pr step"
                );
            }
            "feature-development" => {
                assert_eq!(def.category, "shipping");
                assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);
                let team = def.team.as_ref().expect("feature-development team defaults");
                assert!(team.preset.is_none(), "repo workflows must not use local team.preset");
                assert_eq!(team.default_agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(team.default_model.as_deref(), Some("Auto (Homelab)"));
                assert_eq!(team.max_parallel_workers, Some(3));
                assert_eq!(team.max_retries, Some(3));

                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                let stage_idx_of = |step_id: &str| {
                    def.stages
                        .iter()
                        .position(|s| s.steps.iter().any(|st| st.id == step_id))
                        .unwrap_or_else(|| panic!("step '{}' not found", step_id))
                };
                let find_step = |id: &str| -> &helix_core::workflows::WorkflowStep {
                    all_steps
                        .iter()
                        .copied()
                        .find(|s| s.id == id)
                        .unwrap_or_else(|| panic!("missing step '{}'", id))
                };

                for role in [
                    "architect",
                    "backend_engineer",
                    "frontend_engineer",
                    "reviewer",
                    "implementer",
                    "release_engineer",
                ] {
                    let binding = def
                        .roles
                        .get(role)
                        .unwrap_or_else(|| panic!("missing role binding '{}'", role));
                    assert!(
                        binding.config_options.is_empty(),
                        "role '{}' must not pin config options unsupported by DeepSeek Harness",
                        role
                    );
                    assert!(binding.agent_connection_id.is_none());
                    assert!(binding.agent_kind.is_none());
                    assert!(binding.model.is_none());
                }

                // Intake/spec agent + durable human spec gate.
                let draft_spec = find_step("draft_spec");
                assert_eq!(draft_spec.kind, WorkflowStepKind::Agent);
                assert_eq!(draft_spec.role.as_deref(), Some("architect"));
                assert_eq!(draft_spec.use_worktree, Some(false));
                let spec_output = draft_spec
                    .outputs
                    .get("spec_path")
                    .expect("draft_spec must declare spec_path output");
                assert_eq!(spec_output.output_type, WorkflowOutputType::FilePath);
                assert!(spec_output.required);

                let approve_spec = find_step("approve_spec");
                assert_eq!(approve_spec.kind, WorkflowStepKind::HumanGate);
                assert_eq!(approve_spec.timeout_hours, Some(48));
                assert_eq!(
                    approve_spec.preview_artifacts,
                    vec!["${{ steps.draft_spec.outputs.spec_path }}".to_string()]
                );
                let spec_actions = approve_spec.actions.as_ref().expect("spec gate actions");
                assert_eq!(
                    spec_actions.approve.as_ref().and_then(|a| a.next.as_deref()),
                    Some("continue")
                );
                assert_eq!(
                    spec_actions.rework.as_ref().and_then(|a| a.route_to.as_deref()),
                    Some("draft_spec")
                );
                assert_eq!(
                    spec_actions.reject.as_ref().and_then(|a| a.next.as_deref()),
                    Some("cancel")
                );
                assert!(stage_idx_of("draft_spec") < stage_idx_of("approve_spec"));

                // Guarded parallel implementation worktrees.
                for (id, role, input_flag) in [
                    ("impl_backend", "backend_engineer", "include_backend"),
                    ("impl_frontend", "frontend_engineer", "include_ui"),
                ] {
                    let step = find_step(id);
                    assert_eq!(step.kind, WorkflowStepKind::Agent);
                    assert_eq!(step.role.as_deref(), Some(role));
                    assert_eq!(step.use_worktree, Some(true));
                    assert!(
                        step.when.as_deref().unwrap_or("").contains(input_flag),
                        "step '{}' must guard on inputs.{}",
                        id,
                        input_flag
                    );
                }

                // Deterministic checks use commands present in package.json / repo scripts
                // and route failures back to the owning implementation step.
                for (id, expected_command, expected_route) in [
                    (
                        "check_backend",
                        "cargo nextest run -p helix-core -p helix-server",
                        "impl_backend",
                    ),
                    ("check_frontend_typecheck", "pnpm exec tsc --noEmit", "impl_frontend"),
                    ("check_frontend_tests", "pnpm test", "impl_frontend"),
                    ("check_frontend_build", "pnpm run build", "impl_frontend"),
                ] {
                    let step = find_step(id);
                    assert_eq!(step.kind, WorkflowStepKind::Check);
                    assert_eq!(step.command.as_deref(), Some(expected_command));
                    assert_eq!(step.expect, Some(CheckExpectation::Exit0));
                    assert!(step.timeout_seconds.unwrap_or(0) > 0);
                    let on_fail = step.on_fail.as_ref().expect("check onFail policy");
                    assert_eq!(on_fail.route_to.as_deref(), Some(expected_route));
                    assert_eq!(on_fail.max_iterations, Some(3));
                    assert!(
                        stage_idx_of(expected_route) < stage_idx_of(id),
                        "onFail.routeTo '{}' must target an upstream step of '{}'",
                        expected_route,
                        id
                    );
                }
                let node_deps = find_step("check_node_deps");
                assert_eq!(node_deps.kind, WorkflowStepKind::Check);
                assert_eq!(
                    node_deps.command.as_deref(),
                    Some("pnpm install --frozen-lockfile")
                );
                assert_eq!(node_deps.expect, Some(CheckExpectation::Exit0));
                assert!(node_deps.timeout_seconds.unwrap_or(0) > 0);
                assert_eq!(
                    node_deps.on_fail.as_ref().and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                assert_eq!(
                    find_step("check_frontend_typecheck").depends_on,
                    vec!["check_node_deps".to_string()]
                );
                let verify_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "verify")
                    .expect("feature-development must have a 'verify' stage");
                let verify_step_idx = |step_id: &str| {
                    verify_stage
                        .steps
                        .iter()
                        .position(|s| s.id == step_id)
                        .unwrap_or_else(|| panic!("step '{}' not found in verify stage", step_id))
                };
                assert!(verify_step_idx("check_node_deps") < verify_step_idx("check_frontend_typecheck"));
                assert_eq!(
                    find_step("check_frontend_tests").depends_on,
                    vec!["check_frontend_typecheck".to_string()]
                );
                assert_eq!(
                    find_step("check_frontend_build").depends_on,
                    vec!["check_frontend_tests".to_string()]
                );

                // Bounded review-fix loop with evaluator, optimizer and postFixCheck.
                let review_fix = find_step("review_fix");
                assert_eq!(review_fix.kind, WorkflowStepKind::Loop);
                assert_eq!(review_fix.max_iterations, Some(3));
                assert_eq!(review_fix.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
                assert!(review_fix
                    .pass_when
                    .as_deref()
                    .unwrap_or("")
                    .contains("loop.lastEvaluatorOutputs.verdict"));
                let evaluator = review_fix.evaluator.as_ref().expect("review evaluator");
                let optimizer = review_fix.optimizer.as_ref().expect("review optimizer");
                assert_eq!(evaluator.role.as_deref(), Some("reviewer"));
                assert_eq!(optimizer.role.as_deref(), Some("implementer"));
                assert_eq!(optimizer.use_worktree, Some(true));
                let post_fix = review_fix
                    .post_fix_check
                    .as_ref()
                    .expect("review postFixCheck");
                assert_eq!(post_fix.command, "pnpm run build");
                assert_eq!(post_fix.expect, Some(CheckExpectation::Exit0));

                // Final human gate + ship/handoff step gated by open_pr input.
                let final_gate = find_step("approve_delivery");
                assert_eq!(final_gate.kind, WorkflowStepKind::HumanGate);
                assert_eq!(final_gate.timeout_hours, Some(48));
                assert!(final_gate
                    .preview_artifacts
                    .iter()
                    .any(|a| a == "${{ steps.draft_spec.outputs.spec_path }}"));
                assert!(final_gate
                    .preview_artifacts
                    .iter()
                    .any(|a| a == "${{ steps.impl_frontend.outputs.screenshots }}"));
                let final_actions = final_gate.actions.as_ref().expect("final gate actions");
                assert_eq!(
                    final_actions.rework.as_ref().and_then(|a| a.route_to.as_deref()),
                    Some("draft_spec")
                );
                assert!(stage_idx_of("draft_spec") < stage_idx_of("approve_delivery"));

                let open_pr_input = def.inputs.get("open_pr").expect("open_pr input");
                assert_eq!(open_pr_input.input_type, WorkflowInputType::Boolean);
                assert_eq!(open_pr_input.default, Some(serde_json::json!(true)));
                let open_pr = find_step("open_pr");
                assert_eq!(open_pr.kind, WorkflowStepKind::Agent);
                assert_eq!(open_pr.role.as_deref(), Some("release_engineer"));
                assert_eq!(open_pr.use_worktree, Some(false));
                let open_pr_prompt = open_pr.prompt.as_deref().unwrap_or("");
                assert!(open_pr_prompt.contains("${{ inputs.open_pr }}"));
                assert!(open_pr_prompt.contains("Do NOT auto-merge"));
                assert!(stage_idx_of("approve_delivery") < stage_idx_of("open_pr"));

                for step in &all_steps {
                    assert!(step.agent_connection_id.is_none());
                    assert!(step.target_node_id.is_none());
                    for actor in [step.evaluator.as_ref(), step.optimizer.as_ref()]
                        .into_iter()
                        .flatten()
                    {
                        assert!(actor.agent_connection_id.is_none());
                        assert!(actor.target_node_id.is_none());
                    }
                }
            }
            "release-qa" => {
                assert!(
                    matches!(def.category.as_str(), "release" | "qa"),
                    "release-qa category must be release or qa, got '{}'",
                    def.category
                );
                assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);
                let team = def.team.as_ref().expect("release-qa team defaults");
                assert!(team.preset.is_none(), "repo workflows must not use local team.preset");
                assert_eq!(team.default_agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(team.default_model.as_deref(), Some("Auto (Homelab)"));
                assert_eq!(team.max_parallel_workers, Some(2));
                assert_eq!(team.max_retries, Some(3));

                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                let stage_idx_of = |step_id: &str| {
                    def.stages
                        .iter()
                        .position(|s| s.steps.iter().any(|st| st.id == step_id))
                        .unwrap_or_else(|| panic!("step '{}' not found", step_id))
                };
                let find_step = |id: &str| -> &helix_core::workflows::WorkflowStep {
                    all_steps
                        .iter()
                        .copied()
                        .find(|s| s.id == id)
                        .unwrap_or_else(|| panic!("missing step '{}'", id))
                };

                for role in ["qa_engineer", "reviewer", "implementer", "release_engineer"] {
                    let binding = def
                        .roles
                        .get(role)
                        .unwrap_or_else(|| panic!("missing role binding '{}'", role));
                    assert!(
                        binding.config_options.is_empty(),
                        "role '{}' must not pin config options unsupported by DeepSeek Harness",
                        role
                    );
                    assert!(binding.agent_connection_id.is_none());
                    assert!(binding.agent_kind.is_none());
                    assert!(binding.model.is_none());
                }

                // Repo checkout preflight blocks the release before any other check runs.
                let repo_root_check = find_step("check_repo_root");
                assert_eq!(repo_root_check.kind, WorkflowStepKind::Check);
                assert_eq!(repo_root_check.title, "Verify Repository Checkout");
                assert_eq!(
                    repo_root_check.command.as_deref(),
                    Some("git rev-parse --is-inside-work-tree")
                );
                assert_eq!(repo_root_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(repo_root_check.timeout_seconds, Some(60));
                assert_eq!(
                    repo_root_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                let preflight_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "preflight")
                    .expect("release-qa must have a 'preflight' stage");
                assert_eq!(
                    preflight_stage.steps.first().map(|s| s.id.as_str()),
                    Some("check_repo_root"),
                    "check_repo_root must be the first preflight step"
                );

                // Git-clean preflight checks block the release before expensive gates run.
                let git_clean = find_step("check_git_clean");
                assert_eq!(git_clean.kind, WorkflowStepKind::Check);
                assert_eq!(
                    git_clean.command.as_deref(),
                    Some("git status --porcelain --untracked-files=all")
                );
                assert_eq!(git_clean.expect, Some(CheckExpectation::OutputMatches));
                assert_eq!(git_clean.pattern.as_deref(), Some("^$"));
                assert_eq!(
                    git_clean.on_fail.as_ref().and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                assert!(git_clean.timeout_seconds.unwrap_or(0) > 0);

                assert_eq!(
                    git_clean.depends_on,
                    vec!["check_repo_root".to_string()],
                    "check_git_clean must depend on check_repo_root"
                );

                let diff_hygiene = find_step("check_diff_hygiene");
                assert_eq!(diff_hygiene.kind, WorkflowStepKind::Check);
                assert_eq!(diff_hygiene.command.as_deref(), Some("git diff --check"));
                assert_eq!(diff_hygiene.expect, Some(CheckExpectation::Exit0));
                assert_eq!(
                    diff_hygiene.on_fail.as_ref().and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                assert_eq!(
                    diff_hygiene.depends_on,
                    vec!["check_repo_root".to_string()],
                    "check_diff_hygiene must depend on check_repo_root"
                );
                for (id, expected_command) in [
                    ("check_node_deps", "pnpm install --frozen-lockfile"),
                    ("check_frontend_typecheck", "pnpm exec tsc --noEmit"),
                    ("check_frontend_tests", "pnpm test"),
                    ("check_frontend_build", "pnpm run build"),
                    (
                        "check_rust_core_server",
                        "cargo nextest run -p helix-core -p helix-server",
                    ),
                ] {
                    let step = find_step(id);
                    assert_eq!(step.kind, WorkflowStepKind::Check);
                    assert_eq!(step.command.as_deref(), Some(expected_command));
                    assert_eq!(step.expect, Some(CheckExpectation::Exit0));
                    assert!(step.timeout_seconds.unwrap_or(0) > 0);
                    assert_eq!(
                        step.on_fail.as_ref().and_then(|f| f.action.as_deref()),
                        Some("fail")
                    );
                }
                assert_eq!(
                    find_step("check_frontend_typecheck").depends_on,
                    vec!["check_node_deps".to_string()]
                );
                let deterministic_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "deterministic_gates")
                    .expect("release-qa must have a 'deterministic_gates' stage");
                let deterministic_step_idx = |step_id: &str| {
                    deterministic_stage
                        .steps
                        .iter()
                        .position(|s| s.id == step_id)
                        .unwrap_or_else(|| {
                            panic!("step '{}' not found in deterministic_gates stage", step_id)
                        })
                };
                assert!(
                    deterministic_step_idx("check_node_deps")
                        < deterministic_step_idx("check_frontend_typecheck")
                );
                assert_eq!(
                    find_step("check_frontend_tests").depends_on,
                    vec!["check_frontend_typecheck".to_string()]
                );
                assert_eq!(
                    find_step("check_frontend_build").depends_on,
                    vec!["check_frontend_tests".to_string()]
                );

                // Independent QA/dogfood agent writes evidence to the run artifacts dir.
                let qa_dogfood = find_step("qa_dogfood");
                assert_eq!(qa_dogfood.kind, WorkflowStepKind::Agent);
                assert_eq!(qa_dogfood.role.as_deref(), Some("qa_engineer"));
                assert_eq!(qa_dogfood.use_worktree, Some(false));
                let report_output = qa_dogfood
                    .outputs
                    .get("report_path")
                    .expect("qa_dogfood report_path output");
                assert_eq!(report_output.output_type, WorkflowOutputType::FilePath);
                assert!(report_output.required);
                let verdict_output = qa_dogfood
                    .outputs
                    .get("verdict")
                    .expect("qa_dogfood verdict output");
                assert_eq!(verdict_output.output_type, WorkflowOutputType::Enum);
                assert_eq!(verdict_output.values, vec!["pass", "needs_fix"]);
                let qa_prompt = qa_dogfood.prompt.as_deref().unwrap_or("");
                assert!(qa_prompt.contains("${{ run.artifactsDir }}"));
                assert!(qa_prompt.contains("qa-evidence.md"));
                assert!(qa_prompt.contains("qa-mock-server.mjs"));
                assert!(qa_prompt.contains("helix-server"));
                assert!(qa_prompt.contains("qa:screenshot"));

                // Bounded QA-fix loop with evaluator, optimizer and postFixCheck.
                let qa_loop = find_step("qa_fix_loop");
                assert_eq!(qa_loop.kind, WorkflowStepKind::Loop);
                assert_eq!(qa_loop.max_iterations, Some(3));
                assert_eq!(qa_loop.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
                let loop_evaluator = qa_loop.evaluator.as_ref().expect("QA loop evaluator");
                let loop_optimizer = qa_loop.optimizer.as_ref().expect("QA loop optimizer");
                assert_eq!(loop_evaluator.role.as_deref(), Some("reviewer"));
                assert_eq!(loop_optimizer.role.as_deref(), Some("implementer"));
                assert_eq!(loop_optimizer.use_worktree, Some(true));
                assert!(loop_evaluator
                    .prompt
                    .contains("${{ steps.qa_dogfood.outputs.report_path }}"));
                let loop_post_fix = qa_loop
                    .post_fix_check
                    .as_ref()
                    .expect("QA loop postFixCheck");
                assert_eq!(loop_post_fix.command, "pnpm run build");
                assert_eq!(loop_post_fix.expect, Some(CheckExpectation::Exit0));

                // Final human approval gate previews the QA report and hands off after approval.
                let approve_release = find_step("approve_release");
                assert_eq!(approve_release.kind, WorkflowStepKind::HumanGate);
                assert_eq!(approve_release.timeout_hours, Some(48));
                assert!(approve_release.title.contains("${{ inputs.release_version }}"));
                assert!(approve_release
                    .preview_artifacts
                    .iter()
                    .any(|a| a == "${{ steps.qa_dogfood.outputs.report_path }}"));
                let release_actions = approve_release.actions.as_ref().expect("release gate actions");
                assert_eq!(
                    release_actions.approve.as_ref().and_then(|a| a.next.as_deref()),
                    Some("continue")
                );
                assert_eq!(
                    release_actions.rework.as_ref().and_then(|a| a.route_to.as_deref()),
                    Some("qa_dogfood")
                );
                assert_eq!(
                    release_actions.reject.as_ref().and_then(|a| a.next.as_deref()),
                    Some("cancel")
                );
                assert!(stage_idx_of("qa_dogfood") < stage_idx_of("approve_release"));

                let release_handoff = find_step("release_handoff");
                assert_eq!(release_handoff.kind, WorkflowStepKind::Agent);
                assert_eq!(release_handoff.role.as_deref(), Some("release_engineer"));
                assert_eq!(release_handoff.use_worktree, Some(false));
                let handoff_output = release_handoff
                    .outputs
                    .get("handoff_path")
                    .expect("release_handoff handoff_path output");
                assert_eq!(handoff_output.output_type, WorkflowOutputType::FilePath);
                assert!(handoff_output.required);
                let handoff_prompt = release_handoff.prompt.as_deref().unwrap_or("");
                assert!(handoff_prompt.contains("steps.approve_release.outputs.decision"));
                assert!(handoff_prompt.contains("steps.approve_release.outputs.note"));
                assert!(handoff_prompt.contains("Do NOT tag"));
                assert!(stage_idx_of("approve_release") < stage_idx_of("release_handoff"));

                for step in &all_steps {
                    assert!(step.agent_connection_id.is_none());
                    assert!(step.target_node_id.is_none());
                    for actor in [step.evaluator.as_ref(), step.optimizer.as_ref()]
                        .into_iter()
                        .flatten()
                    {
                        assert!(actor.agent_connection_id.is_none());
                        assert!(actor.target_node_id.is_none());
                    }
                }
            }
            "ux-world-class-iteration" => {
                assert_eq!(def.category, "review");
                assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);

                let sections_input = def
                    .inputs
                    .get("sections")
                    .expect("ux workflow must declare a 'sections' input");
                assert_eq!(sections_input.input_type, WorkflowInputType::Text);
                assert!(sections_input.required);
                assert!(sections_input.primary);

                let themes_input = def
                    .inputs
                    .get("themes")
                    .expect("ux workflow must declare a 'themes' input");
                assert_eq!(themes_input.input_type, WorkflowInputType::Enum);
                assert!(
                    !themes_input.required,
                    "themes input must be optional so it defaults to dark"
                );
                assert!(!themes_input.primary);
                assert_eq!(
                    themes_input.values,
                    vec![
                        "dark".to_string(),
                        "light".to_string(),
                        "both".to_string()
                    ]
                );
                assert_eq!(themes_input.default, Some(serde_json::json!("dark")));

                let team = def.team.as_ref().expect("ux workflow team defaults");
                assert!(
                    team.preset.is_none(),
                    "repo workflows must not use local team.preset"
                );
                assert_eq!(team.default_agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(team.default_model.as_deref(), Some("Auto (Homelab)"));
                assert_eq!(team.auto_merge_worktrees, Some(true));
                assert_eq!(team.auto_approve_workers, Some(true));

                assert!(
                    !def.roles.contains_key("ux_describer"),
                    "ux workflow must not declare a separate 'ux_describer' role"
                );
                let mut role_names: Vec<&str> = def.roles.keys().map(String::as_str).collect();
                role_names.sort_unstable();
                assert_eq!(
                    role_names,
                    vec!["ux_engineer", "ux_reviewer"],
                    "ux workflow roles must be ux_engineer and ux_reviewer only"
                );

                let reviewer_role = def
                    .roles
                    .get("ux_reviewer")
                    .expect("ux workflow must declare a 'ux_reviewer' role");
                assert_eq!(reviewer_role.agent_kind.as_deref(), Some("copilot"));
                assert_eq!(
                    reviewer_role.agent_name.as_deref(),
                    Some("GitHub Copilot CLI")
                );
                assert_eq!(reviewer_role.model.as_deref(), Some("gemini-4-hydrogen"));

                let engineer_role = def
                    .roles
                    .get("ux_engineer")
                    .expect("ux workflow must declare a 'ux_engineer' role");
                assert!(
                    engineer_role.config_options.is_empty(),
                    "DeepSeek Harness roles must not pin thinking: auto"
                );

                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                let find_step = |id: &str| -> &helix_core::workflows::WorkflowStep {
                    all_steps
                        .iter()
                        .copied()
                        .find(|s| s.id == id)
                        .unwrap_or_else(|| panic!("missing step '{}'", id))
                };
                let stage_idx = |step_id: &str| {
                    def.stages
                        .iter()
                        .position(|s| s.steps.iter().any(|st| st.id == step_id))
                        .unwrap_or_else(|| panic!("step '{}' not found", step_id))
                };

                let repo_root_check = find_step("check_repo_root");
                assert_eq!(repo_root_check.kind, WorkflowStepKind::Check);
                assert_eq!(repo_root_check.title, "Verify Repository Checkout");
                assert_eq!(
                    repo_root_check.command.as_deref(),
                    Some("git rev-parse --is-inside-work-tree")
                );
                assert_eq!(repo_root_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(repo_root_check.timeout_seconds, Some(60));
                assert_eq!(
                    repo_root_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                let build_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "build")
                    .expect("ux workflow must have a 'build' stage");
                assert_eq!(
                    build_stage.steps.first().map(|s| s.id.as_str()),
                    Some("check_repo_root"),
                    "check_repo_root must be the first build-stage step"
                );

                let node_deps = find_step("check_node_deps");
                assert_eq!(node_deps.kind, WorkflowStepKind::Check);
                assert_eq!(
                    node_deps.command.as_deref(),
                    Some("pnpm install --frozen-lockfile")
                );
                assert_eq!(node_deps.expect, Some(CheckExpectation::Exit0));
                assert_eq!(
                    node_deps.depends_on,
                    vec!["check_repo_root".to_string()],
                    "check_node_deps must depend on check_repo_root"
                );

                let build_check = find_step("check_build");
                assert_eq!(build_check.kind, WorkflowStepKind::Check);
                assert_eq!(build_check.command.as_deref(), Some("pnpm run build"));
                assert_eq!(build_check.expect, Some(CheckExpectation::Exit0));
                assert!(
                    build_check.depends_on.iter().any(|dep| dep == "check_node_deps"),
                    "check_build must depend on check_node_deps"
                );

                assert_eq!(
                    def.stages.len(),
                    4,
                    "ux workflow must have 4 stages: build, capture, iterate, report"
                );
                assert_eq!(
                    def.stages.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
                    vec!["build", "capture", "iterate", "report"],
                    "ux workflow must run build -> capture -> iterate -> report"
                );
                assert_eq!(
                    all_steps.len(),
                    6,
                    "ux workflow must have 6 steps: 3 build checks, capture_and_describe, ux_review_loop, ux_report"
                );
                assert!(
                    all_steps.iter().all(|s| s.id != "describe_views"),
                    "ux workflow must not have a separate describe_views step"
                );

                let capture = find_step("capture_and_describe");
                assert_eq!(capture.kind, WorkflowStepKind::Agent);
                assert_eq!(
                    capture.title,
                    "Exercise Views, Capture Baseline Screenshots, and Describe Views"
                );
                assert_eq!(capture.role.as_deref(), Some("ux_engineer"));
                assert_eq!(capture.use_worktree, Some(false));
                let capture_prompt = capture.prompt.as_deref().unwrap_or("");
                assert!(
                    capture_prompt.contains("${{ inputs.sections }}"),
                    "capture prompt must reference inputs.sections"
                );
                assert!(
                    capture_prompt.contains("${{ inputs.themes }}"),
                    "capture prompt must reference inputs.themes"
                );
                assert!(
                    capture_prompt.contains("manifest.json"),
                    "capture prompt must write a state manifest"
                );
                assert!(
                    capture_prompt.contains("ux-view-descriptions.md"),
                    "capture prompt must write the canonical view descriptions file"
                );
                assert!(
                    capture_prompt.contains("1440x900"),
                    "capture prompt must specify the desktop viewport"
                );
                assert!(
                    capture_prompt.contains("390x844"),
                    "capture prompt must specify the mobile pass for mobile-critical surfaces"
                );
                assert!(
                    capture_prompt.contains("${{ run.artifactsDir }}/ux-screenshots/baseline")
                        && capture_prompt.contains("purpose and main job of the view")
                        && capture_prompt.contains("visible layout regions")
                        && capture_prompt.contains("what each exercised interaction did")
                        && capture_prompt.contains("seeded QA data")
                        && capture_prompt.contains("empty/loading/error")
                        && capture_prompt.contains("ambiguous, hidden, or confusing"),
                    "capture prompt must include the view and state description requirements"
                );
                assert!(
                    capture_prompt.contains("DOM and accessibility tree")
                        && capture_prompt.contains("network/API")
                        && capture_prompt.contains("layout metrics")
                        && capture_prompt.contains("bounding boxes")
                        && capture_prompt.contains("overflow, truncation, hidden/collapsed controls"),
                    "capture prompt must derive descriptions from the live DOM, accessibility tree, network/API data, and layout metrics"
                );
                assert!(
                    capture_prompt.contains("Do NOT open or re-read the captured PNG screenshots")
                        && capture_prompt.contains("image-reading")
                        && !capture_prompt.contains("image-reading tool")
                        && !capture_prompt.to_lowercase().contains("screenshots you captured"),
                    "capture prompt must forbid image-reading the captured screenshots and must not describe from captured screenshots"
                );
                assert!(
                    capture_prompt
                        .contains("the UX reviewer is the only step that visually inspects screenshots"),
                    "capture prompt must state the UX reviewer is the only step that visually inspects screenshots"
                );
                assert!(
                    capture_prompt.contains("Selected theme(s): `${{ inputs.themes }}`"),
                    "capture prompt must reference the selected theme(s)"
                );
                assert!(
                    capture_prompt.contains("ONLY the selected theme(s)"),
                    "capture prompt must restrict capture and description to the selected theme(s)"
                );

                let screenshot_dir_out = capture
                    .outputs
                    .get("screenshot_dir")
                    .expect("capture step must emit screenshot_dir");
                assert_eq!(screenshot_dir_out.output_type, WorkflowOutputType::FilePath);
                assert!(screenshot_dir_out.required);
                let manifest_out = capture
                    .outputs
                    .get("manifest_path")
                    .expect("capture step must emit manifest_path");
                assert_eq!(manifest_out.output_type, WorkflowOutputType::FilePath);
                assert!(manifest_out.required);
                let screenshot_files_out = capture
                    .outputs
                    .get("screenshot_files")
                    .expect("capture step must emit screenshot_files");
                assert_eq!(
                    screenshot_files_out.output_type,
                    WorkflowOutputType::FilePathArray
                );
                assert!(!screenshot_files_out.required);
                let descriptions_out = capture
                    .outputs
                    .get("descriptions_path")
                    .expect("capture step must emit descriptions_path");
                assert_eq!(descriptions_out.output_type, WorkflowOutputType::FilePath);
                assert!(descriptions_out.required);
                let summary_out = capture
                    .outputs
                    .get("summary")
                    .expect("capture step must emit optional summary");
                assert_eq!(summary_out.output_type, WorkflowOutputType::String);
                assert!(!summary_out.required);

                let loop_step = find_step("ux_review_loop");
                assert_eq!(loop_step.kind, WorkflowStepKind::Loop);
                assert_eq!(loop_step.max_iterations, Some(6));
                assert_eq!(
                    loop_step.on_exhausted,
                    Some(LoopExhaustedPolicy::HumanGate)
                );
                assert_eq!(
                    loop_step.pass_when.as_deref(),
                    Some("${{ loop.lastEvaluatorOutputs.verdict == 'looking good' }}")
                );

                let evaluator = loop_step.evaluator.as_ref().expect("ux loop evaluator");
                assert_eq!(evaluator.role.as_deref(), Some("ux_reviewer"));
                assert_eq!(evaluator.use_worktree, Some(false));
                assert!(
                    evaluator
                        .prompt
                        .contains("steps.capture_and_describe.outputs.descriptions_path"),
                    "evaluator prompt must read the view descriptions"
                );
                assert!(
                    evaluator
                        .prompt
                        .contains("steps.capture_and_describe.outputs.screenshot_dir"),
                    "evaluator prompt must read the baseline screenshot directory"
                );
                assert!(
                    evaluator
                        .prompt
                        .contains("steps.capture_and_describe.outputs.manifest_path"),
                    "evaluator prompt must read the baseline manifest path"
                );
                assert!(
                    evaluator.prompt.contains("visually inspect")
                        && evaluator.prompt.contains("image-reading tool"),
                    "evaluator prompt must visually inspect screenshots with its image-reading tool"
                );
                assert!(evaluator.outputs.contains_key("feedback"));
                assert!(evaluator.outputs.contains_key("improvements"));
                let verdict = evaluator
                    .outputs
                    .get("verdict")
                    .expect("evaluator verdict output");
                assert_eq!(verdict.output_type, WorkflowOutputType::Enum);
                assert_eq!(
                    verdict.values,
                    vec!["looking good".to_string(), "needs work".to_string()]
                );

                let optimizer = loop_step.optimizer.as_ref().expect("ux loop optimizer");
                assert_eq!(optimizer.role.as_deref(), Some("ux_engineer"));
                assert_eq!(optimizer.use_worktree, Some(true));
                let optimizer_prompt = optimizer.prompt.as_str();

                let post_fix = loop_step
                    .post_fix_check
                    .as_ref()
                    .expect("ux loop postFixCheck");
                assert_eq!(post_fix.command, "pnpm run build");
                assert_eq!(post_fix.expect, Some(CheckExpectation::Exit0));

                let report = find_step("ux_report");
                assert_eq!(report.kind, WorkflowStepKind::Agent);
                assert_eq!(report.role.as_deref(), Some("ux_engineer"));
                assert_eq!(report.use_worktree, Some(false));
                let report_prompt = report.prompt.as_deref().unwrap_or("");
                assert!(
                    report_prompt.contains("steps.ux_review_loop.outputs.verdict"),
                    "report prompt must include the loop verdict"
                );
                assert!(
                    report_prompt.contains("steps.capture_and_describe.outputs.descriptions_path"),
                    "report prompt must read the view descriptions"
                );

                for (name, prompt) in [
                    ("capture_and_describe", capture_prompt),
                    ("ux_reviewer", evaluator.prompt.as_str()),
                    ("ux_optimizer", optimizer_prompt),
                    ("ux_report", report_prompt),
                ] {
                    assert!(
                        prompt.contains("${{ inputs.themes }}"),
                        "{name} prompt must reference the themes input"
                    );
                    assert!(
                        !prompt.contains("dark and light"),
                        "{name} prompt must not hardcode dark and light unconditionally"
                    );
                    assert!(
                        !prompt.contains("both dark and light"),
                        "{name} prompt must not hardcode both dark and light themes"
                    );
                }

                // Absent themes input defaults to dark; explicit values pass through.
                let mut inputs = BTreeMap::from([(
                    "sections".to_string(),
                    serde_json::json!("Workflow Library"),
                )]);
                let resolved_default = validate_and_resolve_inputs(&def, &inputs, None)
                    .expect("themes should default when omitted");
                assert_eq!(resolved_default.get("themes"), Some(&json!("dark")));
                for value in ["dark", "light", "both"] {
                    inputs.insert("themes".to_string(), json!(value));
                    let resolved = validate_and_resolve_inputs(&def, &inputs, None)
                        .unwrap_or_else(|e| panic!("themes='{}' should resolve: {}", value, e));
                    assert_eq!(resolved.get("themes"), Some(&json!(value)));
                }

                let build_step_idx = |step_id: &str| {
                    build_stage
                        .steps
                        .iter()
                        .position(|s| s.id == step_id)
                        .unwrap_or_else(|| panic!("step '{}' not found in build stage", step_id))
                };
                assert!(build_step_idx("check_repo_root") < build_step_idx("check_node_deps"));
                assert!(stage_idx("check_build") < stage_idx("capture_and_describe"));
                assert!(stage_idx("capture_and_describe") < stage_idx("ux_review_loop"));
                assert!(stage_idx("ux_review_loop") < stage_idx("ux_report"));

                for step in &all_steps {
                    assert!(step.agent_connection_id.is_none());
                    assert!(step.target_node_id.is_none());
                    for actor in [step.evaluator.as_ref(), step.optimizer.as_ref()]
                        .into_iter()
                        .flatten()
                    {
                        assert!(actor.agent_connection_id.is_none());
                        assert!(actor.target_node_id.is_none());
                    }
                }
            }
            "ui-screen-feedback-audit" => {
                assert_eq!(def.category, "review");
                assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);

                let screens_input = def
                    .inputs
                    .get("screens")
                    .expect("ui-screen-feedback-audit must declare a 'screens' input");
                assert_eq!(screens_input.input_type, WorkflowInputType::Text);
                assert!(screens_input.primary);
                assert!(
                    !screens_input.required,
                    "screens input must be optional so omitted inputs default to all screens"
                );
                assert_eq!(
                    screens_input.label.as_deref(),
                    Some("Screens to Audit")
                );
                assert_eq!(
                    screens_input.default,
                    Some(serde_json::json!("all screens"))
                );
                assert!(
                    screens_input
                        .description
                        .as_deref()
                        .unwrap_or("")
                        .contains("all screens"),
                    "screens description must explain the all screens default"
                );

                let themes_input = def
                    .inputs
                    .get("themes")
                    .expect("ui-screen-feedback-audit must declare a 'themes' input");
                assert_eq!(themes_input.input_type, WorkflowInputType::Enum);
                assert!(
                    !themes_input.required,
                    "themes input must be optional so it defaults to dark"
                );
                assert!(!themes_input.primary);
                assert_eq!(
                    themes_input.values,
                    vec![
                        "dark".to_string(),
                        "light".to_string(),
                        "both".to_string()
                    ]
                );
                assert_eq!(themes_input.default, Some(serde_json::json!("dark")));

                let team = def.team.as_ref().expect("ui-screen-feedback-audit team defaults");
                assert!(
                    team.preset.is_none(),
                    "repo workflows must not use local team.preset"
                );
                assert_eq!(team.max_parallel_workers, Some(1));
                assert_eq!(team.max_retries, Some(3));
                assert_eq!(team.auto_merge_worktrees, Some(true));
                assert_eq!(team.auto_approve_workers, Some(true));
                assert_eq!(team.default_agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(team.default_model.as_deref(), Some("Auto (Homelab)"));

                let engineer_role = def
                    .roles
                    .get("ui_engineer")
                    .expect("ui-screen-feedback-audit must declare a 'ui_engineer' role");
                assert!(
                    engineer_role.config_options.is_empty(),
                    "DeepSeek Harness roles must not pin thinking: auto"
                );

                let reviewer_role = def
                    .roles
                    .get("ui_reviewer")
                    .expect("ui-screen-feedback-audit must declare a 'ui_reviewer' role");
                assert_eq!(reviewer_role.agent_kind.as_deref(), Some("copilot"));
                assert_eq!(
                    reviewer_role.agent_name.as_deref(),
                    Some("GitHub Copilot CLI")
                );
                assert_eq!(reviewer_role.model.as_deref(), Some("gemini-4-hydrogen"));

                let reporter_role = def
                    .roles
                    .get("ui_reporter")
                    .expect("ui-screen-feedback-audit must declare a 'ui_reporter' role");
                assert_eq!(reporter_role.agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(reporter_role.agent_name, None);
                assert_eq!(reporter_role.model.as_deref(), Some("Auto (Homelab)"));
                assert_eq!(def.roles.len(), 3);
                assert!(
                    !def.roles.contains_key("ui_describer"),
                    "ui-screen-feedback-audit must not declare a separate ui_describer role"
                );

                assert_eq!(
                    def.stages.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
                    vec!["build", "capture", "review", "report"],
                    "ui-screen-feedback-audit must run build -> capture -> review -> report"
                );

                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                assert_eq!(def.stages.len(), 4);
                assert_eq!(all_steps.len(), 6);
                assert_eq!(
                    all_steps
                        .iter()
                        .filter(|s| s.kind == WorkflowStepKind::Check)
                        .count(),
                    3
                );
                assert_eq!(
                    all_steps
                        .iter()
                        .filter(|s| s.kind == WorkflowStepKind::Agent)
                        .count(),
                    3
                );
                let find_step = |id: &str| -> &helix_core::workflows::WorkflowStep {
                    all_steps
                        .iter()
                        .copied()
                        .find(|s| s.id == id)
                        .unwrap_or_else(|| panic!("missing step '{}'", id))
                };
                let stage_idx = |step_id: &str| {
                    def.stages
                        .iter()
                        .position(|s| s.steps.iter().any(|st| st.id == step_id))
                        .unwrap_or_else(|| panic!("step '{}' not found", step_id))
                };

                let repo_root_check = find_step("check_repo_root");
                assert_eq!(repo_root_check.kind, WorkflowStepKind::Check);
                assert_eq!(repo_root_check.title, "Verify Repository Checkout");
                assert_eq!(
                    repo_root_check.command.as_deref(),
                    Some("git rev-parse --is-inside-work-tree")
                );
                assert_eq!(repo_root_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(repo_root_check.timeout_seconds, Some(60));
                assert_eq!(
                    repo_root_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                let build_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "build")
                    .expect("ui-screen-feedback-audit must have a 'build' stage");
                assert_eq!(
                    build_stage.steps.first().map(|s| s.id.as_str()),
                    Some("check_repo_root"),
                    "check_repo_root must be the first build-stage step"
                );

                let node_deps = find_step("check_node_deps");
                assert_eq!(node_deps.kind, WorkflowStepKind::Check);
                assert_eq!(
                    node_deps.command.as_deref(),
                    Some("pnpm install --frozen-lockfile")
                );
                assert_eq!(node_deps.expect, Some(CheckExpectation::Exit0));
                assert_eq!(node_deps.timeout_seconds, Some(600));
                assert_eq!(
                    node_deps.depends_on,
                    vec!["check_repo_root".to_string()],
                    "check_node_deps must depend on check_repo_root"
                );

                let build_check = find_step("check_build");
                assert_eq!(build_check.kind, WorkflowStepKind::Check);
                assert_eq!(build_check.command.as_deref(), Some("pnpm run build"));
                assert_eq!(build_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(build_check.timeout_seconds, Some(600));
                assert_eq!(
                    build_check.depends_on,
                    vec!["check_node_deps".to_string()],
                    "check_build must depend on check_node_deps"
                );

                let capture = find_step("capture_and_describe");
                assert_eq!(capture.kind, WorkflowStepKind::Agent);
                assert_eq!(capture.role.as_deref(), Some("ui_engineer"));
                assert_eq!(capture.use_worktree, Some(false));
                let capture_prompt = capture.prompt.as_deref().unwrap_or("");
                assert!(
                    capture_prompt.contains("${{ inputs.screens }}"),
                    "capture prompt must reference inputs.screens"
                );
                assert!(
                    capture_prompt.contains("${{ inputs.themes }}"),
                    "capture prompt must reference inputs.themes"
                );
                assert!(
                    capture_prompt.contains("manifest.json"),
                    "capture prompt must write a screen manifest"
                );
                assert!(
                    capture_prompt.contains("screen-descriptions.md"),
                    "capture prompt must write accumulated screen descriptions"
                );
                assert!(
                    capture_prompt.contains("1440x900"),
                    "capture prompt must capture desktop at 1440x900"
                );
                assert!(
                    capture_prompt.contains("390x844"),
                    "capture prompt must capture mobile at 390x844"
                );
                assert!(
                    capture_prompt.contains("desktop") && capture_prompt.contains("mobile"),
                    "capture prompt must capture and describe both desktop and mobile"
                );
                assert!(
                    capture_prompt.contains("qa-mock-server.mjs")
                        && capture_prompt.contains("qa-screenshot.mjs"),
                    "capture prompt must reference the seeded QA server and CDP screenshot pattern"
                );
                assert!(
                    capture_prompt.contains("DOM/accessibility")
                        && capture_prompt.contains("network/API")
                        && capture_prompt.contains("layout metrics"),
                    "capture prompt must describe screens from live DOM/accessibility, network/API, and layout metrics"
                );
                assert!(
                    capture_prompt.contains("Do NOT open or re-read the captured PNGs"),
                    "capture prompt must forbid re-opening captured PNGs"
                );
                assert!(
                    !capture_prompt.contains("image-reading tool"),
                    "capture prompt must not instruct image-reading of screenshots"
                );
                assert!(
                    !capture_prompt.to_lowercase().contains("visually inspect"),
                    "capture prompt must not instruct visual inspection of screenshots"
                );
                let screenshot_dir_out = capture
                    .outputs
                    .get("screenshot_dir")
                    .expect("capture step must emit screenshot_dir");
                assert_eq!(screenshot_dir_out.output_type, WorkflowOutputType::FilePath);
                assert!(screenshot_dir_out.required);
                let manifest_out = capture
                    .outputs
                    .get("manifest_path")
                    .expect("capture step must emit manifest_path");
                assert_eq!(manifest_out.output_type, WorkflowOutputType::FilePath);
                assert!(manifest_out.required);
                let screenshot_files_out = capture
                    .outputs
                    .get("screenshot_files")
                    .expect("capture step must emit screenshot_files");
                assert_eq!(
                    screenshot_files_out.output_type,
                    WorkflowOutputType::FilePathArray
                );
                assert!(!screenshot_files_out.required);
                let descriptions_out = capture
                    .outputs
                    .get("descriptions_path")
                    .expect("capture step must emit descriptions_path");
                assert_eq!(descriptions_out.output_type, WorkflowOutputType::FilePath);
                assert!(descriptions_out.required);
                let capture_summary = capture
                    .outputs
                    .get("summary")
                    .expect("capture step must emit summary");
                assert_eq!(capture_summary.output_type, WorkflowOutputType::String);
                assert!(!capture_summary.required);

                let review = find_step("review_screens");
                assert_eq!(review.kind, WorkflowStepKind::Agent);
                assert_eq!(review.role.as_deref(), Some("ui_reviewer"));
                assert_eq!(review.use_worktree, Some(false));
                let review_prompt = review.prompt.as_deref().unwrap_or("");
                assert!(
                    review_prompt.contains("steps.capture_and_describe.outputs.descriptions_path"),
                    "review prompt must read the screen descriptions from the capture step"
                );
                assert!(
                    review_prompt.contains("steps.capture_and_describe.outputs.screenshot_dir"),
                    "review prompt must read the screenshot directory from the capture step"
                );
                assert!(
                    review_prompt.contains("steps.capture_and_describe.outputs.manifest_path"),
                    "review prompt must read the capture manifest"
                );
                assert!(
                    review_prompt.contains("screen-feedback.json"),
                    "review prompt must write screen-feedback.json"
                );
                assert!(
                    review_prompt.contains("\"desktop\"") && review_prompt.contains("\"mobile\""),
                    "review prompt must require desktop and mobile feedback"
                );
                assert!(
                    review_prompt.contains("Do NOT edit"),
                    "review prompt must state that app code must not be edited"
                );
                assert!(
                    review_prompt.contains("visually inspect EVERY desktop and mobile screenshot")
                        && review_prompt.contains("image-reading"),
                    "review prompt must visually inspect screenshots with an image-reading tool"
                );
                let feedback_out = review
                    .outputs
                    .get("feedback_path")
                    .expect("review step must emit feedback_path");
                assert_eq!(feedback_out.output_type, WorkflowOutputType::FilePath);
                assert!(feedback_out.required);
                let reviewed_count_out = review
                    .outputs
                    .get("reviewed_count")
                    .expect("review step must emit reviewed_count");
                assert_eq!(reviewed_count_out.output_type, WorkflowOutputType::Number);
                assert!(reviewed_count_out.required);
                let missing_count_out = review
                    .outputs
                    .get("missing_count")
                    .expect("review step must emit missing_count");
                assert_eq!(missing_count_out.output_type, WorkflowOutputType::Number);
                assert!(!missing_count_out.required);

                let report = find_step("write_report");
                assert_eq!(report.kind, WorkflowStepKind::Agent);
                assert_eq!(report.role.as_deref(), Some("ui_reporter"));
                assert_eq!(report.use_worktree, Some(false));
                let report_prompt = report.prompt.as_deref().unwrap_or("");
                assert!(
                    report_prompt.contains("steps.review_screens.outputs.feedback_path"),
                    "report prompt must read the Gemini feedback JSON"
                );
                assert!(
                    report_prompt.contains("screen-feedback-report.md"),
                    "report prompt must write screen-feedback-report.md"
                );
                assert!(
                    report_prompt.contains("steps.capture_and_describe.outputs.screenshot_dir"),
                    "report prompt must read the screenshot directory from the capture step"
                );
                assert!(
                    report_prompt.contains("steps.capture_and_describe.outputs.manifest_path"),
                    "report prompt must read the manifest from the capture step"
                );
                assert!(
                    report_prompt.contains("steps.capture_and_describe.outputs.descriptions_path"),
                    "report prompt must read the screen descriptions from the capture step"
                );
                assert!(
                    report_prompt.contains("desktop") && report_prompt.contains("mobile"),
                    "report prompt must cover desktop and mobile per screen"
                );
                let report_out = report
                    .outputs
                    .get("report_path")
                    .expect("report step must emit report_path");
                assert_eq!(report_out.output_type, WorkflowOutputType::FilePath);
                assert!(report_out.required);

                assert!(stage_idx("check_build") < stage_idx("capture_and_describe"));
                assert!(stage_idx("capture_and_describe") < stage_idx("review_screens"));
                assert!(stage_idx("review_screens") < stage_idx("write_report"));

                // Report-only guarantee: no loop, optimizer, human gate, or worktree code-writing step.
                for step in &all_steps {
                    assert!(
                        matches!(step.kind, WorkflowStepKind::Agent | WorkflowStepKind::Check),
                        "step '{}' must be an agent or check step (no loop or human_gate)",
                        step.id
                    );
                    assert_ne!(
                        step.use_worktree,
                        Some(true),
                        "step '{}' must not use a worktree",
                        step.id
                    );
                    assert!(
                        step.evaluator.is_none()
                            && step.optimizer.is_none()
                            && step.post_fix_check.is_none(),
                        "step '{}' must not define a loop evaluator/optimizer/postFixCheck",
                        step.id
                    );
                    assert!(step.agent_connection_id.is_none());
                    assert!(step.target_node_id.is_none());
                }

                // Omitted inputs resolve to all screens + dark; explicit values pass through.
                let resolved_default = validate_and_resolve_inputs(&def, &BTreeMap::new(), None)
                    .expect("omitted inputs should resolve to the defaults");
                assert_eq!(
                    resolved_default.get("screens"),
                    Some(&serde_json::json!("all screens"))
                );
                assert_eq!(resolved_default.get("themes"), Some(&serde_json::json!("dark")));

                let mut inputs = BTreeMap::from([(
                    "screens".to_string(),
                    serde_json::json!("all screens"),
                )]);
                let resolved_all = validate_and_resolve_inputs(&def, &inputs, None)
                    .expect("screens='all screens' should resolve");
                assert_eq!(
                    resolved_all.get("screens"),
                    Some(&serde_json::json!("all screens"))
                );
                for value in ["dark", "light", "both"] {
                    inputs.insert("themes".to_string(), serde_json::json!(value));
                    let resolved = validate_and_resolve_inputs(&def, &inputs, None)
                        .unwrap_or_else(|e| panic!("themes='{}' should resolve: {}", value, e));
                    assert_eq!(resolved.get("themes"), Some(&serde_json::json!(value)));
                }
                inputs.insert(
                    "screens".to_string(),
                    serde_json::json!("Chat, Settings, Mission Control"),
                );
                inputs.insert("themes".to_string(), serde_json::json!("both"));
                let resolved_list = validate_and_resolve_inputs(&def, &inputs, None)
                    .expect("screens list with themes=both should resolve");
                assert_eq!(
                    resolved_list.get("screens"),
                    Some(&serde_json::json!("Chat, Settings, Mission Control"))
                );
                assert_eq!(resolved_list.get("themes"), Some(&serde_json::json!("both")));
            }
            "ui-feedback-remediation" => {
                assert_eq!(def.category, "review");
                assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);
                assert_eq!(
                    def.mode,
                    helix_core::workflows::WorkflowMode::Strict,
                    "ui-feedback-remediation must run in strict mode"
                );

                let report_json_input = def
                    .inputs
                    .get("report_json")
                    .expect("ui-feedback-remediation must declare a 'report_json' input");
                assert_eq!(report_json_input.input_type, WorkflowInputType::String);
                assert!(report_json_input.required);
                assert!(report_json_input.primary);
                assert!(
                    report_json_input
                        .description
                        .as_deref()
                        .unwrap_or("")
                        .contains("screen-feedback.json"),
                    "report_json description must reference screen-feedback.json"
                );

                let scope_input = def
                    .inputs
                    .get("scope")
                    .expect("ui-feedback-remediation must declare a 'scope' input");
                assert_eq!(scope_input.input_type, WorkflowInputType::Text);
                assert!(scope_input.required);
                assert!(!scope_input.primary);

                let themes_input = def
                    .inputs
                    .get("themes")
                    .expect("ui-feedback-remediation must declare a 'themes' input");
                assert_eq!(themes_input.input_type, WorkflowInputType::Enum);
                assert!(
                    !themes_input.required,
                    "themes input must be optional so it defaults to dark"
                );
                assert!(!themes_input.primary);
                assert_eq!(
                    themes_input.values,
                    vec![
                        "dark".to_string(),
                        "light".to_string(),
                        "both".to_string()
                    ]
                );
                assert_eq!(themes_input.default, Some(serde_json::json!("dark")));
                assert_eq!(def.inputs.len(), 3);

                let team = def
                    .team
                    .as_ref()
                    .expect("ui-feedback-remediation team defaults");
                assert!(
                    team.preset.is_none(),
                    "repo workflows must not use local team.preset"
                );
                assert_eq!(team.max_parallel_workers, Some(1));
                assert_eq!(team.max_retries, Some(3));
                assert_eq!(team.auto_merge_worktrees, Some(true));
                assert_eq!(team.auto_approve_workers, Some(true));
                assert_eq!(team.default_agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(team.default_model.as_deref(), Some("Auto (Homelab)"));

                let engineer_role = def
                    .roles
                    .get("ui_engineer")
                    .expect("ui-feedback-remediation must declare a 'ui_engineer' role");
                assert!(
                    engineer_role.config_options.is_empty(),
                    "DeepSeek Harness roles must not pin thinking: auto"
                );
                assert!(engineer_role.agent_kind.is_none());
                assert!(engineer_role.model.is_none());

                let reviewer_role = def
                    .roles
                    .get("ui_reviewer")
                    .expect("ui-feedback-remediation must declare a 'ui_reviewer' role");
                assert_eq!(reviewer_role.agent_kind.as_deref(), Some("copilot"));
                assert_eq!(
                    reviewer_role.agent_name.as_deref(),
                    Some("GitHub Copilot CLI")
                );
                assert_eq!(reviewer_role.model.as_deref(), Some("gemini-4-hydrogen"));

                let reporter_role = def
                    .roles
                    .get("ui_reporter")
                    .expect("ui-feedback-remediation must declare a 'ui_reporter' role");
                assert_eq!(reporter_role.agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(reporter_role.agent_name, None);
                assert_eq!(reporter_role.model.as_deref(), Some("Auto (Homelab)"));
                assert_eq!(def.roles.len(), 3);

                assert_eq!(
                    def.stages.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
                    vec!["build", "triage", "remediate_loop", "report"],
                    "ui-feedback-remediation must run build -> triage -> remediate_loop -> report"
                );

                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                assert_eq!(def.stages.len(), 4);
                assert_eq!(all_steps.len(), 6);
                assert_eq!(
                    all_steps
                        .iter()
                        .filter(|s| s.kind == WorkflowStepKind::Check)
                        .count(),
                    3
                );
                assert_eq!(
                    all_steps
                        .iter()
                        .filter(|s| s.kind == WorkflowStepKind::Agent)
                        .count(),
                    2
                );
                assert_eq!(
                    all_steps
                        .iter()
                        .filter(|s| s.kind == WorkflowStepKind::Loop)
                        .count(),
                    1
                );
                let find_step = |id: &str| -> &helix_core::workflows::WorkflowStep {
                    all_steps
                        .iter()
                        .copied()
                        .find(|s| s.id == id)
                        .unwrap_or_else(|| panic!("missing step '{}'", id))
                };
                let stage_idx = |step_id: &str| {
                    def.stages
                        .iter()
                        .position(|s| s.steps.iter().any(|st| st.id == step_id))
                        .unwrap_or_else(|| panic!("step '{}' not found", step_id))
                };

                let repo_root_check = find_step("check_repo_root");
                assert_eq!(repo_root_check.kind, WorkflowStepKind::Check);
                assert_eq!(repo_root_check.title, "Verify Repository Checkout");
                assert_eq!(
                    repo_root_check.command.as_deref(),
                    Some("git rev-parse --is-inside-work-tree")
                );
                assert_eq!(repo_root_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(repo_root_check.timeout_seconds, Some(60));
                assert_eq!(
                    repo_root_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                let build_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "build")
                    .expect("ui-feedback-remediation must have a 'build' stage");
                assert_eq!(
                    build_stage.steps.first().map(|s| s.id.as_str()),
                    Some("check_repo_root"),
                    "check_repo_root must be the first build-stage step"
                );

                let node_deps = find_step("check_node_deps");
                assert_eq!(node_deps.kind, WorkflowStepKind::Check);
                assert_eq!(
                    node_deps.command.as_deref(),
                    Some("pnpm install --frozen-lockfile")
                );
                assert_eq!(node_deps.expect, Some(CheckExpectation::Exit0));
                assert_eq!(node_deps.timeout_seconds, Some(600));
                assert_eq!(
                    node_deps.depends_on,
                    vec!["check_repo_root".to_string()],
                    "check_node_deps must depend on check_repo_root"
                );

                let build_check = find_step("check_build");
                assert_eq!(build_check.kind, WorkflowStepKind::Check);
                assert_eq!(build_check.command.as_deref(), Some("pnpm run build"));
                assert_eq!(build_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(build_check.timeout_seconds, Some(600));
                assert_eq!(
                    build_check.depends_on,
                    vec!["check_node_deps".to_string()],
                    "check_build must depend on check_node_deps"
                );

                let triage = find_step("triage_findings");
                assert_eq!(triage.kind, WorkflowStepKind::Agent);
                assert_eq!(triage.role.as_deref(), Some("ui_engineer"));
                assert_eq!(triage.use_worktree, Some(false));
                let triage_prompt = triage.prompt.as_deref().unwrap_or("");
                assert!(
                    triage_prompt.contains("${{ inputs.report_json }}"),
                    "triage prompt must read inputs.report_json"
                );
                assert!(
                    triage_prompt.contains("${{ inputs.scope }}"),
                    "triage prompt must read inputs.scope"
                );
                assert!(
                    triage_prompt.contains("${{ inputs.themes }}"),
                    "triage prompt must reference the selected theme(s)"
                );
                assert!(
                    triage_prompt.contains("ui-feedback-remediation-plan.md")
                        && triage_prompt.contains("ui-feedback-remediation-plan.json"),
                    "triage prompt must write the markdown and JSON plans"
                );
                assert!(
                    triage_prompt.contains("acceptance criteria"),
                    "triage plan must include per-issue acceptance criteria"
                );
                assert!(
                    triage_prompt.contains("baseline"),
                    "triage plan must record baseline screenshot paths"
                );
                assert!(
                    triage_prompt.contains("QA-mock-only")
                        && triage_prompt.contains("real app defect"),
                    "triage prompt must distinguish real app defects from QA-mock-only artifacts"
                );
                let plan_path_out = triage
                    .outputs
                    .get("plan_path")
                    .expect("triage step must emit plan_path");
                assert_eq!(plan_path_out.output_type, WorkflowOutputType::FilePath);
                assert!(plan_path_out.required);
                let plan_json_out = triage
                    .outputs
                    .get("plan_json_path")
                    .expect("triage step must emit plan_json_path");
                assert_eq!(plan_json_out.output_type, WorkflowOutputType::FilePath);
                assert!(plan_json_out.required);
                let selected_issue_ids_out = triage
                    .outputs
                    .get("selected_issue_ids")
                    .expect("triage step must emit selected_issue_ids");
                assert_eq!(
                    selected_issue_ids_out.output_type,
                    WorkflowOutputType::StringArray
                );
                assert!(selected_issue_ids_out.required);
                let selected_screens_out = triage
                    .outputs
                    .get("selected_screens")
                    .expect("triage step must emit selected_screens");
                assert_eq!(
                    selected_screens_out.output_type,
                    WorkflowOutputType::StringArray
                );
                assert!(selected_screens_out.required);
                let triage_summary_out = triage
                    .outputs
                    .get("summary")
                    .expect("triage step must emit summary");
                assert_eq!(triage_summary_out.output_type, WorkflowOutputType::String);
                assert!(!triage_summary_out.required);

                let loop_step = find_step("remediate_feedback_loop");
                assert_eq!(loop_step.kind, WorkflowStepKind::Loop);
                assert_eq!(loop_step.max_iterations, Some(5));
                assert_eq!(
                    loop_step.on_exhausted,
                    Some(LoopExhaustedPolicy::HumanGate)
                );
                assert_eq!(
                    loop_step.pass_when.as_deref(),
                    Some("${{ loop.lastEvaluatorOutputs.verdict == 'resolved' }}")
                );

                let evaluator = loop_step
                    .evaluator
                    .as_ref()
                    .expect("remediation loop evaluator");
                assert_eq!(evaluator.role.as_deref(), Some("ui_reviewer"));
                assert_eq!(evaluator.use_worktree, Some(false));
                let evaluator_prompt = evaluator.prompt.as_str();
                assert!(
                    evaluator_prompt.contains("steps.triage_findings.outputs.plan_path"),
                    "evaluator prompt must read the remediation plan"
                );
                assert!(
                    evaluator_prompt.contains("steps.triage_findings.outputs.plan_json_path"),
                    "evaluator prompt must read the machine-readable plan"
                );
                assert!(
                    evaluator_prompt.contains("baseline")
                        && evaluator_prompt.contains("after-iteration-"),
                    "evaluator prompt must use baseline screenshots on iteration 1 and newest after-iteration-* afterwards"
                );
                assert!(
                    evaluator_prompt.contains("desktop")
                        && evaluator_prompt.contains("mobile")
                        && evaluator_prompt.contains("1440x900")
                        && evaluator_prompt.contains("390x844"),
                    "evaluator prompt must review desktop and mobile screenshots"
                );
                assert!(
                    evaluator_prompt.contains("acceptance criteria")
                        && evaluator_prompt.contains("HIGH")
                        && evaluator_prompt.contains("MEDIUM")
                        && evaluator_prompt.contains("regressions"),
                    "evaluator prompt must check acceptance criteria and new HIGH/MEDIUM regressions"
                );
                assert!(
                    evaluator_prompt.contains("${{ inputs.themes }}"),
                    "evaluator prompt must reference the selected theme(s)"
                );
                assert!(
                    evaluator_prompt.contains("visually inspect")
                        && evaluator_prompt.contains("image-reading tool"),
                    "evaluator prompt must visually inspect screenshots with an image-reading tool"
                );
                assert!(evaluator.outputs.contains_key("feedback"));
                assert!(evaluator.outputs.contains_key("improvements"));
                assert!(evaluator.outputs.contains_key("issue_status"));
                let verdict = evaluator
                    .outputs
                    .get("verdict")
                    .expect("evaluator verdict output");
                assert_eq!(verdict.output_type, WorkflowOutputType::Enum);
                assert_eq!(
                    verdict.values,
                    vec!["resolved".to_string(), "needs work".to_string()]
                );
                assert!(verdict.required);

                let optimizer = loop_step
                    .optimizer
                    .as_ref()
                    .expect("remediation loop optimizer");
                assert_eq!(optimizer.role.as_deref(), Some("ui_engineer"));
                assert_eq!(optimizer.use_worktree, Some(true));
                let optimizer_prompt = optimizer.prompt.as_str();
                assert!(
                    optimizer_prompt.contains(
                        "${{ run.artifactsDir }}/ui-remediation-screenshots/after-iteration-${{ loop.iteration }}/<screen-slug>/<viewport>-dark.png"
                    ),
                    "optimizer prompt must recapture selected screens under after-iteration-N"
                );
                assert!(
                    optimizer_prompt.contains("manifest.json")
                        && optimizer_prompt.contains("descriptions"),
                    "optimizer prompt must write manifest.json and live descriptions"
                );
                assert!(
                    optimizer_prompt.contains("1440x900")
                        && optimizer_prompt.contains("390x844"),
                    "optimizer prompt must recapture desktop and mobile viewports"
                );
                assert!(
                    optimizer_prompt.contains("qa-mock-server.mjs")
                        && optimizer_prompt.contains("qa-screenshot.mjs")
                        && optimizer_prompt.contains("Chrome DevTools Protocol"),
                    "optimizer prompt must use the seeded QA server and CDP capture pattern"
                );
                assert!(
                    optimizer_prompt.contains("vitest")
                        && optimizer_prompt.contains("pnpm exec tsc --noEmit")
                        && optimizer_prompt.contains("pnpm run build"),
                    "optimizer prompt must run targeted vitest, tsc --noEmit, and build"
                );
                assert!(
                    optimizer_prompt.contains("Do NOT open or re-read the captured PNGs")
                        && optimizer_prompt
                            .contains("the Gemini reviewer is the only visual consumer"),
                    "optimizer prompt must forbid re-opening captured PNGs"
                );
                assert!(
                    !optimizer_prompt.contains("image-reading tool")
                        && !optimizer_prompt.to_lowercase().contains("visually inspect"),
                    "optimizer prompt must not instruct visual inspection of screenshots"
                );
                assert!(
                    optimizer_prompt.contains("Stop the server and browser")
                        && optimizer_prompt.contains("remove temporary browser profiles"),
                    "optimizer prompt must stop the server/browser and clean temp profiles"
                );
                assert!(
                    optimizer_prompt.contains("Never commit screenshots or scratch scripts"),
                    "optimizer prompt must forbid committing screenshots or scratch scripts"
                );
                assert!(optimizer.outputs.contains_key("summary"));
                assert!(optimizer.outputs.contains_key("updated_files"));
                assert!(optimizer.outputs.contains_key("screenshots"));

                let post_fix = loop_step
                    .post_fix_check
                    .as_ref()
                    .expect("remediation loop postFixCheck");
                assert_eq!(post_fix.command, "pnpm run build");
                assert_eq!(post_fix.expect, Some(CheckExpectation::Exit0));
                assert_eq!(post_fix.timeout_seconds, Some(600));

                let report = find_step("write_report");
                assert_eq!(report.kind, WorkflowStepKind::Agent);
                assert_eq!(report.role.as_deref(), Some("ui_reporter"));
                assert_eq!(report.use_worktree, Some(false));
                let report_prompt = report.prompt.as_deref().unwrap_or("");
                assert!(
                    report_prompt.contains("ui-feedback-remediation-report.md"),
                    "report prompt must write ui-feedback-remediation-report.md"
                );
                assert!(
                    report_prompt.contains("steps.remediate_feedback_loop.outputs.verdict")
                        && report_prompt
                            .contains("steps.remediate_feedback_loop.outputs.iterationsUsed"),
                    "report prompt must include the loop verdict and iterations used"
                );
                assert!(
                    report_prompt.contains("steps.triage_findings.outputs.plan_path")
                        && report_prompt.contains("steps.triage_findings.outputs.plan_json_path"),
                    "report prompt must read the remediation plan"
                );
                assert!(
                    report_prompt.contains("QA-mock-only")
                        && report_prompt.contains("Final screenshot paths")
                        && report_prompt.contains("Tests and checks run")
                        && report_prompt.contains("Files changed"),
                    "report prompt must cover final status, screenshots, tests run, files changed, and mock-only items not changed"
                );
                assert!(
                    report_prompt.contains("Do NOT edit tracked files"),
                    "report prompt must forbid editing tracked files"
                );
                let report_out = report
                    .outputs
                    .get("report_path")
                    .expect("report step must emit report_path");
                assert_eq!(report_out.output_type, WorkflowOutputType::FilePath);
                assert!(report_out.required);

                assert!(stage_idx("check_build") < stage_idx("triage_findings"));
                assert!(stage_idx("triage_findings") < stage_idx("remediate_feedback_loop"));
                assert!(stage_idx("remediate_feedback_loop") < stage_idx("write_report"));

                // Required inputs must be present; omitted themes defaults to dark.
                let missing_required = validate_and_resolve_inputs(&def, &BTreeMap::new(), None);
                assert!(
                    missing_required.is_err(),
                    "report_json and scope must be required inputs"
                );
                let mut inputs = BTreeMap::from([
                    (
                        "report_json".to_string(),
                        serde_json::json!("/tmp/artifacts/screen-feedback.json"),
                    ),
                    ("scope".to_string(), serde_json::json!("all HIGH")),
                ]);
                let resolved_default = validate_and_resolve_inputs(&def, &inputs, None)
                    .expect("themes should default when omitted");
                assert_eq!(
                    resolved_default.get("themes"),
                    Some(&serde_json::json!("dark"))
                );
                assert_eq!(
                    resolved_default.get("report_json"),
                    Some(&serde_json::json!("/tmp/artifacts/screen-feedback.json"))
                );
                assert_eq!(
                    resolved_default.get("scope"),
                    Some(&serde_json::json!("all HIGH"))
                );
                for value in ["dark", "light", "both"] {
                    inputs.insert("themes".to_string(), serde_json::json!(value));
                    let resolved = validate_and_resolve_inputs(&def, &inputs, None)
                        .unwrap_or_else(|e| panic!("themes='{}' should resolve: {}", value, e));
                    assert_eq!(resolved.get("themes"), Some(&serde_json::json!(value)));
                }

                for step in &all_steps {
                    assert!(step.agent_connection_id.is_none());
                    assert!(step.target_node_id.is_none());
                    for actor in [step.evaluator.as_ref(), step.optimizer.as_ref()]
                        .into_iter()
                        .flatten()
                    {
                        assert!(actor.agent_connection_id.is_none());
                        assert!(actor.target_node_id.is_none());
                    }
                }

                let raw_remediation_workflow = fs::read_to_string(
                    repo_root()
                        .join(".helix")
                        .join("workflows")
                        .join("ui-feedback-remediation.yaml"),
                )
                .expect("read ui-feedback-remediation.yaml");
                assert!(
                    !raw_remediation_workflow.contains('\u{2014}'),
                    "ui-feedback-remediation workflow YAML must not contain em-dash characters (U+2014)"
                );
            }
            "feature-promo-video" => {
                assert_eq!(def.category, "media");
                assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);

                let views_input = def
                    .inputs
                    .get("views")
                    .expect("promo video workflow must declare a 'views' input");
                assert_eq!(views_input.input_type, WorkflowInputType::Text);
                assert!(views_input.required);
                assert!(views_input.primary);

                let title_input = def
                    .inputs
                    .get("title")
                    .expect("promo video workflow must declare a 'title' input");
                assert_eq!(title_input.input_type, WorkflowInputType::String);
                assert!(title_input.required);
                assert!(!title_input.primary);

                let closing_input = def
                    .inputs
                    .get("closing_phrase")
                    .expect("promo video workflow must declare a 'closing_phrase' input");
                assert_eq!(closing_input.input_type, WorkflowInputType::String);
                assert!(!closing_input.required);
                assert_eq!(
                    closing_input.default,
                    Some(serde_json::json!("Come try the workflows now"))
                );

                let duration_input = def
                    .inputs
                    .get("duration_seconds")
                    .expect("promo video workflow must declare a 'duration_seconds' input");
                assert_eq!(duration_input.input_type, WorkflowInputType::Number);
                assert!(!duration_input.required);
                assert_eq!(
                    duration_input.default.as_ref().and_then(|v| v.as_f64()),
                    Some(24.0)
                );

                let theme_input = def
                    .inputs
                    .get("theme")
                    .expect("promo video workflow must declare a 'theme' input");
                assert_eq!(theme_input.input_type, WorkflowInputType::Enum);
                assert!(!theme_input.required);
                assert_eq!(
                    theme_input.values,
                    vec!["dark".to_string(), "light".to_string()]
                );
                assert_eq!(theme_input.default, Some(serde_json::json!("dark")));

                let music_input = def
                    .inputs
                    .get("music")
                    .expect("promo video workflow must declare a 'music' input");
                assert_eq!(music_input.input_type, WorkflowInputType::String);
                assert!(!music_input.required);
                assert_eq!(music_input.default, Some(serde_json::json!("auto")));
                assert!(
                    music_input
                        .description
                        .as_deref()
                        .unwrap_or("")
                        .contains("scripts/promo-video/generate-promo-music.mjs"),
                    "music input description must point at the promo soundtrack generator"
                );

                let voiceover_input = def
                    .inputs
                    .get("voiceover")
                    .expect("promo video workflow must declare a 'voiceover' input");
                assert_eq!(voiceover_input.input_type, WorkflowInputType::Enum);
                assert!(!voiceover_input.required);
                assert_eq!(
                    voiceover_input.values,
                    vec!["none".to_string(), "edge".to_string()]
                );
                assert_eq!(voiceover_input.default, Some(serde_json::json!("none")));

                let narration_voice_input = def
                    .inputs
                    .get("narration_voice")
                    .expect("promo video workflow must declare a 'narration_voice' input");
                assert_eq!(narration_voice_input.input_type, WorkflowInputType::String);
                assert!(!narration_voice_input.required);
                assert_eq!(
                    narration_voice_input.default,
                    Some(serde_json::json!("en-US-AndrewNeural"))
                );

                let instructions_input = def
                    .inputs
                    .get("instructions")
                    .expect("promo video workflow must declare an 'instructions' input");
                assert_eq!(instructions_input.input_type, WorkflowInputType::Text);
                assert!(!instructions_input.required);
                assert!(!instructions_input.primary);
                assert_eq!(
                    instructions_input.label.as_deref(),
                    Some("Additional Instructions (optional)")
                );
                assert_eq!(instructions_input.default, Some(serde_json::json!("")));
                assert!(
                    instructions_input
                        .placeholder
                        .as_deref()
                        .unwrap_or("")
                        .contains("Theme Generator"),
                    "instructions placeholder must include a per-view example"
                );
                assert!(
                    instructions_input
                        .placeholder
                        .as_deref()
                        .unwrap_or("")
                        .contains("workstreams drawer"),
                    "instructions placeholder must include a per-view example"
                );
                assert!(
                    instructions_input
                        .description
                        .as_deref()
                        .unwrap_or("")
                        .contains("Optional"),
                    "instructions input description must explain it is optional"
                );

                let team = def.team.as_ref().expect("promo video workflow team defaults");
                assert!(
                    team.preset.is_none(),
                    "repo workflows must not use local team.preset"
                );
                assert_eq!(team.default_agent_kind.as_deref(), Some("deepseek-harness"));
                assert_eq!(team.default_model.as_deref(), Some("Auto (Homelab)"));
                assert_eq!(team.auto_merge_worktrees, Some(true));
                assert_eq!(team.auto_approve_workers, Some(true));

                let planner_role = def
                    .roles
                    .get("video_planner")
                    .expect("promo video workflow must declare a 'video_planner' role");
                assert_eq!(planner_role.agent_kind.as_deref(), Some("copilot"));
                assert_eq!(
                    planner_role.agent_name.as_deref(),
                    Some("GitHub Copilot CLI")
                );
                assert_eq!(planner_role.model.as_deref(), Some("gemini-4-neon"));

                let reviewer_role = def
                    .roles
                    .get("video_reviewer")
                    .expect("promo video workflow must declare a 'video_reviewer' role");
                assert_eq!(reviewer_role.agent_kind.as_deref(), Some("copilot"));
                assert_eq!(
                    reviewer_role.agent_name.as_deref(),
                    Some("GitHub Copilot CLI")
                );
                assert_eq!(reviewer_role.model.as_deref(), Some("gemini-4-hydrogen"));

                let engineer_role = def
                    .roles
                    .get("video_engineer")
                    .expect("promo video workflow must declare a 'video_engineer' role");
                assert!(
                    engineer_role.config_options.is_empty(),
                    "video_engineer must not pin thinking: auto (unsupported by DeepSeek Harness)"
                );

                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                let find_step = |id: &str| -> &helix_core::workflows::WorkflowStep {
                    all_steps
                        .iter()
                        .copied()
                        .find(|s| s.id == id)
                        .unwrap_or_else(|| panic!("missing step '{}'", id))
                };
                let stage_idx = |step_id: &str| {
                    def.stages
                        .iter()
                        .position(|s| s.steps.iter().any(|st| st.id == step_id))
                        .unwrap_or_else(|| panic!("step '{}' not found", step_id))
                };

                let repo_root_check = find_step("check_repo_root");
                assert_eq!(repo_root_check.kind, WorkflowStepKind::Check);
                assert_eq!(repo_root_check.title, "Verify Repository Checkout");
                assert_eq!(
                    repo_root_check.command.as_deref(),
                    Some("git rev-parse --is-inside-work-tree")
                );
                assert_eq!(repo_root_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(repo_root_check.timeout_seconds, Some(60));
                assert_eq!(
                    repo_root_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail")
                );
                let prepare_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "prepare")
                    .expect("promo video workflow must have a 'prepare' stage");
                assert_eq!(
                    prepare_stage.steps.first().map(|s| s.id.as_str()),
                    Some("check_repo_root"),
                    "check_repo_root must be the first prepare-stage step"
                );

                let ffmpeg_check = find_step("check_ffmpeg");
                assert_eq!(ffmpeg_check.kind, WorkflowStepKind::Check);
                assert_eq!(ffmpeg_check.command.as_deref(), Some("ffmpeg -version"));
                assert_eq!(ffmpeg_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(
                    ffmpeg_check.depends_on,
                    vec!["check_repo_root".to_string()],
                    "check_ffmpeg must depend on check_repo_root"
                );

                let node_deps = find_step("check_node_deps");
                assert_eq!(node_deps.kind, WorkflowStepKind::Check);
                assert_eq!(
                    node_deps.command.as_deref(),
                    Some("pnpm install --frozen-lockfile")
                );
                assert_eq!(node_deps.expect, Some(CheckExpectation::Exit0));
                assert_eq!(
                    node_deps.depends_on,
                    vec!["check_repo_root".to_string()],
                    "check_node_deps must depend on check_repo_root"
                );

                let build_check = find_step("check_build");
                assert_eq!(build_check.kind, WorkflowStepKind::Check);
                assert_eq!(build_check.command.as_deref(), Some("pnpm run build"));
                assert_eq!(build_check.expect, Some(CheckExpectation::Exit0));
                assert!(
                    build_check
                        .depends_on
                        .iter()
                        .any(|dep| dep == "check_node_deps"),
                    "check_build must depend on check_node_deps"
                );

                let narration_check = find_step("check_narration_tools");
                assert_eq!(narration_check.kind, WorkflowStepKind::Check);
                assert_eq!(
                    narration_check.when.as_deref(),
                    Some("${{ inputs.voiceover == 'edge' }}"),
                    "check_narration_tools must run only when voiceover == edge"
                );
                assert!(
                    narration_check
                        .command
                        .as_deref()
                        .unwrap_or("")
                        .contains("node scripts/promo-video/generate-promo-narration.mjs --check"),
                    "check_narration_tools must run the narration toolchain preflight helper"
                );
                assert_eq!(narration_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(
                    narration_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail"),
                    "missing edge-tts must fail fast"
                );
                assert!(
                    narration_check
                        .depends_on
                        .iter()
                        .any(|dep| dep == "check_repo_root"),
                    "check_narration_tools must depend on check_repo_root"
                );

                let plan_step = find_step("plan_capture_shots");
                assert_eq!(plan_step.kind, WorkflowStepKind::Agent);
                assert_eq!(plan_step.role.as_deref(), Some("video_planner"));
                assert_eq!(plan_step.use_worktree, Some(false));
                let plan_prompt = plan_step.prompt.as_deref().unwrap_or("");
                assert!(
                    plan_prompt.contains("${{ inputs.views }}"),
                    "planner prompt must reference inputs.views"
                );
                assert!(
                    plan_prompt.contains("node scripts/promo-video/capture-live-demo.mjs --list-flows --json"),
                    "planner prompt must discover flow metadata via --list-flows --json"
                );
                assert!(
                    plan_prompt.contains("${{ run.artifactsDir }}/promo-video/capture-plan.json"),
                    "planner prompt must write the capture plan under the run artifacts dir"
                );
                assert!(
                    plan_prompt.contains("${{ run.artifactsDir }}/promo-video/custom-flows.mjs"),
                    "planner prompt must document the optional per-run custom flows module path"
                );
                assert!(
                    plan_prompt.contains("scripts/promo-video/live-demo-flows.mjs")
                        && plan_prompt.contains("defineLiveFlow"),
                    "planner prompt must import the live flow registry helpers for custom flows"
                );
                assert!(
                    plan_prompt.contains("Simple mode")
                        && plan_prompt.contains("requiresAdvanced")
                        && plan_prompt.contains("advancedReason"),
                    "planner prompt must enforce the Simple mode and Advanced exception rule"
                );
                assert!(
                    plan_prompt.contains("exact array order"),
                    "planner prompt must make the capture order explicit"
                );
                assert!(
                    plan_prompt.contains("unsupported")
                        && plan_prompt.contains("clear reason"),
                    "planner prompt must record unsupported requested items with reasons"
                );
                assert!(
                    plan_prompt.contains("${{ inputs.instructions }}"),
                    "planner prompt must consume inputs.instructions"
                );
                assert!(
                    plan_prompt.contains("the instruction wins for that view")
                        && plan_prompt.contains("If an instruction asks for a state no built-in flow can reach")
                        && plan_prompt.contains("under `unsupported` with the reason"),
                    "planner prompt must resolve view/instruction conflicts and unsupported states"
                );
                assert!(
                    plan_prompt.contains("When the additional instructions are empty"),
                    "planner prompt must document empty instructions behavior"
                );
                let plan_path_out = plan_step
                    .outputs
                    .get("plan_path")
                    .expect("plan step must emit plan_path");
                assert_eq!(plan_path_out.output_type, WorkflowOutputType::FilePath);
                assert!(plan_path_out.required);
                let flows_module_out = plan_step
                    .outputs
                    .get("flows_module_path")
                    .expect("plan step must emit flows_module_path");
                assert_eq!(flows_module_out.output_type, WorkflowOutputType::FilePath);
                assert!(!flows_module_out.required);
                let planned_flows_out = plan_step
                    .outputs
                    .get("planned_flows")
                    .expect("plan step must emit planned_flows");
                assert_eq!(planned_flows_out.output_type, WorkflowOutputType::StringArray);
                assert!(planned_flows_out.required);

                let capture = find_step("capture_live_clips");
                assert_eq!(capture.kind, WorkflowStepKind::Agent);
                assert_eq!(capture.role.as_deref(), Some("video_engineer"));
                assert_eq!(capture.use_worktree, Some(false));
                let capture_prompt = capture.prompt.as_deref().unwrap_or("");
                assert!(
                    capture_prompt.contains("${{ inputs.theme }}"),
                    "capture prompt must reference inputs.theme"
                );
                assert!(
                    capture_prompt.contains("scripts/promo-video/capture-live-demo.mjs"),
                    "capture prompt must run the live capture engine"
                );
                assert!(
                    capture_prompt.contains("steps.plan_capture_shots.outputs.plan_path"),
                    "capture prompt must consume the planner capture plan path"
                );
                assert!(
                    capture_prompt.contains("--plan \"${{ steps.plan_capture_shots.outputs.plan_path }}\""),
                    "capture prompt must pass the capture plan to the live capture engine"
                );
                assert!(
                    capture_prompt.contains("steps.plan_capture_shots.outputs.flows_module_path"),
                    "capture prompt must consume the optional per-run custom flows module path"
                );
                assert!(
                    capture_prompt.contains("--flows-module \"${{ steps.plan_capture_shots.outputs.flows_module_path }}\""),
                    "capture prompt must pass the custom flows module when provided"
                );
                assert!(
                    capture_prompt.contains("--theme \"${{ inputs.theme }}\""),
                    "capture prompt must pass the video theme to the live capture engine"
                );
                assert!(
                    capture_prompt.contains("--fps 30"),
                    "capture prompt must pass the output fps to the live capture engine"
                );
                assert!(
                    capture_prompt.contains("must not invent its own list"),
                    "capture prompt must forbid inventing a separate flow list when the plan exists"
                );
                assert!(
                    !capture_prompt.contains("--views \"${{ inputs.views }}\""),
                    "capture prompt must not fall back to --views when the plan exists"
                );
                assert!(
                    capture_prompt.contains("Page.startScreencast"),
                    "capture prompt must require real CDP screencast recording"
                );
                assert!(
                    capture_prompt.contains("Mode rule") && capture_prompt.contains("Simple mode"),
                    "capture prompt must document the Simple mode default rule"
                );
                assert!(
                    capture_prompt.contains("entryMode") && capture_prompt.contains("requiresAdvanced"),
                    "capture prompt must verify capture mode metadata"
                );
                assert!(
                    capture_prompt.contains("plannedBy")
                        && capture_prompt.contains("custom")
                        && capture_prompt.contains("trimStartSeconds"),
                    "capture prompt must verify plan manifest metadata"
                );
                assert!(
                    capture_prompt.contains("${{ inputs.instructions }}"),
                    "capture prompt must consume inputs.instructions"
                );
                assert!(
                    capture_prompt.contains(
                        "every view referenced by the additional instructions is captured as specified"
                    ) && capture_prompt.contains("When the additional instructions are empty"),
                    "capture prompt must verify instruction-covered views and empty instructions behavior"
                );
                assert!(
                    capture_prompt.contains("manifest.json"),
                    "capture prompt must read and verify the combined clip manifest"
                );
                assert!(
                    capture_prompt.contains("never substitute a static"),
                    "capture prompt must forbid static screenshot fallback"
                );
                assert!(capture.outputs.contains_key("clip_dir"));
                let capture_manifest = capture
                    .outputs
                    .get("manifest_path")
                    .expect("capture step must emit manifest_path");
                assert_eq!(capture_manifest.output_type, WorkflowOutputType::FilePath);
                assert!(capture_manifest.required);
                let capture_clips = capture
                    .outputs
                    .get("clips")
                    .expect("capture step must emit live clips");
                assert_eq!(capture_clips.output_type, WorkflowOutputType::FilePathArray);
                assert!(capture_clips.required);
                let capture_stills = capture
                    .outputs
                    .get("stills")
                    .expect("capture step must emit stills");
                assert_eq!(capture_stills.output_type, WorkflowOutputType::FilePathArray);
                assert!(!capture_stills.required);
                let capture_contact_sheets = capture
                    .outputs
                    .get("contact_sheets")
                    .expect("capture step must emit contact sheets");
                assert_eq!(
                    capture_contact_sheets.output_type,
                    WorkflowOutputType::FilePathArray
                );
                assert!(!capture_contact_sheets.required);
                let capture_unsupported = capture
                    .outputs
                    .get("unsupported_views")
                    .expect("capture step must emit unsupported_views");
                assert_eq!(
                    capture_unsupported.output_type,
                    WorkflowOutputType::StringArray
                );
                assert!(!capture_unsupported.required);

                let storyboard_step = find_step("write_storyboard");
                assert_eq!(storyboard_step.kind, WorkflowStepKind::Agent);
                assert_eq!(storyboard_step.role.as_deref(), Some("video_planner"));
                assert_eq!(storyboard_step.use_worktree, Some(false));
                let storyboard_prompt = storyboard_step.prompt.as_deref().unwrap_or("");
                assert!(storyboard_prompt.contains("${{ inputs.title }}"));
                assert!(storyboard_prompt.contains("${{ inputs.closing_phrase }}"));
                assert!(storyboard_prompt.contains("${{ inputs.views }}"));
                assert!(storyboard_prompt.contains("steps.capture_live_clips.outputs.clip_dir"));
                assert!(storyboard_prompt.contains("steps.capture_live_clips.outputs.manifest_path"));
                assert!(
                    storyboard_prompt.contains("Every demo scene MUST be a live clip scene"),
                    "storyboard prompt must require live clip scenes"
                );
                assert!(
                    storyboard_prompt.contains("Capture mode") && storyboard_prompt.contains("Simple mode"),
                    "storyboard prompt must direct captions and narration to the Simple mode default"
                );
                assert!(
                    storyboard_prompt.contains("--require-clips"),
                    "storyboard prompt must mention the renderer clip enforcement flag"
                );
                assert!(
                    storyboard_prompt.contains("trimStartSeconds")
                        && storyboard_prompt.contains("trimEndSeconds"),
                    "storyboard prompt must require clip trim fields"
                );
                assert!(
                    storyboard_prompt.contains("milestone timestamps")
                        && storyboard_prompt.contains("one scene per distinct beat"),
                    "storyboard prompt must anchor trims to manifest milestones and split beats into scenes"
                );
                assert!(
                    storyboard_prompt.contains("Hard narration budget per scene")
                        && storyboard_prompt.contains("2 words per second"),
                    "storyboard prompt must state the per-scene narration budget against the trim window"
                );
                assert!(
                    storyboard_prompt.contains("contact sheet")
                        && storyboard_prompt.contains("milestone metadata first"),
                    "storyboard prompt must tell the planner to inspect contact sheets and milestones first"
                );
                assert!(
                    storyboard_prompt.contains("roughly 4-12 seconds"),
                    "storyboard prompt must keep overview clips concise"
                );
                assert!(
                    storyboard_prompt.contains("do not silently fall back to a screenshot"),
                    "storyboard prompt must forbid silent screenshot fallback"
                );
                assert!(storyboard_prompt.contains("storyboard.json"));
                assert!(storyboard_prompt.contains("story-script.md"));
                assert!(storyboard_prompt.contains("music"));
                assert!(storyboard_prompt.contains("generate-promo-music.mjs"));
                assert!(storyboard_prompt.contains("video_filename"));
                assert!(storyboard_prompt.contains("60 characters"));
                assert!(storyboard_prompt.contains("helix-promo-video.mp4"));
                assert!(storyboard_prompt.contains("${{ inputs.voiceover }}"));
                assert!(storyboard_prompt.contains("${{ inputs.narration_voice }}"));
                assert!(
                    storyboard_prompt.contains("${{ inputs.instructions }}"),
                    "storyboard prompt must consume inputs.instructions"
                );
                assert!(
                    storyboard_prompt.contains("Honor the additional instructions for the referenced views in scene order, captions, narration,")
                        && storyboard_prompt.contains("and trims.")
                        && storyboard_prompt.contains("When the additional instructions are empty"),
                    "storyboard prompt must honor instructions in scene order, captions, narration, and trims"
                );
                assert!(storyboard_prompt.contains("narration"));
                assert!(
                    storyboard_prompt.contains("4-20"),
                    "storyboard prompt must state narrated scene duration range"
                );
                assert!(
                    storyboard_prompt.contains("150-180"),
                    "storyboard prompt must state the 165s narrated duration window"
                );
                assert!(
                    storyboard_prompt.contains("DAG") && storyboard_prompt.contains("OMP"),
                    "storyboard prompt must warn against ambiguous initialisms in narration"
                );
                assert!(
                    storyboard_prompt.contains(
                        "Never use em-dashes (U+2014) in narration, captions, on-screen text, titles, or the report; rewrite with commas, colons, periods, or plain hyphens."
                    ),
                    "storyboard prompt must forbid em-dashes"
                );
                let storyboard_out = storyboard_step
                    .outputs
                    .get("storyboard_path")
                    .expect("storyboard step must emit storyboard_path");
                assert_eq!(storyboard_out.output_type, WorkflowOutputType::FilePath);
                assert!(storyboard_out.required);
                let script_out = storyboard_step
                    .outputs
                    .get("script_path")
                    .expect("storyboard step must emit script_path");
                assert_eq!(script_out.output_type, WorkflowOutputType::FilePath);
                assert!(script_out.required);
                let video_filename_out = storyboard_step
                    .outputs
                    .get("video_filename")
                    .expect("storyboard step must emit video_filename");
                assert_eq!(video_filename_out.output_type, WorkflowOutputType::String);
                assert!(video_filename_out.required);
                let music_direction_out = storyboard_step
                    .outputs
                    .get("music_direction")
                    .expect("storyboard step must emit music_direction");
                assert_eq!(music_direction_out.output_type, WorkflowOutputType::String);
                assert!(music_direction_out.required);

                let storyboard_check = find_step("check_storyboard_text");
                assert_eq!(storyboard_check.kind, WorkflowStepKind::Check);
                assert_eq!(storyboard_check.title, "Verify Storyboard Has No Em-Dashes");
                assert_eq!(storyboard_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(storyboard_check.timeout_seconds, Some(60));
                let check_command = storyboard_check.command.as_deref().unwrap_or("");
                assert!(
                    check_command.contains("node scripts/promo-video/check-storyboard-text.mjs"),
                    "check_storyboard_text must run the deterministic storyboard text checker"
                );
                assert!(
                    check_command.contains("steps.write_storyboard.outputs.storyboard_path"),
                    "check_storyboard_text must inspect the storyboard path from write_storyboard"
                );
                assert_eq!(
                    storyboard_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail"),
                    "check_storyboard_text must fail closed"
                );
                assert!(
                    storyboard_check
                        .depends_on
                        .iter()
                        .any(|dep| dep == "write_storyboard"),
                    "check_storyboard_text must depend on write_storyboard"
                );

                let plan_check = find_step("check_storyboard_plan");
                assert_eq!(plan_check.kind, WorkflowStepKind::Check);
                assert_eq!(
                    plan_check.title,
                    "Verify Storyboard Plan Against Capture Manifest"
                );
                assert_eq!(plan_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(plan_check.timeout_seconds, Some(60));
                let plan_command = plan_check.command.as_deref().unwrap_or("");
                assert!(
                    plan_command.contains("node scripts/promo-video/check-storyboard-plan.mjs"),
                    "check_storyboard_plan must run the deterministic storyboard plan preflight"
                );
                assert!(
                    plan_command.contains("steps.write_storyboard.outputs.storyboard_path"),
                    "check_storyboard_plan must inspect the storyboard path from write_storyboard"
                );
                assert!(
                    plan_command.contains("steps.capture_live_clips.outputs.manifest_path"),
                    "check_storyboard_plan must inspect the live-clips manifest from capture_live_clips"
                );
                assert!(
                    plan_command.contains("--voiceover \"${{ inputs.voiceover }}\""),
                    "check_storyboard_plan must pass the voiceover mode input"
                );
                assert!(
                    plan_command.contains("--voice \"${{ inputs.narration_voice }}\""),
                    "check_storyboard_plan must pass the narration voice input"
                );
                assert_eq!(
                    plan_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail"),
                    "check_storyboard_plan must fail closed"
                );
                for dep in ["write_storyboard", "capture_live_clips"] {
                    assert!(
                        plan_check
                            .depends_on
                            .iter()
                            .any(|d| d == dep),
                        "check_storyboard_plan must depend on {dep}"
                    );
                }
                let storyboard_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "storyboard")
                    .expect("promo video workflow must have a 'storyboard' stage");
                let narration_cache_check = find_step("check_narration_cache");
                assert_eq!(narration_cache_check.kind, WorkflowStepKind::Check);
                assert_eq!(
                    narration_cache_check.title,
                    "Ensure Cached Narration Clips"
                );
                assert_eq!(
                    narration_cache_check.when.as_deref(),
                    Some("${{ inputs.voiceover == 'edge' }}"),
                    "check_narration_cache must run only when voiceover == edge"
                );
                let narration_cache_command = narration_cache_check
                    .command
                    .as_deref()
                    .unwrap_or("");
                assert!(
                    narration_cache_command
                        .contains("node scripts/promo-video/generate-promo-narration.mjs"),
                    "check_narration_cache must run the narration cache preflight helper"
                );
                assert!(
                    narration_cache_command
                        .contains("steps.write_storyboard.outputs.storyboard_path"),
                    "check_narration_cache must read the storyboard path from write_storyboard"
                );
                assert!(
                    narration_cache_command
                        .contains("--cache-dir \"${{ run.artifactsDir }}/promo-video/review/narration-cache\""),
                    "check_narration_cache must populate the render narration cache directory"
                );
                assert!(
                    narration_cache_command.contains("--voice \"${{ inputs.narration_voice }}\""),
                    "check_narration_cache must use the configured narration voice"
                );
                assert!(
                    narration_cache_command.contains("--ensure-cache"),
                    "check_narration_cache must use cache-only synthesis mode"
                );
                assert_eq!(narration_cache_check.expect, Some(CheckExpectation::Exit0));
                assert_eq!(narration_cache_check.timeout_seconds, Some(1800));
                assert_eq!(
                    narration_cache_check
                        .on_fail
                        .as_ref()
                        .and_then(|f| f.action.as_deref()),
                    Some("fail"),
                    "check_narration_cache must fail closed"
                );
                for dep in [
                    "write_storyboard",
                    "check_storyboard_text",
                    "check_narration_tools",
                ] {
                    assert!(
                        narration_cache_check
                            .depends_on
                            .iter()
                            .any(|d| d == dep),
                        "check_narration_cache must depend on {dep}"
                    );
                }
                let storyboard_step_ids: Vec<&str> = storyboard_stage
                    .steps
                    .iter()
                    .map(|s| s.id.as_str())
                    .collect();
                let write_storyboard_idx = storyboard_step_ids
                    .iter()
                    .position(|id| *id == "write_storyboard")
                    .expect("storyboard stage must contain write_storyboard");
                let check_storyboard_idx = storyboard_step_ids
                    .iter()
                    .position(|id| *id == "check_storyboard_text")
                    .expect("storyboard stage must contain check_storyboard_text");
                let check_plan_idx = storyboard_step_ids
                    .iter()
                    .position(|id| *id == "check_storyboard_plan")
                    .expect("storyboard stage must contain check_storyboard_plan");
                let check_narration_idx = storyboard_step_ids
                    .iter()
                    .position(|id| *id == "check_narration_cache")
                    .expect("storyboard stage must contain check_narration_cache");
                assert!(
                    write_storyboard_idx < check_storyboard_idx,
                    "check_storyboard_text must run after write_storyboard"
                );
                assert!(
                    check_storyboard_idx < check_plan_idx,
                    "check_storyboard_plan must run after check_storyboard_text"
                );
                assert!(
                    check_plan_idx < check_narration_idx,
                    "check_narration_cache must run after check_storyboard_plan"
                );

                let render_step = find_step("render_promo_video");
                assert_eq!(render_step.kind, WorkflowStepKind::Check);
                assert_eq!(render_step.expect, Some(CheckExpectation::Exit0));
                let render_command = render_step.command.as_deref().unwrap_or("");
                assert!(render_command.contains("node scripts/promo-video/render-promo-video.mjs"));
                assert!(render_command.contains("steps.write_storyboard.outputs.storyboard_path"));
                assert!(render_command.contains("--review-dir"));
                assert!(render_command.contains("--music \"${{ inputs.music }}\""));
                assert!(
                    render_command.contains("--voiceover \"${{ inputs.voiceover }}\""),
                    "render command must pass the voiceover mode flag"
                );
                assert!(
                    render_command.contains("--voice \"${{ inputs.narration_voice }}\""),
                    "render command must pass the narration voice flag"
                );
                assert!(
                    render_command.contains("--require-clips"),
                    "render command must require live clip scenes"
                );
                assert!(
                    render_command.contains(
                        "--out \"${{ run.artifactsDir }}/promo-video/${{ steps.write_storyboard.outputs.video_filename }}\""
                    ),
                    "render command must write the title-derived video_filename under the run artifacts dir"
                );
                assert!(
                    !render_command.contains("promo-video/promo.mp4"),
                    "render command must not hard-code promo.mp4"
                );
                assert!(
                    render_step
                        .depends_on
                        .iter()
                        .any(|dep| dep == "write_storyboard"),
                    "render_promo_video must depend on write_storyboard"
                );
                assert!(
                    render_step
                        .depends_on
                        .iter()
                        .any(|dep| dep == "check_storyboard_text"),
                    "render_promo_video must depend on check_storyboard_text"
                );
                assert!(
                    render_step
                        .depends_on
                        .iter()
                        .any(|dep| dep == "check_storyboard_plan"),
                    "render_promo_video must depend on check_storyboard_plan"
                );
                assert!(
                    render_step
                        .depends_on
                        .iter()
                        .any(|dep| dep == "check_narration_cache"),
                    "render_promo_video must depend on check_narration_cache"
                );

                let loop_step = find_step("video_review_loop");
                assert_eq!(loop_step.kind, WorkflowStepKind::Loop);
                assert_eq!(loop_step.max_iterations, Some(5));
                assert_eq!(
                    loop_step.on_exhausted,
                    Some(LoopExhaustedPolicy::HumanGate)
                );
                assert_eq!(
                    loop_step.pass_when.as_deref(),
                    Some("${{ loop.lastEvaluatorOutputs.verdict == 'looking good' }}")
                );

                let evaluator = loop_step.evaluator.as_ref().expect("video loop evaluator");
                assert_eq!(evaluator.role.as_deref(), Some("video_reviewer"));
                assert_eq!(evaluator.use_worktree, Some(false));
                let evaluator_prompt = evaluator.prompt.as_str();
                assert!(evaluator_prompt.contains("steps.write_storyboard.outputs.storyboard_path"));
                assert!(evaluator_prompt.contains("steps.write_storyboard.outputs.script_path"));
                assert!(evaluator_prompt.contains("metadata.json"));
                assert!(evaluator_prompt.contains("contact-sheet.png"));
                assert!(
                    evaluator_prompt.contains("${{ run.artifactsDir }}/promo-video/live-clips/manifest.json"),
                    "evaluator prompt must review the live capture manifest"
                );
                assert!(
                    evaluator_prompt.contains("sceneSummary.liveClipCount")
                        && evaluator_prompt.contains("sceneSummary.screenshotCount"),
                    "evaluator prompt must verify metadata live clip counts"
                );
                assert!(
                    evaluator_prompt.contains("--require-clips"),
                    "evaluator prompt must mention clip enforcement"
                );
                assert!(
                    evaluator_prompt.contains("Genuine motion"),
                    "evaluator prompt must verify clips are moving UI recordings"
                );
                assert!(
                    evaluator_prompt.contains("Simple mode default")
                        && evaluator_prompt.contains("entryMode")
                        && evaluator_prompt.contains("requiresAdvanced"),
                    "evaluator prompt must verify Simple mode default and Advanced exceptions"
                );
                assert!(
                    evaluator_prompt.contains("Clip trimming"),
                    "evaluator prompt must review clip trims"
                );
                assert!(
                    evaluator_prompt.contains(
                        "${{ run.artifactsDir }}/promo-video/${{ steps.write_storyboard.outputs.video_filename }}"
                    ),
                    "evaluator prompt must reference the canonical title-derived video path"
                );
                assert!(
                    evaluator_prompt.contains("same render invocation"),
                    "evaluator prompt must tie review artifacts to the same render invocation"
                );
                assert!(evaluator_prompt.contains("${{ inputs.title }}"));
                assert!(evaluator_prompt.contains("${{ inputs.closing_phrase }}"));
                assert!(evaluator_prompt.contains("${{ loop.previousFindings }}"));
                assert!(evaluator_prompt.contains("${{ inputs.voiceover }}"));
                assert!(evaluator_prompt.contains("${{ inputs.narration_voice }}"));
                assert!(
                    evaluator_prompt.contains("narration coverage"),
                    "evaluator prompt must check narration coverage"
                );
                assert!(
                    evaluator_prompt.contains("truncated"),
                    "evaluator prompt must check for truncated narration clips"
                );
                assert!(
                    evaluator_prompt.contains("voiceover.audio.loudness"),
                    "evaluator prompt must check voiceover audio/loudness metadata"
                );
                assert!(
                    evaluator_prompt.contains("150-180"),
                    "evaluator prompt must check the narrated duration window"
                );
                assert!(
                    evaluator_prompt.contains("em-dashes")
                        && evaluator_prompt.contains("U+2014"),
                    "evaluator prompt must check for em-dashes"
                );
                assert!(evaluator.outputs.contains_key("feedback"));
                assert!(evaluator.outputs.contains_key("improvements"));
                let verdict = evaluator
                    .outputs
                    .get("verdict")
                    .expect("evaluator verdict output");
                assert_eq!(verdict.output_type, WorkflowOutputType::Enum);
                assert_eq!(
                    verdict.values,
                    vec!["looking good".to_string(), "needs work".to_string()]
                );

                let optimizer = loop_step.optimizer.as_ref().expect("video loop optimizer");
                assert_eq!(optimizer.role.as_deref(), Some("video_engineer"));
                assert_eq!(optimizer.use_worktree, Some(true));
                let optimizer_prompt = optimizer.prompt.as_str();
                assert!(optimizer_prompt.contains("steps.write_storyboard.outputs.storyboard_path"));
                assert!(optimizer_prompt.contains("loop.lastEvaluatorOutputs.improvements"));
                assert!(optimizer_prompt.contains("scripts/promo-video/render-promo-video.mjs"));
                assert!(optimizer_prompt.contains("${{ inputs.voiceover }}"));
                assert!(optimizer_prompt.contains("${{ inputs.narration_voice }}"));
                assert!(
                    optimizer_prompt.contains("narration"),
                    "optimizer prompt must allow editing narration text"
                );
                assert!(
                    optimizer_prompt.contains("postFixCheck")
                        && optimizer_prompt.contains("owns the final verification run"),
                    "optimizer prompt must carry the postFixCheck ownership rule"
                );
                assert!(
                    optimizer_prompt.contains("Do NOT run the full promo render yourself")
                        && optimizer_prompt.contains("do NOT start detached or background processes"),
                    "optimizer prompt must forbid competing renders and detached/background processes"
                );
                assert!(
                    !optimizer_prompt.contains("PROMO_VIDEO_RENDERED"),
                    "optimizer prompt must not instruct the fixer to run the full render (the engine's postFixCheck owns it)"
                );
                assert!(
                    optimizer_prompt.contains("Never use em-dashes (U+2014)"),
                    "optimizer prompt must forbid em-dashes in storyboard text"
                );
                assert!(
                    !optimizer_prompt.contains("promo-video/promo.mp4"),
                    "optimizer prompt must not reference a hard-coded promo.mp4"
                );
                let output_video = optimizer
                    .outputs
                    .get("output_video_path")
                    .expect("optimizer must emit output_video_path");
                assert_eq!(output_video.output_type, WorkflowOutputType::FilePath);
                assert!(output_video.required);

                let post_fix = loop_step
                    .post_fix_check
                    .as_ref()
                    .expect("promo video loop postFixCheck");
                assert!(post_fix
                    .command
                    .contains("node scripts/promo-video/render-promo-video.mjs"));
                assert!(post_fix.command.contains("steps.write_storyboard.outputs.storyboard_path"));
                assert!(
                    post_fix.command.contains(
                        "--out \"${{ run.artifactsDir }}/promo-video/${{ steps.write_storyboard.outputs.video_filename }}\""
                    ),
                    "postFixCheck must render to the canonical title-derived video path"
                );
                assert!(
                    post_fix.command.contains("--voiceover \"${{ inputs.voiceover }}\"")
                        && post_fix.command.contains("--voice \"${{ inputs.narration_voice }}\""),
                    "postFixCheck render command must pass voiceover/voice flags"
                );
                assert!(
                    post_fix.command.contains("--require-clips"),
                    "postFixCheck render command must require live clip scenes"
                );
                assert_eq!(post_fix.expect, Some(CheckExpectation::Exit0));

                let report = find_step("promo_report");
                assert_eq!(report.kind, WorkflowStepKind::Agent);
                assert_eq!(report.role.as_deref(), Some("video_engineer"));
                assert_eq!(report.use_worktree, Some(false));
                let report_prompt = report.prompt.as_deref().unwrap_or("");
                assert!(
                    report_prompt.contains("steps.video_review_loop.outputs.verdict"),
                    "report prompt must include the loop verdict"
                );
                assert!(report_prompt.contains("promo-report.md"));
                assert!(report_prompt.contains("${{ inputs.closing_phrase }}"));
                assert!(report_prompt.contains("scripts/promo-video/generate-promo-music.mjs"));
                assert!(
                    !report_prompt.contains("generate-ambient-music.mjs"),
                    "promo report prompt must not reference the Captain-demo ambient generator"
                );
                assert!(
                    report_prompt.contains("steps.write_storyboard.outputs.video_filename"),
                    "report prompt must mention the generated video filename"
                );
                assert!(
                    report_prompt.contains(
                        "${{ run.artifactsDir }}/promo-video/${{ steps.write_storyboard.outputs.video_filename }}"
                    ),
                    "report prompt must reference the canonical title-derived video path"
                );
                assert!(report_prompt.contains("${{ inputs.voiceover }}"));
                assert!(report_prompt.contains("${{ inputs.narration_voice }}"));
                assert!(
                    report_prompt.contains("transcript"),
                    "report prompt must include the narration transcript when narrated"
                );
                assert!(
                    report_prompt.contains("per-segment timings"),
                    "report prompt must include per-segment narration timings"
                );
                assert!(
                    report_prompt.contains("loudness"),
                    "report prompt must include audio loudness metadata"
                );
                assert!(
                    report_prompt.contains("loop history"),
                    "report prompt must include loop history"
                );
                assert!(
                    report_prompt.contains(
                        "${{ run.artifactsDir }}/promo-video/live-clips/manifest.json"
                    ),
                    "report prompt must reference the live capture manifest"
                );
                assert!(
                    report_prompt.contains("Live clip details"),
                    "report prompt must include live clip details"
                );
                assert!(
                    report_prompt.contains("modePolicy") && report_prompt.contains("Simple mode"),
                    "report prompt must include mode policy details"
                );
                assert!(
                    report_prompt.contains("Rerun instructions"),
                    "report prompt must include rerun instructions"
                );
                assert!(
                    report_prompt.contains("capture-live-demo.mjs") && report_prompt.contains("--list-flows"),
                    "report prompt must document live capture rerun commands and flow discovery"
                );
                assert!(
                    report_prompt.contains("--require-clips"),
                    "report prompt rerun render command must require live clips"
                );
                assert!(
                    report_prompt.contains(
                        "Never use em-dashes (U+2014) in the report; rewrite with commas, colons, periods, or plain hyphens."
                    ),
                    "report prompt must forbid em-dashes"
                );
                let report_out = report
                    .outputs
                    .get("report_path")
                    .expect("report step must emit report_path");
                assert_eq!(report_out.output_type, WorkflowOutputType::FilePath);
                assert!(report_out.required);

                // Omitted optional inputs resolve to their documented defaults.
                let mut inputs = BTreeMap::from([
                    ("views".to_string(), serde_json::json!("Workflow Library")),
                    ("title".to_string(), serde_json::json!("Helix Workflows, End to End")),
                ]);
                let resolved_default = validate_and_resolve_inputs(&def, &inputs, None)
                    .expect("promo video optional inputs should default");
                assert_eq!(
                    resolved_default.get("closing_phrase"),
                    Some(&serde_json::json!("Come try the workflows now"))
                );
                assert_eq!(resolved_default.get("duration_seconds"), Some(&serde_json::json!(24)));
                assert_eq!(resolved_default.get("theme"), Some(&serde_json::json!("dark")));
                assert_eq!(resolved_default.get("music"), Some(&serde_json::json!("auto")));
                assert_eq!(resolved_default.get("voiceover"), Some(&serde_json::json!("none")));
                assert_eq!(
                    resolved_default.get("narration_voice"),
                    Some(&serde_json::json!("en-US-AndrewNeural"))
                );
                assert_eq!(
                    resolved_default.get("instructions"),
                    Some(&serde_json::json!(""))
                );
                inputs.insert("theme".to_string(), serde_json::json!("light"));
                inputs.insert(
                    "instructions".to_string(),
                    serde_json::json!(
                        "For Theme Generator, focus on the generated theme preview and skip the color picker"
                    ),
                );
                inputs.insert(
                    "closing_phrase".to_string(),
                    serde_json::json!("Try Helix today"),
                );
                inputs.insert("music".to_string(), serde_json::json!("none"));
                inputs.insert("voiceover".to_string(), serde_json::json!("edge"));
                inputs.insert(
                    "narration_voice".to_string(),
                    serde_json::json!("en-GB-SoniaNeural"),
                );
                let resolved_custom = validate_and_resolve_inputs(&def, &inputs, None)
                    .expect("promo video explicit inputs should resolve");
                assert_eq!(resolved_custom.get("theme"), Some(&serde_json::json!("light")));
                assert_eq!(
                    resolved_custom.get("closing_phrase"),
                    Some(&serde_json::json!("Try Helix today"))
                );
                assert_eq!(resolved_custom.get("music"), Some(&serde_json::json!("none")));
                assert_eq!(resolved_custom.get("voiceover"), Some(&serde_json::json!("edge")));
                assert_eq!(
                    resolved_custom.get("narration_voice"),
                    Some(&serde_json::json!("en-GB-SoniaNeural"))
                );
                assert_eq!(
                    resolved_custom.get("instructions"),
                    Some(&serde_json::json!(
                        "For Theme Generator, focus on the generated theme preview and skip the color picker"
                    ))
                );

                let prepare_step_idx = |step_id: &str| {
                    prepare_stage
                        .steps
                        .iter()
                        .position(|s| s.id == step_id)
                        .unwrap_or_else(|| panic!("step '{}' not found in prepare stage", step_id))
                };
                assert!(prepare_step_idx("check_repo_root") < prepare_step_idx("check_ffmpeg"));
                assert!(prepare_step_idx("check_repo_root") < prepare_step_idx("check_narration_tools"));
                assert!(prepare_step_idx("check_repo_root") < prepare_step_idx("check_node_deps"));
                let workflow_step_idx = |step_id: &str| {
                    all_steps
                        .iter()
                        .position(|s| s.id == step_id)
                        .unwrap_or_else(|| panic!("step '{}' not found in workflow", step_id))
                };
                let plan_stage_idx = def
                    .stages
                    .iter()
                    .position(|s| s.id == "plan")
                    .expect("promo video workflow must have a 'plan' stage");
                let capture_stage_idx = def
                    .stages
                    .iter()
                    .position(|s| s.id == "capture")
                    .expect("promo video workflow must have a 'capture' stage");
                assert!(
                    plan_stage_idx < capture_stage_idx,
                    "the plan stage must run before the capture stage"
                );
                assert!(stage_idx("check_build") < stage_idx("plan_capture_shots"));
                assert!(stage_idx("plan_capture_shots") < stage_idx("capture_live_clips"));
                assert!(stage_idx("capture_live_clips") < stage_idx("write_storyboard"));
                assert!(workflow_step_idx("write_storyboard") < workflow_step_idx("check_storyboard_plan"));
                assert!(workflow_step_idx("check_storyboard_plan") < workflow_step_idx("render_promo_video"));
                assert!(stage_idx("render_promo_video") < stage_idx("video_review_loop"));
                assert!(stage_idx("video_review_loop") < stage_idx("promo_report"));

                for step in &all_steps {
                    assert!(step.agent_connection_id.is_none());
                    assert!(step.target_node_id.is_none());
                    for actor in [step.evaluator.as_ref(), step.optimizer.as_ref()]
                        .into_iter()
                        .flatten()
                    {
                        assert!(actor.agent_connection_id.is_none());
                        assert!(actor.target_node_id.is_none());
                    }
                }

                let raw_promo_workflow = fs::read_to_string(
                    repo_root()
                        .join(".helix")
                        .join("workflows")
                        .join("feature-promo-video.yaml"),
                )
                .expect("read feature-promo-video.yaml");
                assert!(
                    !raw_promo_workflow.contains("promo.mp4"),
                    "promo workflow must not hard-code a static promo.mp4 filename"
                );
                assert!(
                    !raw_promo_workflow.contains("promo-video/promo.mp4"),
                    "promo workflow must not hard-code promo-video/promo.mp4"
                );
                assert!(
                    !raw_promo_workflow.contains('\u{2014}'),
                    "promo workflow YAML must not contain em-dash characters (U+2014)"
                );
            }
            "pr-review-fix" => {
                // Declarative webhook trigger for GitHub PR reviews
                let wh = def
                    .triggers
                    .webhook_config()
                    .expect("pr-review-fix should define declarative webhook trigger");
                assert!(wh.enabled);
                assert_eq!(wh.auth_mode.as_deref(), Some("hmac_sha256"));
                assert!(wh.input_mapping.contains_key("pr_number"));

                // Parallel review stage
                let review_stage = def
                    .stages
                    .iter()
                    .find(|s| s.id == "parallel_review")
                    .expect("pr-review-fix must have a 'parallel_review' stage");
                assert!(
                    review_stage.steps.len() >= 3,
                    "parallel_review should fan out across multiple reviewers"
                );

                // Bounded review-fix loop
                let all_steps: Vec<_> = def.stages.iter().flat_map(|s| &s.steps).collect();
                let loop_step = all_steps
                    .iter()
                    .find(|s| s.kind == WorkflowStepKind::Loop)
                    .expect("pr-review-fix must include a bounded loop step");
                assert_eq!(loop_step.max_iterations, Some(3));
                assert_eq!(loop_step.on_exhausted, Some(LoopExhaustedPolicy::HumanGate));
                assert!(loop_step.evaluator.is_some());
                assert!(loop_step.optimizer.is_some());
                assert!(loop_step.post_fix_check.is_some());
            }
            _ => unreachable!(),
        }
    }
}

#[tokio::test]
async fn repo_helix_workflows_discover_shadow_builtins_and_compile_cleanly() {
    let db = init_memory_db().await.unwrap();
    let root = repo_root();
    let empty_home = make_empty_temp_dir("home");

    let discovered = discover_workflows(&db, None, Some(&root), Some(&empty_home.0))
        .await
        .expect("discover_workflows should succeed on repo root");

    let proj = create_project(
        &db,
        "Helix Repo".into(),
        "".into(),
        "".into(),
        root.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = create_session(&db, Some(proj.id.clone()), "Workflow Compile Test".into(), None)
        .await
        .unwrap();
    let compile_agent = helix_core::service::create_agent_connection(
        &db,
        "Repo Workflow Test Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create compile agent");

    for (slug, sample_inputs) in [
        (
            "feature-ship",
            BTreeMap::from([
                ("issue".to_string(), json!("#386")),
                (
                    "goal".to_string(),
                    json!("Fix single-line Output pill and add repo workflows"),
                ),
            ]),
        ),
        (
            "pr-review-fix",
            BTreeMap::from([
                ("pr_number".to_string(), json!("386")),
                ("focus".to_string(), json!("Verify Rust tests and UI polish")),
            ]),
        ),
    ] {
        let repo_id = format!("repo:{}", slug);
        let builtin_id = format!("builtin:{}", slug);
        let expected_rel = format!(".helix/workflows/{}.yaml", slug);

        let repo_rec = discovered
            .iter()
            .find(|r| r.summary.workflow_id == repo_id)
            .unwrap_or_else(|| panic!("Expected discovered workflow '{}'", repo_id));
        assert_eq!(repo_rec.summary.source_kind, WorkflowSourceKind::Repo);
        assert!(
            repo_rec.summary.valid,
            "Discovered '{}' must be valid: {:?}",
            repo_id, repo_rec.summary.diagnostics
        );
        assert!(
            repo_rec.summary.diagnostics.is_empty(),
            "Discovered '{}' must have zero diagnostics: {:?}",
            repo_id,
            repo_rec.summary.diagnostics
        );
        assert_eq!(repo_rec.summary.shadowed_by, None);
        assert_eq!(
            repo_rec.summary.relative_path.as_deref(),
            Some(expected_rel.as_str())
        );

        let builtin_rec = discovered
            .iter()
            .find(|r| r.summary.workflow_id == builtin_id)
            .unwrap_or_else(|| panic!("Expected builtin workflow '{}'", builtin_id));
        assert_eq!(
            builtin_rec.summary.shadowed_by.as_deref(),
            Some(repo_id.as_str()),
            "Repo workflow '{}' should shadow builtin blueprint '{}'",
            repo_id,
            builtin_id
        );

        // Compile the discovered workflow into a deterministic Stage-DAG plan
        let def = repo_rec
            .definition
            .as_ref()
            .expect("discovered repo record must carry parsed definition");
        let resolved_inputs = validate_and_resolve_inputs(def, &sample_inputs, None)
            .unwrap_or_else(|e| panic!("Input resolution failed for '{}': {}", slug, e));

        let launch_input = StartWorkflowRunInput {
            session_id: sess.id.clone(),
            workflow_id: repo_id.clone(),
            inputs: sample_inputs,
            project_id: Some(proj.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: Some(compile_agent.id.clone()),
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        };
        let compiled = compile_workflow_plan(&db, repo_rec, &launch_input, &resolved_inputs)
            .await
            .unwrap_or_else(|e| panic!("compile_workflow_plan failed for '{}': {}", slug, e));
        assert_eq!(compiled.workflow_slug, slug);
        assert!(
            !compiled.tasks.is_empty(),
            "Compiled plan for '{}' must produce tasks",
            slug
        );
    }
}

#[tokio::test]
async fn repo_quality_workflows_fall_back_to_runtime_defaults_when_deepseek_harness_is_absent() {
    let db = init_memory_db().await.unwrap();
    let root = repo_root();
    let empty_home = make_empty_temp_dir("quality-fallback-home");

    let discovered = discover_workflows(&db, None, Some(&root), Some(&empty_home.0))
        .await
        .expect("discover_workflows should succeed on repo root");

    let proj = create_project(
        &db,
        "Helix Repo Fallback".into(),
        "".into(),
        "".into(),
        root.to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let sess = create_session(
        &db,
        Some(proj.id.clone()),
        "Quality Fallback Compile Test".into(),
        None,
    )
    .await
    .unwrap();
    let compile_agent = helix_core::service::create_agent_connection(
        &db,
        "Fallback Compile Agent".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo", "args": [] }).to_string(),
        None,
    )
    .await
    .expect("create fallback compile agent");

    for (slug, sample_inputs) in [
        (
            "feature-development",
            BTreeMap::from([
                ("issue".to_string(), json!("#999")),
                ("goal".to_string(), json!("Add quality pipeline workflows")),
            ]),
        ),
        (
            "release-qa",
            BTreeMap::from([
                ("release_version".to_string(), json!("v0.1.147")),
                ("release_notes".to_string(), json!("Fallback compile sample")),
            ]),
        ),
    ] {
        let repo_id = format!("repo:{}", slug);
        let repo_rec = discovered
            .iter()
            .find(|r| r.summary.workflow_id == repo_id)
            .unwrap_or_else(|| panic!("Expected discovered repo workflow '{}'", repo_id));
        let def = repo_rec
            .definition
            .as_ref()
            .expect("discovered repo record must carry parsed definition");
        assert_eq!(def.binding_policy, WorkflowBindingPolicy::Fallback);

        let resolved_inputs = validate_and_resolve_inputs(def, &sample_inputs, None)
            .unwrap_or_else(|e| panic!("Input resolution failed for '{}': {}", slug, e));
        let launch_input = StartWorkflowRunInput {
            session_id: sess.id.clone(),
            workflow_id: repo_id.clone(),
            inputs: sample_inputs,
            project_id: Some(proj.id.clone()),
            preset_id: None,
            worker_node_id: None,
            goal_override: None,
            agent_connection_id: None,
            config_options: None,
            binding_policy_override: None,
            working_dir: None,
        };
        let compiled = compile_workflow_plan(&db, repo_rec, &launch_input, &resolved_inputs)
            .await
            .unwrap_or_else(|e| panic!("fallback compile failed for '{}': {}", slug, e));
        assert_eq!(compiled.workflow_slug, slug);

        let actor_tasks: Vec<_> = compiled
            .tasks
            .iter()
            .filter(|t| matches!(t.node_kind.as_str(), "agent" | "loop"))
            .collect();
        assert!(
            !actor_tasks.is_empty(),
            "workflow '{}' must produce agent/loop tasks",
            slug
        );
        for task in &actor_tasks {
            assert_eq!(
                task.agent_connection_id.as_deref(),
                Some(compile_agent.id.as_str()),
                "task '{}' in '{}' should fall back to the runtime default agent when DeepSeek Harness is absent",
                task.task_key,
                slug
            );
        }
        assert!(
            compiled.binding_report.iter().any(|entry| {
                entry.agent.resolved_id.as_deref() == Some(compile_agent.id.as_str())
                    && !entry.warnings.is_empty()
            }),
            "fallback for '{}' must resolve the runtime default agent and record skipped DeepSeek Harness/model warnings; report={:?} warnings={:?}",
            slug,
            compiled.binding_report,
            compiled.binding_warnings
        );
    }
}
