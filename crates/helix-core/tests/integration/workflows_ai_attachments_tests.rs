use std::collections::BTreeMap;

use serde_json::json;

use helix_core::workflows::{
    build_workflow_generation_prompt, build_workflow_repair_prompt, generate_workflow_with_runner,
    GenerateWorkflowWithAiInput, RepoStackContext, WorkflowAiAttachment, WorkflowAiOutcome,
    WorkflowFormat, MAX_WORKFLOW_AI_ATTACHMENTS, MAX_WORKFLOW_AI_ATTACHMENT_NAME_CHARS,
    MAX_WORKFLOW_AI_ATTACHMENT_TEXT_BYTES, MAX_WORKFLOW_AI_ATTACHMENT_TOTAL_TEXT_BYTES,
};

fn attachment(name: &str, mime: Option<&str>, path: Option<&str>, text: Option<&str>) -> WorkflowAiAttachment {
    WorkflowAiAttachment {
        name: name.to_string(),
        mime_type: mime.map(str::to_string),
        path: path.map(str::to_string),
        text: text.map(str::to_string),
    }
}

fn input_with(attachments: Vec<WorkflowAiAttachment>) -> GenerateWorkflowWithAiInput {
    GenerateWorkflowWithAiInput {
        prompt: "Build a release workflow".to_string(),
        attachments,
        ..Default::default()
    }
}

#[test]
fn ai_input_json_round_trips_attachments_and_config_options() {
    let mut config_options = BTreeMap::new();
    config_options.insert("model".to_string(), "claude-opus-4-5".to_string());
    config_options.insert("thinking".to_string(), "high".to_string());
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a release workflow".to_string(),
        config_options: Some(config_options),
        attachments: vec![
            attachment(
                "notes.md",
                Some("text/markdown"),
                Some("/repo/notes.md"),
                Some("# Notes\nUse cargo test."),
            ),
            attachment("diagram.png", Some("image/png"), None, Some("")),
        ],
        clarify_first: true,
        ..Default::default()
    };

    let value = serde_json::to_value(&input).expect("serialize input");
    assert_eq!(value["attachments"][0]["name"], "notes.md");
    assert_eq!(value["attachments"][0]["mimeType"], "text/markdown");
    assert_eq!(value["attachments"][0]["path"], "/repo/notes.md");
    assert_eq!(value["attachments"][0]["text"], "# Notes\nUse cargo test.");
    assert_eq!(value["attachments"][1]["name"], "diagram.png");
    assert!(value["attachments"][1].get("text").is_some());
    assert_eq!(value["configOptions"]["model"], "claude-opus-4-5");
    assert_eq!(value["configOptions"]["thinking"], "high");

    let parsed: GenerateWorkflowWithAiInput =
        serde_json::from_value(value).expect("deserialize input");
    assert_eq!(parsed, input);
}

#[test]
fn legacy_ai_input_json_without_attachments_deserializes_to_empty() {
    let legacy = json!({
        "projectId": "proj-1",
        "prompt": "Refine the workflow",
        "currentYaml": "id: demo",
        "format": "yaml",
        "agentConnectionId": "agent-1",
        "configOptions": { "model": "claude-opus-4-5", "thinking": "medium" },
        "requestId": "req-1",
        "clarifyFirst": false
    });
    let parsed: GenerateWorkflowWithAiInput =
        serde_json::from_value(legacy).expect("legacy payload deserializes");
    assert!(parsed.attachments.is_empty());
    assert_eq!(parsed.config_options.as_ref().unwrap().get("thinking").map(String::as_str), Some("medium"));

    let with_null: GenerateWorkflowWithAiInput = serde_json::from_value(json!({
        "prompt": "Build a workflow",
        "attachments": null
    }))
    .expect("null attachments deserialize to empty");
    assert!(with_null.attachments.is_empty());
}

#[test]
fn generation_and_repair_prompts_include_attached_files_section() {
    let stack = RepoStackContext::default();
    let attachments = vec![
        attachment(
            "spec.md",
            Some("text/markdown"),
            Some("/repo/docs/spec.md"),
            Some("Deploy to staging after tests pass."),
        ),
        attachment("mockup.png", Some("image/png"), None, None),
    ];
    let input = input_with(attachments);

    let generation = build_workflow_generation_prompt(&input, WorkflowFormat::Yaml, &stack);
    assert!(generation.contains("## Attached Files"), "prompt={}", generation);
    assert!(generation.contains("### Attached File: spec.md (text/markdown, /repo/docs/spec.md)"));
    assert!(generation.contains("Deploy to staging after tests pass."));
    assert!(generation.contains("### Attached File: mockup.png (image/png)"));
    assert!(generation.contains("referenced by name only"));

    let repair = build_workflow_repair_prompt(
        &input,
        WorkflowFormat::Yaml,
        &stack,
        "id: broken",
        &[],
        1,
        3,
    );
    assert!(repair.contains("## Attached Files"));
    assert!(repair.contains("### Attached File: spec.md (text/markdown, /repo/docs/spec.md)"));
    assert!(repair.contains("Deploy to staging after tests pass."));
    assert!(repair.contains("### Attached File: mockup.png (image/png)"));
}

#[test]
fn empty_attachments_leave_prompts_unchanged() {
    let stack = RepoStackContext::default();
    let input = input_with(Vec::new());
    let generation = build_workflow_generation_prompt(&input, WorkflowFormat::Yaml, &stack);
    assert!(!generation.contains("## Attached Files"));
    assert!(!generation.contains("### Attached File:"));

    let repair = build_workflow_repair_prompt(
        &input,
        WorkflowFormat::Yaml,
        &stack,
        "id: broken",
        &[],
        1,
        3,
    );
    assert!(!repair.contains("## Attached Files"));
}

#[tokio::test]
async fn attachment_input_limits_are_enforced_before_running_the_model() {
    // More than the attachment count cap.
    let too_many = input_with(
        (0..=MAX_WORKFLOW_AI_ATTACHMENTS)
            .map(|i| attachment(&format!("file-{}.txt", i), Some("text/plain"), None, Some("ok")))
            .collect(),
    );
    let err = generate_workflow_with_runner(&too_many, RepoStackContext::default(), None, |_| async {
        panic!("runner must not be called for too many attachments");
    })
    .await
    .expect_err("too many attachments must be rejected");
    assert!(err.contains("at most 8 attachments"), "err={}", err);

    // Over-long attachment name.
    let long_name = "n".repeat(MAX_WORKFLOW_AI_ATTACHMENT_NAME_CHARS + 1);
    let bad_name = input_with(vec![attachment(&long_name, Some("text/plain"), None, Some("ok"))]);
    let err = generate_workflow_with_runner(&bad_name, RepoStackContext::default(), None, |_| async {
        panic!("runner must not be called for an oversized attachment name");
    })
    .await
    .expect_err("oversized attachment name must be rejected");
    assert!(err.contains("200 characters or fewer"), "err={}", err);

    // Per-attachment text over the 32 KiB cap.
    let big_text = "a".repeat(MAX_WORKFLOW_AI_ATTACHMENT_TEXT_BYTES + 1);
    let bad_text = input_with(vec![attachment("big.txt", Some("text/plain"), None, Some(&big_text))]);
    let err = generate_workflow_with_runner(&bad_text, RepoStackContext::default(), None, |_| async {
        panic!("runner must not be called for oversized attachment text");
    })
    .await
    .expect_err("oversized attachment text must be rejected");
    assert!(err.contains("32768 byte limit"), "err={}", err);

    // Total attachment text over the 96 KiB cap (each file stays under 32 KiB).
    let chunk = "b".repeat(MAX_WORKFLOW_AI_ATTACHMENT_TEXT_BYTES - 1024);
    let mut total_files: Vec<WorkflowAiAttachment> = Vec::new();
    while total_files.len() * chunk.len() <= MAX_WORKFLOW_AI_ATTACHMENT_TOTAL_TEXT_BYTES {
        total_files.push(attachment(
            &format!("chunk-{}.txt", total_files.len()),
            Some("text/plain"),
            None,
            Some(&chunk),
        ));
    }
    assert!(total_files.len() <= MAX_WORKFLOW_AI_ATTACHMENTS);
    let over_total = input_with(total_files);
    let err = generate_workflow_with_runner(&over_total, RepoStackContext::default(), None, |_| async {
        panic!("runner must not be called for oversized total attachment text");
    })
    .await
    .expect_err("oversized total attachment text must be rejected");
    assert!(err.contains("98304 byte total limit"), "err={}", err);
}

#[tokio::test]
async fn attachments_only_requests_with_empty_prompt_are_accepted() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "  \n\t ".to_string(),
        attachments: vec![attachment(
            "requirements.md",
            Some("text/markdown"),
            Some("docs/requirements.md"),
            Some("Require a human approval gate before release."),
        )],
        ..Default::default()
    };
    let mut seen_prompt = String::new();
    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), None, |prompt| {
        seen_prompt = prompt.clone();
        async move {
            Ok(r#"Summary: Unsupported.

```json
{"status":"unsupported","message":"Not supported by fixture.","suggestions":["Try a staged workflow"]}
```"#
                .to_string())
        }
    })
    .await
    .expect("attachments-only request must pass input validation");
    assert_eq!(result.outcome, WorkflowAiOutcome::Unsupported);
    assert!(seen_prompt.contains("### Attached File: requirements.md (text/markdown, docs/requirements.md)"));
    assert!(seen_prompt.contains("Require a human approval gate before release."));
    assert!(seen_prompt.contains(
        "## User Request\nUse the attached files to build or refine the workflow."
    ));

    let repair = build_workflow_repair_prompt(
        &input,
        WorkflowFormat::Yaml,
        &RepoStackContext::default(),
        "id: broken",
        &[],
        1,
        3,
    );
    assert!(repair.contains(
        "## Original User Request\nUse the attached files to build or refine the workflow."
    ));
}

#[tokio::test]
async fn attachments_are_surfaced_to_the_generation_runner_prompt() {
    let input = input_with(vec![attachment(
        "requirements.md",
        Some("text/markdown"),
        Some("docs/requirements.md"),
        Some("Require a human approval gate before release."),
    )]);
    let mut seen_prompt = String::new();
    let result = generate_workflow_with_runner(&input, RepoStackContext::default(), None, |prompt| {
        seen_prompt = prompt.clone();
        async move {
            Ok(r#"Summary: Unsupported.

```json
{"status":"unsupported","message":"Not supported by fixture.","suggestions":["Try a staged workflow"]}
```"#
                .to_string())
        }
    })
    .await
    .expect("generate with attachment");
    assert_eq!(result.outcome, WorkflowAiOutcome::Unsupported);
    assert!(seen_prompt.contains("### Attached File: requirements.md (text/markdown, docs/requirements.md)"));
    assert!(seen_prompt.contains("Require a human approval gate before release."));
}
