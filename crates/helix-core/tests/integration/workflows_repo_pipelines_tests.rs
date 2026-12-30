use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use helix_core::db::init_memory_db;
use helix_core::service::{create_project, create_session};
use helix_core::workflows::{
    compile_workflow_plan, discover_workflows, parse_workflow_yaml, validate_and_resolve_inputs,
    validate_workflow, CheckExpectation, LoopExhaustedPolicy, StartWorkflowRunInput,
    WorkflowFormat, WorkflowSourceKind, WorkflowStepKind, WORKFLOW_API_VERSION,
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

    let expected_slugs = ["feature-ship", "pr-review-fix"];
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
