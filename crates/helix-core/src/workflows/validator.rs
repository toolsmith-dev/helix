use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;

use crate::db::Db;
use crate::teamwork::TeamRoleConfig;

use super::binding_policy::{
    collect_portability_issues, ActorBindingInput, ActorResolution, BindingPolicyResolver,
    ResolutionMode, CODE_BINDING_WOULD_FALLBACK, CODE_TARGET_NODE_FALLBACK_LOCAL,
    CODE_TARGET_NODE_NOT_FOUND, CODE_UNRESOLVED_TEAM_PRESET,
};
use super::bindings::{
    find_preset_role, find_workflow_role_binding, normalize_role_key, resolve_loop_actor_role,
    resolve_step_role, DEFAULT_IMPLEMENTER_ROLE, DEFAULT_REVIEWER_ROLE,
};
use super::compiler::find_preset_by_ref;
use super::parser::parse_workflow;
use super::webhooks::{
    normalize_replay_window_seconds, normalize_workflow_webhook_auth_mode, validate_json_path,
};
use super::schema::{
    is_valid_identifier, validate_workflow_slug, CheckExpectation, LoopAgentSpec,
    LoopExhaustedPolicy, WorkflowBindingPolicy, WorkflowDefinition, WorkflowDiagnosticSeverity,
    WorkflowFormat, WorkflowInputType, WorkflowOutputField, WorkflowOutputType,
    WorkflowRoleBinding, WorkflowSourceKind, WorkflowStep, WorkflowStepKind, WorkflowTargetScope,
    WorkflowValidationDiagnostic, WorkflowValidationResult, CHECK_HUMAN_GATE_OUTPUT_FIELDS,
    MAX_LOOP_ITERATIONS, MIN_LOOP_ITERATIONS, WORKFLOW_API_VERSION,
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
                            } else if action.as_str() != "continue"
                                && on_fail
                                    .route_to
                                    .as_deref()
                                    .map(str::trim)
                                    .is_some_and(|s| !s.is_empty())
                            {
                                push_err(
                                    &mut diags,
                                    line_map,
                                    &format!("{}.onFail.routeTo", step_path),
                                    "CONFLICTING_ON_FAIL_ROUTE_TO_ACTION",
                                    format!(
                                        "Step '{}' onFail combines routeTo with action '{}'; routeTo takes precedence over action, so routeTo is only compatible with action 'continue' (or an omitted action)",
                                        step_id, action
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
            if step
                .on_fail
                .as_ref()
                .and_then(|on_fail| on_fail.action.as_deref())
                .map(str::trim)
                == Some("human_gate")
            {
                for builtin in CHECK_HUMAN_GATE_OUTPUT_FIELDS {
                    set.insert(builtin.to_string());
                }
            }
        }
        WorkflowStepKind::HumanGate => {
            for builtin in ["decision", "note", "resolvedAt"] {
                set.insert(builtin.to_string());
            }
        }
        WorkflowStepKind::Loop => {
            for builtin in [
                "verdict",
                "passed",
                "exhausted",
                "findings",
                "iterations",
                "iterationsUsed",
                "iterations_used",
                "maxIterations",
                "history",
                "telemetry",
                "totalDurationMs",
                "lastPostFixCheck",
            ] {
                set.insert(builtin.to_string());
            }
            if let Some(ref ev) = step.evaluator {
                for k in ev.outputs.keys() {
                    set.insert(k.clone());
                }
            }
            // Runtime loop exhaustion defaults to a human gate resolution, which merges
            // `decision`, `note`, `resolvedAt`, and `approvedByHuman` into loop outputs.
            if step.on_exhausted.unwrap_or(LoopExhaustedPolicy::HumanGate)
                == LoopExhaustedPolicy::HumanGate
            {
                for builtin in CHECK_HUMAN_GATE_OUTPUT_FIELDS {
                    set.insert(builtin.to_string());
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

fn workflow_role_declares_any(binding: &WorkflowRoleBinding) -> bool {
    clean_opt_str(binding.agent_connection_id.as_deref()).is_some()
        || clean_opt_str(binding.agent_kind.as_deref()).is_some()
        || clean_opt_str(binding.agent_name.as_deref()).is_some()
        || clean_opt_str(binding.model.as_deref()).is_some()
        || binding
            .config_options
            .iter()
            .any(|(k, v)| !k.trim().is_empty() && !v.trim().is_empty())
}

fn raw_target_ref_text<'a>(name: Option<&'a str>, id: Option<&'a str>) -> Option<&'a str> {
    name.map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| id.map(str::trim).filter(|s| !s.is_empty()))
}

/// True when a declared target reference resolves to an enabled remote worker node.
/// Remote-target actors stay opaque: no local agent lookup, catalog validation, or
/// model canonicalization happens for them during validation.
async fn target_ref_is_remote_node(db: &Db, raw: Option<&str>) -> bool {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if trimmed.eq_ignore_ascii_case("local") {
        return false;
    }
    crate::teamwork::resolve_worker_node_id_by_ref(db, trimmed)
        .await
        .is_some()
}

fn collect_target_node_refs(def: &WorkflowDefinition) -> Vec<(String, String)> {
    let mut refs = Vec::new();
    for (si, stage) in def.stages.iter().enumerate() {
        for (ti, step) in stage.steps.iter().enumerate() {
            let step_path = format!("stages[{}].steps[{}]", si, ti);
            if let Some(name) = clean_opt_str(step.target_node_name.as_deref()) {
                refs.push((format!("{}.targetNodeName", step_path), name.to_string()));
            } else if let Some(id) = clean_opt_str(step.target_node_id.as_deref()) {
                refs.push((format!("{}.targetNodeId", step_path), id.to_string()));
            }
            for (spec, sub) in [
                (step.evaluator.as_ref(), "evaluator"),
                (step.optimizer.as_ref(), "optimizer"),
            ] {
                let Some(spec) = spec else { continue };
                if let Some(name) = clean_opt_str(spec.target_node_name.as_deref()) {
                    refs.push((
                        format!("{}.{}.targetNodeName", step_path, sub),
                        name.to_string(),
                    ));
                } else if let Some(id) = clean_opt_str(spec.target_node_id.as_deref()) {
                    refs.push((
                        format!("{}.{}.targetNodeId", step_path, sub),
                        id.to_string(),
                    ));
                }
            }
            if let Some(pfc) = step.post_fix_check.as_ref() {
                if let Some(name) = clean_opt_str(pfc.target_node_name.as_deref()) {
                    refs.push((
                        format!("{}.postFixCheck.targetNodeName", step_path),
                        name.to_string(),
                    ));
                } else if let Some(id) = clean_opt_str(pfc.target_node_id.as_deref()) {
                    refs.push((
                        format!("{}.postFixCheck.targetNodeId", step_path),
                        id.to_string(),
                    ));
                }
            }
        }
    }
    refs
}

async fn validate_target_nodes(
    db: &Db,
    def: &WorkflowDefinition,
    line_map: &HashMap<String, usize>,
    policy: WorkflowBindingPolicy,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let refs = collect_target_node_refs(def);
    if refs.is_empty() {
        return;
    }
    let nodes = crate::worker_nodes::list_worker_nodes(db)
        .await
        .unwrap_or_default();
    let available: Vec<String> = nodes
        .iter()
        .filter(|n| n.enabled)
        .map(|n| n.name.clone())
        .collect();
    for (path, raw) in refs {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("local") {
            continue;
        }
        if crate::teamwork::resolve_worker_node_id_by_ref(db, trimmed)
            .await
            .is_some()
        {
            continue;
        }
        let available_label = if available.is_empty() {
            "<none>".to_string()
        } else {
            available.join(", ")
        };
        let msg = format!(
            "Target node '{}' was not found (or is disabled); available worker nodes: {}",
            trimmed, available_label
        );
        match policy {
            WorkflowBindingPolicy::Fallback => push_warn(
                diags,
                line_map,
                &path,
                CODE_TARGET_NODE_FALLBACK_LOCAL,
                format!(
                    "{}; under bindingPolicy: fallback this step will run locally",
                    msg
                ),
            ),
            WorkflowBindingPolicy::Strict => push_err(
                diags,
                line_map,
                &path,
                CODE_TARGET_NODE_NOT_FOUND,
                format!(
                    "{}; use a valid targetNodeName/targetNodeId, or set bindingPolicy: fallback to run locally",
                    msg
                ),
            ),
        }
    }
}

fn emit_actor_resolution_diagnostics(
    diags: &mut Vec<WorkflowValidationDiagnostic>,
    line_map: &HashMap<String, usize>,
    resolution: &ActorResolution,
) {
    for failure in &resolution.failures {
        push_err(
            diags,
            line_map,
            &failure.path,
            &failure.code,
            failure.message.clone(),
        );
    }
    for issue in &resolution.issues {
        if issue.fallback_skip {
            push_warn(
                diags,
                line_map,
                &issue.path,
                CODE_BINDING_WOULD_FALLBACK,
                format!(
                    "{} [{}] for '{}' cannot be resolved; under bindingPolicy: fallback this layer is skipped and lower layers/defaults are used: {}",
                    issue.layer, issue.code, issue.reference, issue.message
                ),
            );
        } else {
            push_warn(
                diags,
                line_map,
                &issue.path,
                &issue.code,
                issue.message.clone(),
            );
        }
    }
}

async fn validate_actor_binding(
    db: &Db,
    resolver: &mut BindingPolicyResolver,
    req: &ActorBindingInput<'_>,
    line_map: &HashMap<String, usize>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let resolution = resolver.resolve_actor(db, req).await;
    emit_actor_resolution_diagnostics(diags, line_map, &resolution);
}
/// Parses + validates a workflow against the database's agent connections and persisted
/// agent config catalogs under the workflow's `bindingPolicy` (strict by default).
pub async fn validate_workflow_with_db(
    db: &Db,
    raw_content: &str,
    format: Option<WorkflowFormat>,
    project_id: Option<&str>,
) -> WorkflowValidationResult {
    validate_workflow_with_db_scoped(db, raw_content, format, project_id, None, None).await
}

/// Scoped DB-aware validation: a `repo` target scope / source kind enables repo-scope
/// portability warnings (`NON_PORTABLE_AGENT_ID`, `NON_PORTABLE_TARGET_NODE`,
/// `NON_PORTABLE_TEAM_PRESET`).
pub async fn validate_workflow_with_db_scoped(
    db: &Db,
    raw_content: &str,
    format: Option<WorkflowFormat>,
    project_id: Option<&str>,
    target_scope: Option<WorkflowTargetScope>,
    source_kind: Option<WorkflowSourceKind>,
) -> WorkflowValidationResult {
    match parse_workflow(raw_content, format) {
        Err(err) => WorkflowValidationResult {
            valid: false,
            diagnostics: err.diagnostics,
            definition: None,
        },
        Ok(parsed) => {
            let diagnostics = validate_definition_with_db_scoped(
                db,
                &parsed.definition,
                &parsed.line_map,
                project_id,
                target_scope,
                source_kind,
            )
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

/// DB-aware definition validation with default (workspace) scope.
pub async fn validate_definition_with_db(
    db: &Db,
    def: &WorkflowDefinition,
    line_map: &HashMap<String, usize>,
    project_id: Option<&str>,
) -> Vec<WorkflowValidationDiagnostic> {
    validate_definition_with_db_scoped(db, def, line_map, project_id, None, None).await
}

/// DB-aware definition validation: static checks + repo portability warnings + target
/// node resolution + soft preset warnings + layered agent/model binding resolution under
/// the workflow's `bindingPolicy`, using the same shared resolver as the compiler.
pub async fn validate_definition_with_db_scoped(
    db: &Db,
    def: &WorkflowDefinition,
    line_map: &HashMap<String, usize>,
    project_id: Option<&str>,
    target_scope: Option<WorkflowTargetScope>,
    source_kind: Option<WorkflowSourceKind>,
) -> Vec<WorkflowValidationDiagnostic> {
    let mut diags = validate_definition_with_lines(def, line_map);
    let repo_scope = matches!(target_scope, Some(WorkflowTargetScope::Repo))
        || matches!(source_kind, Some(WorkflowSourceKind::Repo));
    if repo_scope {
        for issue in collect_portability_issues(def) {
            push_warn(
                &mut diags,
                line_map,
                &issue.path,
                &issue.code,
                issue.message,
            );
        }
    }
    let policy = def.binding_policy;
    validate_target_nodes(db, def, line_map, policy, &mut diags).await;

    let pid = clean_opt_str(project_id);
    let mut resolver = match BindingPolicyResolver::load(db, pid, None).await {
        Ok(resolver) => resolver,
        Err(err) => {
            push_err(
                &mut diags,
                line_map,
                "",
                "RESOLVER_UNAVAILABLE",
                format!("Failed to load agent connections for validation: {}", err),
            );
            return diags;
        }
    };
    let project_default_agent_id = resolver.project_default_agent_connection_id.clone();
    let global_default_agent_id = resolver.global_default_agent_id();

    // Resolve workflow default team preset (if any) for preset-role precedence layers.
    // An unresolved YAML `team.preset` is a soft warning, never an error.
    let preset_ref = clean_opt_str(def.team.as_ref().and_then(|t| t.preset.as_deref()))
        .map(str::to_string);
    let mut preset_roles: Vec<TeamRoleConfig> = Vec::new();
    if let Some(raw_preset) = preset_ref.as_deref() {
        match find_preset_by_ref(db, pid, raw_preset).await {
            Some(preset) => {
                match serde_json::from_str::<Vec<TeamRoleConfig>>(&preset.roles_json) {
                    Ok(roles) => preset_roles = roles,
                    Err(err) => {
                        push_err(
                            &mut diags,
                            line_map,
                            "team.preset",
                            "PRESET_ROLES_INVALID",
                            format!(
                                "Team preset '{}' ({}) has invalid roles JSON: {}",
                                preset.name, preset.id, err
                            ),
                        );
                    }
                }
            }
            None => {
                let has_agent_steps = def.stages.iter().any(|stage| {
                    stage.steps.iter().any(|step| match step.kind {
                        WorkflowStepKind::Agent => true,
                        WorkflowStepKind::Loop => {
                            step.evaluator.is_some() || step.optimizer.is_some()
                        }
                        _ => false,
                    })
                });
                if has_agent_steps {
                    push_warn(
                        &mut diags,
                        line_map,
                        "team.preset",
                        CODE_UNRESOLVED_TEAM_PRESET,
                        format!(
                            "Team preset '{}' could not be resolved on this machine; preset role agent/model bindings are ignored and lower layers/runtime defaults will apply",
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
                    let remote = match raw_target_ref_text(
                        step.target_node_name.as_deref(),
                        step.target_node_id.as_deref(),
                    ) {
                        Some(raw) => target_ref_is_remote_node(db, Some(raw)).await,
                        None => {
                            target_ref_is_remote_node(
                                db,
                                preset_role.and_then(|r| r.target_node_id.as_deref()),
                            )
                            .await
                        }
                    };
                    if remote {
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
                        let remote_raw = raw_target_ref_text(
                            spec.target_node_name.as_deref(),
                            spec.target_node_id.as_deref(),
                        )
                        .or_else(|| {
                            raw_target_ref_text(
                                step.target_node_name.as_deref(),
                                step.target_node_id.as_deref(),
                            )
                        })
                        .or_else(|| preset_role.and_then(|r| r.target_node_id.as_deref()));
                        let remote = target_ref_is_remote_node(db, remote_raw).await;
                        if remote {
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

    // Effective per-actor resolution: loop substep > parent step > workflow role
    // > preset role > run defaults > team defaults > runtime/project defaults
    // > agent connection defaults (+ global default at launch time).
    let mut used_roles: HashSet<String> = HashSet::new();
    let mut any_actor_checked = false;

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
                    let remote = match raw_target_ref_text(
                        step.target_node_name.as_deref(),
                        step.target_node_id.as_deref(),
                    ) {
                        Some(raw) => target_ref_is_remote_node(db, Some(raw)).await,
                        None => {
                            target_ref_is_remote_node(
                                db,
                                preset_role.and_then(|r| r.target_node_id.as_deref()),
                            )
                            .await
                        }
                    };
                    let req = ActorBindingInput {
                        actor: format!("{} (role: {})", step_path, role_key),
                        actor_path: step_path.clone(),
                        step_path: Some(step_path.clone()),
                        role: role_key,
                        loop_spec: None,
                        step: Some(step),
                        workflow_role,
                        preset_role,
                        run_agent_connection_id: None,
                        run_config_options: None,
                        team_defaults: def.team.as_ref(),
                        session_agent_connection_id: None,
                        project_agent_connection_id: project_default_agent_id.as_deref(),
                        project_config_options: None,
                        global_default_agent_connection_id: global_default_agent_id.as_deref(),
                        policy,
                        remote,
                        mode: ResolutionMode::Validation,
                        context: None,
                    };
                    validate_actor_binding(db, &mut resolver, &req, line_map, &mut diags).await;
                }
                WorkflowStepKind::Loop => {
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
                    let container_static_remote = match raw_target_ref_text(
                        step.target_node_name.as_deref(),
                        step.target_node_id.as_deref(),
                    ) {
                        Some(raw) => target_ref_is_remote_node(db, Some(raw)).await,
                        None => {
                            let preset_role =
                                find_preset_role(&preset_roles, &container_role);
                            target_ref_is_remote_node(
                                db,
                                preset_role.and_then(|r| r.target_node_id.as_deref()),
                            )
                            .await
                        }
                    };
                    let mut substep_plan: Vec<(&LoopAgentSpec, String, String, bool)> =
                        Vec::new();
                    for (spec, default_role, sub_name) in [
                        (step.evaluator.as_ref(), DEFAULT_REVIEWER_ROLE, "evaluator"),
                        (step.optimizer.as_ref(), DEFAULT_IMPLEMENTER_ROLE, "optimizer"),
                    ] {
                        let Some(spec) = spec else { continue };
                        let role_key = resolve_loop_actor_role(spec, step, default_role);
                        let preset_role = find_preset_role(&preset_roles, &role_key);
                        let actor_path = format!("{}.{}", step_path, sub_name);
                        let remote_raw = raw_target_ref_text(
                            spec.target_node_name.as_deref(),
                            spec.target_node_id.as_deref(),
                        )
                        .or_else(|| {
                            raw_target_ref_text(
                                step.target_node_name.as_deref(),
                                step.target_node_id.as_deref(),
                            )
                        })
                        .or_else(|| preset_role.and_then(|r| r.target_node_id.as_deref()));
                        let remote = target_ref_is_remote_node(db, remote_raw).await;
                        substep_plan.push((spec, role_key, actor_path, remote));
                    }
                    let all_loop_actors_remote = !substep_plan.is_empty()
                        && substep_plan.iter().all(|(_, _, _, remote)| *remote);
                    let container_role_remote_only = role_has_remote_actor
                        .contains(&container_role)
                        && !role_has_local_actor.contains(&container_role);
                    let container_target_remote =
                        container_static_remote || all_loop_actors_remote;
                    // A mixed loop whose container role is consumed only by remote actors
                    // resolves only its explicit parent-step layer (never the remote
                    // role/run/team/runtime bindings).
                    let container_step_only =
                        !container_target_remote && container_role_remote_only;
                    let container_workflow_role =
                        find_workflow_role_binding(&def.roles, &container_role);
                    let container_preset_role =
                        find_preset_role(&preset_roles, &container_role);
                    let container_req = ActorBindingInput {
                        actor: format!("{} (role: {})", step_path, container_role),
                        actor_path: step_path.clone(),
                        step_path: Some(step_path.clone()),
                        role: container_role,
                        loop_spec: None,
                        step: Some(step),
                        workflow_role: if container_step_only {
                            None
                        } else {
                            container_workflow_role
                        },
                        preset_role: if container_step_only {
                            None
                        } else {
                            container_preset_role
                        },
                        run_agent_connection_id: None,
                        run_config_options: None,
                        team_defaults: if container_step_only {
                            None
                        } else {
                            def.team.as_ref()
                        },
                        session_agent_connection_id: None,
                        project_agent_connection_id: if container_step_only
                            || container_target_remote
                        {
                            None
                        } else {
                            project_default_agent_id.as_deref()
                        },
                        project_config_options: None,
                        global_default_agent_connection_id: global_default_agent_id.as_deref(),
                        policy,
                        remote: container_target_remote,
                        mode: ResolutionMode::Validation,
                        context: None,
                    };
                    validate_actor_binding(
                        db,
                        &mut resolver,
                        &container_req,
                        line_map,
                        &mut diags,
                    )
                    .await;

                    for (spec, role_key, actor_path, remote) in substep_plan {
                        used_roles.insert(role_key.clone());
                        let workflow_role = find_workflow_role_binding(&def.roles, &role_key);
                        let preset_role = find_preset_role(&preset_roles, &role_key);
                        let req = ActorBindingInput {
                            actor: format!("{} (role: {})", actor_path, role_key),
                            actor_path,
                            step_path: Some(step_path.clone()),
                            role: role_key,
                            loop_spec: Some(spec),
                            step: Some(step),
                            workflow_role,
                            preset_role,
                            run_agent_connection_id: None,
                            run_config_options: None,
                            team_defaults: def.team.as_ref(),
                            session_agent_connection_id: None,
                            project_agent_connection_id: if remote {
                                None
                            } else {
                                project_default_agent_id.as_deref()
                            },
                            project_config_options: None,
                            global_default_agent_connection_id: global_default_agent_id.as_deref(),
                            policy,
                            remote,
                            mode: ResolutionMode::Validation,
                            context: None,
                        };
                        validate_actor_binding(db, &mut resolver, &req, line_map, &mut diags)
                            .await;
                    }
                }
                _ => {}
            }
        }
    }

    // Roles declared but never selected by any step: still validate their own binding.
    for (role_key, binding) in &def.roles {
        let normalized = normalize_role_key(role_key);
        if normalized.is_empty()
            || used_roles.contains(&normalized)
            || !workflow_role_declares_any(binding)
        {
            continue;
        }
        let workflow_role = Some((role_key.as_str(), binding));
        let preset_role = find_preset_role(&preset_roles, role_key);
        let actor_path = format!("roles.{}", role_key);
        let remote = target_ref_is_remote_node(
            db,
            preset_role.and_then(|r| r.target_node_id.as_deref()),
        )
        .await;
        let req = ActorBindingInput {
            actor: format!("{} (role: {})", actor_path, normalized),
            actor_path: actor_path.clone(),
            step_path: None,
            role: normalized,
            loop_spec: None,
            step: None,
            workflow_role,
            preset_role,
            run_agent_connection_id: None,
            run_config_options: None,
            team_defaults: def.team.as_ref(),
            session_agent_connection_id: None,
            project_agent_connection_id: project_default_agent_id.as_deref(),
            project_config_options: None,
            global_default_agent_connection_id: global_default_agent_id.as_deref(),
            policy,
            remote,
            mode: ResolutionMode::Validation,
            context: None,
        };
        validate_actor_binding(db, &mut resolver, &req, line_map, &mut diags).await;
    }

    // Workflow team defaults when no agent/loop actor carries them.
    if !any_actor_checked {
        if let Some(team) = &def.team {
            let declares = clean_opt_str(team.default_agent_connection_id.as_deref()).is_some()
                || clean_opt_str(team.default_agent_kind.as_deref()).is_some()
                || clean_opt_str(team.default_agent_name.as_deref()).is_some()
                || clean_opt_str(team.default_model.as_deref()).is_some();
            if declares {
                let req = ActorBindingInput {
                    actor: "team.defaults (role: team)".to_string(),
                    actor_path: "team".to_string(),
                    step_path: None,
                    role: "team".to_string(),
                    loop_spec: None,
                    step: None,
                    workflow_role: None,
                    preset_role: None,
                    run_agent_connection_id: None,
                    run_config_options: None,
                    team_defaults: Some(team),
                    session_agent_connection_id: None,
                    project_agent_connection_id: project_default_agent_id.as_deref(),
                    project_config_options: None,
                    global_default_agent_connection_id: global_default_agent_id.as_deref(),
                    policy,
                    remote: false,
                    mode: ResolutionMode::Validation,
                    context: None,
                };
                validate_actor_binding(db, &mut resolver, &req, line_map, &mut diags).await;
            }
        }
    }

    let mut seen: HashSet<(String, String, String)> = HashSet::new();
    diags.retain(|d| seen.insert((d.path.clone(), d.code.clone(), d.message.clone())));
    diags
}
