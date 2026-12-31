use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::teamwork::engine::teamwork_run_artifacts_dir;
use crate::teamwork::{TeamworkRun, TeamworkTask};

use super::compiler::{
    parse_workflow_node_config, EXECUTION_MODE_GUIDED_WORKFLOW, EXECUTION_MODE_STRICT_WORKFLOW,
};
use super::schema::{
    LoopExhaustedPolicy, WorkflowDefinition, WorkflowInputType, WorkflowOutputField,
    WorkflowOutputType, CHECK_HUMAN_GATE_OUTPUT_FIELDS, LOOP_BUILTIN_OUTPUT_FIELDS,
};

fn seed_loop_output_defaults(
    map: &mut BTreeMap<String, Value>,
    gates_on_exhausted: bool,
    evaluator_output_keys: &[String],
) {
    for key in LOOP_BUILTIN_OUTPUT_FIELDS {
        map.entry(key.to_string()).or_insert(Value::Null);
    }
    for key in evaluator_output_keys {
        map.entry(key.clone()).or_insert(Value::Null);
    }
    if gates_on_exhausted {
        for key in CHECK_HUMAN_GATE_OUTPUT_FIELDS {
            map.entry(key.to_string()).or_insert(Value::Null);
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRunContext {
    pub id: String,
    #[serde(default)]
    pub integration_branch: String,
    #[serde(default)]
    pub artifacts_dir: String,
    #[serde(default)]
    pub working_dir: String,
    #[serde(default)]
    pub workflow_id: String,
    #[serde(default)]
    pub workflow_slug: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TemplateLoopContext {
    pub iteration: u32,
    pub max_iterations: u32,
    #[serde(default)]
    pub last_evaluator_outputs: BTreeMap<String, Value>,
    #[serde(default)]
    pub last_post_fix_check: BTreeMap<String, Value>,
    #[serde(default)]
    pub previous_findings: Vec<String>,
    #[serde(default)]
    pub previous_check_stderr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_check_exit_code: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TemplateContext {
    #[serde(default)]
    pub inputs: BTreeMap<String, Value>,
    #[serde(default)]
    pub steps: BTreeMap<String, BTreeMap<String, Value>>,
    #[serde(default)]
    pub run: TemplateRunContext,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loop_ctx: Option<TemplateLoopContext>,
}

impl TemplateContext {
    pub fn new(inputs: BTreeMap<String, Value>, run: TemplateRunContext) -> Self {
        Self {
            inputs,
            steps: BTreeMap::new(),
            run,
            loop_ctx: None,
        }
    }

    pub fn with_input(mut self, name: impl Into<String>, value: Value) -> Self {
        self.inputs.insert(name.into(), value);
        self
    }

    pub fn with_step_outputs(
        mut self,
        step_id: impl Into<String>,
        outputs: BTreeMap<String, Value>,
    ) -> Self {
        self.steps.insert(step_id.into(), outputs);
        self
    }

    pub fn insert_step_outputs_value(&mut self, step_id: impl Into<String>, outputs: &Value) {
        if let Some(obj) = outputs.as_object() {
            let map: BTreeMap<String, Value> =
                obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
            self.steps.insert(step_id.into(), map);
        }
    }

    pub fn from_run_and_tasks(
        run: &TeamworkRun,
        tasks: &[TeamworkTask],
        working_dir: Option<&str>,
    ) -> Self {
        let inputs: BTreeMap<String, Value> = run
            .workflow_inputs_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<BTreeMap<String, Value>>(raw).ok())
            .unwrap_or_default();

        let artifacts_dir = teamwork_run_artifacts_dir(&run.id)
            .to_string_lossy()
            .to_string();
        let resolved_working_dir = working_dir
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                run.integration_worktree_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_default();

        let run_ctx = TemplateRunContext {
            id: run.id.clone(),
            integration_branch: run.integration_branch.clone().unwrap_or_default(),
            artifacts_dir,
            working_dir: resolved_working_dir,
            workflow_id: run.workflow_id.clone().unwrap_or_default(),
            workflow_slug: run.workflow_slug.clone().unwrap_or_default(),
        };

        let mut ctx = Self::new(inputs, run_ctx);

        for task in tasks {
            let parsed_schema = task
                .output_schema_json
                .as_deref()
                .and_then(|raw| parse_output_schema_json(raw).ok());
            let node_cfg = parse_workflow_node_config(task.node_config_json.as_deref());
            let check_gates_on_fail = task.node_kind == "check"
                && node_cfg
                    .as_ref()
                    .and_then(|cfg| cfg.on_fail.as_ref())
                    .and_then(|on_fail| on_fail.action.as_deref())
                    .is_some_and(|action| action.trim() == "human_gate");
            let loop_gates_on_exhausted = task.node_kind == "loop"
                && node_cfg
                    .as_ref()
                    .and_then(|cfg| cfg.on_exhausted)
                    .unwrap_or(LoopExhaustedPolicy::HumanGate)
                    == LoopExhaustedPolicy::HumanGate;
            let loop_evaluator_output_keys: Vec<String> = if task.node_kind == "loop" {
                node_cfg
                    .as_ref()
                    .and_then(|cfg| cfg.evaluator.as_ref())
                    .map(|ev| ev.outputs.keys().cloned().collect())
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let seed_all_schema_fields = task.node_kind == "loop";

            if task.status == "skipped" {
                // Seed all declared schema fields (both required and optional) as Null, and for
                // skipped `check` steps seed standard check output keys as Null so downstream
                // `when:` guards and prompts referencing skipped steps resolve cleanly to
                // `null`/`false` instead of returning an unresolved-reference error.
                let mut seeded = BTreeMap::new();
                if let Some(schema) = parsed_schema {
                    for field_name in schema.into_keys() {
                        seeded.insert(field_name, Value::Null);
                    }
                }
                if task.node_kind == "check" {
                    for key in [
                        "exit_code",
                        "stdout_tail",
                        "stderr_tail",
                        "duration_ms",
                        "passed",
                        "timed_out",
                    ] {
                        seeded.entry(key.to_string()).or_insert(Value::Null);
                    }
                    if check_gates_on_fail {
                        for key in CHECK_HUMAN_GATE_OUTPUT_FIELDS {
                            seeded.entry(key.to_string()).or_insert(Value::Null);
                        }
                    }
                } else if task.node_kind == "loop" {
                    seed_loop_output_defaults(
                        &mut seeded,
                        loop_gates_on_exhausted,
                        &loop_evaluator_output_keys,
                    );
                }
                if task.node_kind == "human_gate" {
                    for key in ["decision", "note", "resolvedAt"] {
                        seeded.entry(key.to_string()).or_insert(Value::Null);
                    }
                }
                if !seeded.is_empty() {
                    ctx.steps.insert(task.task_key.clone(), seeded);
                }
                continue;
            }

            if let Some(raw_outputs) = task.outputs_json.as_deref() {
                if let Ok(val) = serde_json::from_str::<Value>(raw_outputs) {
                    let mut map: BTreeMap<String, Value> = val
                        .as_object()
                        .map(|obj| obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                        .unwrap_or_default();
                    if let Some(schema) = parsed_schema {
                        for (field_name, field_spec) in schema {
                            if seed_all_schema_fields || !field_spec.required {
                                map.entry(field_name).or_insert(Value::Null);
                            }
                        }
                    }
                    if check_gates_on_fail {
                        for key in CHECK_HUMAN_GATE_OUTPUT_FIELDS {
                            map.entry(key.to_string()).or_insert(Value::Null);
                        }
                    }
                    if task.node_kind == "loop" {
                        seed_loop_output_defaults(
                            &mut map,
                            loop_gates_on_exhausted,
                            &loop_evaluator_output_keys,
                        );
                    }
                    if !map.is_empty() || val.is_object() {
                        ctx.steps.insert(task.task_key.clone(), map);
                    }
                    continue;
                }
            }

            // Completed steps whose schema only has optional fields (or omitted optional fields
            // without an `outputs_json` blob) still expose those optional fields as Null.
            if task.status == "completed" {
                let mut seeded = BTreeMap::new();
                if let Some(schema) = parsed_schema {
                    for (field_name, field_spec) in schema {
                        if seed_all_schema_fields || !field_spec.required {
                            seeded.insert(field_name, Value::Null);
                        }
                    }
                }
                if task.node_kind == "loop" {
                    seed_loop_output_defaults(
                        &mut seeded,
                        loop_gates_on_exhausted,
                        &loop_evaluator_output_keys,
                    );
                }
                if !seeded.is_empty() {
                    ctx.steps.insert(task.task_key.clone(), seeded);
                }
            }
        }

        ctx
    }
}

/// Whether a task's title/description/acceptance criteria hold workflow template
/// expressions that should be interpolated. Mirrors `build_worker_prompt_checked` and
/// `pause_human_gate_task` rules: plain teamwork tasks are never interpolated, and the
/// ephemeral `loop_substep` worker task is excluded.
pub fn is_workflow_template_task(run: &TeamworkRun, task: &TeamworkTask) -> bool {
    task.node_kind != "loop_substep"
        && (matches!(
            run.execution_mode.as_str(),
            EXECUTION_MODE_STRICT_WORKFLOW | EXECUTION_MODE_GUIDED_WORKFLOW
        ) || task.node_config_json.is_some())
}

/// True when any user-visible task field contains a `${{ ... }}` template expression.
pub fn task_has_template_placeholders(task: &TeamworkTask) -> bool {
    task.title.contains("${{")
        || task.description.contains("${{")
        || task.acceptance_criteria.contains("${{")
}

/// Resolves the effective title, description and acceptance criteria a workflow task's
/// worker prompt receives. Returns the raw values for plain (non-template) tasks and an
/// error when a template reference cannot be resolved (e.g. unknown `steps.*` outputs).
pub fn resolve_task_prompt_fields(
    run: &TeamworkRun,
    task: &TeamworkTask,
    ctx: &TemplateContext,
) -> Result<(String, String, String), String> {
    let is_workflow = is_workflow_template_task(run, task);
    let title = if is_workflow && task.title.contains("${{") {
        interpolate_template(&task.title, ctx)?
    } else {
        task.title.clone()
    };
    let description = if is_workflow {
        interpolate_template(&task.description, ctx)?
    } else {
        task.description.clone()
    };
    let acceptance_criteria = if is_workflow && !task.acceptance_criteria.trim().is_empty() {
        interpolate_template(&task.acceptance_criteria, ctx)?
    } else {
        task.acceptance_criteria.clone()
    };
    Ok((title, description, acceptance_criteria))
}

/// Populates the optional `resolved_title` / `resolved_description` /
/// `resolved_acceptance_criteria` display fields on `tasks` for the UI using the exact
/// same interpolation context and rules as worker prompt construction. A field is set
/// only when its raw text contains a template expression and interpolation succeeds;
/// unresolved fields stay `None` so the UI can show the raw template with an indicator
/// (e.g. a pending task referencing `steps.<key>.outputs.<field>` from an unfinished
/// upstream step). Non-workflow tasks with literal `${{` text resolve to the raw text
/// because that is what the worker receives.
pub fn populate_resolved_task_fields(
    run: &TeamworkRun,
    tasks: &mut [TeamworkTask],
    working_dir: Option<&str>,
) {
    if !tasks.iter().any(task_has_template_placeholders) {
        return;
    }
    let ctx = TemplateContext::from_run_and_tasks(run, tasks, working_dir);
    let resolved: Vec<(Option<String>, Option<String>, Option<String>)> = tasks
        .iter()
        .map(|task| {
            let is_workflow = is_workflow_template_task(run, task);
            let interpolate = |raw: &str| {
                if !raw.contains("${{") {
                    None
                } else if is_workflow {
                    interpolate_template(raw, &ctx).ok()
                } else {
                    Some(raw.to_string())
                }
            };
            let title = interpolate(&task.title);
            let description = interpolate(&task.description);
            let acceptance_criteria = if task.acceptance_criteria.trim().is_empty() {
                None
            } else {
                interpolate(&task.acceptance_criteria)
            };
            (title, description, acceptance_criteria)
        })
        .collect();
    for (task, (title, description, acceptance_criteria)) in tasks.iter_mut().zip(resolved) {
        task.resolved_title = title;
        task.resolved_description = description;
        task.resolved_acceptance_criteria = acceptance_criteria;
    }
}

pub fn parse_output_schema_json(
    raw: &str,
) -> Result<BTreeMap<String, WorkflowOutputField>, String> {
    serde_json::from_str::<BTreeMap<String, WorkflowOutputField>>(raw)
        .map_err(|e| format!("Invalid output_schema_json: {}", e))
}

/// Validates launch inputs against a workflow's declared `inputs:` schema, applies defaults,
/// and applies `goal_override` to the workflow's `primary: true` input when provided.
pub fn validate_and_resolve_inputs(
    def: &WorkflowDefinition,
    raw_inputs: &BTreeMap<String, Value>,
    goal_override: Option<&str>,
) -> Result<BTreeMap<String, Value>, String> {
    let primary_input_name = def
        .inputs
        .iter()
        .find(|(_, spec)| spec.primary)
        .map(|(name, _)| name.as_str());

    let goal_override_trimmed = goal_override
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut resolved = BTreeMap::new();

    for (name, spec) in &def.inputs {
        let override_val = if primary_input_name == Some(name.as_str()) {
            goal_override_trimmed.map(|g| Value::String(g.to_string()))
        } else {
            None
        };

        let raw_candidate = override_val.as_ref().or_else(|| raw_inputs.get(name));

        let effective_val = match raw_candidate {
            None | Some(Value::Null) => {
                if let Some(default_val) = spec.default.as_ref().filter(|v| !v.is_null()) {
                    default_val.clone()
                } else if spec.required {
                    return Err(format!("Missing required workflow input '{}'", name));
                } else {
                    resolved.insert(name.clone(), Value::Null);
                    continue;
                }
            }
            Some(val) => val.clone(),
        };

        match spec.input_type {
            WorkflowInputType::String | WorkflowInputType::Text => {
                let Some(s) = effective_val.as_str() else {
                    return Err(format!(
                        "Workflow input '{}' expects a string value (got {})",
                        name,
                        json_type_name(&effective_val)
                    ));
                };
                if spec.required && s.trim().is_empty() {
                    return Err(format!("Required workflow input '{}' cannot be empty", name));
                }
                resolved.insert(name.clone(), Value::String(s.to_string()));
            }
            WorkflowInputType::Boolean => {
                let Some(b) = effective_val.as_bool() else {
                    return Err(format!(
                        "Workflow input '{}' expects a boolean value (got {})",
                        name,
                        json_type_name(&effective_val)
                    ));
                };
                resolved.insert(name.clone(), Value::Bool(b));
            }
            WorkflowInputType::Number => {
                let Some(n) = effective_val.as_number() else {
                    return Err(format!(
                        "Workflow input '{}' expects a number value (got {})",
                        name,
                        json_type_name(&effective_val)
                    ));
                };
                if n.as_f64().is_none_or(|f| !f.is_finite()) {
                    return Err(format!(
                        "Workflow input '{}' expects a finite number value",
                        name
                    ));
                }
                resolved.insert(name.clone(), Value::Number(n.clone()));
            }
            WorkflowInputType::Enum => {
                let Some(s) = effective_val.as_str() else {
                    return Err(format!(
                        "Workflow input '{}' expects one of [{}] (got {})",
                        name,
                        spec.values.join(", "),
                        json_type_name(&effective_val)
                    ));
                };
                if !spec.values.iter().any(|allowed| allowed == s) {
                    return Err(format!(
                        "Workflow input '{}' value '{}' is not allowed; expected one of [{}]",
                        name,
                        s,
                        spec.values.join(", ")
                    ));
                }
                resolved.insert(name.clone(), Value::String(s.to_string()));
            }
        }
    }

    Ok(resolved)
}

/// Interpolates `${{ ... }}` template expressions in `template` using `ctx`.
/// Returns an actionable error on unclosed/empty expressions or unresolved references.
pub fn interpolate_template(template: &str, ctx: &TemplateContext) -> Result<String, String> {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;

    while let Some(start) = rest.find("${{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 3..];
        let Some(end) = find_closing_template_braces(after_open) else {
            return Err("Unclosed template expression '${{' missing matching '}}'".to_string());
        };
        let expr_src = after_open[..end].trim();
        if expr_src.is_empty() {
            return Err("Empty template expression '${{ }}'".to_string());
        }
        let expr = parse_expr(expr_src)?;
        let val = eval_expr(&expr, ctx)?;
        out.push_str(&format_template_value(&val));
        rest = &after_open[end + 2..];
    }

    out.push_str(rest);
    Ok(out)
}

/// Evaluates a `when:` guard expression (either bare or wrapped in `${{ ... }}`).
/// Supports `==`, `!=`, `<`, `<=`, `>`, `>=`, `!`/`not`, `&&`/`and`, `||`/`or`, parentheses,
/// literals (bool, string, number, null), truthiness, and `inputs.*` / `steps.*.outputs.*` / `run.*`.
pub fn evaluate_when_expr(expr: &str, ctx: &TemplateContext) -> Result<bool, String> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err("Empty 'when' guard expression".to_string());
    }

    let inner = unwrap_template_expression(trimmed)?;
    if inner.is_empty() {
        return Err("Empty 'when' guard expression '${{ }}'".to_string());
    }

    let ast = parse_expr(inner)?;
    let value = eval_expr(&ast, ctx)?;
    Ok(is_truthy(&value))
}

/// Evaluates a single `${{ ... }}` (or bare) template expression and returns its typed JSON value.
/// Useful for resolving array-valued references such as `previewArtifacts: ["${{ steps.x.outputs.screenshots }}"]`.
pub fn evaluate_template_value(expr: &str, ctx: &TemplateContext) -> Result<Value, String> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err("Empty template expression".to_string());
    }

    let inner = unwrap_template_expression(trimmed)?;
    if inner.is_empty() {
        return Err("Empty template expression '${{ }}'".to_string());
    }

    let ast = parse_expr(inner)?;
    eval_expr(&ast, ctx)
}

/// Validates structured step outputs against the step's declared `outputs:` schema.
/// Checks required fields, primitive/array/enum/url types, and verifies that declared
/// `file_path` and `file_path_array` paths exist on disk (resolving relative paths against
/// `search_roots`, such as the integration/task worktree and run artifacts directory).
pub fn validate_step_outputs(
    outputs: &Value,
    schema: &BTreeMap<String, WorkflowOutputField>,
    search_roots: &[PathBuf],
) -> Result<Value, Vec<String>> {
    if schema.is_empty() {
        return Ok(outputs.clone());
    }

    let Some(obj) = outputs.as_object() else {
        return Err(vec![
            "Step outputs must be a JSON object mapping declared output names to values"
                .to_string(),
        ]);
    };

    let mut errors = Vec::new();

    for (field_name, field_spec) in schema {
        let raw_val = obj.get(field_name);
        let value = match raw_val {
            None | Some(Value::Null) => {
                if field_spec.required {
                    errors.push(format!(
                        "Missing required output field '{}' (expected type '{}')",
                        field_name,
                        output_type_label(field_spec.output_type)
                    ));
                }
                continue;
            }
            Some(v) => v,
        };

        match field_spec.output_type {
            WorkflowOutputType::String => match value.as_str() {
                Some(s) => {
                    if field_spec.required && s.trim().is_empty() {
                        errors.push(format!(
                            "Required string output '{}' cannot be empty",
                            field_name
                        ));
                    }
                }
                None => errors.push(format!(
                    "Output '{}' expects type 'string' (got {})",
                    field_name,
                    json_type_name(value)
                )),
            },
            WorkflowOutputType::Number => match value.as_number() {
                Some(n) if n.as_f64().is_some_and(|f| f.is_finite()) => {}
                _ => errors.push(format!(
                    "Output '{}' expects type 'number' (got {})",
                    field_name,
                    json_type_name(value)
                )),
            },
            WorkflowOutputType::Boolean => {
                if !value.is_boolean() {
                    errors.push(format!(
                        "Output '{}' expects type 'boolean' (got {})",
                        field_name,
                        json_type_name(value)
                    ));
                }
            }
            WorkflowOutputType::Enum => match value.as_str() {
                Some(s) => {
                    if !field_spec.values.iter().any(|allowed| allowed == s) {
                        errors.push(format!(
                            "Output '{}' must be one of [{}], got '{}'",
                            field_name,
                            field_spec.values.join(", "),
                            s
                        ));
                    }
                }
                None => errors.push(format!(
                    "Output '{}' expects enum string in [{}] (got {})",
                    field_name,
                    field_spec.values.join(", "),
                    json_type_name(value)
                )),
            },
            WorkflowOutputType::Url => match value.as_str() {
                Some(s) => {
                    let trimmed = s.trim();
                    match url::Url::parse(trimmed) {
                        Ok(parsed)
                            if matches!(parsed.scheme(), "http" | "https")
                                && parsed.has_host() => {}
                        _ => errors.push(format!(
                            "Output '{}' must be a valid http(s) URL (got '{}')",
                            field_name, trimmed
                        )),
                    }
                }
                None => errors.push(format!(
                    "Output '{}' expects type 'url' (got {})",
                    field_name,
                    json_type_name(value)
                )),
            },
            WorkflowOutputType::FilePath => match value.as_str() {
                Some(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        errors.push(format!(
                            "Output '{}' expects a non-empty file path",
                            field_name
                        ));
                    } else if !output_file_exists(trimmed, search_roots) {
                        errors.push(format!(
                            "Output '{}' references file '{}' which does not exist on disk",
                            field_name, trimmed
                        ));
                    }
                }
                None => errors.push(format!(
                    "Output '{}' expects type 'file_path' (got {})",
                    field_name,
                    json_type_name(value)
                )),
            },
            WorkflowOutputType::StringArray => match value.as_array() {
                Some(items) => {
                    for (idx, item) in items.iter().enumerate() {
                        if !item.is_string() {
                            errors.push(format!(
                                "Output '{}'[{}] expects a string (got {})",
                                field_name,
                                idx,
                                json_type_name(item)
                            ));
                        }
                    }
                }
                None => errors.push(format!(
                    "Output '{}' expects type 'string_array' (got {})",
                    field_name,
                    json_type_name(value)
                )),
            },
            WorkflowOutputType::FilePathArray => match value.as_array() {
                Some(items) => {
                    for (idx, item) in items.iter().enumerate() {
                        match item.as_str() {
                            Some(s) => {
                                let trimmed = s.trim();
                                if trimmed.is_empty() {
                                    errors.push(format!(
                                        "Output '{}'[{}] expects a non-empty file path",
                                        field_name, idx
                                    ));
                                } else if !output_file_exists(trimmed, search_roots) {
                                    errors.push(format!(
                                        "Output '{}'[{}] references file '{}' which does not exist on disk",
                                        field_name, idx, trimmed
                                    ));
                                }
                            }
                            None => errors.push(format!(
                                "Output '{}'[{}] expects a file path string (got {})",
                                field_name,
                                idx,
                                json_type_name(item)
                            )),
                        }
                    }
                }
                None => errors.push(format!(
                    "Output '{}' expects type 'file_path_array' (got {})",
                    field_name,
                    json_type_name(value)
                )),
            },
            WorkflowOutputType::Json => {
                // Any non-null JSON value satisfies `json`.
            }
        }
    }

    if errors.is_empty() {
        Ok(outputs.clone())
    } else {
        Err(errors)
    }
}

fn output_file_exists(raw_path: &str, search_roots: &[PathBuf]) -> bool {
    let path = Path::new(raw_path);
    if search_roots.is_empty() {
        if path.components().any(|c| matches!(c, Component::ParentDir)) {
            return false;
        }
        return fs::canonicalize(path)
            .map(|canon| canon.is_file())
            .unwrap_or(false);
    }

    let resolved_roots: Vec<(&PathBuf, PathBuf)> = search_roots
        .iter()
        .filter_map(|root| fs::canonicalize(root).ok().map(|canon| (root, canon)))
        .collect();
    if resolved_roots.is_empty() {
        return false;
    }

    if path.is_absolute() {
        let Ok(canon_candidate) = fs::canonicalize(path) else {
            return false;
        };
        return canon_candidate.is_file()
            && resolved_roots
                .iter()
                .any(|(_, canon_root)| canon_candidate.starts_with(canon_root));
    }

    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }

    resolved_roots.iter().any(|(root, canon_root)| {
        // Join onto the original (non-verbatim) root so Windows normalizes '/' separators
        // before canonicalization, then enforce strict canonical containment and regular file.
        let candidate = root.join(path);
        let Ok(canon_candidate) = fs::canonicalize(&candidate) else {
            return false;
        };
        canon_candidate.is_file() && canon_candidate.starts_with(canon_root)
    })
}

fn output_type_label(ty: WorkflowOutputType) -> &'static str {
    match ty {
        WorkflowOutputType::String => "string",
        WorkflowOutputType::Number => "number",
        WorkflowOutputType::Boolean => "boolean",
        WorkflowOutputType::Enum => "enum",
        WorkflowOutputType::Url => "url",
        WorkflowOutputType::FilePath => "file_path",
        WorkflowOutputType::StringArray => "string_array",
        WorkflowOutputType::FilePathArray => "file_path_array",
        WorkflowOutputType::Json => "json",
    }
}

fn json_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn format_template_value(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let all_scalars = items
                .iter()
                .all(|v| matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_)));
            if all_scalars {
                items
                    .iter()
                    .map(format_template_value)
                    .collect::<Vec<_>>()
                    .join(", ")
            } else {
                serde_json::to_string(items).unwrap_or_else(|_| "[]".to_string())
            }
        }
        Value::Object(_) => serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string()),
    }
}

fn find_closing_template_braces(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut in_quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_quote {
            if b == b'\\' && i + 1 < bytes.len() {
                if let Some(next_ch) = s[i + 1..].chars().next() {
                    i += 1 + next_ch.len_utf8();
                    continue;
                }
            }
            if b == q {
                in_quote = None;
            }
            let ch_len = s[i..].chars().next().map(char::len_utf8).unwrap_or(1);
            i += ch_len;
            continue;
        }
        if b == b'\'' || b == b'"' {
            in_quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'}' && i + 1 < bytes.len() && bytes[i + 1] == b'}' {
            return Some(i);
        }
        i += 1;
    }

    None
}

fn unwrap_template_expression(trimmed: &str) -> Result<&str, String> {
    if let Some(after_open) = trimmed.strip_prefix("${{") {
        let Some(end) = find_closing_template_braces(after_open) else {
            return Err("Unclosed template expression '${{' missing matching '}}'".to_string());
        };
        let trailing = after_open[end + 2..].trim();
        if !trailing.is_empty() {
            return Err(format!(
                "Unexpected trailing tokens '{}' after '}}}}' in expression '{}'",
                trailing, trimmed
            ));
        }
        Ok(after_open[..end].trim())
    } else {
        Ok(trimmed)
    }
}

// ---------------------------------------------------------------------------
// Expression Lexer, Parser & Evaluator (shared by interpolation & `when:`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Token {
    LParen,
    RParen,
    Not,
    And,
    Or,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Bool(bool),
    Null,
    Number(serde_json::Number),
    String(String),
    Ident(String),
}

fn tokenize_expr(input: &str) -> Result<Vec<Token>, String> {
    let mut tokens = Vec::new();
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }

        match b {
            b'(' => {
                tokens.push(Token::LParen);
                i += 1;
            }
            b')' => {
                tokens.push(Token::RParen);
                i += 1;
            }
            b'&' if i + 1 < bytes.len() && bytes[i + 1] == b'&' => {
                tokens.push(Token::And);
                i += 2;
            }
            b'|' if i + 1 < bytes.len() && bytes[i + 1] == b'|' => {
                tokens.push(Token::Or);
                i += 2;
            }
            b'=' if i + 1 < bytes.len() && bytes[i + 1] == b'=' => {
                tokens.push(Token::Eq);
                i += 2;
            }
            b'!' if i + 1 < bytes.len() && bytes[i + 1] == b'=' => {
                tokens.push(Token::Ne);
                i += 2;
            }
            b'!' => {
                tokens.push(Token::Not);
                i += 1;
            }
            b'<' if i + 1 < bytes.len() && bytes[i + 1] == b'=' => {
                tokens.push(Token::Le);
                i += 2;
            }
            b'<' => {
                tokens.push(Token::Lt);
                i += 1;
            }
            b'>' if i + 1 < bytes.len() && bytes[i + 1] == b'=' => {
                tokens.push(Token::Ge);
                i += 2;
            }
            b'>' => {
                tokens.push(Token::Gt);
                i += 1;
            }
            b'\'' | b'"' => {
                let quote = b;
                i += 1;
                let mut s = String::new();
                let mut closed = false;
                while i < bytes.len() {
                    let ch_byte = bytes[i];
                    if ch_byte == b'\\' && i + 1 < bytes.len() {
                        let next_ch = input[i + 1..].chars().next().unwrap();
                        match next_ch {
                            'n' => s.push('\n'),
                            'r' => s.push('\r'),
                            't' => s.push('\t'),
                            '\\' => s.push('\\'),
                            '\'' => s.push('\''),
                            '"' => s.push('"'),
                            other => s.push(other),
                        }
                        i += 1 + next_ch.len_utf8();
                        continue;
                    }
                    if ch_byte == quote {
                        i += 1;
                        closed = true;
                        break;
                    }
                    let ch = input[i..].chars().next().unwrap();
                    s.push(ch);
                    i += ch.len_utf8();
                }
                if !closed {
                    return Err(format!(
                        "Unterminated string literal in expression '{}'",
                        input
                    ));
                }
                tokens.push(Token::String(s));
            }
            b'0'..=b'9' => {
                let start = i;
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                let raw = &input[start..i];
                let num = parse_json_number_literal(raw)?;
                tokens.push(Token::Number(num));
            }
            b'-' if i + 1 < bytes.len() && bytes[i + 1].is_ascii_digit() => {
                let start = i;
                i += 1;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                let raw = &input[start..i];
                let num = parse_json_number_literal(raw)?;
                tokens.push(Token::Number(num));
            }
            c if c.is_ascii_alphabetic() || c == b'_' => {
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
                let ident = &input[start..i];
                match ident {
                    "true" => tokens.push(Token::Bool(true)),
                    "false" => tokens.push(Token::Bool(false)),
                    "null" => tokens.push(Token::Null),
                    "and" => tokens.push(Token::And),
                    "or" => tokens.push(Token::Or),
                    "not" => tokens.push(Token::Not),
                    _ => tokens.push(Token::Ident(ident.to_string())),
                }
            }
            _ => {
                let ch = input[i..].chars().next().unwrap();
                return Err(format!(
                    "Unexpected character '{}' in expression '{}'",
                    ch, input
                ));
            }
        }
    }

    Ok(tokens)
}

#[derive(Debug, Clone)]
enum BinaryOp {
    Or,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

#[derive(Debug, Clone)]
enum Expr {
    Literal(Value),
    Ref(String),
    Not(Box<Expr>),
    Binary {
        op: BinaryOp,
        lhs: Box<Expr>,
        rhs: Box<Expr>,
    },
}

struct ExprParser<'a> {
    tokens: &'a [Token],
    pos: usize,
    src: &'a str,
}

impl<'a> ExprParser<'a> {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&Token> {
        let tok = self.tokens.get(self.pos);
        if tok.is_some() {
            self.pos += 1;
        }
        tok
    }

    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_and()?;
        while matches!(self.peek(), Some(Token::Or)) {
            self.next();
            let rhs = self.parse_and()?;
            lhs = Expr::Binary {
                op: BinaryOp::Or,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_comparison()?;
        while matches!(self.peek(), Some(Token::And)) {
            self.next();
            let rhs = self.parse_comparison()?;
            lhs = Expr::Binary {
                op: BinaryOp::And,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_comparison(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_unary()?;
        while let Some(op) = match self.peek() {
            Some(Token::Eq) => Some(BinaryOp::Eq),
            Some(Token::Ne) => Some(BinaryOp::Ne),
            Some(Token::Lt) => Some(BinaryOp::Lt),
            Some(Token::Le) => Some(BinaryOp::Le),
            Some(Token::Gt) => Some(BinaryOp::Gt),
            Some(Token::Ge) => Some(BinaryOp::Ge),
            _ => None,
        } {
            self.next();
            let rhs = self.parse_unary()?;
            lhs = Expr::Binary {
                op,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_unary(&mut self) -> Result<Expr, String> {
        if matches!(self.peek(), Some(Token::Not)) {
            self.next();
            let inner = self.parse_unary()?;
            return Ok(Expr::Not(Box::new(inner)));
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<Expr, String> {
        match self.next().cloned() {
            Some(Token::LParen) => {
                let inner = self.parse_or()?;
                if !matches!(self.next(), Some(Token::RParen)) {
                    return Err(format!(
                        "Missing closing ')' in expression '{}'",
                        self.src
                    ));
                }
                Ok(inner)
            }
            Some(Token::Bool(b)) => Ok(Expr::Literal(Value::Bool(b))),
            Some(Token::Null) => Ok(Expr::Literal(Value::Null)),
            Some(Token::Number(n)) => Ok(Expr::Literal(Value::Number(n))),
            Some(Token::String(s)) => Ok(Expr::Literal(Value::String(s))),
            Some(Token::Ident(path)) => Ok(Expr::Ref(path)),
            Some(other) => Err(format!(
                "Unexpected token '{:?}' in expression '{}'",
                other, self.src
            )),
            None => Err(format!(
                "Unexpected end of expression in '{}'",
                self.src
            )),
        }
    }
}

fn parse_expr(src: &str) -> Result<Expr, String> {
    let tokens = tokenize_expr(src)?;
    if tokens.is_empty() {
        return Err("Empty template expression".to_string());
    }
    let mut parser = ExprParser {
        tokens: &tokens,
        pos: 0,
        src,
    };
    let expr = parser.parse_or()?;
    if let Some(leftover) = parser.peek() {
        return Err(format!(
            "Unexpected trailing token '{:?}' in expression '{}'",
            leftover, src
        ));
    }
    Ok(expr)
}

fn eval_expr(expr: &Expr, ctx: &TemplateContext) -> Result<Value, String> {
    match expr {
        Expr::Literal(v) => Ok(v.clone()),
        Expr::Ref(path) => resolve_reference(path, ctx),
        Expr::Not(inner) => {
            let v = eval_expr(inner, ctx)?;
            Ok(Value::Bool(!is_truthy(&v)))
        }
        Expr::Binary { op, lhs, rhs } => match op {
            BinaryOp::And => {
                let l = eval_expr(lhs, ctx)?;
                if !is_truthy(&l) {
                    return Ok(Value::Bool(false));
                }
                let r = eval_expr(rhs, ctx)?;
                Ok(Value::Bool(is_truthy(&r)))
            }
            BinaryOp::Or => {
                let l = eval_expr(lhs, ctx)?;
                if is_truthy(&l) {
                    return Ok(Value::Bool(true));
                }
                let r = eval_expr(rhs, ctx)?;
                Ok(Value::Bool(is_truthy(&r)))
            }
            BinaryOp::Eq => {
                let l = eval_expr(lhs, ctx)?;
                let r = eval_expr(rhs, ctx)?;
                Ok(Value::Bool(values_equal(&l, &r)))
            }
            BinaryOp::Ne => {
                let l = eval_expr(lhs, ctx)?;
                let r = eval_expr(rhs, ctx)?;
                Ok(Value::Bool(!values_equal(&l, &r)))
            }
            BinaryOp::Lt | BinaryOp::Le | BinaryOp::Gt | BinaryOp::Ge => {
                let l = eval_expr(lhs, ctx)?;
                let r = eval_expr(rhs, ctx)?;
                compare_values(&l, &r, op)
            }
        },
    }
}

fn is_truthy(val: &Value) -> bool {
    match val {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(arr) => !arr.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

fn parse_json_number_literal(raw: &str) -> Result<serde_json::Number, String> {
    if !raw.contains('.') {
        if let Ok(iv) = raw.parse::<i64>() {
            return Ok(serde_json::Number::from(iv));
        }
    }
    let fv = raw
        .parse::<f64>()
        .map_err(|_| format!("Invalid number literal '{}' in expression", raw))?;
    serde_json::Number::from_f64(fv)
        .ok_or_else(|| format!("Invalid non-finite number literal '{}' in expression", raw))
}

fn values_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(fx), Some(fy)) => fx == fy,
            _ => x == y,
        },
        _ => a == b,
    }
}

fn compare_values(a: &Value, b: &Value, op: &BinaryOp) -> Result<Value, String> {
    if let (Some(fa), Some(fb)) = (a.as_f64(), b.as_f64()) {
        let res = match op {
            BinaryOp::Lt => fa < fb,
            BinaryOp::Le => fa <= fb,
            BinaryOp::Gt => fa > fb,
            BinaryOp::Ge => fa >= fb,
            _ => unreachable!(),
        };
        return Ok(Value::Bool(res));
    }
    if let (Some(sa), Some(sb)) = (a.as_str(), b.as_str()) {
        let res = match op {
            BinaryOp::Lt => sa < sb,
            BinaryOp::Le => sa <= sb,
            BinaryOp::Gt => sa > sb,
            BinaryOp::Ge => sa >= sb,
            _ => unreachable!(),
        };
        return Ok(Value::Bool(res));
    }
    Err(format!(
        "Cannot order-compare {} and {} in expression",
        json_type_name(a),
        json_type_name(b)
    ))
}

fn lookup_check_output_with_aliases<'a>(
    map: &'a BTreeMap<String, Value>,
    field: &str,
) -> Option<&'a Value> {
    if let Some(v) = map.get(field) {
        return Some(v);
    }
    let aliases: &[&str] = match field {
        "exitCode" => &["exit_code"],
        "exit_code" => &["exitCode"],
        "stdoutTail" => &["stdout_tail", "stdout"],
        "stdout_tail" => &["stdoutTail", "stdout"],
        "stdout" => &["stdout_tail", "stdoutTail"],
        "stderrTail" => &["stderr_tail", "stderr"],
        "stderr_tail" => &["stderrTail", "stderr"],
        "stderr" => &["stderr_tail", "stderrTail"],
        "durationMs" => &["duration_ms"],
        "duration_ms" => &["durationMs"],
        "timedOut" => &["timed_out"],
        "timed_out" => &["timedOut"],
        "iterationsUsed" => &["iterations_used", "iterations"],
        "iterations_used" => &["iterationsUsed", "iterations"],
        "iterations" => &["iterationsUsed", "iterations_used"],
        _ => &[],
    };
    for alias in aliases {
        if let Some(v) = map.get(*alias) {
            return Some(v);
        }
    }
    None
}

fn traverse_nested_value<'a>(
    start: &'a Value,
    segments: &[&str],
    full_path: &str,
) -> Result<Value, String> {
    let mut cur = start;
    for seg in segments {
        match cur {
            Value::Object(map) => {
                cur = map.get(*seg).ok_or_else(|| {
                    format!(
                        "Unresolved template reference '{}': missing nested field '{}'",
                        full_path, seg
                    )
                })?;
            }
            // Optional object outputs (e.g. `lastPostFixCheck` when no post-fix check ran)
            // resolve to `null`; nested field access on `null` stays `null` instead of
            // failing interpolation for guarded/optional references.
            Value::Null => return Ok(Value::Null),
            _ => {
                return Err(format!(
                    "Unresolved template reference '{}': cannot access field '{}' on {}",
                    full_path,
                    seg,
                    json_type_name(cur)
                ));
            }
        }
    }
    Ok(cur.clone())
}

fn resolve_reference(path: &str, ctx: &TemplateContext) -> Result<Value, String> {
    let parts: Vec<&str> = path.split('.').collect();
    let root = parts.first().copied().unwrap_or("");

    match root {
        "inputs" => {
            if parts.len() < 2 || parts[1].is_empty() {
                return Err(format!(
                    "Invalid input reference '{}'; expected 'inputs.<name>'",
                    path
                ));
            }
            let input_name = parts[1];
            let val = ctx.inputs.get(input_name).ok_or_else(|| {
                format!(
                    "Unresolved template reference '{}': workflow input '{}' is not defined",
                    path, input_name
                )
            })?;
            traverse_nested_value(val, &parts[2..], path)
        }
        "steps" => {
            if parts.len() < 4 || parts[1].is_empty() || parts[2] != "outputs" || parts[3].is_empty()
            {
                return Err(format!(
                    "Invalid step output reference '{}'; expected 'steps.<step_id>.outputs.<field>'",
                    path
                ));
            }
            let step_id = parts[1];
            let field = parts[3];
            let step_outputs = ctx.steps.get(step_id).ok_or_else(|| {
                format!(
                    "Unresolved template reference '{}': step '{}' has no recorded outputs",
                    path, step_id
                )
            })?;
            let val = lookup_check_output_with_aliases(step_outputs, field).ok_or_else(|| {
                format!(
                    "Unresolved template reference '{}': output '{}' not found on step '{}'",
                    path, field, step_id
                )
            })?;
            traverse_nested_value(val, &parts[4..], path)
        }
        "run" => {
            if parts.len() != 2 || parts[1].is_empty() {
                return Err(format!(
                    "Invalid run reference '{}'; expected 'run.<field>'",
                    path
                ));
            }
            match parts[1] {
                "id" | "runId" | "run_id" => Ok(Value::String(ctx.run.id.clone())),
                "integrationBranch" | "integration_branch" => {
                    Ok(Value::String(ctx.run.integration_branch.clone()))
                }
                "artifactsDir" | "artifacts_dir" => Ok(Value::String(ctx.run.artifacts_dir.clone())),
                "workingDir" | "working_dir" => Ok(Value::String(ctx.run.working_dir.clone())),
                "workflowId" | "workflow_id" => Ok(Value::String(ctx.run.workflow_id.clone())),
                "workflowSlug" | "workflow_slug" => Ok(Value::String(ctx.run.workflow_slug.clone())),
                other => Err(format!(
                    "Unknown run reference 'run.{}'; allowed fields: id, integrationBranch, artifactsDir, workingDir, workflowId, workflowSlug",
                    other
                )),
            }
        }
        "loop" => {
            let loop_ctx = ctx.loop_ctx.as_ref().ok_or_else(|| {
                format!(
                    "Unresolved template reference '{}': 'loop.*' is only available inside a loop step",
                    path
                )
            })?;
            if parts.len() == 2 {
                return match parts[1] {
                    "iteration" => Ok(json!(loop_ctx.iteration)),
                    "maxIterations" | "max_iterations" => Ok(json!(loop_ctx.max_iterations)),
                    "previousFindings" | "previous_findings" => {
                        if !loop_ctx.previous_findings.is_empty() {
                            Ok(json!(loop_ctx.previous_findings))
                        } else if let Some(val) = loop_ctx
                            .last_evaluator_outputs
                            .get("findings")
                            .filter(|v| !v.is_null())
                        {
                            Ok(val.clone())
                        } else {
                            Ok(Value::Array(Vec::new()))
                        }
                    }
                    "previousCheckStderr"
                    | "previous_check_stderr"
                    | "lastCheckStderr"
                    | "last_check_stderr" => {
                        if !loop_ctx.previous_check_stderr.is_empty() {
                            Ok(Value::String(loop_ctx.previous_check_stderr.clone()))
                        } else if let Some(val) = lookup_check_output_with_aliases(
                            &loop_ctx.last_post_fix_check,
                            "stderr_tail",
                        ) {
                            match val {
                                Value::Null => Ok(Value::String(String::new())),
                                Value::String(s) => Ok(Value::String(s.clone())),
                                other => Ok(Value::String(format_template_value(other))),
                            }
                        } else {
                            Ok(Value::String(String::new()))
                        }
                    }
                    "lastCheckExitCode" | "last_check_exit_code" => {
                        if let Some(code) = loop_ctx.last_check_exit_code {
                            Ok(json!(code))
                        } else if let Some(val) = lookup_check_output_with_aliases(
                            &loop_ctx.last_post_fix_check,
                            "exit_code",
                        ) {
                            Ok(val.clone())
                        } else {
                            Ok(Value::Null)
                        }
                    }
                    other => Err(format!(
                        "Unknown loop reference 'loop.{}'; expected iteration, maxIterations, previousFindings, previousCheckStderr, lastCheckStderr, lastCheckExitCode, lastEvaluatorOutputs.<field>, or lastPostFixCheck.<field>",
                        other
                    )),
                };
            }
            if parts.len() >= 3
                && matches!(parts[1], "lastEvaluatorOutputs" | "last_evaluator_outputs")
                && !parts[2].is_empty()
            {
                let field = parts[2];
                if let Some(val) = loop_ctx.last_evaluator_outputs.get(field) {
                    return traverse_nested_value(val, &parts[3..], path);
                }
                if field == "findings" && parts.len() == 3 {
                    return Ok(json!(loop_ctx.previous_findings));
                }
                return Ok(Value::Null);
            }
            if parts.len() >= 3
                && matches!(parts[1], "lastPostFixCheck" | "last_post_fix_check")
                && !parts[2].is_empty()
            {
                let field = parts[2];
                if let Some(val) =
                    lookup_check_output_with_aliases(&loop_ctx.last_post_fix_check, field)
                {
                    return traverse_nested_value(val, &parts[3..], path);
                }
                return match field {
                    "stderr_tail" | "stderrTail" | "stderr" => {
                        Ok(Value::String(loop_ctx.previous_check_stderr.clone()))
                    }
                    "stdout_tail" | "stdoutTail" | "stdout" => Ok(Value::String(String::new())),
                    "exit_code" | "exitCode" => Ok(loop_ctx
                        .last_check_exit_code
                        .map(|c| json!(c))
                        .unwrap_or(Value::Null)),
                    "duration_ms" | "durationMs" | "passed" | "timed_out" | "timedOut" => {
                        Ok(Value::Null)
                    }
                    _ => Err(format!(
                        "Unresolved template reference '{}': loop postFixCheck output '{}' is not available",
                        path, field
                    )),
                };
            }
            Err(format!(
                "Invalid loop reference '{}'; expected loop.iteration, loop.maxIterations, loop.previousFindings, loop.previousCheckStderr, loop.lastCheckStderr, loop.lastCheckExitCode, loop.lastEvaluatorOutputs.<field>, or loop.lastPostFixCheck.<field>",
                path
            ))
        }
        other => Err(format!(
            "Unknown template namespace '{}' in '{}'; expected inputs, steps, run, or loop",
            other, path
        )),
    }
}
