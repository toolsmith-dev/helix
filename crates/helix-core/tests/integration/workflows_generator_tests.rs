use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::Value;

use helix_core::workflows::{
    build_workflow_generation_prompt, extract_workflow_from_model_reply,
    generate_workflow_with_runner, inspect_repo_stack, GenerateWorkflowWithAiInput,
    RepoStackContext, WorkflowDiagnosticSeverity, WorkflowFormat, MAX_WORKFLOW_AI_PROMPT_LEN,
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

const VALID_GENERATED_YAML: &str = r#"apiVersion: helix.workflow/v1
id: ci-gate-pipeline
name: CI Checks & Approval Gate
description: Implement changes, run deterministic verification checks, and pause for human approval
version: 1
category: shipping
mode: strict
inputs:
  task:
    type: text
    label: Task Summary
    required: true
    primary: true
stages:
  - id: build
    name: Implementation
    steps:
      - id: implement_changes
        kind: agent
        title: Implement Changes
        role: backend_engineer
        skills: ["@rust-engineer"]
        useWorktree: true
        prompt: |
          Implement the requested task:
          ${{ inputs.task }}
        outputs:
          changed_files:
            type: string_array
            required: true
  - id: verify
    name: Verification
    steps:
      - id: run_tests
        kind: check
        title: Run Workspace Tests
        command: cargo nextest run --workspace
        expect: exit_0
        timeoutSeconds: 600
        onFail:
          routeTo: implement_changes
          maxIterations: 3
  - id: approve
    name: Human Approval
    steps:
      - id: approve_release
        kind: human_gate
        title: Approve Verified Changes
        prompt: |
          Review changed files (${{ steps.implement_changes.outputs.changed_files }})
          and test exit code (${{ steps.run_tests.outputs.exit_code }}).
        actions:
          approve:
            label: Approve
            next: continue
          rework:
            label: Request Changes
            routeTo: implement_changes
          reject:
            label: Cancel
            next: cancel
"#;

const INVALID_GENERATED_YAML: &str = r#"apiVersion: helix.workflow/v1
id: broken-loop-pipeline
name: Broken Loop Pipeline
version: 1
stages:
  - id: review
    name: Review Loop
    steps:
      - id: review_cycle
        kind: loop
        title: Review Cycle
        maxIterations: 99
        evaluator:
          prompt: "Check ${{ inputs.missing_input }}"
        optimizer:
          prompt: "Fix issues"
"#;

#[test]
fn inspect_repo_stack_detects_rust_pnpm_typescript_and_scripts() {
    let dir = TempDir::new("helix-wf-stack-rust-ts");
    fs::write(
        dir.path.join("Cargo.toml"),
        "[workspace]\nmembers = [\"crates/app\"]\n",
    )
    .unwrap();
    fs::create_dir_all(dir.path.join(".config")).unwrap();
    fs::write(dir.path.join(".config/nextest.toml"), "[profile.default]\n").unwrap();
    fs::create_dir_all(dir.path.join("src-tauri")).unwrap();
    fs::write(
        dir.path.join("src-tauri/Cargo.toml"),
        "[package]\nname = \"app\"\nversion = \"0.1.0\"\n",
    )
    .unwrap();
    fs::write(dir.path.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
    fs::write(dir.path.join("tsconfig.json"), "{}\n").unwrap();
    fs::write(
        dir.path.join("package.json"),
        r#"{
            "name": "helix-test-app",
            "scripts": {
                "dev": "vite",
                "test": "vitest run",
                "build": "tsc && vite build",
                "lint": "eslint ."
            },
            "dependencies": { "react": "^19.0.0" },
            "devDependencies": { "typescript": "^5.8.0", "vitest": "^3.0.0" }
        }"#,
    )
    .unwrap();

    let ctx = inspect_repo_stack(&dir.path);
    assert!(ctx.stack_signals.contains(&"Rust workspace (Cargo)".to_string()));
    assert!(ctx.stack_signals.contains(&"Tauri".to_string()));
    assert!(ctx.stack_signals.contains(&"TypeScript (pnpm)".to_string()));
    assert!(ctx.stack_signals.contains(&"React".to_string()));
    assert!(ctx.stack_signals.contains(&"Vitest".to_string()));

    assert!(ctx
        .suggested_commands
        .contains(&"cargo nextest run --workspace".to_string()));
    assert!(ctx
        .suggested_commands
        .contains(&"cargo test --workspace".to_string()));
    assert!(ctx
        .suggested_commands
        .contains(&"cargo check --workspace".to_string()));
    assert!(ctx.suggested_commands.contains(&"pnpm test".to_string()));
    assert!(ctx
        .suggested_commands
        .contains(&"pnpm run build".to_string()));
    assert!(ctx
        .suggested_commands
        .contains(&"pnpm run lint".to_string()));
}

#[test]
fn inspect_repo_stack_detects_python_go_and_makefile() {
    let dir = TempDir::new("helix-wf-stack-py-go");
    fs::write(
        dir.path.join("pyproject.toml"),
        "[project]\nname = \"svc\"\n[tool.ruff]\nline-length = 100\n",
    )
    .unwrap();
    fs::write(dir.path.join("uv.lock"), "version = 1\n").unwrap();
    fs::write(dir.path.join("go.mod"), "module example.com/svc\n\ngo 1.23\n").unwrap();
    fs::write(
        dir.path.join("Makefile"),
        ".PHONY: test build\n\ntest:\n\tgo test ./...\n\nbuild:\n\tgo build ./...\n",
    )
    .unwrap();

    let ctx = inspect_repo_stack(&dir.path);
    assert!(ctx.stack_signals.contains(&"Python (uv)".to_string()));
    assert!(ctx.stack_signals.contains(&"Go".to_string()));
    assert!(ctx.stack_signals.contains(&"Makefile".to_string()));

    assert!(ctx.suggested_commands.contains(&"uv run pytest".to_string()));
    assert!(ctx
        .suggested_commands
        .contains(&"uv run ruff check .".to_string()));
    assert!(ctx.suggested_commands.contains(&"go test ./...".to_string()));
    assert!(ctx.suggested_commands.contains(&"go vet ./...".to_string()));
    assert!(ctx.suggested_commands.contains(&"make test".to_string()));
    assert!(ctx.suggested_commands.contains(&"make build".to_string()));
}

#[test]
fn inspect_repo_stack_handles_missing_dir_and_oversized_files_safely() {
    let missing = std::env::temp_dir().join("helix-definitely-missing-repo-dir-987654321");
    let empty_ctx = inspect_repo_stack(&missing);
    assert!(empty_ctx.stack_signals.is_empty());
    assert!(empty_ctx.suggested_commands.is_empty());

    let dir = TempDir::new("helix-wf-stack-bounded");
    let huge_makefile = format!("test:\n\techo ok\n{}", "# padding line\n".repeat(12_000));
    fs::write(dir.path.join("Makefile"), huge_makefile).unwrap();
    let ctx = inspect_repo_stack(&dir.path);
    assert!(ctx.stack_signals.contains(&"Makefile".to_string()));
    assert!(ctx.suggested_commands.contains(&"make test".to_string()));
}

#[test]
fn extract_workflow_from_model_reply_handles_fenced_json_raw_and_markdown() {
    // 1. Fenced YAML with summary line
    let fenced_reply = format!(
        "Summary: Builds a 3-stage CI check and approval pipeline.\n\n```yaml\n{}\n```",
        VALID_GENERATED_YAML
    );
    let extracted = extract_workflow_from_model_reply(&fenced_reply, WorkflowFormat::Yaml);
    assert_eq!(
        extracted.summary.as_deref(),
        Some("Builds a 3-stage CI check and approval pipeline.")
    );
    assert!(extracted.raw_content.starts_with("apiVersion: helix.workflow/v1"));

    // 2. JSON wrapper inside ```json fence
    let json_reply = serde_json::json!({
        "summary": "JSON-wrapped workflow output.",
        "rawContent": VALID_GENERATED_YAML
    })
    .to_string();
    let extracted_json = extract_workflow_from_model_reply(
        &format!("```json\n{}\n```", json_reply),
        WorkflowFormat::Yaml,
    );
    assert_eq!(
        extracted_json.summary.as_deref(),
        Some("JSON-wrapped workflow output.")
    );
    assert!(extracted_json
        .raw_content
        .starts_with("apiVersion: helix.workflow/v1"));

    // 3. Raw YAML with conversational preamble
    let raw_reply = format!(
        "Summary: Direct YAML output.\n\n{}",
        VALID_GENERATED_YAML
    );
    let extracted_raw = extract_workflow_from_model_reply(&raw_reply, WorkflowFormat::Yaml);
    assert_eq!(extracted_raw.summary.as_deref(), Some("Direct YAML output."));
    assert!(extracted_raw
        .raw_content
        .starts_with("apiVersion: helix.workflow/v1"));

    // 4. Markdown workflow containing an inner ```yaml step block
    let md_workflow = "---\napiVersion: helix.workflow/v1\nid: md-check\nname: MD Check\nversion: 1\n---\n\n## Step: run_check\n```yaml\nkind: check\ncommand: cargo test\nexpect: exit_0\n```\n";
    let md_reply = format!("Summary: Markdown shorthand workflow.\n\n{}", md_workflow);
    let extracted_md = extract_workflow_from_model_reply(&md_reply, WorkflowFormat::Markdown);
    assert_eq!(
        extracted_md.summary.as_deref(),
        Some("Markdown shorthand workflow.")
    );
    assert!(extracted_md.raw_content.starts_with("---\napiVersion: helix.workflow/v1"));
    assert!(extracted_md.raw_content.contains("expect: exit_0"));
}

#[test]
fn prompts_embed_schema_rules_refine_context_and_zero_forbidden_jargon() {
    let stack = RepoStackContext {
        project_name: Some("Helix".to_string()),
        project_description: Some("Agent workbench".to_string()),
        stack_signals: vec!["Rust workspace (Cargo)".to_string(), "TypeScript (pnpm)".to_string()],
        suggested_commands: vec![
            "cargo nextest run --workspace".to_string(),
            "pnpm test".to_string(),
        ],
    };

    let create_input = GenerateWorkflowWithAiInput {
        prompt: "Build a CI verification and human approval pipeline".to_string(),
        ..Default::default()
    };
    let create_prompt =
        build_workflow_generation_prompt(&create_input, WorkflowFormat::Yaml, &stack);
    for needle in [
        "helix.workflow/v1",
        "kind: agent",
        "kind: check",
        "kind: human_gate",
        "kind: loop",
        "maxIterations",
        "1..=10",
        "${{ inputs.<name> }}",
        "${{ steps.<step_id>.outputs.<field> }}",
        "${{ run.<field> }}",
        "@code-review",
        "cargo nextest run --workspace",
        "pnpm test",
        "Create New Workflow From Scratch",
    ] {
        assert!(
            create_prompt.contains(needle),
            "Generation prompt missing expected rule/context '{}'",
            needle
        );
    }
    assert!(
        !create_prompt.to_ascii_lowercase().contains("0-token"),
        "Generation prompt must not contain forbidden internal jargon"
    );

    let refine_input = GenerateWorkflowWithAiInput {
        prompt: "Add a frontend build check stage".to_string(),
        current_yaml: Some(VALID_GENERATED_YAML.to_string()),
        ..Default::default()
    };
    let refine_prompt =
        build_workflow_generation_prompt(&refine_input, WorkflowFormat::Yaml, &stack);
    assert!(refine_prompt.contains("Refine Existing Workflow"));
    assert!(refine_prompt.contains("id: ci-gate-pipeline"));
    assert!(!refine_prompt.to_ascii_lowercase().contains("0-token"));
}

#[tokio::test]
async fn generate_workflow_with_runner_succeeds_first_pass_and_serializes_contract() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Create CI checks with human approval gate".to_string(),
        ..Default::default()
    };
    let stack = RepoStackContext {
        stack_signals: vec!["Rust workspace (Cargo)".to_string(), "TypeScript (pnpm)".to_string()],
        suggested_commands: vec!["cargo nextest run --workspace".to_string()],
        ..Default::default()
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();

    let result = generate_workflow_with_runner(&input, stack, move |_prompt| {
        calls_ref.fetch_add(1, Ordering::SeqCst);
        async move {
            Ok(format!(
                "Summary: Created a 3-stage CI & approval workflow.\n\n```yaml\n{}\n```",
                VALID_GENERATED_YAML
            ))
        }
    })
    .await
    .expect("generation should succeed");

    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(result.valid);
    assert_eq!(result.repair_attempts, 0);
    assert!(result.diagnostics.is_empty());
    assert_eq!(result.format, WorkflowFormat::Yaml);
    assert_eq!(
        result.definition.as_ref().map(|d| d.id.as_str()),
        Some("ci-gate-pipeline")
    );
    assert_eq!(result.summary, "Created a 3-stage CI & approval workflow.");
    assert_eq!(
        result.stack_signals,
        vec!["Rust workspace (Cargo)", "TypeScript (pnpm)"]
    );

    // Verify locked camelCase JSON wire contract
    let json_val: Value = serde_json::to_value(&result).expect("serialize result");
    let obj = json_val.as_object().expect("JSON object");
    for key in [
        "rawContent",
        "format",
        "definition",
        "diagnostics",
        "valid",
        "summary",
        "repairAttempts",
        "stackSignals",
    ] {
        assert!(obj.contains_key(key), "Missing locked wire field '{}'", key);
    }
    assert_eq!(obj["valid"], true);
    assert_eq!(obj["repairAttempts"], 0);
    assert_eq!(obj["format"], "yaml");
}

#[tokio::test]
async fn generate_workflow_with_runner_auto_repairs_invalid_yaml_once() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Create a review and verification workflow".to_string(),
        ..Default::default()
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let seen_repair_prompt = Arc::new(std::sync::Mutex::new(String::new()));
    let seen_repair_prompt_ref = seen_repair_prompt.clone();

    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), move |prompt| {
        let attempt = calls_ref.fetch_add(1, Ordering::SeqCst);
        let repair_capture = seen_repair_prompt_ref.clone();
        async move {
            if attempt == 0 {
                Ok(format!(
                    "Summary: Initial draft.\n\n```yaml\n{}\n```",
                    INVALID_GENERATED_YAML
                ))
            } else {
                *repair_capture.lock().unwrap() = prompt;
                Ok(format!(
                    "Summary: Repaired workflow with valid stages.\n\n```yaml\n{}\n```",
                    VALID_GENERATED_YAML
                ))
            }
        }
    })
    .await
    .expect("auto-repair should succeed");

    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(result.repair_attempts, 1);
    assert!(result.valid);
    assert!(result.diagnostics.is_empty());
    assert_eq!(
        result.definition.as_ref().map(|d| d.id.as_str()),
        Some("ci-gate-pipeline")
    );
    assert_eq!(result.summary, "Repaired workflow with valid stages.");

    let repair_prompt = seen_repair_prompt.lock().unwrap().clone();
    assert!(
        repair_prompt.contains("INVALID_LOOP_MAX_ITERATIONS"),
        "Repair prompt should feed back exact validator code INVALID_LOOP_MAX_ITERATIONS"
    );
    assert!(
        repair_prompt.contains("UNKNOWN_INPUT_REFERENCE"),
        "Repair prompt should feed back exact validator code UNKNOWN_INPUT_REFERENCE"
    );
}

#[tokio::test]
async fn generate_workflow_with_runner_caps_repair_at_one_attempt_when_still_invalid() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a review loop workflow".to_string(),
        ..Default::default()
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();

    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), move |_prompt| {
        calls_ref.fetch_add(1, Ordering::SeqCst);
        async move { Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML)) }
    })
    .await
    .expect("should return structured diagnostics even when repair remains invalid");

    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(result.repair_attempts, 1);
    assert!(!result.valid);
    assert!(result
        .diagnostics
        .iter()
        .any(|d| d.severity == WorkflowDiagnosticSeverity::Error
            && d.code == "INVALID_LOOP_MAX_ITERATIONS"));
}

#[tokio::test]
async fn generate_workflow_with_runner_validates_inputs_and_handles_repair_failure() {
    // Empty prompt fails fast without calling runner
    let empty_input = GenerateWorkflowWithAiInput {
        prompt: "   \n\t ".to_string(),
        ..Default::default()
    };
    let err = generate_workflow_with_runner(&empty_input, RepoStackContext::default(), |_| async {
        panic!("runner must not be called for empty prompt");
    })
    .await
    .expect_err("empty prompt should error");
    assert!(err.contains("Describe the workflow"));

    // Oversized prompt fails fast
    let huge_input = GenerateWorkflowWithAiInput {
        prompt: "a".repeat(MAX_WORKFLOW_AI_PROMPT_LEN + 1),
        ..Default::default()
    };
    let err = generate_workflow_with_runner(&huge_input, RepoStackContext::default(), |_| async {
        panic!("runner must not be called for oversized prompt");
    })
    .await
    .expect_err("oversized prompt should error");
    assert!(err.contains("characters or fewer"));

    // If repair pass runner fails, preserve initial draft + diagnostics gracefully
    let valid_input = GenerateWorkflowWithAiInput {
        prompt: "Create workflow".to_string(),
        ..Default::default()
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let res = generate_workflow_with_runner(&valid_input, RepoStackContext::default(), move |_| {
        let attempt = calls_ref.fetch_add(1, Ordering::SeqCst);
        async move {
            if attempt == 0 {
                Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML))
            } else {
                Err("transient timeout".to_string())
            }
        }
    })
    .await
    .expect("repair runner error should preserve initial draft");

    assert_eq!(res.repair_attempts, 1);
    assert!(!res.valid);
    assert!(!res.diagnostics.is_empty());
    assert!(res.raw_content.contains("broken-loop-pipeline"));
}
