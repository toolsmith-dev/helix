use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use helix_core::webhooks::{WebhookEventFilter, WebhookFieldRule};
use helix_core::workflows::schema_contract::{
    loop_bounds_label, workflow_schema_contract, CLARIFY_MAX_QUESTIONS,
    CLARIFY_QUESTION_MAX_OPTIONS, CLARIFY_QUESTION_MIN_OPTIONS,
};
use helix_core::workflows::{
    build_workflow_generation_prompt, build_workflow_repair_prompt, CheckExpectation, CheckOnFail,
    DeclaredBindingLayer, GenerateWorkflowWithAiInput, HumanGateAction, HumanGateActions,
    LoopAgentSpec, LoopCheckSpec, LoopExhaustedPolicy, WorkflowBindingPolicy, WorkflowDefinition,
    WorkflowFormat, WorkflowInputSpec, WorkflowInputType, WorkflowMode, WorkflowOutputField,
    WorkflowOutputType, WorkflowRoleBinding, WorkflowStage, WorkflowStep, WorkflowStepKind,
    WorkflowTeamDefaults, WorkflowTrigger, WorkflowTriggers, WorkflowWebhookTriggerConfig,
    MAX_LOOP_ITERATIONS, MAX_WORKFLOW_AI_REPAIR_ATTEMPTS, MAX_WORKFLOW_SLUG_LEN,
    MIN_LOOP_ITERATIONS, WORKFLOW_API_VERSION,
};
use helix_core::workflows::webhooks::{
    MAX_REPLAY_WINDOW_SECONDS, WORKFLOW_WEBHOOK_AUTH_BEARER, WORKFLOW_WEBHOOK_AUTH_EITHER,
    WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256,
};

fn config_map() -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    map.insert("reasoning_effort".to_string(), "high".to_string());
    map
}

fn output_map() -> BTreeMap<String, WorkflowOutputField> {
    let mut map = BTreeMap::new();
    map.insert(
        "changed_files".to_string(),
        WorkflowOutputField {
            output_type: WorkflowOutputType::StringArray,
            required: true,
            values: vec!["a".to_string()],
            description: Some("Files changed by the step".to_string()),
        },
    );
    map
}

/// Fully populated author-facing definition exercising every serializable field.
fn full_workflow_definition() -> WorkflowDefinition {
    let loop_agent = LoopAgentSpec {
        kind: WorkflowStepKind::Agent,
        title: Some("Evaluator".to_string()),
        role: Some("reviewer".to_string()),
        skills: vec!["@code-review".to_string()],
        use_worktree: Some(true),
        agent_connection_id: Some("conn-1".to_string()),
        agent_kind: Some("claude-code".to_string()),
        agent_name: Some("Claude".to_string()),
        model: Some("opus".to_string()),
        target_node_id: Some("node-1".to_string()),
        target_node_name: Some("node-1".to_string()),
        config_options: config_map(),
        binding_layers: vec![DeclaredBindingLayer {
            source: "step".to_string(),
            agent_connection_id: Some("conn-1".to_string()),
            agent_kind: Some("claude-code".to_string()),
            agent_name: Some("Claude".to_string()),
            model: Some("opus".to_string()),
            config_options: config_map(),
        }],
        prompt: "Evaluate the change".to_string(),
        outputs: output_map(),
    };

    let loop_check = LoopCheckSpec {
        kind: WorkflowStepKind::Check,
        title: Some("Post-fix check".to_string()),
        command: "cargo check".to_string(),
        expect: Some(CheckExpectation::OutputMatches),
        pattern: Some("ok".to_string()),
        timeout_seconds: Some(300),
        target_node_id: Some("node-1".to_string()),
        target_node_name: Some("node-1".to_string()),
    };

    let mut inputs = BTreeMap::new();
    inputs.insert(
        "goal".to_string(),
        WorkflowInputSpec {
            input_type: WorkflowInputType::Enum,
            label: Some("Goal".to_string()),
            placeholder: Some("What to do".to_string()),
            description: Some("Primary request".to_string()),
            default: Some(json!("ship")),
            required: true,
            primary: true,
            values: vec!["ship".to_string(), "debug".to_string()],
        },
    );

    let mut roles = BTreeMap::new();
    roles.insert(
        "reviewer".to_string(),
        WorkflowRoleBinding {
            agent_connection_id: Some("conn-1".to_string()),
            agent_kind: Some("claude-code".to_string()),
            agent_name: Some("Claude".to_string()),
            model: Some("opus".to_string()),
            config_options: config_map(),
        },
    );

    let mut trigger_inputs = BTreeMap::new();
    trigger_inputs.insert("goal".to_string(), "$.issue.title".to_string());
    let mut webhook_inputs = BTreeMap::new();
    webhook_inputs.insert("goal".to_string(), "$.issue.title".to_string());

    let triggers = WorkflowTriggers {
        items: vec![WorkflowTrigger {
            trigger_type: "webhook".to_string(),
            label: Some("Issue opened".to_string()),
            cron: Some("0 * * * *".to_string()),
            inputs_map: trigger_inputs,
        }],
        webhook: Some(WorkflowWebhookTriggerConfig {
            enabled: true,
            auth_mode: Some("hmac_sha256".to_string()),
            require_timestamp: Some(true),
            replay_window_seconds: Some(300),
            input_mapping: webhook_inputs,
            filter_rules: Some(WebhookEventFilter {
                event_types: vec!["issues".to_string()],
                actions: vec!["opened".to_string()],
                branches: vec!["main".to_string()],
                labels: vec!["bug".to_string()],
                rules: vec![WebhookFieldRule {
                    path: "$.issue.number".to_string(),
                    operator: "exists".to_string(),
                    value: Some("1".to_string()),
                }],
            }),
        }),
    };

    let full_step = WorkflowStep {
        id: "review".to_string(),
        kind: WorkflowStepKind::Loop,
        title: "Review and fix".to_string(),
        when: Some("${{ inputs.goal == 'ship' }}".to_string()),
        depends_on: vec!["implement".to_string()],
        role: Some("reviewer".to_string()),
        skills: vec!["@code-review".to_string()],
        use_worktree: Some(true),
        agent_connection_id: Some("conn-1".to_string()),
        agent_kind: Some("claude-code".to_string()),
        agent_name: Some("Claude".to_string()),
        model: Some("opus".to_string()),
        target_node_id: Some("node-1".to_string()),
        target_node_name: Some("node-1".to_string()),
        config_options: config_map(),
        prompt: Some("Implement the task".to_string()),
        acceptance_criteria: Some("All checks pass".to_string()),
        outputs: output_map(),
        command: Some("cargo check".to_string()),
        expect: Some(CheckExpectation::Exit0),
        pattern: Some("^ok$".to_string()),
        timeout_seconds: Some(60),
        on_fail: Some(CheckOnFail {
            route_to: Some("implement".to_string()),
            max_iterations: Some(2),
            action: Some("continue".to_string()),
        }),
        preview_artifacts: vec!["artifacts/diff.patch".to_string()],
        actions: Some(HumanGateActions {
            approve: Some(HumanGateAction {
                label: Some("Approve".to_string()),
                next: Some("continue".to_string()),
                route_to: Some("implement".to_string()),
            }),
            rework: Some(HumanGateAction {
                label: Some("Rework".to_string()),
                next: Some("continue".to_string()),
                route_to: Some("implement".to_string()),
            }),
            reject: Some(HumanGateAction {
                label: Some("Reject".to_string()),
                next: Some("cancel".to_string()),
                route_to: Some("implement".to_string()),
            }),
        }),
        timeout_hours: Some(24),
        max_iterations: Some(3),
        pass_when: Some("${{ steps.implement.outputs.changed_files != '' }}".to_string()),
        on_exhausted: Some(LoopExhaustedPolicy::Fail),
        evaluator: Some(loop_agent.clone()),
        optimizer: Some(loop_agent),
        post_fix_check: Some(loop_check),
    };

    let implement_step = WorkflowStep {
        id: "implement".to_string(),
        kind: WorkflowStepKind::Agent,
        title: "Implement".to_string(),
        when: None,
        depends_on: vec![],
        role: Some("implementer".to_string()),
        skills: vec!["@rust-engineer".to_string()],
        use_worktree: Some(true),
        agent_connection_id: None,
        agent_kind: None,
        agent_name: None,
        model: None,
        target_node_id: None,
        target_node_name: None,
        config_options: BTreeMap::new(),
        prompt: Some("Implement the change".to_string()),
        acceptance_criteria: Some("Compiles".to_string()),
        outputs: output_map(),
        command: None,
        expect: None,
        pattern: None,
        timeout_seconds: None,
        on_fail: None,
        preview_artifacts: vec![],
        actions: None,
        timeout_hours: None,
        max_iterations: None,
        pass_when: None,
        on_exhausted: None,
        evaluator: None,
        optimizer: None,
        post_fix_check: None,
    };

    WorkflowDefinition {
        api_version: WORKFLOW_API_VERSION.to_string(),
        id: "full-contract-fixture".to_string(),
        name: "Full Contract Fixture".to_string(),
        description: "Exercises every author-facing workflow field".to_string(),
        version: 1,
        category: "shipping".to_string(),
        mode: WorkflowMode::Guided,
        binding_policy: WorkflowBindingPolicy::Fallback,
        team: Some(WorkflowTeamDefaults {
            preset: Some("default".to_string()),
            max_parallel_workers: Some(4),
            auto_merge_worktrees: Some(true),
            auto_approve_workers: Some(true),
            max_retries: Some(2),
            default_agent_connection_id: Some("conn-1".to_string()),
            default_agent_kind: Some("claude-code".to_string()),
            default_agent_name: Some("Claude".to_string()),
            default_model: Some("opus".to_string()),
            default_config_options: BTreeMap::new(),
        }),
        roles,
        inputs,
        triggers,
        stages: vec![WorkflowStage {
            id: "main".to_string(),
            name: "Main".to_string(),
            description: Some("Primary stage".to_string()),
            steps: vec![implement_step, full_step],
        }],
    }
}

const INTERNAL_ONLY_KEYS: &[&str] = &["bindingLayers"];
/// Keys whose object values are user-defined maps (role/input/field names) rather than
/// fixed schema fields. We still recurse into their values to collect the struct fields.
const DYNAMIC_KEY_MAPS: &[&str] = &[
    "roles",
    "inputs",
    "outputs",
    "configOptions",
    "inputMapping",
    "inputsMap",
];

fn collect_schema_keys(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if INTERNAL_ONLY_KEYS.contains(&key.as_str()) {
                    continue;
                }
                out.insert(key.clone());
                if DYNAMIC_KEY_MAPS.contains(&key.as_str()) {
                    if let Value::Object(inner) = child {
                        for (_, dynamic_value) in inner {
                            collect_schema_keys(dynamic_value, out);
                        }
                    }
                } else {
                    collect_schema_keys(child, out);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_schema_keys(item, out);
            }
        }
        _ => {}
    }
}

#[test]
fn schema_contract_covers_every_serialized_workflow_field() {
    let contract = workflow_schema_contract();
    let definition = full_workflow_definition();
    let serialized = serde_json::to_value(&definition).expect("serialize fixture");
    let mut keys = BTreeSet::new();
    collect_schema_keys(&serialized, &mut keys);

    assert!(
        keys.len() > 50,
        "fixture should serialize a broad field set, got {} keys",
        keys.len()
    );
    let mut missing = Vec::new();
    for key in &keys {
        let needle = format!("`{}`", key);
        if !contract.contains(&needle) {
            missing.push(key.clone());
        }
    }
    assert!(
        missing.is_empty(),
        "schema contract is missing serialized workflow fields: {:?}\ncontract:\n{}",
        missing,
        contract
    );

    // Key contract topics must be documented with their concrete rules.
    for required in [
        "apiVersion",
        "roles",
        "team",
        "triggers",
        "bindingPolicy",
        "configOptions",
        "targetNodeId",
        "targetNodeName",
        "agentConnectionId",
        "agentKind",
        "agentName",
        "model",
        "maxIterations",
        "onFail",
        "routeTo",
        "maxParallelWorkers",
        "previewArtifacts",
        "replayWindowSeconds",
        "inputMapping",
        "filterRules",
        "items",
    ] {
        assert!(
            contract.contains(required),
            "schema contract missing expected topic '{}'",
            required
        );
    }
}

#[test]
fn schema_contract_tracks_constants_enum_values_and_validator_rules() {
    let contract = workflow_schema_contract();
    assert!(contract.contains(WORKFLOW_API_VERSION));
    assert!(contract.contains(&loop_bounds_label()));
    assert!(contract.contains(&format!(
        "{}..={}",
        MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS
    )));
    assert!(contract.contains(&MAX_WORKFLOW_SLUG_LEN.to_string()));
    assert!(contract.contains(&MAX_REPLAY_WINDOW_SECONDS.to_string()));
    assert!(loop_bounds_label().contains("..="));

    for token in [
        WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256,
        WORKFLOW_WEBHOOK_AUTH_BEARER,
        WORKFLOW_WEBHOOK_AUTH_EITHER,
    ] {
        assert!(
            contract.contains(token),
            "schema contract missing webhook auth mode '{}'",
            token
        );
    }

    // Serialized enum values must all be present in the contract.
    let enum_values = [
        serde_json::to_value(WorkflowStepKind::Agent).unwrap(),
        serde_json::to_value(WorkflowStepKind::Check).unwrap(),
        serde_json::to_value(WorkflowStepKind::HumanGate).unwrap(),
        serde_json::to_value(WorkflowStepKind::Loop).unwrap(),
        serde_json::to_value(CheckExpectation::Exit0).unwrap(),
        serde_json::to_value(CheckExpectation::ExitNonzero).unwrap(),
        serde_json::to_value(CheckExpectation::OutputMatches).unwrap(),
        serde_json::to_value(LoopExhaustedPolicy::HumanGate).unwrap(),
        serde_json::to_value(LoopExhaustedPolicy::Fail).unwrap(),
        serde_json::to_value(WorkflowMode::Strict).unwrap(),
        serde_json::to_value(WorkflowMode::Guided).unwrap(),
        serde_json::to_value(WorkflowBindingPolicy::Strict).unwrap(),
        serde_json::to_value(WorkflowBindingPolicy::Fallback).unwrap(),
        serde_json::to_value(WorkflowInputType::String).unwrap(),
        serde_json::to_value(WorkflowInputType::Text).unwrap(),
        serde_json::to_value(WorkflowInputType::Boolean).unwrap(),
        serde_json::to_value(WorkflowInputType::Number).unwrap(),
        serde_json::to_value(WorkflowInputType::Enum).unwrap(),
        serde_json::to_value(WorkflowOutputType::String).unwrap(),
        serde_json::to_value(WorkflowOutputType::Number).unwrap(),
        serde_json::to_value(WorkflowOutputType::Boolean).unwrap(),
        serde_json::to_value(WorkflowOutputType::Enum).unwrap(),
        serde_json::to_value(WorkflowOutputType::Url).unwrap(),
        serde_json::to_value(WorkflowOutputType::FilePath).unwrap(),
        serde_json::to_value(WorkflowOutputType::StringArray).unwrap(),
        serde_json::to_value(WorkflowOutputType::FilePathArray).unwrap(),
        serde_json::to_value(WorkflowOutputType::Json).unwrap(),
    ];
    for value in enum_values {
        let token = value.as_str().expect("enum serializes as string");
        assert!(
            contract.contains(token),
            "schema contract missing enum value '{}'",
            token
        );
    }

    for rule_phrase in [
        "literal",
        "templates are not allowed",
        "takes precedence over",
        "AT MOST ONE",
        "output_matches",
        "human_gate",
        "never set both",
        "1..=8",
        "exit_code",
        "approvedByHuman",
        "loop.lastCheckExitCode",
        "quote", // case-insensitive check below
    ] {
        let lower = contract.to_ascii_lowercase();
        assert!(
            lower.contains(&rule_phrase.to_ascii_lowercase()),
            "schema contract missing validator rule phrase '{}'",
            rule_phrase
        );
    }
    assert!(contract.contains("Double-quote"));
}

#[test]
fn schema_contract_is_bounded_and_cached() {
    let first = workflow_schema_contract();
    let second = workflow_schema_contract();
    assert!(std::ptr::eq(first, second), "contract must be cached");
    assert!(
        first.len() < 12_000,
        "schema contract should stay compact, got {} bytes",
        first.len()
    );
    for forbidden in ["0-token", "TODO", "FIXME", "serde", "schemars"] {
        assert!(
            !first.contains(forbidden),
            "schema contract leaked internal token '{}'",
            forbidden
        );
    }
}

#[test]
fn prompts_render_the_contract_and_bounded_clarifying_protocol() {
    let input = GenerateWorkflowWithAiInput {
        prompt: "Build a CI workflow".to_string(),
        clarify_first: true,
        ..Default::default()
    };
    let generation = build_workflow_generation_prompt(
        &input,
        WorkflowFormat::Yaml,
        &Default::default(),
    );
    assert!(generation.contains(workflow_schema_contract()));
    assert!(generation.contains("## Clarifying Questions"));
    assert!(generation.contains("\"status\":\"questions\""));
    assert!(generation.contains(&format!(
        "{} to {} options",
        CLARIFY_QUESTION_MIN_OPTIONS, CLARIFY_QUESTION_MAX_OPTIONS
    )));
    assert!(generation.contains(&format!("at most {} short", CLARIFY_MAX_QUESTIONS)));
    assert!(generation.contains("draft it immediately"));
    assert!(
        generation.len() < 24_000,
        "generation prompt should be bounded, got {} bytes",
        generation.len()
    );

    let forced_input = GenerateWorkflowWithAiInput {
        prompt: "Add a release gate".to_string(),
        clarify_first: false,
        ..Default::default()
    };
    let forced =
        build_workflow_generation_prompt(&forced_input, WorkflowFormat::Yaml, &Default::default());
    assert!(!forced.contains("## Clarifying Questions"));
    assert!(forced.contains(workflow_schema_contract()));

    let repair = build_workflow_repair_prompt(
        &input,
        WorkflowFormat::Yaml,
        &Default::default(),
        "id: broken",
        &[],
        1,
        MAX_WORKFLOW_AI_REPAIR_ATTEMPTS,
    );
    assert!(repair.contains(workflow_schema_contract()));
    assert!(!repair.contains("## Clarifying Questions"));
    assert!(repair.contains("Never ask clarifying questions"));
}
