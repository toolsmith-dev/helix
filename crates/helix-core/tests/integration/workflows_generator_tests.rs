use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use helix_core::events::EventSink;
use helix_core::workflows::{
    build_workflow_generation_prompt, build_workflow_repair_prompt, extract_model_reply,
    generate_workflow_with_runner, inspect_repo_stack, ExtractedModelReply,
    ExtractedWorkflowReply, GenerateWorkflowWithAiInput, RepoStackContext,
    WorkflowAiConversationRole, WorkflowAiConversationTurn, WorkflowAiOutcome,
    WorkflowAiProgressEvent, WorkflowDiagnosticSeverity, WorkflowFormat,
    MAX_WORKFLOW_AI_PROMPT_LEN, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS, WORKFLOW_AI_PROGRESS_EVENT,
};

fn expect_workflow_reply(reply: &str, format: WorkflowFormat) -> ExtractedWorkflowReply {
    match extract_model_reply(reply, format) {
        ExtractedModelReply::Workflow(workflow) => workflow,
        ExtractedModelReply::Unsupported(unsupported) => {
            panic!("expected workflow reply, got unsupported: {}", unsupported.message)
        }
        ExtractedModelReply::Questions(questions) => {
            panic!("expected workflow reply, got questions: {:?}", questions)
        }
    }
}

fn expect_unsupported_reply(
    reply: &str,
    format: WorkflowFormat,
) -> helix_core::workflows::UnsupportedWorkflowRequest {
    match extract_model_reply(reply, format) {
        ExtractedModelReply::Unsupported(unsupported) => unsupported,
        ExtractedModelReply::Workflow(workflow) => panic!(
            "expected unsupported reply, got workflow: {}",
            workflow.raw_content
        ),
        ExtractedModelReply::Questions(questions) => {
            panic!("expected unsupported reply, got questions: {:?}", questions)
        }
    }
}

#[derive(Default)]
struct RecordingEventSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

impl RecordingEventSink {
    fn progress_events(&self) -> Vec<WorkflowAiProgressEvent> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(event, _)| event == WORKFLOW_AI_PROGRESS_EVENT)
            .map(|(_, payload)| {
                serde_json::from_value::<WorkflowAiProgressEvent>(payload.clone())
                    .expect("valid progress event payload")
            })
            .collect()
    }
}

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
fn extract_model_reply_handles_fenced_json_raw_and_markdown() {
    // 1. Fenced YAML with summary line
    let fenced_reply = format!(
        "Summary: Builds a 3-stage CI check and approval pipeline.\n\n```yaml\n{}\n```",
        VALID_GENERATED_YAML
    );
    let extracted = expect_workflow_reply(&fenced_reply, WorkflowFormat::Yaml);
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
    let extracted_json = expect_workflow_reply(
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
    let extracted_raw = expect_workflow_reply(&raw_reply, WorkflowFormat::Yaml);
    assert_eq!(extracted_raw.summary.as_deref(), Some("Direct YAML output."));
    assert!(extracted_raw
        .raw_content
        .starts_with("apiVersion: helix.workflow/v1"));

    // 4. Markdown workflow containing an inner ```yaml step block
    let md_workflow = "---\napiVersion: helix.workflow/v1\nid: md-check\nname: MD Check\nversion: 1\n---\n\n## Step: run_check\n```yaml\nkind: check\ncommand: cargo test\nexpect: exit_0\n```\n";
    let md_reply = format!("Summary: Markdown shorthand workflow.\n\n{}", md_workflow);
    let extracted_md = expect_workflow_reply(&md_reply, WorkflowFormat::Markdown);
    assert_eq!(
        extracted_md.summary.as_deref(),
        Some("Markdown shorthand workflow.")
    );
    assert!(extracted_md.raw_content.starts_with("---\napiVersion: helix.workflow/v1"));
    assert!(extracted_md.raw_content.contains("expect: exit_0"));
}

#[test]
fn extract_model_reply_handles_fenced_variants_edge_cases_and_unsupported_outcomes() {
    // Tilde fences, uppercase info strings, and info-string attributes
    let tilde_reply = format!(
        "Summary: Tilde fenced workflow.\n\n~~~yaml\n{}\n~~~",
        VALID_GENERATED_YAML
    );
    let tilde = expect_workflow_reply(&tilde_reply, WorkflowFormat::Yaml);
    assert_eq!(tilde.summary.as_deref(), Some("Tilde fenced workflow."));
    assert!(tilde.raw_content.starts_with("apiVersion: helix.workflow/v1"));

    let attrs_reply = format!(
        "```YAML title=\"ci\"\n{}\n```",
        VALID_GENERATED_YAML
    );
    let attrs = expect_workflow_reply(&attrs_reply, WorkflowFormat::Yaml);
    assert!(attrs.raw_content.starts_with("apiVersion: helix.workflow/v1"));

    // Multiple fenced blocks: pick the complete workflow-bearing block over a snippet
    let multi_reply = format!(
        "```yaml\nname: snippet only\n```\n\n```yaml\n{}\n```",
        VALID_GENERATED_YAML
    );
    let multi = expect_workflow_reply(&multi_reply, WorkflowFormat::Yaml);
    assert!(multi.raw_content.contains("id: ci-gate-pipeline"));
    assert!(!multi.raw_content.contains("snippet only"));

    // JSON wrapper whose rawContent is itself wrapped in a code fence
    let nested_json = serde_json::json!({
        "summary": "Nested fence wrapper.",
        "rawContent": format!("```yaml\n{}\n```", VALID_GENERATED_YAML)
    })
    .to_string();
    let nested = expect_workflow_reply(&nested_json, WorkflowFormat::Yaml);
    assert_eq!(nested.summary.as_deref(), Some("Nested fence wrapper."));
    assert!(nested.raw_content.starts_with("apiVersion: helix.workflow/v1"));

    // Malformed JSON fence followed by a valid YAML fence falls through to YAML
    let malformed_json_then_yaml = format!(
        "```json\n{{not valid json\n```\n\n```yaml\n{}\n```",
        VALID_GENERATED_YAML
    );
    let fallback = expect_workflow_reply(&malformed_json_then_yaml, WorkflowFormat::Yaml);
    assert!(fallback.raw_content.starts_with("apiVersion: helix.workflow/v1"));

    // Fenced JSON unsupported envelope
    let unsupported_json = r#"Here is what I can do instead:
```json
{"status":"unsupported","message":"Real-time chat is not supported by Helix workflows.","suggestions":["Build a workflow that reviews chat transcripts","Create a scheduled report workflow"]}
```"#;
    let unsupported = expect_unsupported_reply(unsupported_json, WorkflowFormat::Yaml);
    assert_eq!(
        unsupported.message,
        "Real-time chat is not supported by Helix workflows."
    );
    assert_eq!(
        unsupported.suggestions,
        vec![
            "Build a workflow that reviews chat transcripts",
            "Create a scheduled report workflow"
        ]
    );

    // Direct JSON unsupported envelope using `feasible: false` + `alternatives`
    let direct_json = serde_json::json!({
        "feasible": false,
        "message": "Deploying services is outside the workflow schema.",
        "alternatives": ["Build a workflow that runs tests before deploy"]
    })
    .to_string();
    let direct = expect_unsupported_reply(&direct_json, WorkflowFormat::Yaml);
    assert_eq!(
        direct.message,
        "Deploying services is outside the workflow schema."
    );
    assert_eq!(direct.suggestions.len(), 1);

    // JSON envelope embedded in prose without a code fence
    let embedded = r#"I can't do that directly.
{"status":"unsupported","message":"Unbounded loops are not supported.","suggestions":["Use a bounded review-fix loop"]}
Let me know if you want that."#;
    let embedded_unsupported = expect_unsupported_reply(embedded, WorkflowFormat::Yaml);
    assert_eq!(
        embedded_unsupported.message,
        "Unbounded loops are not supported."
    );
    assert_eq!(
        embedded_unsupported.suggestions,
        vec!["Use a bounded review-fix loop"]
    );

    // Plain-text UNSUPPORTED marker with bullet suggestions
    let plain_marker = "UNSUPPORTED: Helix workflows cannot send emails.\n\n- Build a CI check then approval gate\n- Ask for a release checklist workflow";
    let plain = expect_unsupported_reply(plain_marker, WorkflowFormat::Yaml);
    assert!(plain.message.contains("cannot send emails"));
    assert_eq!(
        plain.suggestions,
        vec![
            "Build a CI check then approval gate",
            "Ask for a release checklist workflow"
        ]
    );

    // Plain-prose refusal without any protocol marker still resolves to unsupported
    let prose_refusal = "I'm sorry, but I can't build that as a Helix workflow: real-time chat and website hosting aren't supported. Try describing a CI pipeline instead.";
    let prose = expect_unsupported_reply(prose_refusal, WorkflowFormat::Yaml);
    assert!(prose.message.contains("can't build that as a Helix workflow"));
    assert!(!prose.suggestions.is_empty());

    // Truncated YAML mentioning a refusal phrase in a prompt stays a workflow draft
    let broken_yaml_with_phrase =
        "id: broken\nname: Broken\nprompt: \"Real-time chat is not supported\"\nstages: [";
    let broken = expect_workflow_reply(broken_yaml_with_phrase, WorkflowFormat::Yaml);
    assert!(broken.raw_content.contains("id: broken"));

    // `Unsupported:` inside a fenced YAML prompt block must NOT be treated as a refusal
    let yaml_with_prompt_text = format!(
        "{}\n# note:\n# Unsupported: placeholder comment\n",
        VALID_GENERATED_YAML
    );
    let block_reply = format!(
        "```yaml\n{}\n```\n",
        yaml_with_prompt_text
    );
    let parsed = expect_workflow_reply(&block_reply, WorkflowFormat::Yaml);
    assert!(parsed.raw_content.contains("ci-gate-pipeline"));

    // Same guard for unfenced YAML with a conversational preamble
    let unfenced_reply = format!(
        "Here is the workflow you asked for:\n\n{}",
        yaml_with_prompt_text
    );
    let parsed_unfenced = expect_workflow_reply(&unfenced_reply, WorkflowFormat::Yaml);
    assert!(parsed_unfenced.raw_content.contains("ci-gate-pipeline"));
}

#[test]
fn prompt_protocol_and_repair_prompt_include_attempt_history_and_unsupported_escape() {
    let stack = RepoStackContext::default();
    let input = GenerateWorkflowWithAiInput {
        prompt: "Add a security scan".to_string(),
        current_yaml: Some(VALID_GENERATED_YAML.to_string()),
        history: vec![
            helix_core::workflows::WorkflowAiConversationTurn {
                role: helix_core::workflows::WorkflowAiConversationRole::User,
                content: "Build a CI workflow".to_string(),
            },
            helix_core::workflows::WorkflowAiConversationTurn {
                role: helix_core::workflows::WorkflowAiConversationRole::Assistant,
                content: "Generated a CI workflow.".to_string(),
            },
        ],
        ..Default::default()
    };
    let generation_prompt = build_workflow_generation_prompt(&input, WorkflowFormat::Yaml, &stack);
    assert!(generation_prompt.contains("\"status\":\"unsupported\""));
    assert!(generation_prompt.contains("## Conversation History"));
    assert!(generation_prompt.contains("User: Build a CI workflow"));
    assert!(generation_prompt.contains("Assistant: Generated a CI workflow."));

    let diagnostics = vec![helix_core::workflows::WorkflowValidationDiagnostic {
        path: "stages[0].steps[0].maxIterations".to_string(),
        line: Some(12),
        severity: WorkflowDiagnosticSeverity::Error,
        code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
        message: "maxIterations must be between 1 and 10".to_string(),
    }];
    let repair_prompt = build_workflow_repair_prompt(
        &input,
        WorkflowFormat::Yaml,
        &stack,
        "invalid yaml here",
        &diagnostics,
        2,
        MAX_WORKFLOW_AI_REPAIR_ATTEMPTS,
    );
    assert!(repair_prompt.contains("Repair attempt 2 of 3"));
    assert!(repair_prompt.contains("INVALID_LOOP_MAX_ITERATIONS"));
    assert!(repair_prompt.contains("stages[0].steps[0].maxIterations (line 12)"));
    assert!(repair_prompt.contains("maxIterations must be between 1 and 10"));
    assert!(repair_prompt.contains("## Conversation History"));
    assert!(repair_prompt.contains("response Protocol") || repair_prompt.contains("Response Protocol"));
    assert!(repair_prompt.contains("`unsupported` JSON object"));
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
        ..Default::default()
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

    let result = generate_workflow_with_runner(&input, stack, None, move |_prompt| {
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
        "outcome",
        "suggestions",
    ] {
        assert!(obj.contains_key(key), "Missing locked wire field '{}'", key);
    }
    assert_eq!(obj["valid"], true);
    assert_eq!(obj["repairAttempts"], 0);
    assert_eq!(obj["format"], "yaml");
    assert_eq!(obj["outcome"], "generated");
    assert_eq!(obj["suggestions"], serde_json::json!([]));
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

    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), None, move |prompt| {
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
async fn generate_workflow_with_runner_repairs_across_multiple_attempts_and_emits_progress() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a review loop workflow".to_string(),
        request_id: Some("req-multi-attempt".to_string()),
        ..Default::default()
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let prompts = Arc::new(Mutex::new(Vec::<String>::new()));
    let prompts_ref = prompts.clone();
    let sink = Arc::new(RecordingEventSink::default());
    let sink_arc: Arc<dyn EventSink> = sink.clone();

    let result = generate_workflow_with_runner(
        &input,
        RepoStackContext::default(),
        Some(sink_arc),
        move |prompt| {
            let attempt = calls_ref.fetch_add(1, Ordering::SeqCst);
            let prompts_capture = prompts_ref.clone();
            async move {
                prompts_capture.lock().unwrap().push(prompt);
                match attempt {
                    0 => Ok("```yaml\napiVersion: helix.workflow/v1\nid: syntactically-broken\nstages: [\n```".to_string()),
                    1 => Ok(format!(
                        "Summary: First repair still invalid.\n\n```yaml\n{}\n```",
                        INVALID_GENERATED_YAML
                    )),
                    2 => Ok("```yaml\napiVersion: helix.workflow/v1\nid: still-broken\nstages: [\n```".to_string()),
                    _ => Ok(format!(
                        "Summary: Third repair produced a valid workflow.\n\n```yaml\n{}\n```",
                        VALID_GENERATED_YAML
                    )),
                }
            }
        },
    )
    .await
    .expect("third repair attempt should succeed");

    assert_eq!(calls.load(Ordering::SeqCst), 4);
    assert_eq!(result.repair_attempts, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS);
    assert_eq!(result.outcome, WorkflowAiOutcome::Generated);
    assert!(result.valid);
    assert!(result.diagnostics.is_empty());
    assert!(result.assistant_message.is_none());
    assert_eq!(result.summary, "Third repair produced a valid workflow.");

    let prompts = prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 4);
    assert!(prompts[0].contains("## User Request\nBuild a review loop workflow"));
    assert!(prompts[1].contains("Repair attempt 1 of 3"));
    assert!(prompts[1].contains("YAML_SYNTAX_ERROR"));
    assert!(
        prompts[1].contains("line"),
        "Repair prompt must feed back exact parser location/message: {}",
        prompts[1]
    );
    assert!(prompts[2].contains("Repair attempt 2 of 3"));
    assert!(prompts[2].contains("INVALID_LOOP_MAX_ITERATIONS"));
    assert!(prompts[2].contains("UNKNOWN_INPUT_REFERENCE"));
    assert!(prompts[3].contains("Repair attempt 3 of 3"));
    assert!(prompts[3].contains("YAML_SYNTAX_ERROR"));

    let events = sink.progress_events();
    assert_eq!(events.len(), 4);
    assert_eq!(events[0].phase, helix_core::workflows::WorkflowAiProgressPhase::Generating);
    assert_eq!(events[0].attempt, 0);
    assert_eq!(events[0].max_repair_attempts, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS);
    assert_eq!(events[0].request_id.as_deref(), Some("req-multi-attempt"));
    for (idx, event) in events.iter().skip(1).enumerate() {
        assert_eq!(event.phase, helix_core::workflows::WorkflowAiProgressPhase::Repairing);
        assert_eq!(event.attempt, idx as u32 + 1);
        assert_eq!(event.max_repair_attempts, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS);
        assert_eq!(event.request_id.as_deref(), Some("req-multi-attempt"));
    }
}

#[tokio::test]
async fn generate_workflow_with_runner_exhausts_repairs_and_returns_invalid_outcome() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a review loop workflow".to_string(),
        ..Default::default()
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let sink = Arc::new(RecordingEventSink::default());
    let sink_arc: Arc<dyn EventSink> = sink.clone();

    let result = generate_workflow_with_runner(
        &input,
        RepoStackContext::default(),
        Some(sink_arc),
        move |_prompt| {
            calls_ref.fetch_add(1, Ordering::SeqCst);
            async move { Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML)) }
        },
    )
    .await
    .expect("exhausted repairs should return a structured invalid draft, not an error");

    assert_eq!(calls.load(Ordering::SeqCst), 1 + MAX_WORKFLOW_AI_REPAIR_ATTEMPTS as usize);
    assert_eq!(result.repair_attempts, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS);
    assert_eq!(result.outcome, WorkflowAiOutcome::Invalid);
    assert!(!result.valid);
    assert!(!result.summary.trim().is_empty());
    let assistant_message = result
        .assistant_message
        .as_deref()
        .expect("invalid outcome carries a friendly assistant message");
    assert!(assistant_message.contains("after 3 repair attempts"));
    assert!(assistant_message.contains("Retry generation"));
    assert!(assistant_message.contains("fresh repair budget"));
    // Raw parser/validator diagnostics stay in the structured payload for the editor, not the chat message.
    assert!(!assistant_message.contains("INVALID_LOOP_MAX_ITERATIONS"));
    assert!(!assistant_message.contains("maxIterations"));
    assert!(result
        .diagnostics
        .iter()
        .any(|d| d.severity == WorkflowDiagnosticSeverity::Error
            && d.code == "INVALID_LOOP_MAX_ITERATIONS"));
    assert_eq!(sink.progress_events().len(), 4);
}

#[tokio::test]
async fn generate_workflow_with_runner_supports_repeated_calls_with_fresh_repair_budgets() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a review loop workflow".to_string(),
        history: vec![
            WorkflowAiConversationTurn {
                role: WorkflowAiConversationRole::User,
                content: "Earlier request".to_string(),
            },
            WorkflowAiConversationTurn {
                role: WorkflowAiConversationRole::Assistant,
                content: "Earlier summary".to_string(),
            },
        ],
        ..Default::default()
    };

    let calls = Arc::new(AtomicUsize::new(0));
    let prompts = Arc::new(Mutex::new(Vec::<String>::new()));

    for _ in 0..2 {
        let calls_ref = calls.clone();
        let prompts_ref = prompts.clone();
        let result = generate_workflow_with_runner(
            &input,
            RepoStackContext::default(),
            None,
            move |prompt| {
                calls_ref.fetch_add(1, Ordering::SeqCst);
                let prompts_capture = prompts_ref.clone();
                async move {
                    prompts_capture.lock().unwrap().push(prompt);
                    Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML))
                }
            },
        )
        .await
        .expect("repeated call should return a structured invalid outcome");
        assert_eq!(result.outcome, WorkflowAiOutcome::Invalid);
        assert_eq!(result.repair_attempts, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS);
    }

    // Each independent call gets a fresh 1 + 3 repair budget.
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2 * (1 + MAX_WORKFLOW_AI_REPAIR_ATTEMPTS as usize)
    );
    let prompts = prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 8);
    assert!(prompts[0].contains("## Conversation History"));
    assert!(prompts[0].contains("User: Earlier request"));
    assert!(prompts[0].contains("Assistant: Earlier summary"));
    assert_eq!(prompts[0], prompts[4]);
    assert!(prompts[1].contains("Repair attempt 1 of 3"));
    assert!(!prompts[4].contains("Repair attempt 1 of 3"));
    assert!(prompts[5].contains("Repair attempt 1 of 3"));
}

#[tokio::test]
async fn generate_workflow_with_runner_returns_unsupported_outcome_without_error() {
    // Direct refusal on the initial response: no repairs, no transport error
    let input = GenerateWorkflowWithAiInput {
        prompt: "Send a Slack DM to every user at 9am and host a web dashboard".to_string(),
        request_id: Some("req-unsupported".to_string()),
        ..Default::default()
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let sink = Arc::new(RecordingEventSink::default());
    let sink_arc: Arc<dyn EventSink> = sink.clone();

    let result = generate_workflow_with_runner(
        &input,
        RepoStackContext {
            stack_signals: vec!["Rust (Cargo)".to_string()],
            ..Default::default()
        },
        Some(sink_arc),
        move |_prompt| {
            calls_ref.fetch_add(1, Ordering::SeqCst);
            async move {
                Ok(r#"I can't build that as a workflow.
```json
{"status":"unsupported","message":"Helix workflows run staged agent and check steps; they cannot host a web dashboard or send direct messages.","suggestions":["Build a CI verification workflow with an approval gate","Create a release readiness checklist workflow"]}
```"#
                    .to_string())
            }
        },
    )
    .await
    .expect("unsupported requests are a structured outcome, not an error");

    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(result.repair_attempts, 0);
    assert_eq!(result.outcome, WorkflowAiOutcome::Unsupported);
    assert!(!result.valid);
    assert!(result.raw_content.is_empty());
    assert!(result.definition.is_none());
    assert!(result.diagnostics.is_empty());
    assert_eq!(
        result.assistant_message.as_deref(),
        Some("Helix workflows run staged agent and check steps; they cannot host a web dashboard or send direct messages.")
    );
    assert_eq!(result.summary, result.assistant_message.clone().unwrap());
    assert_eq!(result.suggestions.len(), 2);
    assert_eq!(result.stack_signals, vec!["Rust (Cargo)"]);
    assert_eq!(sink.progress_events().len(), 1);

    // After an invalid initial draft, a repair refusal also resolves to unsupported
    let input2 = GenerateWorkflowWithAiInput {
        prompt: "Do something impossible".to_string(),
        ..Default::default()
    };
    let calls2 = Arc::new(AtomicUsize::new(0));
    let calls2_ref = calls2.clone();
    let result2 = generate_workflow_with_runner(
        &input2,
        RepoStackContext::default(),
        None,
        move |_prompt| {
            let attempt = calls2_ref.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt == 0 {
                    Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML))
                } else {
                    Ok("UNSUPPORTED: Helix workflows cannot perform that action.\n- Build a CI check workflow".to_string())
                }
            }
        },
    )
    .await
    .expect("repair refusal should resolve to unsupported outcome");

    assert_eq!(calls2.load(Ordering::SeqCst), 2);
    assert_eq!(result2.repair_attempts, 1);
    assert_eq!(result2.outcome, WorkflowAiOutcome::Unsupported);
    assert_eq!(
        result2.assistant_message.as_deref(),
        Some("Helix workflows cannot perform that action.")
    );
    assert_eq!(result2.suggestions, vec!["Build a CI check workflow"]);
}

#[tokio::test]
async fn generate_workflow_with_runner_retries_transient_repair_errors_and_errors_when_all_fail() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Create workflow".to_string(),
        ..Default::default()
    };

    // Repair attempt 1 fails at transport, attempt 2 succeeds -> generated outcome
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let res = generate_workflow_with_runner(
        &input,
        RepoStackContext::default(),
        None,
        move |_prompt| {
            let attempt = calls_ref.fetch_add(1, Ordering::SeqCst);
            async move {
                match attempt {
                    0 => Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML)),
                    1 => Err("transient timeout".to_string()),
                    _ => Ok(format!(
                        "Summary: Recovered after transient error.\n\n```yaml\n{}\n```",
                        VALID_GENERATED_YAML
                    )),
                }
            }
        },
    )
    .await
    .expect("transient repair error should be retried");

    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(res.repair_attempts, 2);
    assert_eq!(res.outcome, WorkflowAiOutcome::Generated);
    assert!(res.valid);
    assert_eq!(res.summary, "Recovered after transient error.");

    // All repair attempts fail at transport -> friendly error (no invalid draft returned)
    let calls2 = Arc::new(AtomicUsize::new(0));
    let calls2_ref = calls2.clone();
    let err = generate_workflow_with_runner(
        &input,
        RepoStackContext::default(),
        None,
        move |_prompt| {
            let attempt = calls2_ref.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt == 0 {
                    Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML))
                } else {
                    Err(format!("agent offline (attempt {})", attempt))
                }
            }
        },
    )
    .await
    .expect_err("all repair transport failures should surface an error");

    assert_eq!(calls2.load(Ordering::SeqCst), 1 + MAX_WORKFLOW_AI_REPAIR_ATTEMPTS as usize);
    assert!(err.contains("AI agent failed while repairing the workflow"));
    assert!(err.contains("agent offline"));
}

#[tokio::test]
async fn generate_workflow_with_runner_validates_inputs_fast() {
    // Empty prompt fails fast without calling runner
    let empty_input = GenerateWorkflowWithAiInput {
        prompt: "   \n\t ".to_string(),
        ..Default::default()
    };
    let err = generate_workflow_with_runner(&empty_input, RepoStackContext::default(), None, |_| async {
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
    let err = generate_workflow_with_runner(&huge_input, RepoStackContext::default(), None, |_| async {
        panic!("runner must not be called for oversized prompt");
    })
    .await
    .expect_err("oversized prompt should error");
    assert!(err.contains("characters or fewer"));
}
