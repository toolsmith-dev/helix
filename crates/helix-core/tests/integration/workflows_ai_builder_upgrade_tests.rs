use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use helix_core::workflows::{
    build_project_brief, build_workflow_generation_prompt, build_workflow_repair_prompt,
    extract_model_reply, extract_model_reply_without_questions, generate_workflow_with_runner,
    validate_workflow, ExtractedModelReply, GenerateWorkflowWithAiInput, RepoStackContext,
    WorkflowAiOutcome, WorkflowFormat, WorkflowValidationDiagnostic, MAX_PROJECT_BRIEF_COMMANDS,
    MAX_PROJECT_BRIEF_DESCRIPTION_CHARS, MAX_PROJECT_BRIEF_EXAMPLE_BYTES,
    MAX_PROJECT_BRIEF_EXAMPLES, MAX_PROJECT_BRIEF_FILE_PATHS, MAX_PROJECT_BRIEF_INSTRUCTIONS_CHARS,
    MAX_PROJECT_BRIEF_NAME_CHARS, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS,
};

const VALID_GENERATED_YAML: &str = r#"apiVersion: helix.workflow/v1
id: ci-gate-pipeline
name: CI Checks & Approval Gate
description: Implement changes, run deterministic verification checks, and pause for human approval
version: 1
category: shipping
mode: strict
stages:
  - id: build
    name: Implementation
    steps:
      - id: implement_changes
        kind: agent
        title: Implement Changes
        prompt: Implement the requested task.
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
          prompt: "Check everything"
        optimizer:
          prompt: "Fix issues"
"#;

const QUESTIONS_ENVELOPE: &str = r#"{"status":"questions","questions":[{"header":"Deploy target","question":"Where should the release be deployed?","options":[{"label":"Staging","description":"Deploy to staging first"},{"label":"Production","description":"Deploy straight to production"}],"multiSelect":false}]}"#;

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
// 1. Non-literal maxIterations diagnostic
// ---------------------------------------------------------------------------

#[test]
fn non_literal_loop_max_iterations_reports_invalid_literal_diagnostic_in_yaml() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: template-loop
name: Template Loop
stages:
  - id: review
    name: Review
    steps:
      - id: review_cycle
        kind: loop
        title: Review Cycle
        maxIterations: "${{ inputs.max_iters }}"
        evaluator:
          prompt: "Evaluate the change"
        optimizer:
          prompt: "Fix the findings"
"#;
    let res = validate_workflow(yaml, Some(WorkflowFormat::Yaml));
    assert!(!res.valid);
    assert!(res.definition.is_none());
    assert!(
        res.diagnostics.iter().any(|d| {
            d.code == "INVALID_LOOP_MAX_ITERATIONS"
                && d.message.contains("literal integer 1..=10")
                && d.message.contains("templates are not allowed")
                && d.path == "stages[0].steps[0].maxIterations"
        }),
        "expected clear literal maxIterations diagnostic, got: {:?}",
        res.diagnostics
    );
    assert!(
        !res.diagnostics
            .iter()
            .any(|d| d.code == "MISSING_LOOP_MAX_ITERATIONS"),
        "must not fall through to MISSING_LOOP_MAX_ITERATIONS: {:?}",
        res.diagnostics
    );
}

#[test]
fn non_literal_loop_max_iterations_reports_invalid_literal_diagnostic_in_markdown() {
    let markdown = r#"---
apiVersion: helix.workflow/v1
id: template-loop-md
name: Template Loop MD
version: 1
---

## Step: review_cycle (loop)

maxIterations: "${{ inputs.max_iters }}"

Evaluate the change.
"#;
    let res = validate_workflow(markdown, Some(WorkflowFormat::Markdown));
    assert!(!res.valid);
    assert!(
        res.diagnostics.iter().any(|d| {
            d.code == "INVALID_LOOP_MAX_ITERATIONS"
                && d.message.contains("literal integer 1..=10")
                && d.message.contains("templates are not allowed")
        }),
        "expected clear markdown maxIterations diagnostic, got: {:?}",
        res.diagnostics
    );
    assert!(
        !res.diagnostics
            .iter()
            .any(|d| d.code == "MISSING_LOOP_MAX_ITERATIONS"),
        "must not report MISSING_LOOP_MAX_ITERATIONS: {:?}",
        res.diagnostics
    );
}

#[test]
fn non_literal_on_fail_max_iterations_reports_literal_diagnostic() {
    let yaml = r#"apiVersion: helix.workflow/v1
id: check-template-retries
name: Check Template Retries
stages:
  - id: verify
    name: Verify
    steps:
      - id: run_checks
        kind: check
        title: Run Checks
        command: cargo test
        expect: exit_0
        onFail:
          maxIterations: "${{ inputs.retries }}"
          action: fail
"#;
    let res = validate_workflow(yaml, Some(WorkflowFormat::Yaml));
    assert!(!res.valid);
    assert!(
        res.diagnostics.iter().any(|d| {
            d.code == "INVALID_LOOP_MAX_ITERATIONS"
                && d.path == "stages[0].steps[0].onFail.maxIterations"
                && d.message.contains("literal integer 1..=10")
                && d.message.contains("templates are not allowed")
        }),
        "expected clear onFail maxIterations diagnostic, got: {:?}",
        res.diagnostics
    );
}

// ---------------------------------------------------------------------------
// 2. ProjectBrief bounds / sanitization / prompt injection
// ---------------------------------------------------------------------------

fn write_file(path: &std::path::Path, content: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dir");
    }
    fs::write(path, content).expect("write file");
}

#[test]
fn project_brief_is_bounded_deterministic_and_excludes_secrets_and_ignored_dirs() {
    let dir = TempDir::new("helix-wf-brief");
    let root = &dir.path;

    write_file(&root.join("package.json"), r#"{"name":"demo"}"#);
    write_file(&root.join("src/main.rs"), "fn main() {}\n");
    write_file(&root.join("src/lib.rs"), "pub fn lib() {}\n");
    write_file(&root.join(".env"), "API_KEY=super-secret\n");
    write_file(&root.join(".env.local"), "API_KEY=also-secret\n");
    write_file(&root.join(".npmrc"), "//registry/:_authToken=secret\n");
    write_file(&root.join("id_rsa"), "private key material\n");
    write_file(&root.join("server.pem"), "-----BEGIN PRIVATE KEY-----\n");
    write_file(&root.join("api.key"), "key material\n");
    write_file(&root.join("secrets.json"), "{\"token\":\"secret\"}\n");
    write_file(&root.join("credentials.json"), "{\"token\":\"secret\"}\n");
    write_file(
        &root.join("service-account-prod.json"),
        "{\"private_key\":\"secret\"}\n",
    );
    write_file(&root.join(".git/config"), "[core]\n");
    write_file(&root.join("node_modules/pkg/index.js"), "module.exports = {};\n");
    write_file(&root.join("target/debug/bin"), "binary\n");

    // Existing workflow examples: oversized file is skipped, sorted order picks 2, >2 skipped.
    write_file(
        &root.join(".helix/workflows/aaa-huge.yaml"),
        &"apiVersion: helix.workflow/v1\n".repeat(400),
    );
    write_file(
        &root.join(".helix/workflows/alpha.yaml"),
        "apiVersion: helix.workflow/v1\nid: alpha\nname: Alpha\n",
    );
    write_file(
        &root.join(".helix/workflows/beta.yml"),
        "apiVersion: helix.workflow/v1\nid: beta\nname: Beta\n",
    );
    write_file(
        &root.join(".helix/workflows/gamma.md"),
        "---\napiVersion: helix.workflow/v1\nid: gamma\n---\n",
    );

    // Force file path cap: fill after package.json / src so normal files are included first.
    for idx in 0..170 {
        write_file(
            &root.join(format!("zz-bulk/file-{:03}.txt", idx)),
            "filler\n",
        );
    }

    let long_name = "N".repeat(MAX_PROJECT_BRIEF_NAME_CHARS + 40);
    let long_description = "D".repeat(MAX_PROJECT_BRIEF_DESCRIPTION_CHARS + 40);
    let long_instructions = format!(
        "First line\u{0000}\r\nSecond line\n{}",
        "x".repeat(MAX_PROJECT_BRIEF_INSTRUCTIONS_CHARS + 200)
    );
    let commands: Vec<String> = (0..(MAX_PROJECT_BRIEF_COMMANDS + 6))
        .map(|idx| format!("cmd-{} --flag", idx))
        .chain(std::iter::once("  cmd-0   --flag  ".to_string()))
        .collect();

    let brief = build_project_brief(
        root,
        Some(&long_name),
        Some(&long_description),
        Some(&long_instructions),
        &commands,
    );

    assert_eq!(
        brief.name.as_ref().map(|s| s.chars().count()),
        Some(MAX_PROJECT_BRIEF_NAME_CHARS)
    );
    assert_eq!(
        brief.description.as_ref().map(|s| s.chars().count()),
        Some(MAX_PROJECT_BRIEF_DESCRIPTION_CHARS)
    );
    let instructions = brief.instructions.as_deref().expect("instructions");
    assert!(instructions.chars().count() <= MAX_PROJECT_BRIEF_INSTRUCTIONS_CHARS);
    assert!(!instructions.contains('\u{0000}'));
    assert!(!instructions.contains('\r'));

    assert_eq!(brief.commands.len(), MAX_PROJECT_BRIEF_COMMANDS);
    assert_eq!(brief.commands[0], "cmd-0 --flag");

    assert!(brief
        .file_paths
        .contains(&"package.json".to_string()));
    assert!(brief.file_paths.contains(&"src/main.rs".to_string()));
    assert_eq!(brief.file_paths.len(), MAX_PROJECT_BRIEF_FILE_PATHS);
    for forbidden in [
        ".env",
        ".env.local",
        ".npmrc",
        "id_rsa",
        "server.pem",
        "api.key",
        "secrets.json",
        "credentials.json",
        "service-account-prod.json",
        "node_modules",
        "target/",
        ".git/",
        ".helix",
    ] {
        assert!(
            !brief
                .file_paths
                .iter()
                .any(|path| path.contains(forbidden)),
            "project brief leaked excluded path '{}': {:?}",
            forbidden,
            brief.file_paths
        );
    }
    // Bullet paths are relative, POSIX-separated, no leading slash/traversal.
    for path in &brief.file_paths {
        assert!(!path.starts_with('/'), "absolute path leaked: {}", path);
        assert!(!path.contains('\\'), "backslash path: {}", path);
        assert!(!path.contains(".."), "traversal path: {}", path);
    }

    assert_eq!(brief.examples.len(), MAX_PROJECT_BRIEF_EXAMPLES);
    assert_eq!(brief.examples[0].path, ".helix/workflows/alpha.yaml");
    assert_eq!(brief.examples[1].path, ".helix/workflows/beta.yml");
    assert!(brief.examples[0].content.contains("id: alpha"));
    assert!(brief.examples[1].content.contains("id: beta"));
    for example in &brief.examples {
        assert!(
            example.content.len() <= MAX_PROJECT_BRIEF_EXAMPLE_BYTES,
            "example {} exceeds byte cap",
            example.path
        );
        assert!(!example.content.contains("gamma"));
    }

    // Deterministic across repeated builds.
    let again = build_project_brief(root, Some(&long_name), Some("ignored"), Some(""), &commands);
    assert_eq!(brief.file_paths, again.file_paths);
    assert_eq!(brief.examples, again.examples);
    assert_eq!(brief.commands, again.commands);
}

#[test]
fn project_brief_handles_missing_directory_and_empty_metadata() {
    let missing = std::env::temp_dir().join(format!(
        "helix-brief-missing-{}-{}",
        std::process::id(),
        TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let brief = build_project_brief(
        &missing,
        Some("  Demo   Project "),
        Some("  A   description\nwith newline  "),
        Some("  instructions  "),
        &["cargo test".to_string()],
    );
    assert_eq!(brief.name.as_deref(), Some("Demo Project"));
    assert_eq!(brief.description.as_deref(), Some("A description with newline"));
    assert_eq!(brief.instructions.as_deref(), Some("instructions"));
    assert_eq!(brief.commands, vec!["cargo test".to_string()]);
    assert!(brief.file_paths.is_empty());
    assert!(brief.examples.is_empty());

    let empty = build_project_brief(&missing, None, None, None, &[]);
    assert!(empty.is_empty());
}

#[cfg(unix)]
#[test]
fn project_brief_skips_symlinks_escaping_the_root() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new("helix-wf-brief-symlink");
    let outside = TempDir::new("helix-wf-brief-outside");
    write_file(&outside.path.join("leak.txt"), "outside secret\n");
    write_file(&dir.path.join("inside.txt"), "inside\n");
    fs::create_dir_all(dir.path.join(".helix/workflows")).unwrap();
    symlink(
        outside.path.join("leak.txt"),
        dir.path.join("escape-link.txt"),
    )
    .unwrap();
    symlink(
        outside.path.join("leak.txt"),
        dir.path.join(".helix/workflows/escape.yaml"),
    )
    .unwrap();

    let brief = build_project_brief(&dir.path, None, None, None, &[]);
    assert!(brief.file_paths.contains(&"inside.txt".to_string()));
    assert!(!brief.file_paths.contains(&"escape-link.txt".to_string()));
    assert!(brief.examples.is_empty());
}

#[test]
fn project_brief_is_injected_into_generation_and_repair_prompts_without_secrets() {
    let dir = TempDir::new("helix-wf-brief-prompt");
    write_file(&dir.path.join("package.json"), r#"{"name":"demo"}"#);
    write_file(&dir.path.join("src/main.rs"), "fn main() {}\n");
    write_file(&dir.path.join(".env"), "SECRET=do-not-inject\n");
    write_file(&dir.path.join("secrets.json"), "{\"token\":\"do-not-inject\"}\n");
    write_file(
        &dir.path.join(".helix/workflows/review.yaml"),
        "apiVersion: helix.workflow/v1\nid: review-example\nname: Review Example\nstages: []\n",
    );

    let brief = build_project_brief(
        &dir.path,
        Some("Demo Project"),
        Some("Demo description"),
        Some("Follow the repository conventions."),
        &["cargo test".to_string(), "pnpm run build".to_string()],
    );
    let stack = RepoStackContext {
        project_name: Some("Demo Project".to_string()),
        project_description: Some("Demo description".to_string()),
        stack_signals: vec!["Rust (Cargo)".to_string()],
        suggested_commands: vec!["cargo test".to_string()],
        project_brief: Some(brief),
    };
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a review workflow".to_string(),
        clarify_first: true,
        ..Default::default()
    };

    let generation = build_workflow_generation_prompt(&input, WorkflowFormat::Yaml, &stack);
    assert!(generation.contains("## Project Brief"));
    assert!(generation.contains("Follow the repository conventions."));
    assert!(generation.contains("package.json"));
    assert!(generation.contains("src/main.rs"));
    assert!(generation.contains("`cargo test`"));
    assert!(generation.contains("`pnpm run build`"));
    assert!(generation.contains("Example `.helix/workflows/review.yaml`"));
    assert!(generation.contains("id: review-example"));
    assert!(!generation.contains("do-not-inject"));
    assert!(!generation.contains(".env"));
    assert!(
        generation.len() < 40_000,
        "bounded prompt expected, got {} bytes",
        generation.len()
    );

    let diagnostics = vec![WorkflowValidationDiagnostic {
        path: "id".to_string(),
        line: Some(1),
        severity: helix_core::workflows::WorkflowDiagnosticSeverity::Error,
        code: "INVALID_WORKFLOW_ID".to_string(),
        message: "bad id".to_string(),
    }];
    let repair = build_workflow_repair_prompt(
        &input,
        WorkflowFormat::Yaml,
        &stack,
        "id: broken",
        &diagnostics,
        1,
        MAX_WORKFLOW_AI_REPAIR_ATTEMPTS,
    );
    assert!(repair.contains("## Project Brief"));
    assert!(repair.contains("package.json"));
    assert!(repair.contains("Follow the repository conventions."));
    assert!(!repair.contains("do-not-inject"));
}

// ---------------------------------------------------------------------------
// 3. Clarifying questions envelope
// ---------------------------------------------------------------------------

#[test]
fn extract_model_reply_parses_and_sanitizes_questions_envelopes() {
    let reply = r#"{
        "status": "questions",
        "questions": [
            {
                "header": "  Deploy   target ",
                "question": "  Where should the release be deployed? ",
                "options": [
                    {"label": "Staging", "description": "Deploy to staging first"},
                    {"label": "Production", "description": "Deploy straight to production"}
                ],
                "multiSelect": true
            },
            {
                "question": "Malformed single option question",
                "options": [{"label": "Only one"}]
            },
            {
                "question": "Too many options question",
                "options": [
                    {"label": "A"}, {"label": "B"}, {"label": "C"},
                    {"label": "D"}, {"label": "E"}, {"label": "F"}, {"label": "G"}
                ]
            }
        ]
    }"#;
    match extract_model_reply(reply, WorkflowFormat::Yaml) {
        ExtractedModelReply::Questions(questions) => {
            assert_eq!(questions.len(), 2, "single-option question must be dropped");
            assert_eq!(questions[0].header.as_deref(), Some("Deploy target"));
            assert_eq!(
                questions[0].question,
                "Where should the release be deployed?"
            );
            assert_eq!(questions[0].options.len(), 2);
            assert_eq!(questions[0].options[0].label, "Staging");
            assert_eq!(
                questions[0].options[0].description.as_deref(),
                Some("Deploy to staging first")
            );
            assert!(questions[0].multi_select);
            assert_eq!(questions[1].question, "Too many options question");
            assert_eq!(questions[1].options.len(), 5);
            assert_eq!(questions[1].options[4].label, "E");
            assert!(!questions[1].multi_select);
        }
        other => panic!("expected questions envelope, got: {:?}", other),
    }

    // Fenced JSON envelope with `is_multi_select` alias also parses.
    let fenced = format!("```json\n{}\n```", QUESTIONS_ENVELOPE);
    match extract_model_reply(&fenced, WorkflowFormat::Yaml) {
        ExtractedModelReply::Questions(questions) => {
            assert_eq!(questions.len(), 1);
            assert_eq!(questions[0].header.as_deref(), Some("Deploy target"));
            assert!(!questions[0].multi_select);
        }
        other => panic!("expected fenced questions envelope, got: {:?}", other),
    }

    // Without questions allowed, the envelope is not recognized as questions.
    match extract_model_reply_without_questions(reply, WorkflowFormat::Yaml) {
        ExtractedModelReply::Questions(_) => panic!("questions must be disabled"),
        ExtractedModelReply::Workflow(workflow) => assert!(!workflow.raw_content.is_empty()),
        ExtractedModelReply::Unsupported(_) => panic!("unexpected unsupported"),
    }
}

#[test]
fn malformed_questions_replies_degrade_to_normal_draft_extraction() {
    let malformed_cases = [
        r#"{"status":"questions","questions":[]}"#,
        r#"{"status":"questions","questions":[{"question":"Only one","options":[{"label":"A"}]}]}"#,
        r#"{"status":"questions","questions":"not-an-array"}"#,
        r#"{"status":"questions","questions":["#,
    ];
    for reply in malformed_cases {
        match extract_model_reply(reply, WorkflowFormat::Yaml) {
            ExtractedModelReply::Questions(questions) => panic!(
                "malformed questions reply should not yield questions: {:?}",
                questions
            ),
            ExtractedModelReply::Workflow(workflow) => {
                assert!(
                    !workflow.raw_content.trim().is_empty(),
                    "malformed reply should degrade to a draft candidate"
                );
            }
            ExtractedModelReply::Unsupported(_) => {
                panic!("malformed questions reply must not be unsupported")
            }
        }
    }
}

#[tokio::test]
async fn clarify_first_questions_return_needs_input_without_validation_or_repair() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a deploy workflow".to_string(),
        clarify_first: true,
        ..Default::default()
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let seen_prompts = Arc::new(Mutex::new(Vec::<String>::new()));
    let prompts_ref = seen_prompts.clone();

    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), None, move |prompt| {
        calls_ref.fetch_add(1, Ordering::SeqCst);
        let prompts_capture = prompts_ref.clone();
        async move {
            prompts_capture.lock().unwrap().push(prompt);
            Ok(format!("```json\n{}\n```", QUESTIONS_ENVELOPE))
        }
    })
    .await
    .expect("questions are a structured outcome");

    assert_eq!(calls.load(Ordering::SeqCst), 1, "no repair pass may run");
    assert_eq!(result.outcome, WorkflowAiOutcome::NeedsInput);
    assert_eq!(result.questions.len(), 1);
    assert_eq!(result.questions[0].question, "Where should the release be deployed?");
    assert_eq!(result.repair_attempts, 0);
    assert!(result.raw_content.is_empty());
    assert!(result.definition.is_none());
    assert!(result.diagnostics.is_empty());
    assert!(result.assistant_message.is_none());

    let prompts = seen_prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("## Clarifying Questions"));

    let wire = serde_json::to_value(&result).expect("serialize needsInput result");
    assert_eq!(wire["outcome"], "needsInput");
    assert!(wire["questions"].is_array());
    assert_eq!(wire["questions"][0]["multiSelect"], false);
    assert_eq!(wire["questions"][0]["options"][0]["label"], "Staging");
}

#[tokio::test]
async fn clarify_first_false_ignores_questions_envelope_and_forces_a_draft() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Add a release gate".to_string(),
        clarify_first: false,
        ..Default::default()
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let prompts = Arc::new(Mutex::new(Vec::<String>::new()));
    let prompts_ref = prompts.clone();

    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), None, move |prompt| {
        let attempt = calls_ref.fetch_add(1, Ordering::SeqCst);
        let prompts_capture = prompts_ref.clone();
        async move {
            prompts_capture.lock().unwrap().push(prompt);
            if attempt == 0 {
                Ok(QUESTIONS_ENVELOPE.to_string())
            } else {
                Ok(format!("Summary: Drafted.\n\n```yaml\n{}\n```", VALID_GENERATED_YAML))
            }
        }
    })
    .await
    .expect("forced draft should resolve to a generated workflow");

    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(result.outcome, WorkflowAiOutcome::Generated);
    assert!(result.valid);
    assert_eq!(result.repair_attempts, 1);
    assert!(result.questions.is_empty());
    let prompts = prompts.lock().unwrap().clone();
    assert!(!prompts[0].contains("## Clarifying Questions"));
    assert!(prompts[1].contains("Never ask clarifying questions"));
    assert!(!prompts[1].contains("## Clarifying Questions"));
}

#[tokio::test]
async fn answers_follow_up_drafts_with_history_and_does_not_ask_again() {
    let question_result = {
        let input = GenerateWorkflowWithAiInput {
            prompt: "Build a deploy workflow".to_string(),
            clarify_first: true,
            ..Default::default()
        };
        generate_workflow_with_runner(&input, RepoStackContext::default(), None, |_| async {
            Ok(QUESTIONS_ENVELOPE.to_string())
        })
        .await
        .expect("needsInput")
    };
    assert_eq!(question_result.outcome, WorkflowAiOutcome::NeedsInput);

    let follow_up = GenerateWorkflowWithAiInput {
        prompt: "Answers to your clarifying question:\nWhere should the release be deployed?: Staging".to_string(),
        clarify_first: false,
        history: vec![
            helix_core::workflows::WorkflowAiConversationTurn {
                role: helix_core::workflows::WorkflowAiConversationRole::User,
                content: "Build a deploy workflow".to_string(),
            },
            helix_core::workflows::WorkflowAiConversationTurn {
                role: helix_core::workflows::WorkflowAiConversationRole::Assistant,
                content: "1. Where should the release be deployed?".to_string(),
            },
        ],
        ..Default::default()
    };
    let seen_prompt = Arc::new(Mutex::new(String::new()));
    let seen_prompt_ref = seen_prompt.clone();
    let result = generate_workflow_with_runner(&follow_up, RepoStackContext::default(), None, move |prompt| {
        let capture = seen_prompt_ref.clone();
        async move {
            *capture.lock().unwrap() = prompt;
            Ok(format!("Summary: Built it.\n\n```yaml\n{}\n```", VALID_GENERATED_YAML))
        }
    })
    .await
    .expect("answers should draft");
    assert_eq!(result.outcome, WorkflowAiOutcome::Generated);
    assert!(result.valid);
    assert_eq!(result.repair_attempts, 0);
    let prompt = seen_prompt.lock().unwrap().clone();
    assert!(!prompt.contains("## Clarifying Questions"));
    assert!(prompt.contains("Staging"));
    assert!(prompt.contains("1. Where should the release be deployed?"));
}

#[tokio::test]
async fn repair_passes_never_ask_questions_even_when_model_returns_questions_envelope() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a review loop".to_string(),
        clarify_first: true,
        request_id: Some("req-repair-no-questions".to_string()),
        ..Default::default()
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();
    let prompts = Arc::new(Mutex::new(Vec::<String>::new()));
    let prompts_ref = prompts.clone();

    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), None, move |prompt| {
        let attempt = calls_ref.fetch_add(1, Ordering::SeqCst);
        let prompts_capture = prompts_ref.clone();
        async move {
            prompts_capture.lock().unwrap().push(prompt);
            match attempt {
                0 => Ok(format!("```yaml\n{}\n```", INVALID_GENERATED_YAML)),
                1 => Ok(QUESTIONS_ENVELOPE.to_string()),
                _ => Ok(format!(
                    "Summary: Repaired with a valid workflow.\n\n```yaml\n{}\n```",
                    VALID_GENERATED_YAML
                )),
            }
        }
    })
    .await
    .expect("repair should recover");

    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(result.outcome, WorkflowAiOutcome::Generated);
    assert!(result.valid);
    assert_eq!(result.repair_attempts, 2);
    assert!(result.questions.is_empty());

    let prompts = prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 3);
    assert!(prompts[0].contains("## Clarifying Questions"));
    for repair_prompt in &prompts[1..] {
        assert!(
            !repair_prompt.contains("## Clarifying Questions"),
            "repair prompt must not offer the questions protocol"
        );
        assert!(repair_prompt.contains("Never ask clarifying questions"));
    }
}

#[tokio::test]
async fn malformed_questions_reply_degrades_to_repair_instead_of_needs_input() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a deploy workflow".to_string(),
        clarify_first: true,
        ..Default::default()
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = calls.clone();

    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), None, move |_prompt| {
        let attempt = calls_ref.fetch_add(1, Ordering::SeqCst);
        async move {
            if attempt == 0 {
                Ok(r#"{"status":"questions","questions":[{"question":"Broken","options":[{"label":"Only one"}]}]}"#.to_string())
            } else {
                Ok(format!("```yaml\n{}\n```", VALID_GENERATED_YAML))
            }
        }
    })
    .await
    .expect("malformed questions should fall back to normal draft repair");

    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(result.outcome, WorkflowAiOutcome::Generated);
    assert!(result.valid);
    assert_eq!(result.repair_attempts, 1);
    assert!(result.questions.is_empty());
}

// ---------------------------------------------------------------------------
// 4. Serde defaults / RPC compatibility
// ---------------------------------------------------------------------------

#[test]
fn generate_input_serde_defaults_clarify_first_to_false_and_accepts_camel_case() {
    let defaulted: GenerateWorkflowWithAiInput =
        serde_json::from_value(serde_json::json!({"prompt": "Build a workflow"})).expect("deserialize");
    assert!(!defaulted.clarify_first);
    assert!(defaulted.history.is_empty());

    let enabled: GenerateWorkflowWithAiInput = serde_json::from_value(serde_json::json!({
        "prompt": "Build a workflow",
        "clarifyFirst": true
    }))
    .expect("deserialize clarifyFirst");
    assert!(enabled.clarify_first);

    let roundtrip = serde_json::to_value(&enabled).expect("serialize");
    assert_eq!(roundtrip["clarifyFirst"], true);
    assert_eq!(roundtrip["prompt"], "Build a workflow");
}

#[test]
fn generated_result_omits_empty_questions_and_serializes_needs_input_questions() {
    let generated = helix_core::workflows::GeneratedWorkflowResult {
        raw_content: VALID_GENERATED_YAML.to_string(),
        format: WorkflowFormat::Yaml,
        definition: None,
        diagnostics: Vec::new(),
        valid: true,
        summary: "ok".to_string(),
        repair_attempts: 0,
        stack_signals: Vec::new(),
        outcome: WorkflowAiOutcome::Generated,
        assistant_message: None,
        suggestions: Vec::new(),
        questions: Vec::new(),
    };
    let wire = serde_json::to_value(&generated).expect("serialize generated");
    assert!(!wire.as_object().unwrap().contains_key("questions"));

    let needs_input = helix_core::workflows::GeneratedWorkflowResult {
        raw_content: String::new(),
        format: WorkflowFormat::Yaml,
        definition: None,
        diagnostics: Vec::new(),
        valid: false,
        summary: "Need details".to_string(),
        repair_attempts: 0,
        stack_signals: Vec::new(),
        outcome: WorkflowAiOutcome::NeedsInput,
        assistant_message: None,
        suggestions: Vec::new(),
        questions: vec![helix_core::workflows::WorkflowAiQuestion {
            header: Some("Target".to_string()),
            question: "Where?".to_string(),
            options: vec![
                helix_core::workflows::WorkflowAiQuestionOption {
                    label: "Staging".to_string(),
                    description: Some("First".to_string()),
                },
                helix_core::workflows::WorkflowAiQuestionOption {
                    label: "Production".to_string(),
                    description: None,
                },
            ],
            multi_select: false,
        }],
    };
    let wire = serde_json::to_value(&needs_input).expect("serialize needsInput");
    assert_eq!(wire["outcome"], "needsInput");
    assert_eq!(wire["questions"][0]["question"], "Where?");
    assert_eq!(wire["questions"][0]["options"][1]["label"], "Production");
    assert!(wire["questions"][0]["options"][1].get("description").is_none());
}
