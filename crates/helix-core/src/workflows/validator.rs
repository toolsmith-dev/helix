use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;

use crate::acp::protocol::SessionConfigOption;
use crate::db::Db;
use crate::models::AgentConnection;
use crate::service::{self, AgentRefError};
use crate::teamwork::TeamRoleConfig;

use super::bindings::{
    build_binding_layers, config_options_from_json, find_preset_role, find_workflow_role_binding,
    normalize_role_key, resolve_binding_layers, resolve_loop_actor_role, resolve_step_role,
    AgentBindingLayer, BindingLayerRequest, BindingSource, ModelStatus, DEFAULT_IMPLEMENTER_ROLE,
    DEFAULT_REVIEWER_ROLE,
};
use super::compiler::find_preset_by_ref;
use super::parser::parse_workflow;
use super::webhooks::{
    normalize_replay_window_seconds, normalize_workflow_webhook_auth_mode, validate_json_path,
};
use super::schema::{
    is_valid_identifier, validate_workflow_slug, CheckExpectation, WorkflowDefinition,
    WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowInputType,
    WorkflowOutputField, WorkflowOutputType, WorkflowStep, WorkflowStepKind,
    WorkflowValidationDiagnostic, WorkflowValidationResult, MAX_LOOP_ITERATIONS,
    MIN_LOOP_ITERATIONS, WORKFLOW_API_VERSION,
};

pub fn validate_workflow(
    raw_content: &str,
    format: Option<WorkflowFormat>,
) -> WorkflowValidationResult {
    match parse_workflow(raw_content, format) {
        Err(err) => WorkflowValidationResult {
            valid: false,
            diagnostics: err.diagnostics,
            definition: None,
        },
        Ok(parsed) => {
            let diagnostics = validate_definition_with_lines(&parsed.definition, &parsed.line_map);
            let valid = !diagnostics
                .iter()
                .any(|d| d.severity == WorkflowDiagnosticSeverity::Error);
            WorkflowValidationResult {
                valid,
                diagnostics,
                definition: Some(parsed.definition),
            }
        }
    }
}

pub fn validate_definition(def: &WorkflowDefinition) -> Vec<WorkflowValidationDiagnostic> {
    validate_definition_with_lines(def, &HashMap::new())
}

pub fn validate_definition_with_lines(
    def: &WorkflowDefinition,
    line_map: &HashMap<String, usize>,
) -> Vec<WorkflowValidationDiagnostic> {
    let mut diags = Vec::new();

    // 1. Top-level metadata
    if def.api_version.trim() != WORKFLOW_API_VERSION {
        push_err(
            &mut diags,
            line_map,
            "apiVersion",
            "INVALID_API_VERSION",
            format!(
                "Unsupported apiVersion '{}'; expected '{}'",
                def.api_version, WORKFLOW_API_VERSION
            ),
        );
    }

    if let Err(msg) = validate_workflow_slug(def.id.trim()) {
        push_err(&mut diags, line_map, "id", "INVALID_WORKFLOW_ID", msg);
    }

    if def.name.trim().is_empty() {
        push_err(
            &mut diags,
            line_map,
            "name",
            "MISSING_WORKFLOW_NAME",
            "Workflow 'name' cannot be empty".to_string(),
        );
    }

    if def.version < 1 {
        push_err(
            &mut diags,
            line_map,
            "version",
            "INVALID_WORKFLOW_VERSION",
            "Workflow 'version' must be >= 1".to_string(),
        );
    }

    if let Some(ref team) = def.team {
        if let Some(max_p) = team.max_parallel_workers {
            if !(1..=8).contains(&max_p) {
                push_err(
                    &mut diags,
                    line_map,
                    "team.maxParallelWorkers",
                    "INVALID_MAX_PARALLEL_WORKERS",
                    format!(
                        "team.maxParallelWorkers must be between 1 and 8 (got {})",
                        max_p
                    ),
                );
            }
        }
    }

    // 1b. Workflow-level role bindings (identifier keys + normalized collisions)
    let mut normalized_role_keys: HashMap<String, String> = HashMap::new();
    for role_key in def.roles.keys() {
        let role_path = format!("roles.{}", role_key);
        if !is_valid_identifier(role_key) {
            push_err(
                &mut diags,
                line_map,
                &role_path,
                "INVALID_ROLE_KEY",
                format!(
                    "Role key '{}' must start with a letter or '_' and contain only letters, digits, '_', or '-'",
                    role_key
                ),
            );
            continue;
        }
        let normalized = normalize_role_key(role_key);
        if let Some(previous) = normalized_role_keys.get(&normalized) {
            push_err(
                &mut diags,
                line_map,
                &role_path,
                "DUPLICATE_ROLE_KEY",
                format!(
                    "Role key '{}' conflicts with '{}' after normalization ('{}')",
                    role_key, previous, normalized
                ),
            );
        } else {
            normalized_role_keys.insert(normalized, role_key.clone());
        }
    }

    // 2. Inputs validation
    let mut primary_inputs: Vec<String> = Vec::new();
    for (input_name, spec) in &def.inputs {
        let base_path = format!("inputs.{}", input_name);
        if !is_valid_identifier(input_name) {
            push_err(
                &mut diags,
                line_map,
                &base_path,
                "INVALID_INPUT_NAME",
                format!(
                    "Input name '{}' must start with a letter or '_' and contain only letters, digits, '_', or '-'",
                    input_name
                ),
            );
        }
        if spec.primary {
            primary_inputs.push(input_name.clone());
        }
        if spec.input_type == WorkflowInputType::Enum {
            if spec.values.is_empty() {
                push_err(
                    &mut diags,
                    line_map,
                    &format!("{}.values", base_path),
                    "EMPTY_ENUM_VALUES",
                    format!("Enum input '{}' must define at least one allowed value", input_name),
                );
            } else if let Some(ref default_val) = spec.default {
                match default_val.as_str() {
                    Some(s) if spec.values.iter().any(|v| v == s) => {}
                    _ => push_err(
                        &mut diags,
                        line_map,
                        &format!("{}.default", base_path),
                        "INVALID_INPUT_DEFAULT",
                        format!(
                            "Default value for enum input '{}' must be one of {:?}",
                            input_name, spec.values
                        ),
                    ),
                }
            }
        } else if let Some(ref default_val) = spec.default {
            let compatible = match spec.input_type {
                WorkflowInputType::String | WorkflowInputType::Text => default_val.is_string(),
                WorkflowInputType::Boolean => default_val.is_boolean(),
                WorkflowInputType::Number => default_val.is_number(),
                WorkflowInputType::Enum => true,
            };
            if !compatible && !matches!(default_val, Value::Null) {
                push_err(
                    &mut diags,
                    line_map,
                    &format!("{}.default", base_path),
                    "INVALID_INPUT_DEFAULT",
                    format!(
                        "Default value for input '{}' does not match declared type '{:?}'",
                        input_name, spec.input_type
                    ),
                );
            }
        }
    }

    if primary_inputs.len() > 1 {
        for name in primary_inputs.iter().skip(1) {
            push_err(
                &mut diags,
                line_map,
                &format!("inputs.{}.primary", name),
                "MULTIPLE_PRIMARY_INPUTS",
                format!(
                    "At most one input may be marked primary: true (found: {})",
                    primary_inputs.join(", ")
                ),
            );
        }
    }

    // 2b. Declarative triggers.webhook & trigger inputMapping validation
    if let Some(ref wh) = def.triggers.webhook {
        if let Some(ref mode) = wh.auth_mode {
            if let Err(msg) = normalize_workflow_webhook_auth_mode(mode) {
                push_err(
                    &mut diags,
                    line_map,
                    "triggers.webhook.authMode",
                    "INVALID_WEBHOOK_AUTH_MODE",
                    msg,
                );
            }
        }
        if let Some(window) = wh.replay_window_seconds {
            if let Err(msg) = normalize_replay_window_seconds(Some(window)) {
                push_err(
                    &mut diags,
                    line_map,
                    "triggers.webhook.replayWindowSeconds",
                    "INVALID_WEBHOOK_REPLAY_WINDOW",
                    msg,
                );
            }
        }
        for (target_input, expr) in &wh.input_mapping {
            let map_path = format!("triggers.webhook.inputMapping.{}", target_input);
            if !def.inputs.contains_key(target_input) {
                push_err(
                    &mut diags,
                    line_map,
                    &map_path,
                    "UNKNOWN_WEBHOOK_INPUT_TARGET",
                    format!(
                        "Webhook inputMapping target '{}' is not declared in workflow inputs",
                        target_input
                    ),
                );
            }
            if let Err(msg) = validate_json_path(expr) {
                push_err(
                    &mut diags,
                    line_map,
                    &map_path,
                    "INVALID_WEBHOOK_JSONPATH",
                    format!(
                        "Invalid webhook inputMapping expression '{}' for '{}': {}",
                        expr, target_input, msg
                    ),
                );
            }
        }
        if let Some(ref filter) = wh.filter_rules {
            for (ri, rule) in filter.rules.iter().enumerate() {
                let rule_path = format!("triggers.webhook.filterRules.rules[{}]", ri);
                if let Err(msg) = validate_json_path(&rule.path) {
                    push_err(
                        &mut diags,
                        line_map,
                        &format!("{}.path", rule_path),
                        "INVALID_WEBHOOK_FILTER_PATH",
                        format!("Invalid webhook filter rule path '{}': {}", rule.path, msg),
                    );
                }
                match rule.operator.trim().to_ascii_lowercase().as_str() {
                    "equals" | "not_equals" | "contains" | "starts_with" | "exists" | "in" => {}
                    other => push_err(
                        &mut diags,
                        line_map,
                        &format!("{}.operator", rule_path),
                        "INVALID_WEBHOOK_FILTER_OPERATOR",
                        format!(
                            "Invalid webhook filter operator '{}'; expected 'equals', 'not_equals', 'contains', 'starts_with', 'exists', or 'in'",
                            other
                        ),
                    ),
                }
            }
        }
    }
    for (ti, trigger) in def.triggers.items.iter().enumerate() {
        if trigger.trigger_type.eq_ignore_ascii_case("webhook") {
            for (target_input, expr) in &trigger.inputs_map {
                let map_path = format!("triggers[{}].inputsMap.{}", ti, target_input);
                if !def.inputs.contains_key(target_input) {
                    push_err(
                        &mut diags,
                        line_map,
                        &map_path,
                        "UNKNOWN_WEBHOOK_INPUT_TARGET",
                        format!(
                            "Webhook trigger inputsMap target '{}' is not declared in workflow inputs",
                            target_input
                        ),
                    );
                }
                if let Err(msg) = validate_json_path(expr) {
                    push_err(
                        &mut diags,
                        line_map,
                        &map_path,
                        "INVALID_WEBHOOK_JSONPATH",
                        format!(
                            "Invalid webhook inputsMap expression '{}' for '{}': {}",
                            expr, target_input, msg
                        ),
                    );
                }
            }
        }
    }

    // 3. Stages & step ID indexing
    if def.stages.is_empty() {
        push_err(
            &mut diags,
            line_map,
            "stages",
            "EMPTY_STAGES",
            "Workflow must define at least one stage".to_string(),
        );
        return diags;
    }

    #[derive(Clone)]
    struct StepMeta {
        stage_idx: usize,
        path: String,
        allowed_outputs: HashSet<String>,
    }

    let mut seen_stages: HashSet<String> = HashSet::new();
    let mut step_index: HashMap<String, StepMeta> = HashMap::new();

    for (si, stage) in def.stages.iter().enumerate() {
        let stage_path = format!("stages[{}]", si);
        let stage_id = stage.id.trim();
        if stage_id.is_empty() {
            push_err(
                &mut diags,
                line_map,
                &format!("{}.id", stage_path),
                "EMPTY_STAGE_ID",
                format!("Stage at index {} is missing a non-empty 'id'", si),
            );
        } else {
            if !is_valid_identifier(stage_id) {
                push_err(
                    &mut diags,
                    line_map,
                    &format!("{}.id", stage_path),
                    "INVALID_STAGE_ID",
                    format!(
                        "Stage id '{}' must start with a letter or '_' and contain only letters, digits, '_', or '-'",
                        stage_id
                    ),
                );
            }
            if !seen_stages.insert(stage_id.to_string()) {
                push_err(
                    &mut diags,
                    line_map,
                    &format!("{}.id", stage_path),
                    "DUPLICATE_STAGE_ID",
                    format!("Duplicate stage id '{}'", stage_id),
                );
            }
        }

        if stage.name.trim().is_empty() {
            push_err(
                &mut diags,
                line_map,
                &format!("{}.name", stage_path),
                "MISSING_STAGE_NAME",
                format!("Stage '{}' must define a non-empty 'name'", stage_id),
            );
        }

        if stage.steps.is_empty() {
            push_err(
                &mut diags,
                line_map,
                &format!("{}.steps", stage_path),
                "EMPTY_STAGE_STEPS",
                format!("Stage '{}' must contain at least one step", stage_id),
            );
        }

        for (ti, step) in stage.steps.iter().enumerate() {
            let step_path = format!("{}.steps[{}]", stage_path, ti);
            let step_id = step.id.trim();
            if step_id.is_empty() {
                push_err(
                    &mut diags,
                    line_map,
                    &format!("{}.id", step_path),
                    "EMPTY_STEP_ID",
                    format!(
                        "Step at index {} in stage '{}' is missing a non-empty 'id'",
                        ti, stage_id
                    ),
                );
            } else {
                if !is_valid_identifier(step_id) {
                    push_err(
                        &mut diags,
                        line_map,
                        &format!("{}.id", step_path),
                        "INVALID_STEP_ID",
                        format!(
                            "Step id '{}' must start with a letter or '_' and contain only letters, digits, '_', or '-'",
                            step_id
                        ),
                    );
                }
                if step_index.contains_key(step_id) {
                    push_err(
                        &mut diags,
                        line_map,
                        &format!("{}.id", step_path),
                        "DUPLICATE_STEP_ID",
                        format!("Duplicate step id '{}'", step_id),
                    );
                } else {
                    let allowed_outputs = compute_allowed_step_outputs(step);
                    step_index.insert(
                        step_id.to_string(),
                        StepMeta {
                            stage_idx: si,
                            path: step_path.clone(),
                            allowed_outputs,
                        },
                    );
                }
            }

            if step.title.trim().is_empty() {
                push_err(
                    &mut diags,
                    line_map,
                    &format!("{}.title", step_path),
                    "MISSING_STEP_TITLE",
                    format!("Step '{}' must define a non-empty 'title'", step_id),
                );
            }
        }
    }

    // 4. Per-step kind-specific validation and dependsOn references
    let mut explicit_deps: HashMap<String, Vec<String>> = HashMap::new();

    for (si, stage) in def.stages.iter().enumerate() {
        for (ti, step) in stage.steps.iter().enumerate() {
            let step_path = format!("stages[{}].steps[{}]", si, ti);
            let step_id = step.id.trim();

            validate_output_schema(
                &step.outputs,
                &format!("{}.outputs", step_path),
                line_map,
                &mut diags,
            );

            // dependsOn references
            let mut valid_deps = Vec::new();
            for dep in &step.depends_on {
                let d = dep.trim();
                if d.is_empty() {
                    continue;
                }
                if d == step_id {
                    push_err(
                        &mut diags,
                        line_map,
                        &format!("{}.dependsOn", step_path),
                        "SELF_DEPENDENCY",
                        format!("Step '{}' cannot depend on itself", step_id),
                    );
                } else if !step_index.contains_key(d) {
                    push_err(
                        &mut diags,
                        line_map,
                        &format!("{}.dependsOn", step_path),
                        "UNKNOWN_DEPENDS_ON",
                        format!("Step '{}' depends on unknown step '{}'", step_id, d),
                    );
                } else {
                    valid_deps.push(d.to_string());
                }
            }
            if !step_id.is_empty() {
                explicit_deps.insert(step_id.to_string(), valid_deps);
            }

            match step.kind {
                WorkflowStepKind::Agent => {
                    if step.prompt.as_deref().map(str::trim).unwrap_or("").is_empty() {
                        push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.prompt", step_path),
                            "MISSING_STEP_PROMPT",
                            format!("Agent step '{}' must define a non-empty 'prompt'", step_id),
                        );
                    }
                }
                WorkflowStepKind::Check => {
                    if step
                        .command
                        .as_deref()
                        .map(str::trim)
                        .unwrap_or("")
                        .is_empty()
                    {
                        push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.command", step_path),
                            "MISSING_CHECK_COMMAND",
                            format!(
                                "Shell check step '{}' must define a non-empty 'command'",
                                step_id
                            ),
                        );
                    }
                    match step.expect {
                        None => push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.expect", step_path),
                            "MISSING_CHECK_EXPECT",
                            format!(
                                "Shell check step '{}' must specify 'expect' ('exit_0', 'exit_nonzero', or 'output_matches')",
                                step_id
                            ),
                        ),
                        Some(CheckExpectation::OutputMatches) => {
                            if step
                                .pattern
                                .as_deref()
                                .map(str::trim)
                                .unwrap_or("")
                                .is_empty()
                            {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.pattern", step_path),
                                    "MISSING_CHECK_PATTERN",
                                    format!(
                                        "Shell check step '{}' with expect: output_matches must define a non-empty 'pattern'",
                                        step_id
                                    ),
                                );
                            }
                        }
                        Some(CheckExpectation::Exit0 | CheckExpectation::ExitNonzero) => {}
                    }
                    if step.timeout_seconds == Some(0) {
                        push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.timeoutSeconds", step_path),
                            "INVALID_TIMEOUT",
                            format!(
                                "Step '{}' timeoutSeconds must be greater than 0",
                                step_id
                            ),
                        );
                    }
                    if let Some(ref on_fail) = step.on_fail {
                        if let Some(ref route_to) = on_fail.route_to {
                            let target = route_to.trim();
                            if target.is_empty() || !step_index.contains_key(target) {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.onFail.routeTo", step_path),
                                    "INVALID_ROUTE_TO_TARGET",
                                    format!(
                                        "Step '{}' onFail.routeTo references unknown step '{}'",
                                        step_id, target
                                    ),
                                );
                            } else if target == step_id {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.onFail.routeTo", step_path),
                                    "SELF_ROUTE_TO",
                                    format!(
                                        "Step '{}' onFail.routeTo cannot route back to itself",
                                        step_id
                                    ),
                                );
                            }
                        }
                        if let Some(max_iter) = on_fail.max_iterations {
                            if !(MIN_LOOP_ITERATIONS..=MAX_LOOP_ITERATIONS).contains(&max_iter) {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.onFail.maxIterations", step_path),
                                    "INVALID_LOOP_MAX_ITERATIONS",
                                    format!(
                                        "Step '{}' onFail.maxIterations must be between {} and {} (got {})",
                                        step_id, MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS, max_iter
                                    ),
                                );
                            }
                        }
                        if let Some(ref action) = on_fail.action {
                            if !matches!(action.as_str(), "fail" | "human_gate" | "continue") {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.onFail.action", step_path),
                                    "INVALID_ON_FAIL_ACTION",
                                    format!(
                                        "Invalid onFail.action '{}'; expected 'fail', 'human_gate', or 'continue'",
                                        action
                                    ),
                                );
                            }
                        }
                    }
                }
                WorkflowStepKind::HumanGate => {
                    if step.prompt.as_deref().map(str::trim).unwrap_or("").is_empty() {
                        push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.prompt", step_path),
                            "MISSING_STEP_PROMPT",
                            format!(
                                "Human gate step '{}' must define a non-empty 'prompt'",
                                step_id
                            ),
                        );
                    }
                    if step.timeout_hours == Some(0) {
                        push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.timeoutHours", step_path),
                            "INVALID_TIMEOUT",
                            format!("Human gate step '{}' timeoutHours must be > 0", step_id),
                        );
                    }
                    if let Some(ref actions) = step.actions {
                        if let Some(ref approve) = actions.approve {
                            if let Some(ref next) = approve.next {
                                if !matches!(next.as_str(), "continue" | "cancel" | "fail") {
                                    push_err(
                                        &mut diags,
                                        line_map,
                                        &format!("{}.actions.approve.next", step_path),
                                        "INVALID_GATE_ACTION_NEXT",
                                        format!(
                                            "Invalid human_gate approve.next '{}'; expected 'continue', 'cancel', or 'fail'",
                                            next
                                        ),
                                    );
                                }
                            }
                        }
                        if let Some(ref reject) = actions.reject {
                            if let Some(ref next) = reject.next {
                                if !matches!(next.as_str(), "continue" | "cancel" | "fail") {
                                    push_err(
                                        &mut diags,
                                        line_map,
                                        &format!("{}.actions.reject.next", step_path),
                                        "INVALID_GATE_ACTION_NEXT",
                                        format!(
                                            "Invalid human_gate reject.next '{}'; expected 'continue', 'cancel', or 'fail'",
                                            next
                                        ),
                                    );
                                }
                            }
                        }
                        if let Some(ref rework) = actions.rework {
                            if let Some(ref route_to) = rework.route_to {
                                let target = route_to.trim();
                                if target.is_empty() || !step_index.contains_key(target) {
                                    push_err(
                                        &mut diags,
                                        line_map,
                                        &format!("{}.actions.rework.routeTo", step_path),
                                        "INVALID_ROUTE_TO_TARGET",
                                        format!(
                                            "Human gate '{}' actions.rework.routeTo references unknown step '{}'",
                                            step_id, target
                                        ),
                                    );
                                } else if target == step_id {
                                    push_err(
                                        &mut diags,
                                        line_map,
                                        &format!("{}.actions.rework.routeTo", step_path),
                                        "SELF_ROUTE_TO",
                                        format!(
                                            "Human gate '{}' actions.rework.routeTo cannot target itself",
                                            step_id
                                        ),
                                    );
                                }
                            }
                        }
                    }
                }
                WorkflowStepKind::Loop => {
                    match step.max_iterations {
                        None => push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.maxIterations", step_path),
                            "MISSING_LOOP_MAX_ITERATIONS",
                            format!(
                                "Loop step '{}' must specify 'maxIterations' between {} and {}",
                                step_id, MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS
                            ),
                        ),
                        Some(n) if !(MIN_LOOP_ITERATIONS..=MAX_LOOP_ITERATIONS).contains(&n) => {
                            push_err(
                                &mut diags,
                                line_map,
                                &format!("{}.maxIterations", step_path),
                                "INVALID_LOOP_MAX_ITERATIONS",
                                format!(
                                    "Loop step '{}' maxIterations must be between {} and {} (got {})",
                                    step_id, MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS, n
                                ),
                            );
                        }
                        Some(_) => {}
                    }

                    match step.evaluator {
                        None => push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.evaluator", step_path),
                            "MISSING_LOOP_EVALUATOR",
                            format!("Loop step '{}' must define an 'evaluator' spec", step_id),
                        ),
                        Some(ref ev) => {
                            if ev.prompt.trim().is_empty() {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.evaluator.prompt", step_path),
                                    "MISSING_STEP_PROMPT",
                                    format!(
                                        "Loop step '{}' evaluator must define a non-empty 'prompt'",
                                        step_id
                                    ),
                                );
                            }
                            validate_output_schema(
                                &ev.outputs,
                                &format!("{}.evaluator.outputs", step_path),
                                line_map,
                                &mut diags,
                            );
                        }
                    }

                    match step.optimizer {
                        None => push_err(
                            &mut diags,
                            line_map,
                            &format!("{}.optimizer", step_path),
                            "MISSING_LOOP_OPTIMIZER",
                            format!(
                                "Loop step '{}' must define an 'optimizer' (or 'fixer') spec",
                                step_id
                            ),
                        ),
                        Some(ref opt) => {
                            if opt.prompt.trim().is_empty() {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.optimizer.prompt", step_path),
                                    "MISSING_STEP_PROMPT",
                                    format!(
                                        "Loop step '{}' optimizer/fixer must define a non-empty 'prompt'",
                                        step_id
                                    ),
                                );
                            }
                            validate_output_schema(
                                &opt.outputs,
                                &format!("{}.optimizer.outputs", step_path),
                                line_map,
                                &mut diags,
                            );
                        }
                    }

                    if let Some(ref pfc) = step.post_fix_check {
                        if pfc.command.trim().is_empty() {
                            push_err(
                                &mut diags,
                                line_map,
                                &format!("{}.postFixCheck.command", step_path),
                                "MISSING_CHECK_COMMAND",
                                format!(
                                    "Loop step '{}' postFixCheck must define a non-empty 'command'",
                                    step_id
                                ),
                            );
                        }
                        match pfc.expect {
                            None => push_err(
                                &mut diags,
                                line_map,
                                &format!("{}.postFixCheck.expect", step_path),
                                "MISSING_CHECK_EXPECT",
                                format!(
                                    "Loop step '{}' postFixCheck must specify 'expect' ('exit_0', 'exit_nonzero', or 'output_matches')",
                                    step_id
                                ),
                            ),
                            Some(CheckExpectation::OutputMatches) => {
                                if pfc
                                    .pattern
                                    .as_deref()
                                    .map(str::trim)
                                    .unwrap_or("")
                                    .is_empty()
                                {
                                    push_err(
                                        &mut diags,
                                        line_map,
                                        &format!("{}.postFixCheck.pattern", step_path),
                                        "MISSING_CHECK_PATTERN",
                                        format!(
                                            "Loop step '{}' postFixCheck with expect: output_matches must define a non-empty 'pattern'",
                                            step_id
                                        ),
                                    );
                                }
                            }
                            Some(CheckExpectation::Exit0 | CheckExpectation::ExitNonzero) => {}
                        }
                        if pfc.timeout_seconds == Some(0) {
                            push_err(
                                &mut diags,
                                line_map,
                                &format!("{}.postFixCheck.timeoutSeconds", step_path),
                                "INVALID_TIMEOUT",
                                format!(
                                    "Loop step '{}' postFixCheck timeoutSeconds must be > 0",
                                    step_id
                                ),
                            );
                        }
                    }
                }
            }
        }
    }

    // 5. DAG Acyclicity check (explicit dependsOn + combined stage ordering graph)
    let mut cycle_detected = false;
    if let Some((a, b)) = detect_cycle(&explicit_deps) {
        cycle_detected = true;
        let path = step_index
            .get(&a)
            .map(|m| format!("{}.dependsOn", m.path))
            .unwrap_or_else(|| "stages".to_string());
        push_err(
            &mut diags,
            line_map,
            &path,
            "DEPENDENCY_CYCLE",
            format!(
                "Dependency cycle detected involving steps '{}' and '{}' (use an explicit 'loop' step for bounded cycles)",
                a, b
            ),
        );
    }

    if !cycle_detected {
        let mut combined_deps = explicit_deps.clone();
        let mut prev_stage_ids: Vec<String> = Vec::new();
        for stage in &def.stages {
            let current_stage_ids: Vec<String> = stage
                .steps
                .iter()
                .map(|s| s.id.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !prev_stage_ids.is_empty() {
                for sid in &current_stage_ids {
                    let entry = combined_deps.entry(sid.clone()).or_default();
                    for prev_id in &prev_stage_ids {
                        if !entry.contains(prev_id) {
                            entry.push(prev_id.clone());
                        }
                    }
                }
            }
            if !current_stage_ids.is_empty() {
                prev_stage_ids = current_stage_ids;
            }
        }
        if let Some((a, b)) = detect_cycle(&combined_deps) {
            let path = step_index
                .get(&a)
                .map(|m| format!("{}.dependsOn", m.path))
                .unwrap_or_else(|| "stages".to_string());
            push_err(
                &mut diags,
                line_map,
                &path,
                "DEPENDENCY_CYCLE",
                format!(
                    "Stage ordering and dependsOn form a cycle involving steps '{}' and '{}'",
                    a, b
                ),
            );
        }
    }

    // 6. Template expression & schema reference validation (${{ ... }})
    let step_lookup: HashMap<String, (usize, HashSet<String>)> = step_index
        .iter()
        .map(|(k, v)| (k.clone(), (v.stage_idx, v.allowed_outputs.clone())))
        .collect();

    for (si, stage) in def.stages.iter().enumerate() {
        for (ti, step) in stage.steps.iter().enumerate() {
            let step_path = format!("stages[{}].steps[{}]", si, ti);
            let step_id = step.id.trim();
            let evaluator_outputs: HashSet<String> = step
                .evaluator
                .as_ref()
                .map(|ev| ev.outputs.keys().cloned().collect())
                .unwrap_or_default();

            let ctx = TemplateValidationCtx {
                def,
                current_step_id: step_id,
                current_stage_idx: si,
                in_loop: step.kind == WorkflowStepKind::Loop,
                loop_evaluator_outputs: &evaluator_outputs,
                step_lookup: &step_lookup,
                explicit_deps: &explicit_deps,
                line_map,
            };

            if let Some(ref when_expr) = step.when {
                validate_template_string(
                    when_expr,
                    &format!("{}.when", step_path),
                    &ctx,
                    &mut diags,
                );
            }
            if let Some(ref pass_when_expr) = step.pass_when {
                validate_guard_expression(
                    pass_when_expr,
                    &format!("{}.passWhen", step_path),
                    &ctx,
                    &mut diags,
                );
            }
            if let Some(ref prompt) = step.prompt {
                validate_template_string(
                    prompt,
                    &format!("{}.prompt", step_path),
                    &ctx,
                    &mut diags,
                );
            }
            if let Some(ref ac) = step.acceptance_criteria {
                validate_template_string(
                    ac,
                    &format!("{}.acceptanceCriteria", step_path),
                    &ctx,
                    &mut diags,
                );
            }
            if let Some(ref cmd) = step.command {
                validate_template_string(
                    cmd,
                    &format!("{}.command", step_path),
                    &ctx,
                    &mut diags,
                );
            }
            for (ai, art) in step.preview_artifacts.iter().enumerate() {
                validate_template_string(
                    art,
                    &format!("{}.previewArtifacts[{}]", step_path, ai),
                    &ctx,
                    &mut diags,
                );
            }
            if let Some(ref ev) = step.evaluator {
                validate_template_string(
                    &ev.prompt,
                    &format!("{}.evaluator.prompt", step_path),
                    &ctx,
                    &mut diags,
                );
            }
            if let Some(ref opt) = step.optimizer {
                validate_template_string(
                    &opt.prompt,
                    &format!("{}.optimizer.prompt", step_path),
                    &ctx,
                    &mut diags,
                );
            }
            if let Some(ref pfc) = step.post_fix_check {
                validate_template_string(
                    &pfc.command,
                    &format!("{}.postFixCheck.command", step_path),
                    &ctx,
                    &mut diags,
                );
                if let Some(ref pat) = pfc.pattern {
                    validate_template_string(
                        pat,
                        &format!("{}.postFixCheck.pattern", step_path),
                        &ctx,
                        &mut diags,
                    );
                }
            }
        }
    }

    diags
}

fn compute_allowed_step_outputs(step: &WorkflowStep) -> HashSet<String> {
    let mut set: HashSet<String> = step.outputs.keys().cloned().collect();
    match step.kind {
        WorkflowStepKind::Check => {
            for builtin in [
                "exit_code",
                "stdout_tail",
                "stderr_tail",
                "duration_ms",
                "passed",
            ] {
                set.insert(builtin.to_string());
            }
        }
        WorkflowStepKind::HumanGate => {
            for builtin in ["decision", "note"] {
                set.insert(builtin.to_string());
            }
        }
        WorkflowStepKind::Loop => {
            for builtin in [
                "verdict",
                "findings",
                "iterations",
                "iterationsUsed",
                "iterations_used",
                "history",
            ] {
                set.insert(builtin.to_string());
            }
            if let Some(ref ev) = step.evaluator {
                for k in ev.outputs.keys() {
                    set.insert(k.clone());
                }
            }
        }
        WorkflowStepKind::Agent => {}
    }
    set
}

fn validate_output_schema(
    outputs: &BTreeMap<String, WorkflowOutputField>,
    base_path: &str,
    line_map: &HashMap<String, usize>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    for (name, field) in outputs {
        let field_path = format!("{}.{}", base_path, name);
        if !is_valid_identifier(name) {
            push_err(
                diags,
                line_map,
                &field_path,
                "INVALID_OUTPUT_NAME",
                format!("Output field name '{}' is not a valid identifier", name),
            );
        }
        if field.output_type == WorkflowOutputType::Enum && field.values.is_empty() {
            push_err(
                diags,
                line_map,
                &format!("{}.values", field_path),
                "EMPTY_OUTPUT_ENUM_VALUES",
                format!(
                    "Enum output field '{}' must define at least one allowed value",
                    name
                ),
            );
        }
    }
}

fn detect_cycle(adj: &HashMap<String, Vec<String>>) -> Option<(String, String)> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Color {
        White,
        Gray,
        Black,
    }

    let mut keys: Vec<&String> = adj.keys().collect();
    keys.sort();
    let mut color: HashMap<&str, Color> = keys.iter().map(|k| (k.as_str(), Color::White)).collect();

    fn dfs<'a>(
        node: &'a str,
        adj: &'a HashMap<String, Vec<String>>,
        color: &mut HashMap<&'a str, Color>,
    ) -> Option<(String, String)> {
        color.insert(node, Color::Gray);
        if let Some(deps) = adj.get(node) {
            for dep in deps {
                match color.get(dep.as_str()).copied().unwrap_or(Color::White) {
                    Color::Gray => return Some((node.to_string(), dep.clone())),
                    Color::White => {
                        if let Some(cycle) = dfs(dep.as_str(), adj, color) {
                            return Some(cycle);
                        }
                    }
                    Color::Black => {}
                }
            }
        }
        color.insert(node, Color::Black);
        None
    }

    for k in keys {
        if color.get(k.as_str()).copied() == Some(Color::White) {
            if let Some(cycle) = dfs(k.as_str(), adj, &mut color) {
                return Some(cycle);
            }
        }
    }
    None
}

struct TemplateValidationCtx<'a> {
    def: &'a WorkflowDefinition,
    current_step_id: &'a str,
    current_stage_idx: usize,
    in_loop: bool,
    loop_evaluator_outputs: &'a HashSet<String>,
    step_lookup: &'a HashMap<String, (usize, HashSet<String>)>,
    explicit_deps: &'a HashMap<String, Vec<String>>,
    line_map: &'a HashMap<String, usize>,
}

fn is_transitive_dep(
    start: &str,
    target: &str,
    explicit_deps: &HashMap<String, Vec<String>>,
) -> bool {
    let mut visited = HashSet::new();
    let mut stack = vec![start];
    while let Some(cur) = stack.pop() {
        if !visited.insert(cur) {
            continue;
        }
        if let Some(deps) = explicit_deps.get(cur) {
            for d in deps {
                if d == target {
                    return true;
                }
                stack.push(d.as_str());
            }
        }
    }
    false
}

fn validate_guard_expression(
    expr_text: &str,
    field_path: &str,
    ctx: &TemplateValidationCtx<'_>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let trimmed = expr_text.trim();
    if trimmed.is_empty() {
        push_err(
            diags,
            ctx.line_map,
            field_path,
            "EMPTY_TEMPLATE_EXPR",
            "Empty template expression in 'passWhen'".to_string(),
        );
        return;
    }
    if trimmed.contains("${{") {
        validate_template_string(expr_text, field_path, ctx, diags);
    } else {
        validate_template_expression(trimmed, field_path, ctx, diags);
    }
}

fn validate_template_string(
    text: &str,
    field_path: &str,
    ctx: &TemplateValidationCtx<'_>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let mut rest = text;
    while let Some(start) = rest.find("${{") {
        let after = &rest[start + 3..];
        let Some(end) = after.find("}}") else {
            push_err(
                diags,
                ctx.line_map,
                field_path,
                "UNCLOSED_TEMPLATE_EXPR",
                "Unclosed template expression '${{' missing matching '}}'".to_string(),
            );
            return;
        };
        let expr = after[..end].trim();
        if expr.is_empty() {
            push_err(
                diags,
                ctx.line_map,
                field_path,
                "EMPTY_TEMPLATE_EXPR",
                "Empty template expression '${{ }}'".to_string(),
            );
        } else {
            validate_template_expression(expr, field_path, ctx, diags);
        }
        rest = &after[end + 2..];
    }
}

fn extract_expression_identifiers(expr: &str) -> Vec<String> {
    let mut idents = Vec::new();
    let bytes = expr.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        // Skip single-quoted or double-quoted string literals
        if b == b'\'' || b == b'"' {
            let quote = b;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == quote {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric()
                    || bytes[i] == b'_'
                    || bytes[i] == b'-'
                    || bytes[i] == b'.')
            {
                i += 1;
            }
            let token = &expr[start..i];
            if !matches!(token, "true" | "false" | "null" | "and" | "or" | "not") {
                idents.push(token.to_string());
            }
            continue;
        }
        i += 1;
    }
    idents
}

fn validate_template_expression(
    expr: &str,
    field_path: &str,
    ctx: &TemplateValidationCtx<'_>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let idents = extract_expression_identifiers(expr);
    for token in idents {
        let parts: Vec<&str> = token.split('.').collect();
        match parts.first().copied().unwrap_or("") {
            "inputs" => {
                if parts.len() != 2 || parts[1].is_empty() {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "UNKNOWN_INPUT_REFERENCE",
                        format!(
                            "Invalid input reference '${{{{ {} }}}}'; expected 'inputs.<name>'",
                            token
                        ),
                    );
                } else if !ctx.def.inputs.contains_key(parts[1]) {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "UNKNOWN_INPUT_REFERENCE",
                        format!(
                            "Template references undeclared input '{}'",
                            parts[1]
                        ),
                    );
                }
            }
            "steps" => {
                if parts.len() < 4 || parts[2] != "outputs" || parts[1].is_empty() || parts[3].is_empty() {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "INVALID_STEP_REFERENCE",
                        format!(
                            "Invalid step output reference '${{{{ {} }}}}'; expected 'steps.<step_id>.outputs.<field>'",
                            token
                        ),
                    );
                    continue;
                }
                let ref_step_id = parts[1];
                let ref_field = parts[3];
                if ref_step_id == ctx.current_step_id {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "SELF_OUTPUT_REFERENCE",
                        format!(
                            "Step '{}' cannot reference its own output '{}'",
                            ctx.current_step_id, ref_field
                        ),
                    );
                    continue;
                }
                let Some((ref_stage_idx, allowed_outputs)) = ctx.step_lookup.get(ref_step_id) else {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "UNKNOWN_STEP_REFERENCE",
                        format!("Template references unknown step '{}'", ref_step_id),
                    );
                    continue;
                };
                let is_upstream = *ref_stage_idx < ctx.current_stage_idx
                    || is_transitive_dep(ctx.current_step_id, ref_step_id, ctx.explicit_deps);
                if !is_upstream {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "DOWNSTREAM_OUTPUT_REFERENCE",
                        format!(
                            "Step '{}' references output '{}' from non-upstream step '{}'",
                            ctx.current_step_id, ref_field, ref_step_id
                        ),
                    );
                    continue;
                }
                if !allowed_outputs.contains(ref_field) {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "UNKNOWN_OUTPUT_REFERENCE",
                        format!(
                            "Step '{}' does not declare output '{}'",
                            ref_step_id, ref_field
                        ),
                    );
                }
            }
            "run" => {
                if parts.len() != 2
                    || !matches!(
                        parts[1],
                        "id" | "integrationBranch"
                            | "artifactsDir"
                            | "workingDir"
                            | "workflowId"
                            | "workflowSlug"
                    )
                {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "UNKNOWN_RUN_REFERENCE",
                        format!(
                            "Unknown run reference '{}'; allowed: id, integrationBranch, artifactsDir, workingDir, workflowId, workflowSlug",
                            token
                        ),
                    );
                }
            }
            "loop" => {
                if !ctx.in_loop {
                    push_err(
                        diags,
                        ctx.line_map,
                        field_path,
                        "INVALID_LOOP_REFERENCE",
                        format!(
                            "Template reference '{}' is only valid inside a 'loop' step",
                            token
                        ),
                    );
                    continue;
                }
                if parts.len() == 2
                    && matches!(
                        parts[1],
                        "iteration"
                            | "maxIterations"
                            | "max_iterations"
                            | "previousFindings"
                            | "previous_findings"
                            | "previousCheckStderr"
                            | "previous_check_stderr"
                            | "lastCheckStderr"
                            | "last_check_stderr"
                            | "lastCheckExitCode"
                            | "last_check_exit_code"
                    )
                {
                    continue;
                }
                if parts.len() >= 3
                    && matches!(parts[1], "lastEvaluatorOutputs" | "last_evaluator_outputs")
                    && !parts[2].is_empty()
                {
                    if !ctx.loop_evaluator_outputs.is_empty()
                        && !ctx.loop_evaluator_outputs.contains(parts[2])
                    {
                        push_err(
                            diags,
                            ctx.line_map,
                            field_path,
                            "UNKNOWN_OUTPUT_REFERENCE",
                            format!(
                                "Loop evaluator does not declare output '{}'",
                                parts[2]
                            ),
                        );
                    }
                    continue;
                }
                if parts.len() == 3
                    && matches!(parts[1], "lastPostFixCheck" | "last_post_fix_check")
                    && matches!(
                        parts[2],
                        "exit_code"
                            | "exitCode"
                            | "stdout_tail"
                            | "stdoutTail"
                            | "stdout"
                            | "stderr_tail"
                            | "stderrTail"
                            | "stderr"
                            | "duration_ms"
                            | "durationMs"
                            | "passed"
                            | "timed_out"
                            | "timedOut"
                    )
                {
                    continue;
                }
                push_err(
                    diags,
                    ctx.line_map,
                    field_path,
                    "INVALID_LOOP_REFERENCE",
                    format!(
                        "Invalid loop reference '{}'; expected loop.iteration, loop.maxIterations, loop.previousFindings, loop.previousCheckStderr, loop.lastCheckStderr, loop.lastCheckExitCode, loop.lastEvaluatorOutputs.<field>, or loop.lastPostFixCheck.<field>",
                        token
                    ),
                );
            }
            other => {
                push_err(
                    diags,
                    ctx.line_map,
                    field_path,
                    "UNKNOWN_TEMPLATE_ROOT",
                    format!(
                        "Unknown template namespace '{}' in '{}'; expected inputs, steps, run, or loop",
                        other, token
                    ),
                );
            }
        }
    }
}

fn lookup_line(line_map: &HashMap<String, usize>, path: &str) -> Option<usize> {
    if let Some(&line) = line_map.get(path) {
        return Some(line);
    }
    let mut cur = path;
    while let Some(dot) = cur.rfind('.') {
        cur = &cur[..dot];
        if let Some(&line) = line_map.get(cur) {
            return Some(line);
        }
    }
    // Strip array index fallback e.g. previewArtifacts[0] -> previewArtifacts
    if let Some(bracket) = path.rfind('[') {
        let trimmed = &path[..bracket];
        if let Some(&line) = line_map.get(trimmed) {
            return Some(line);
        }
    }
    None
}

fn push_err(
    diags: &mut Vec<WorkflowValidationDiagnostic>,
    line_map: &HashMap<String, usize>,
    path: &str,
    code: &str,
    message: String,
) {
    diags.push(WorkflowValidationDiagnostic {
        path: path.to_string(),
        line: lookup_line(line_map, path),
        severity: WorkflowDiagnosticSeverity::Error,
        code: code.to_string(),
        message,
    });
}

fn push_warn(
    diags: &mut Vec<WorkflowValidationDiagnostic>,
    line_map: &HashMap<String, usize>,
    path: &str,
    code: &str,
    message: String,
) {
    diags.push(WorkflowValidationDiagnostic {
        path: path.to_string(),
        line: lookup_line(line_map, path),
        severity: WorkflowDiagnosticSeverity::Warning,
        code: code.to_string(),
        message,
    });
}

fn clean_opt_str(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

fn join_diag_path(base: &str, suffix: &str) -> String {
    if base.is_empty() {
        suffix.to_string()
    } else {
        format!("{}.{}", base, suffix)
    }
}

fn agent_label(agent: &AgentConnection) -> String {
    format!("{} ({})", agent.name.trim(), agent.id)
}

fn explicit_target_remote(raw: Option<&str>) -> Option<bool> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|target| !target.eq_ignore_ascii_case("local"))
}

/// Static target classification for validation (no run/session worker overrides):
/// loop actor target > parent step target > role target.
fn actor_target_is_remote(
    spec_target: Option<&str>,
    step_target: Option<&str>,
    role_target: Option<&str>,
) -> bool {
    if let Some(is_remote) = explicit_target_remote(spec_target) {
        return is_remote;
    }
    if let Some(is_remote) = explicit_target_remote(step_target) {
        return is_remote;
    }
    explicit_target_remote(role_target).unwrap_or(false)
}

async fn resolve_agent_ref_cached(
    db: &Db,
    raw_ref: &str,
    cache: &mut HashMap<String, Result<AgentConnection, AgentRefError>>,
) -> Result<AgentConnection, AgentRefError> {
    if let Some(cached) = cache.get(raw_ref) {
        return cached.clone();
    }
    let resolved = service::resolve_agent_connection_ref(db, raw_ref).await;
    cache.insert(raw_ref.to_string(), resolved.clone());
    resolved
}

fn emit_preset_agent_ref_error(
    diags: &mut Vec<WorkflowValidationDiagnostic>,
    line_map: &HashMap<String, usize>,
    preset_role: &str,
    err: &AgentRefError,
) {
    match err {
        AgentRefError::NotFound { reference } => push_err(
            diags,
            line_map,
            "team.preset",
            "UNKNOWN_AGENT_CONNECTION",
            format!(
                "Team preset role '{}' references unknown agent connection '{}'; use an agent connection id or exact connection name",
                preset_role, reference
            ),
        ),
        AgentRefError::Ambiguous {
            reference,
            matching_ids,
        } => push_err(
            diags,
            line_map,
            "team.preset",
            "AMBIGUOUS_AGENT_CONNECTION_NAME",
            format!(
                "Team preset role '{}' agent name '{}' matches multiple connections ({}); use the connection id instead",
                preset_role,
                reference,
                matching_ids.join(", ")
            ),
        ),
    }
}

fn emit_agent_ref_error_for_source(
    diags: &mut Vec<WorkflowValidationDiagnostic>,
    line_map: &HashMap<String, usize>,
    source: Option<&BindingSource>,
    step_base: &str,
    actor_base: &str,
    err: &AgentRefError,
) {
    if let Some(BindingSource::PresetRole(preset_role)) = source {
        emit_preset_agent_ref_error(diags, line_map, preset_role, err);
        return;
    }
    let path = match source {
        Some(BindingSource::Step) => join_diag_path(step_base, "agentConnectionId"),
        Some(BindingSource::LoopSpec) => join_diag_path(actor_base, "agentConnectionId"),
        Some(BindingSource::WorkflowRole(role_key)) => {
            format!("roles.{}.agentConnectionId", role_key)
        }
        Some(BindingSource::TeamDefaults) => "team.defaultAgentConnectionId".to_string(),
        _ => join_diag_path(step_base, "agentConnectionId"),
    };
    emit_agent_ref_error(diags, line_map, &path, err);
}

fn emit_agent_ref_error(
    diags: &mut Vec<WorkflowValidationDiagnostic>,
    line_map: &HashMap<String, usize>,
    path: &str,
    err: &AgentRefError,
) {
    match err {
        AgentRefError::NotFound { reference } => push_err(
            diags,
            line_map,
            path,
            "UNKNOWN_AGENT_CONNECTION",
            format!(
                "Agent connection '{}' was not found; use an agent connection id or exact connection name",
                reference
            ),
        ),
        AgentRefError::Ambiguous {
            reference,
            matching_ids,
        } => push_err(
            diags,
            line_map,
            path,
            "AMBIGUOUS_AGENT_CONNECTION_NAME",
            format!(
                "Agent connection name '{}' matches multiple connections ({}); use the connection id instead",
                reference,
                matching_ids.join(", ")
            ),
        ),
    }
}

async fn validate_explicit_agent_ref(
    db: &Db,
    raw_ref: Option<&str>,
    path: &str,
    line_map: &HashMap<String, usize>,
    ref_cache: &mut HashMap<String, Result<AgentConnection, AgentRefError>>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let Some(raw) = clean_opt_str(raw_ref) else {
        return;
    };
    if let Err(err) = resolve_agent_ref_cached(db, raw, ref_cache).await {
        emit_agent_ref_error(diags, line_map, path, &err);
    }
}

fn model_declaration_path(
    source: &BindingSource,
    from_config_key: Option<&str>,
    step_base: &str,
    actor_base: &str,
) -> String {
    let suffix = match from_config_key {
        Some(key) => format!("configOptions.{}", key),
        None => "model".to_string(),
    };
    match source {
        BindingSource::LoopSpec => join_diag_path(actor_base, &suffix),
        BindingSource::Step => join_diag_path(step_base, &suffix),
        BindingSource::WorkflowRole(role_key) => format!("roles.{}.{}", role_key, suffix),
        BindingSource::PresetRole(_) => "team.preset".to_string(),
        BindingSource::TeamDefaults => "team.defaultModel".to_string(),
        BindingSource::RunDefaults => {
            let base = if actor_base.is_empty() {
                step_base
            } else {
                actor_base
            };
            join_diag_path(base, &suffix)
        }
        BindingSource::RuntimeDefaults | BindingSource::AgentDefault => {
            join_diag_path(step_base, &suffix)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn validate_binding_layers_against_catalog(
    db: &Db,
    mut layers: Vec<AgentBindingLayer>,
    step_base: &str,
    actor_base: &str,
    line_map: &HashMap<String, usize>,
    ref_cache: &mut HashMap<String, Result<AgentConnection, AgentRefError>>,
    catalog_cache: &mut HashMap<String, Option<Vec<SessionConfigOption>>>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
    target_remote: bool,
) {
    // Remote worker agent ids and model catalogs belong to the remote peer. Treat the
    // actor's agent/model references as opaque remote values: no local lookup, no local
    // catalog validation, no canonicalization.
    if target_remote {
        return;
    }
    let pre = resolve_binding_layers(&layers, None);
    let mut resolved_agent: Option<AgentConnection> = None;
    if let Some(raw_agent) = pre.agent_connection_id.as_deref() {
        match resolve_agent_ref_cached(db, raw_agent, ref_cache).await {
            Ok(agent) => resolved_agent = Some(agent),
            Err(err) => {
                if matches!(
                    pre.agent_source,
                    Some(BindingSource::RuntimeDefaults | BindingSource::RunDefaults)
                ) {
                    // Stale runtime/session/project defaults fall through to executor fallback.
                } else {
                    emit_agent_ref_error_for_source(
                        diags,
                        line_map,
                        pre.agent_source.as_ref(),
                        step_base,
                        actor_base,
                        &err,
                    );
                    return;
                }
            }
        }
    }

    if let Some(agent) = &resolved_agent {
        if !catalog_cache.contains_key(&agent.id) {
            let loaded = service::load_agent_config_catalog_options(db, &agent.id).await;
            catalog_cache.insert(agent.id.clone(), loaded);
        }
        let defaults = config_options_from_json(&agent.default_config_options);
        if !defaults.is_empty() {
            layers.push(AgentBindingLayer::from_agent_defaults(&defaults));
        }
    }
    let catalog_ref = resolved_agent
        .as_ref()
        .and_then(|agent| catalog_cache.get(&agent.id))
        .and_then(|options| options.as_deref());
    let resolved = resolve_binding_layers(&layers, catalog_ref);

    let Some(raw_model) = resolved.explicit_model.as_deref() else {
        return;
    };
    let model_path = match resolved.model_source.as_ref() {
        Some(source) => model_declaration_path(
            source,
            resolved.model_source_config_key.as_deref(),
            step_base,
            actor_base,
        ),
        None => join_diag_path(step_base, "model"),
    };
    let Some(agent) = resolved_agent.as_ref() else {
        push_warn(
            diags,
            line_map,
            &model_path,
            "UNRESOLVED_DEFAULT_AGENT",
            format!(
                "Cannot validate model '{}' because no agent connection could be resolved from the workflow, team preset, or project defaults; runtime defaults will apply",
                raw_model
            ),
        );
        return;
    };
    let label = agent_label(agent);
    match &resolved.model_status {
        ModelStatus::Default | ModelStatus::Canonical { .. } => {}
        ModelStatus::CatalogUnavailable { raw } => push_warn(
            diags,
            line_map,
            &model_path,
            "AGENT_CATALOG_UNAVAILABLE",
            format!(
                "Agent {} has no cached model catalog yet; model '{}' was not validated and will be passed through as-is",
                label, raw
            ),
        ),
        ModelStatus::Unknown { raw, valid_values } => {
            let valid = if valid_values.is_empty() {
                "<none>".to_string()
            } else {
                valid_values.join(", ")
            };
            push_err(
                diags,
                line_map,
                &model_path,
                "UNKNOWN_MODEL",
                format!(
                    "Model '{}' is not available on agent {}. Valid models: {}",
                    raw, label, valid
                ),
            );
        }
        ModelStatus::OptionUnavailable { raw } => push_err(
            diags,
            line_map,
            &model_path,
            "MODEL_OPTION_UNAVAILABLE",
            format!(
                "Agent {} does not expose a model configuration option; remove model '{}' or choose an agent that supports model selection",
                label, raw
            ),
        ),
    }
}

/// Parses + validates a workflow against the database's agent connections and persisted
/// agent config catalogs. Static/precheck diagnostics are identical to the pure path; extra
/// catalog diagnostics are errors for unknown/ambiguous agents and unavailable models, and
/// warnings when a catalog has not been probed or default context cannot be resolved.
pub async fn validate_workflow_with_db(
    db: &Db,
    raw_content: &str,
    format: Option<WorkflowFormat>,
    project_id: Option<&str>,
) -> WorkflowValidationResult {
    match parse_workflow(raw_content, format) {
        Err(err) => WorkflowValidationResult {
            valid: false,
            diagnostics: err.diagnostics,
            definition: None,
        },
        Ok(parsed) => {
            let diagnostics =
                validate_definition_with_db(db, &parsed.definition, &parsed.line_map, project_id)
                    .await;
            let valid = !diagnostics
                .iter()
                .any(|d| d.severity == WorkflowDiagnosticSeverity::Error);
            WorkflowValidationResult {
                valid,
                diagnostics,
                definition: Some(parsed.definition),
            }
        }
    }
}

/// DB-aware definition validation: runs all static checks, then resolves declared agent
/// references and validates effective agent+model combinations against persisted catalogs.
pub async fn validate_definition_with_db(
    db: &Db,
    def: &WorkflowDefinition,
    line_map: &HashMap<String, usize>,
    project_id: Option<&str>,
) -> Vec<WorkflowValidationDiagnostic> {
    let mut diags = validate_definition_with_lines(def, line_map);
    let mut ref_cache: HashMap<String, Result<AgentConnection, AgentRefError>> = HashMap::new();
    let mut catalog_cache: HashMap<String, Option<Vec<SessionConfigOption>>> = HashMap::new();

    let project = match clean_opt_str(project_id) {
        Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
        None => None,
    };
    let project_default_agent_id = project
        .as_ref()
        .and_then(|p| clean_opt_str(p.default_agent_connection_id.as_deref()))
        .map(str::to_string);

    // 1. Resolve workflow default team preset (if any) for preset-role precedence layers.
    let preset_ref = clean_opt_str(def.team.as_ref().and_then(|t| t.preset.as_deref()))
        .map(str::to_string);
    let mut preset_roles: Vec<TeamRoleConfig> = Vec::new();
    if let Some(raw_preset) = preset_ref.as_deref() {
        match find_preset_by_ref(db, clean_opt_str(project_id), raw_preset).await {
            Some(preset) => {
                preset_roles = serde_json::from_str::<Vec<TeamRoleConfig>>(&preset.roles_json)
                    .unwrap_or_default();
            }
            None => {
                let has_agent_steps = def.stages.iter().any(|stage| {
                    stage.steps.iter().any(|step| {
                        step.kind == WorkflowStepKind::Agent
                            || (step.kind == WorkflowStepKind::Loop
                                && (step.evaluator.is_some() || step.optimizer.is_some()))
                    })
                });
                if has_agent_steps {
                    push_warn(
                        &mut diags,
                        line_map,
                        "team.preset",
                        "UNRESOLVED_TEAM_PRESET",
                        format!(
                            "Team preset '{}' could not be resolved; preset role agent/model bindings were not validated",
                            raw_preset
                        ),
                    );
                }
            }
        }
    }

    // Actual role consumers are agent steps and loop evaluator/optimizer substeps only.
    // Loop containers do not execute and must not make a remote-only role look local.
    let mut role_has_local_actor: HashSet<String> = HashSet::new();
    let mut role_has_remote_actor: HashSet<String> = HashSet::new();
    for stage in &def.stages {
        for step in &stage.steps {
            match step.kind {
                WorkflowStepKind::Agent => {
                    let role_key = resolve_step_role(step);
                    let preset_role = find_preset_role(&preset_roles, &role_key);
                    let target_remote = actor_target_is_remote(
                        None,
                        step.target_node_id.as_deref(),
                        preset_role.and_then(|r| r.target_node_id.as_deref()),
                    );
                    if target_remote {
                        role_has_remote_actor.insert(role_key);
                    } else {
                        role_has_local_actor.insert(role_key);
                    }
                }
                WorkflowStepKind::Loop => {
                    for (spec, default_role) in [
                        (step.evaluator.as_ref(), DEFAULT_REVIEWER_ROLE),
                        (step.optimizer.as_ref(), DEFAULT_IMPLEMENTER_ROLE),
                    ] {
                        let Some(spec) = spec else { continue };
                        let role_key = resolve_loop_actor_role(spec, step, default_role);
                        let preset_role = find_preset_role(&preset_roles, &role_key);
                        let target_remote = actor_target_is_remote(
                            spec.target_node_id.as_deref(),
                            step.target_node_id.as_deref(),
                            preset_role.and_then(|r| r.target_node_id.as_deref()),
                        );
                        if target_remote {
                            role_has_remote_actor.insert(role_key);
                        } else {
                            role_has_local_actor.insert(role_key);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    // 2. Effective per-actor resolution: loop substep > parent step > workflow roles[role]
    //    > preset role > run defaults (none at validation time) > team defaults
    //    > runtime project default > agent connection defaults. Remote-targeted actors are
    //    opaque remote references and are skipped by local agent/catalog validation.
    let mut used_roles: HashSet<String> = HashSet::new();
    let mut any_actor_checked = false;
    let mut has_local_actor = false;
    for (si, stage) in def.stages.iter().enumerate() {
        for (ti, step) in stage.steps.iter().enumerate() {
            let step_path = format!("stages[{}].steps[{}]", si, ti);
            match step.kind {
                WorkflowStepKind::Agent => {
                    any_actor_checked = true;
                    let role_key = resolve_step_role(step);
                    used_roles.insert(role_key.clone());
                    let workflow_role = find_workflow_role_binding(&def.roles, &role_key);
                    let preset_role = find_preset_role(&preset_roles, &role_key);
                    let target_remote = actor_target_is_remote(
                        None,
                        step.target_node_id.as_deref(),
                        preset_role.and_then(|r| r.target_node_id.as_deref()),
                    );
                    if !target_remote {
                        has_local_actor = true;
                    }
                    let layers = build_binding_layers(&BindingLayerRequest {
                        loop_spec: None,
                        step: Some(step),
                        workflow_role,
                        preset_role,
                        run_agent_connection_id: None,
                        run_config_options: None,
                        team_defaults: def.team.as_ref(),
                        runtime_agent_connection_id: if target_remote {
                            None
                        } else {
                            project_default_agent_id.as_deref()
                        },
                        runtime_config_options: None,
                        agent_default_config_options: None,
                    });
                    validate_binding_layers_against_catalog(
                        db,
                        layers,
                        &step_path,
                        &step_path,
                        line_map,
                        &mut ref_cache,
                        &mut catalog_cache,
                        &mut diags,
                        target_remote,
                    )
                    .await;
                }
                WorkflowStepKind::Loop => {
                    // Validate the loop container step binding too: the compiler resolves
                    // the parent loop task's own step layers even when evaluator/optimizer
                    // override them for their substeps.
                    any_actor_checked = true;
                    let container_role = clean_opt_str(step.role.as_deref())
                        .or_else(|| {
                            step.evaluator
                                .as_ref()
                                .and_then(|ev| clean_opt_str(ev.role.as_deref()))
                        })
                        .map(normalize_role_key)
                        .unwrap_or_else(|| DEFAULT_REVIEWER_ROLE.to_string());
                    used_roles.insert(container_role.clone());
                    let workflow_role =
                        find_workflow_role_binding(&def.roles, &container_role);
                    let preset_role = find_preset_role(&preset_roles, &container_role);
                    let container_static_remote = actor_target_is_remote(
                        None,
                        step.target_node_id.as_deref(),
                        preset_role.and_then(|r| r.target_node_id.as_deref()),
                    );
                    let mut actor_remotes = Vec::new();
                    for (spec, default_role) in [
                        (step.evaluator.as_ref(), DEFAULT_REVIEWER_ROLE),
                        (step.optimizer.as_ref(), DEFAULT_IMPLEMENTER_ROLE),
                    ] {
                        let Some(spec) = spec else { continue };
                        let actor_role =
                            resolve_loop_actor_role(spec, step, default_role);
                        let actor_preset_role =
                            find_preset_role(&preset_roles, &actor_role);
                        actor_remotes.push(actor_target_is_remote(
                            spec.target_node_id.as_deref(),
                            step.target_node_id.as_deref(),
                            actor_preset_role
                                .and_then(|r| r.target_node_id.as_deref()),
                        ));
                    }
                    let all_loop_actors_remote = !actor_remotes.is_empty()
                        && actor_remotes.iter().all(|r| *r);
                    let container_role_remote_only = role_has_remote_actor
                        .contains(&container_role)
                        && !role_has_local_actor.contains(&container_role);
                    let container_target_remote =
                        container_static_remote || all_loop_actors_remote;
                    let container_step_only = !container_target_remote
                        && container_role_remote_only;
                    if !container_target_remote && !container_step_only {
                        has_local_actor = true;
                    }
                    let container_layers = if container_step_only {
                        // The container inherits a role consumed only by remote actors:
                        // resolve only the loop step's explicit parent layer, never the
                        // remote role/run/team/runtime bindings.
                        build_binding_layers(&BindingLayerRequest {
                            loop_spec: None,
                            step: Some(step),
                            workflow_role: None,
                            preset_role: None,
                            run_agent_connection_id: None,
                            run_config_options: None,
                            team_defaults: None,
                            runtime_agent_connection_id: None,
                            runtime_config_options: None,
                            agent_default_config_options: None,
                        })
                    } else {
                        build_binding_layers(&BindingLayerRequest {
                            loop_spec: None,
                            step: Some(step),
                            workflow_role,
                            preset_role,
                            run_agent_connection_id: None,
                            run_config_options: None,
                            team_defaults: def.team.as_ref(),
                            runtime_agent_connection_id: if container_target_remote {
                                None
                            } else {
                                project_default_agent_id.as_deref()
                            },
                            runtime_config_options: None,
                            agent_default_config_options: None,
                        })
                    };
                    validate_binding_layers_against_catalog(
                        db,
                        container_layers,
                        &step_path,
                        &step_path,
                        line_map,
                        &mut ref_cache,
                        &mut catalog_cache,
                        &mut diags,
                        container_target_remote,
                    )
                    .await;

                    for (spec, default_role, sub_name) in [
                        (
                            step.evaluator.as_ref(),
                            DEFAULT_REVIEWER_ROLE,
                            "evaluator",
                        ),
                        (
                            step.optimizer.as_ref(),
                            DEFAULT_IMPLEMENTER_ROLE,
                            "optimizer",
                        ),
                    ] {
                        let Some(spec) = spec else { continue };
                        any_actor_checked = true;
                        let role_key = resolve_loop_actor_role(spec, step, default_role);
                        used_roles.insert(role_key.clone());
                        let workflow_role = find_workflow_role_binding(&def.roles, &role_key);
                        let preset_role = find_preset_role(&preset_roles, &role_key);
                        let target_remote = actor_target_is_remote(
                            spec.target_node_id.as_deref(),
                            step.target_node_id.as_deref(),
                            preset_role.and_then(|r| r.target_node_id.as_deref()),
                        );
                        if !target_remote {
                            has_local_actor = true;
                        }
                        let layers = build_binding_layers(&BindingLayerRequest {
                            loop_spec: Some(spec),
                            step: Some(step),
                            workflow_role,
                            preset_role,
                            run_agent_connection_id: None,
                            run_config_options: None,
                            team_defaults: def.team.as_ref(),
                            runtime_agent_connection_id: if target_remote {
                                None
                            } else {
                                project_default_agent_id.as_deref()
                            },
                            runtime_config_options: None,
                            agent_default_config_options: None,
                        });
                        let actor_path = format!("{}.{}", step_path, sub_name);
                        validate_binding_layers_against_catalog(
                            db,
                            layers,
                            &step_path,
                            &actor_path,
                            line_map,
                            &mut ref_cache,
                            &mut catalog_cache,
                            &mut diags,
                            target_remote,
                        )
                        .await;
                    }
                }
                _ => {}
            }
        }
    }

    // 3. Roles declared but never selected by any step: validate locally unless the
    //    matching preset role targets a remote worker.
    for role_key in def.roles.keys() {
        let normalized = normalize_role_key(role_key);
        if normalized.is_empty() || used_roles.contains(&normalized) {
            continue;
        }
        let workflow_role = find_workflow_role_binding(&def.roles, role_key);
        let preset_role = find_preset_role(&preset_roles, role_key);
        let target_remote = actor_target_is_remote(
            None,
            None,
            preset_role.and_then(|r| r.target_node_id.as_deref()),
        );
        if !target_remote {
            has_local_actor = true;
        }
        let layers = build_binding_layers(&BindingLayerRequest {
            loop_spec: None,
            step: None,
            workflow_role,
            preset_role,
            run_agent_connection_id: None,
            run_config_options: None,
            team_defaults: def.team.as_ref(),
            runtime_agent_connection_id: project_default_agent_id.as_deref(),
            runtime_config_options: None,
            agent_default_config_options: None,
        });
        validate_binding_layers_against_catalog(
            db,
            layers,
            "",
            "",
            line_map,
            &mut ref_cache,
            &mut catalog_cache,
            &mut diags,
            target_remote,
        )
        .await;
    }

    // 4. Explicit workflow team default agent ref: validate locally only when the workflow
    //    has at least one local actor (or no actors at all). Remote-only workflows keep
    //    remote worker agent ids opaque.
    if !any_actor_checked || has_local_actor {
        if let Some(team) = &def.team {
            validate_explicit_agent_ref(
                db,
                team.default_agent_connection_id.as_deref(),
                "team.defaultAgentConnectionId",
                line_map,
                &mut ref_cache,
                &mut diags,
            )
            .await;
        }
    }

    // 5. Workflow team default model when no agent/loop actors exist to carry it.
    if !any_actor_checked {
        if let Some(team) = &def.team {
            if clean_opt_str(team.default_model.as_deref()).is_some() {
                let layers = vec![
                    AgentBindingLayer::from_team_defaults(Some(team)),
                    AgentBindingLayer::from_runtime_defaults(
                        project_default_agent_id.as_deref(),
                        None,
                    ),
                ];
                validate_binding_layers_against_catalog(
                    db,
                    layers,
                    "team",
                    "",
                    line_map,
                    &mut ref_cache,
                    &mut catalog_cache,
                    &mut diags,
                    false,
                )
                .await;
            }
        }
    }

    let mut seen: HashSet<(String, String, String)> = HashSet::new();
    diags.retain(|d| {
        seen.insert((d.path.clone(), d.code.clone(), d.message.clone()))
    });
    diags
}
