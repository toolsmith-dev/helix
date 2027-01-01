use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use serde::Deserialize;
use serde_yaml::Value as YamlValue;

use super::bindings::normalize_role_key;
use super::schema::{
    is_valid_identifier, CheckExpectation, CheckOnFail, HumanGateActions, LoopAgentSpec,
    LoopCheckSpec, LoopExhaustedPolicy, WorkflowBindingPolicy, WorkflowDefinition,
    WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowInputSpec, WorkflowMode,
    WorkflowOutputField, WorkflowRoleBinding, WorkflowStage, WorkflowStep, WorkflowStepKind,
    WorkflowTeamDefaults, WorkflowTriggers, WorkflowValidationDiagnostic, MAX_LOOP_ITERATIONS,
    MIN_LOOP_ITERATIONS,
};

#[derive(Debug, Clone)]
pub struct ParsedWorkflow {
    pub definition: WorkflowDefinition,
    pub format: WorkflowFormat,
    pub line_map: HashMap<String, usize>,
}

#[derive(Debug, Clone)]
pub struct ParseWorkflowError {
    pub diagnostics: Vec<WorkflowValidationDiagnostic>,
}

pub fn normalize_line_endings(raw: &str) -> String {
    raw.strip_prefix('\u{FEFF}')
        .unwrap_or(raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
}

pub fn detect_workflow_format(raw: &str, file_path: Option<&Path>) -> WorkflowFormat {
    if let Some(ext) = file_path
        .and_then(|p| p.extension())
        .and_then(|e| e.to_str())
    {
        if ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown") {
            return WorkflowFormat::Markdown;
        }
        if ext.eq_ignore_ascii_case("yaml") || ext.eq_ignore_ascii_case("yml") {
            return WorkflowFormat::Yaml;
        }
    }

    let normalized = normalize_line_endings(raw);
    let lines: Vec<&str> = normalized.split('\n').collect();
    if lines
        .first()
        .is_some_and(|l| l.trim_end_matches([' ', '\t']) == "---")
    {
        if let Some(close_idx) = lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim_end_matches([' ', '\t']) == "---")
            .map(|(i, _)| i)
        {
            let body = &lines[close_idx + 1..];
            if body.iter().any(|l| {
                let t = l.trim_start();
                t.starts_with("### ") || t.starts_with("## ") || t.starts_with("# ")
            }) {
                return WorkflowFormat::Markdown;
            }
        }
    }

    WorkflowFormat::Yaml
}

pub fn parse_workflow(
    raw: &str,
    format: Option<WorkflowFormat>,
) -> Result<ParsedWorkflow, ParseWorkflowError> {
    let normalized = normalize_line_endings(raw);
    if normalized.trim().is_empty() {
        return Err(ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line: Some(1),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "EMPTY_WORKFLOW".to_string(),
                message: "Workflow definition cannot be empty".to_string(),
            }],
        });
    }

    let resolved_format = format.unwrap_or_else(|| detect_workflow_format(&normalized, None));
    match resolved_format {
        WorkflowFormat::Yaml => parse_workflow_yaml(&normalized),
        WorkflowFormat::Markdown => parse_workflow_markdown(&normalized),
    }
}

pub fn parse_workflow_yaml(raw: &str) -> Result<ParsedWorkflow, ParseWorkflowError> {
    let normalized = normalize_line_endings(raw);
    if normalized.trim().is_empty() {
        return Err(ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line: Some(1),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "EMPTY_WORKFLOW".to_string(),
                message: "Workflow YAML cannot be empty".to_string(),
            }],
        });
    }

    let line_map = build_yaml_line_map(&normalized, 0);

    let yaml_val: YamlValue = serde_yaml::from_str(&normalized).map_err(|err| {
        let line = err.location().map(|loc| loc.line());
        ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line,
                severity: WorkflowDiagnosticSeverity::Error,
                code: "YAML_SYNTAX_ERROR".to_string(),
                message: format!("Invalid YAML syntax: {}", err),
            }],
        }
    })?;

    if !yaml_val.is_mapping() {
        return Err(ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line: Some(1),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "YAML_ROOT_NOT_MAPPING".to_string(),
                message: "Workflow YAML root must be a mapping/object".to_string(),
            }],
        });
    }

    let precheck_diags = inspect_raw_yaml_schema(&yaml_val, &line_map);
    if !precheck_diags.is_empty() {
        return Err(ParseWorkflowError {
            diagnostics: precheck_diags,
        });
    }

    let definition: WorkflowDefinition = serde_yaml::from_value(yaml_val).map_err(|err| {
        let line = err.location().map(|loc| loc.line());
        ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line,
                severity: WorkflowDiagnosticSeverity::Error,
                code: "YAML_SCHEMA_ERROR".to_string(),
                message: format!("Workflow schema error: {}", err),
            }],
        }
    })?;

    Ok(ParsedWorkflow {
        definition,
        format: WorkflowFormat::Yaml,
        line_map,
    })
}

fn yaml_get<'a>(val: &'a YamlValue, key: &str) -> Option<&'a YamlValue> {
    val.as_mapping()?.get(YamlValue::String(key.to_string()))
}

fn yaml_str<'a>(val: &'a YamlValue, key: &str) -> Option<&'a str> {
    yaml_get(val, key)?.as_str()
}

#[allow(clippy::too_many_arguments)]
fn check_optional_string_field(
    parent: &YamlValue,
    key: &str,
    path: &str,
    fallback_path: &str,
    line_map: &HashMap<String, usize>,
    code: &str,
    message: String,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    if let Some(v) = yaml_get(parent, key) {
        if !v.is_string() {
            diags.push(WorkflowValidationDiagnostic {
                path: path.to_string(),
                line: line_map
                    .get(path)
                    .or_else(|| line_map.get(fallback_path))
                    .copied(),
                severity: WorkflowDiagnosticSeverity::Error,
                code: code.to_string(),
                message,
            });
        }
    }
}

fn check_target_node_conflict(
    parent: &YamlValue,
    base_path: &str,
    line_map: &HashMap<String, usize>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let Some(id_val) = yaml_get(parent, "targetNodeId") else {
        return;
    };
    let Some(name_val) = yaml_get(parent, "targetNodeName") else {
        return;
    };
    let (Some(id), Some(name)) = (id_val.as_str(), name_val.as_str()) else {
        return;
    };
    let id = id.trim();
    let name = name.trim();
    if !id.is_empty() && !name.is_empty() && id != name {
        let path = format!("{}.targetNodeName", base_path);
        diags.push(WorkflowValidationDiagnostic {
            path: path.clone(),
            line: line_map
                .get(&path)
                .or_else(|| line_map.get(base_path))
                .copied(),
            severity: WorkflowDiagnosticSeverity::Error,
            code: "CONFLICTING_TARGET_NODE".to_string(),
            message: format!(
                "targetNodeName '{}' conflicts with targetNodeId '{}'; specify only one target node reference",
                name, id
            ),
        });
    }
}

fn inspect_raw_yaml_schema(
    root: &YamlValue,
    line_map: &HashMap<String, usize>,
) -> Vec<WorkflowValidationDiagnostic> {
    let mut diags = Vec::new();

    if let Some(policy_val) = yaml_get(root, "bindingPolicy") {
        match policy_val.as_str() {
            Some("strict" | "fallback") => {}
            Some(other) => diags.push(WorkflowValidationDiagnostic {
                path: "bindingPolicy".to_string(),
                line: line_map.get("bindingPolicy").copied(),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "INVALID_BINDING_POLICY".to_string(),
                message: format!(
                    "Invalid bindingPolicy '{}'; expected 'strict' or 'fallback'",
                    other
                ),
            }),
            None => diags.push(WorkflowValidationDiagnostic {
                path: "bindingPolicy".to_string(),
                line: line_map.get("bindingPolicy").copied(),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "INVALID_BINDING_POLICY".to_string(),
                message: "bindingPolicy must be a string ('strict' or 'fallback')".to_string(),
            }),
        }
    }

    if let Some(mode_val) = yaml_get(root, "mode") {
        match mode_val.as_str() {
            Some("strict" | "guided") => {}
            Some(other) => diags.push(WorkflowValidationDiagnostic {
                path: "mode".to_string(),
                line: line_map.get("mode").copied(),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "INVALID_WORKFLOW_MODE".to_string(),
                message: format!(
                    "Invalid workflow mode '{}'; expected 'strict' or 'guided'",
                    other
                ),
            }),
            None => diags.push(WorkflowValidationDiagnostic {
                path: "mode".to_string(),
                line: line_map.get("mode").copied(),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "INVALID_WORKFLOW_MODE".to_string(),
                message: "Workflow 'mode' must be a string ('strict' or 'guided')".to_string(),
            }),
        }
    }

    if let Some(team_val) = yaml_get(root, "team") {
        if let Some(v) = yaml_get(team_val, "defaultAgentConnectionId") {
            if !v.is_string() {
                diags.push(WorkflowValidationDiagnostic {
                    path: "team.defaultAgentConnectionId".to_string(),
                    line: line_map
                        .get("team.defaultAgentConnectionId")
                        .or_else(|| line_map.get("team"))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_AGENT_CONNECTION_ID".to_string(),
                    message: "team.defaultAgentConnectionId must be a string".to_string(),
                });
            }
        }
        check_optional_string_field(
            team_val,
            "defaultAgentKind",
            "team.defaultAgentKind",
            "team",
            line_map,
            "INVALID_AGENT_KIND",
            "team.defaultAgentKind must be a string".to_string(),
            &mut diags,
        );
        check_optional_string_field(
            team_val,
            "defaultAgentName",
            "team.defaultAgentName",
            "team",
            line_map,
            "INVALID_AGENT_NAME",
            "team.defaultAgentName must be a string".to_string(),
            &mut diags,
        );
        if let Some(v) = yaml_get(team_val, "defaultModel") {
            if !v.is_string() {
                diags.push(WorkflowValidationDiagnostic {
                    path: "team.defaultModel".to_string(),
                    line: line_map
                        .get("team.defaultModel")
                        .or_else(|| line_map.get("team"))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_MODEL".to_string(),
                    message: "team.defaultModel must be a string".to_string(),
                });
            }
        }
        if let Some(v) = yaml_get(team_val, "defaultConfigOptions") {
            let valid_mapping = v.as_mapping().is_some_and(|map| {
                map.iter().all(|(ck, cv)| ck.as_str().is_some() && cv.is_string())
            });
            if !valid_mapping {
                diags.push(WorkflowValidationDiagnostic {
                    path: "team.defaultConfigOptions".to_string(),
                    line: line_map
                        .get("team.defaultConfigOptions")
                        .or_else(|| line_map.get("team"))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_CONFIG_OPTIONS".to_string(),
                    message: "team.defaultConfigOptions must be a mapping of option ids to string values".to_string(),
                });
            }
        }
    }

    if let Some(roles_val) = yaml_get(root, "roles") {
        if let Some(roles_map) = roles_val.as_mapping() {
            let mut seen_normalized: HashMap<String, String> = HashMap::new();
            for (k, v) in roles_map {
                let Some(role_key) = k.as_str() else {
                    diags.push(WorkflowValidationDiagnostic {
                        path: "roles".to_string(),
                        line: line_map.get("roles").copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_ROLE_KEY".to_string(),
                        message: "Role keys under 'roles' must be strings".to_string(),
                    });
                    continue;
                };
                let role_path = format!("roles.{}", role_key);
                let role_line = line_map
                    .get(&role_path)
                    .or_else(|| line_map.get("roles"))
                    .copied();
                if !is_valid_identifier(role_key) {
                    diags.push(WorkflowValidationDiagnostic {
                        path: role_path.clone(),
                        line: role_line,
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_ROLE_KEY".to_string(),
                        message: format!(
                            "Role key '{}' must start with a letter or '_' and contain only letters, digits, '_', or '-'",
                            role_key
                        ),
                    });
                } else {
                    let normalized = normalize_role_key(role_key);
                    if let Some(previous) = seen_normalized.get(&normalized) {
                        diags.push(WorkflowValidationDiagnostic {
                            path: role_path.clone(),
                            line: role_line,
                            severity: WorkflowDiagnosticSeverity::Error,
                            code: "DUPLICATE_ROLE_KEY".to_string(),
                            message: format!(
                                "Role key '{}' conflicts with '{}' after normalization ('{}')",
                                role_key, previous, normalized
                            ),
                        });
                    } else {
                        seen_normalized.insert(normalized, role_key.to_string());
                    }
                }

                if !v.is_mapping() {
                    diags.push(WorkflowValidationDiagnostic {
                        path: role_path,
                        line: role_line,
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_ROLE_BINDING".to_string(),
                        message: format!(
                            "Role binding for '{}' must be a mapping with agentConnectionId, agentKind, agentName, model, and/or configOptions",
                            role_key
                        ),
                    });
                    continue;
                }
                check_optional_string_field(
                    v,
                    "agentKind",
                    &format!("{}.agentKind", role_path),
                    &role_path,
                    line_map,
                    "INVALID_AGENT_KIND",
                    format!("roles.{}.agentKind must be a string", role_key),
                    &mut diags,
                );
                check_optional_string_field(
                    v,
                    "agentName",
                    &format!("{}.agentName", role_path),
                    &role_path,
                    line_map,
                    "INVALID_AGENT_NAME",
                    format!("roles.{}.agentName must be a string", role_key),
                    &mut diags,
                );
                if let Some(agent_val) = yaml_get(v, "agentConnectionId") {
                    if !agent_val.is_string() {
                        let path = format!("{}.agentConnectionId", role_path);
                        diags.push(WorkflowValidationDiagnostic {
                            path: path.clone(),
                            line: line_map
                                .get(&path)
                                .or_else(|| line_map.get(&role_path))
                                .copied(),
                            severity: WorkflowDiagnosticSeverity::Error,
                            code: "INVALID_AGENT_CONNECTION_ID".to_string(),
                            message: format!(
                                "roles.{}.agentConnectionId must be a string",
                                role_key
                            ),
                        });
                    }
                }
                if let Some(model_val) = yaml_get(v, "model") {
                    if !model_val.is_string() {
                        let path = format!("{}.model", role_path);
                        diags.push(WorkflowValidationDiagnostic {
                            path: path.clone(),
                            line: line_map
                                .get(&path)
                                .or_else(|| line_map.get(&role_path))
                                .copied(),
                            severity: WorkflowDiagnosticSeverity::Error,
                            code: "INVALID_MODEL".to_string(),
                            message: format!("roles.{}.model must be a string", role_key),
                        });
                    }
                }
                if let Some(config_val) = yaml_get(v, "configOptions") {
                    let valid_mapping = config_val.as_mapping().is_some_and(|map| {
                        map.iter().all(|(ck, cv)| ck.as_str().is_some() && cv.is_string())
                    });
                    if !valid_mapping {
                        let path = format!("{}.configOptions", role_path);
                        diags.push(WorkflowValidationDiagnostic {
                            path: path.clone(),
                            line: line_map
                                .get(&path)
                                .or_else(|| line_map.get(&role_path))
                                .copied(),
                            severity: WorkflowDiagnosticSeverity::Error,
                            code: "INVALID_CONFIG_OPTIONS".to_string(),
                            message: format!(
                                "roles.{}.configOptions must be a mapping of option ids to string values",
                                role_key
                            ),
                        });
                    }
                }
            }
        } else if !roles_val.is_null() {
            diags.push(WorkflowValidationDiagnostic {
                path: "roles".to_string(),
                line: line_map.get("roles").copied(),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "INVALID_ROLE_BINDING".to_string(),
                message: "'roles' must be a mapping of role keys to role bindings".to_string(),
            });
        }
    }

    if let Some(inputs_map) = yaml_get(root, "inputs").and_then(|v| v.as_mapping()) {
        for (k, v) in inputs_map {
            let Some(name) = k.as_str() else { continue };
            let base = format!("inputs.{}", name);
            if let Some(t_val) = yaml_get(v, "type") {
                match t_val.as_str() {
                    Some("string" | "text" | "boolean" | "number" | "enum") => {}
                    Some(other) => diags.push(WorkflowValidationDiagnostic {
                        path: format!("{}.type", base),
                        line: line_map
                            .get(&format!("{}.type", base))
                            .or_else(|| line_map.get(&base))
                            .copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_INPUT_TYPE".to_string(),
                        message: format!(
                            "Invalid input type '{}' for '{}'; expected string, text, boolean, number, or enum",
                            other, name
                        ),
                    }),
                    None => diags.push(WorkflowValidationDiagnostic {
                        path: format!("{}.type", base),
                        line: line_map
                            .get(&format!("{}.type", base))
                            .or_else(|| line_map.get(&base))
                            .copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_INPUT_TYPE".to_string(),
                        message: format!("Input '{}' type must be a string", name),
                    }),
                }
            } else {
                diags.push(WorkflowValidationDiagnostic {
                    path: format!("{}.type", base),
                    line: line_map.get(&base).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "MISSING_INPUT_TYPE".to_string(),
                    message: format!("Input '{}' is missing required 'type' field", name),
                });
            }
        }
    }

    if let Some(stages_seq) = yaml_get(root, "stages").and_then(|v| v.as_sequence()) {
        for (si, stage_val) in stages_seq.iter().enumerate() {
            let stage_path = format!("stages[{}]", si);
            if let Some(steps_seq) = yaml_get(stage_val, "steps").and_then(|v| v.as_sequence()) {
                for (ti, step_val) in steps_seq.iter().enumerate() {
                    let step_path = format!("{}.steps[{}]", stage_path, ti);
                    if let Some(kind_val) = yaml_get(step_val, "kind") {
                        match kind_val.as_str() {
                            Some("agent" | "check" | "human_gate" | "loop") => {}
                            Some(other) => diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.kind", step_path),
                                line: line_map
                                    .get(&format!("{}.kind", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_STEP_KIND".to_string(),
                                message: format!(
                                    "Invalid step kind '{}'; expected agent, check, human_gate, or loop",
                                    other
                                ),
                            }),
                            None => diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.kind", step_path),
                                line: line_map.get(&step_path).copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_STEP_KIND".to_string(),
                                message: "Step 'kind' must be a string".to_string(),
                            }),
                        }
                    } else {
                        diags.push(WorkflowValidationDiagnostic {
                            path: format!("{}.kind", step_path),
                            line: line_map.get(&step_path).copied(),
                            severity: WorkflowDiagnosticSeverity::Error,
                            code: "MISSING_STEP_KIND".to_string(),
                            message: "Step is missing required 'kind' field".to_string(),
                        });
                    }

                    if let Some(expect_val) = yaml_get(step_val, "expect") {
                        match expect_val.as_str() {
                            Some("exit_0" | "exit_nonzero" | "output_matches") => {}
                            Some(other) => diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.expect", step_path),
                                line: line_map
                                    .get(&format!("{}.expect", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_CHECK_EXPECT".to_string(),
                                message: format!(
                                    "Invalid check expectation '{}'; expected 'exit_0', 'exit_nonzero', or 'output_matches'",
                                    other
                                ),
                            }),
                            None => diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.expect", step_path),
                                line: line_map
                                    .get(&format!("{}.expect", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_CHECK_EXPECT".to_string(),
                                message: "Check 'expect' must be 'exit_0', 'exit_nonzero', or 'output_matches'".to_string(),
                            }),
                        }
                    }

                    if let Some(model_val) = yaml_get(step_val, "model") {
                        if !model_val.is_string() {
                            diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.model", step_path),
                                line: line_map
                                    .get(&format!("{}.model", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_MODEL".to_string(),
                                message: "Step 'model' must be a string".to_string(),
                            });
                        }
                    }
                    if let Some(agent_val) = yaml_get(step_val, "agentConnectionId") {
                        if !agent_val.is_string() {
                            diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.agentConnectionId", step_path),
                                line: line_map
                                    .get(&format!("{}.agentConnectionId", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_AGENT_CONNECTION_ID".to_string(),
                                message: "Step 'agentConnectionId' must be a string".to_string(),
                            });
                        }
                    }
                    check_optional_string_field(
                        step_val,
                        "agentKind",
                        &format!("{}.agentKind", step_path),
                        &step_path,
                        line_map,
                        "INVALID_AGENT_KIND",
                        "Step 'agentKind' must be a string".to_string(),
                        &mut diags,
                    );
                    check_optional_string_field(
                        step_val,
                        "agentName",
                        &format!("{}.agentName", step_path),
                        &step_path,
                        line_map,
                        "INVALID_AGENT_NAME",
                        "Step 'agentName' must be a string".to_string(),
                        &mut diags,
                    );
                    check_optional_string_field(
                        step_val,
                        "targetNodeName",
                        &format!("{}.targetNodeName", step_path),
                        &step_path,
                        line_map,
                        "INVALID_TARGET_NODE_NAME",
                        "Step 'targetNodeName' must be a string".to_string(),
                        &mut diags,
                    );
                    check_target_node_conflict(step_val, &step_path, line_map, &mut diags);
                    for (sub_name, sub_val) in [
                        ("evaluator", yaml_get(step_val, "evaluator")),
                        (
                            "optimizer",
                            yaml_get(step_val, "optimizer").or_else(|| yaml_get(step_val, "fixer")),
                        ),
                    ] {
                        let Some(sub_val) = sub_val else { continue };
                        if !sub_val.is_mapping() {
                            continue;
                        }
                        if let Some(model_val) = yaml_get(sub_val, "model") {
                            if !model_val.is_string() {
                                let path = format!("{}.{}.model", step_path, sub_name);
                                diags.push(WorkflowValidationDiagnostic {
                                    path: path.clone(),
                                    line: line_map
                                        .get(&path)
                                        .or_else(|| line_map.get(&format!("{}.{}", step_path, sub_name)))
                                        .or_else(|| line_map.get(&step_path))
                                        .copied(),
                                    severity: WorkflowDiagnosticSeverity::Error,
                                    code: "INVALID_MODEL".to_string(),
                                    message: format!(
                                        "{} 'model' must be a string",
                                        match sub_name {
                                            "evaluator" => "Loop evaluator",
                                            _ => "Loop optimizer/fixer",
                                        }
                                    ),
                                });
                            }
                        }
                        if let Some(agent_val) = yaml_get(sub_val, "agentConnectionId") {
                            if !agent_val.is_string() {
                                let path = format!("{}.{}.agentConnectionId", step_path, sub_name);
                                diags.push(WorkflowValidationDiagnostic {
                                    path: path.clone(),
                                    line: line_map
                                        .get(&path)
                                        .or_else(|| line_map.get(&format!("{}.{}", step_path, sub_name)))
                                        .or_else(|| line_map.get(&step_path))
                                        .copied(),
                                    severity: WorkflowDiagnosticSeverity::Error,
                                    code: "INVALID_AGENT_CONNECTION_ID".to_string(),
                                    message: "Loop substep 'agentConnectionId' must be a string"
                                        .to_string(),
                                });
                            }
                        }
                        let sub_base = format!("{}.{}", step_path, sub_name);
                        check_optional_string_field(
                            sub_val,
                            "agentKind",
                            &format!("{}.agentKind", sub_base),
                            &sub_base,
                            line_map,
                            "INVALID_AGENT_KIND",
                            "Loop substep 'agentKind' must be a string".to_string(),
                            &mut diags,
                        );
                        check_optional_string_field(
                            sub_val,
                            "agentName",
                            &format!("{}.agentName", sub_base),
                            &sub_base,
                            line_map,
                            "INVALID_AGENT_NAME",
                            "Loop substep 'agentName' must be a string".to_string(),
                            &mut diags,
                        );
                        check_optional_string_field(
                            sub_val,
                            "targetNodeName",
                            &format!("{}.targetNodeName", sub_base),
                            &sub_base,
                            line_map,
                            "INVALID_TARGET_NODE_NAME",
                            "Loop substep 'targetNodeName' must be a string".to_string(),
                            &mut diags,
                        );
                        check_target_node_conflict(sub_val, &sub_base, line_map, &mut diags);
                    }
                    if let Some(max_iter_val) = yaml_get(step_val, "maxIterations") {
                        if let Some(n) = max_iter_val.as_i64() {
                            if n < 0 {
                                diags.push(WorkflowValidationDiagnostic {
                                    path: format!("{}.maxIterations", step_path),
                                    line: line_map
                                        .get(&format!("{}.maxIterations", step_path))
                                        .or_else(|| line_map.get(&step_path))
                                        .copied(),
                                    severity: WorkflowDiagnosticSeverity::Error,
                                    code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
                                    message: format!(
                                        "Loop maxIterations must be between {} and {} (got {})",
                                        MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS, n
                                    ),
                                });
                            }
                        } else if !max_iter_val.is_u64() {
                            diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.maxIterations", step_path),
                                line: line_map
                                    .get(&format!("{}.maxIterations", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
                                message: format!(
                                    "Loop maxIterations must be a literal integer {}..={}; templates are not allowed",
                                    MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS
                                ),
                            });
                        }
                    }

                    if let Some(on_fail_val) = yaml_get(step_val, "onFail") {
                        if let Some(max_iter_val) = yaml_get(on_fail_val, "maxIterations") {
                            if let Some(n) = max_iter_val.as_i64() {
                                if n < 0 {
                                    diags.push(WorkflowValidationDiagnostic {
                                        path: format!("{}.onFail.maxIterations", step_path),
                                        line: line_map
                                            .get(&format!("{}.onFail.maxIterations", step_path))
                                            .or_else(|| line_map.get(&format!("{}.onFail", step_path)))
                                            .or_else(|| line_map.get(&step_path))
                                            .copied(),
                                        severity: WorkflowDiagnosticSeverity::Error,
                                        code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
                                        message: format!(
                                            "Step onFail.maxIterations must be between {} and {} (got {})",
                                            MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS, n
                                        ),
                                    });
                                }
                            } else if !max_iter_val.is_u64() {
                                diags.push(WorkflowValidationDiagnostic {
                                    path: format!("{}.onFail.maxIterations", step_path),
                                    line: line_map
                                        .get(&format!("{}.onFail.maxIterations", step_path))
                                        .or_else(|| line_map.get(&format!("{}.onFail", step_path)))
                                        .or_else(|| line_map.get(&step_path))
                                        .copied(),
                                    severity: WorkflowDiagnosticSeverity::Error,
                                    code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
                                    message: format!(
                                        "Step onFail.maxIterations must be a literal integer {}..={}; templates are not allowed",
                                        MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS
                                    ),
                                });
                            }
                        }
                    }

                    if let Some(on_ex_val) = yaml_get(step_val, "onExhausted") {
                        match on_ex_val.as_str() {
                            Some("human_gate" | "fail") => {}
                            Some(other) => diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.onExhausted", step_path),
                                line: line_map
                                    .get(&format!("{}.onExhausted", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_LOOP_ON_EXHAUSTED".to_string(),
                                message: format!(
                                    "Invalid loop onExhausted policy '{}'; expected 'human_gate' or 'fail'",
                                    other
                                ),
                            }),
                            None => diags.push(WorkflowValidationDiagnostic {
                                path: format!("{}.onExhausted", step_path),
                                line: line_map
                                    .get(&format!("{}.onExhausted", step_path))
                                    .or_else(|| line_map.get(&step_path))
                                    .copied(),
                                severity: WorkflowDiagnosticSeverity::Error,
                                code: "INVALID_LOOP_ON_EXHAUSTED".to_string(),
                                message: "Loop 'onExhausted' must be 'human_gate' or 'fail'"
                                    .to_string(),
                            }),
                        }
                    }

                    if let Some(pfc) = yaml_get(step_val, "postFixCheck") {
                        if let Some(target_val) = yaml_get(pfc, "targetNodeName") {
                            if !target_val.is_string() {
                                diags.push(WorkflowValidationDiagnostic {
                                    path: format!("{}.postFixCheck.targetNodeName", step_path),
                                    line: line_map
                                        .get(&format!("{}.postFixCheck.targetNodeName", step_path))
                                        .or_else(|| line_map.get(&format!("{}.postFixCheck", step_path)))
                                        .or_else(|| line_map.get(&step_path))
                                        .copied(),
                                    severity: WorkflowDiagnosticSeverity::Error,
                                    code: "INVALID_TARGET_NODE_NAME".to_string(),
                                    message: "postFixCheck 'targetNodeName' must be a string"
                                        .to_string(),
                                });
                            }
                        }
                        check_target_node_conflict(
                            pfc,
                            &format!("{}.postFixCheck", step_path),
                            line_map,
                            &mut diags,
                        );
                        if let Some(expect_val) = yaml_get(pfc, "expect") {
                            match expect_val.as_str() {
                                Some("exit_0" | "exit_nonzero" | "output_matches") => {}
                                Some(other) => diags.push(WorkflowValidationDiagnostic {
                                    path: format!("{}.postFixCheck.expect", step_path),
                                    line: line_map
                                        .get(&format!("{}.postFixCheck.expect", step_path))
                                        .or_else(|| line_map.get(&format!("{}.postFixCheck", step_path)))
                                        .or_else(|| line_map.get(&step_path))
                                        .copied(),
                                    severity: WorkflowDiagnosticSeverity::Error,
                                    code: "INVALID_CHECK_EXPECT".to_string(),
                                    message: format!(
                                        "Invalid postFixCheck expectation '{}'; expected 'exit_0', 'exit_nonzero', or 'output_matches'",
                                        other
                                    ),
                                }),
                                None => diags.push(WorkflowValidationDiagnostic {
                                    path: format!("{}.postFixCheck.expect", step_path),
                                    line: line_map
                                        .get(&format!("{}.postFixCheck.expect", step_path))
                                        .or_else(|| line_map.get(&step_path))
                                        .copied(),
                                    severity: WorkflowDiagnosticSeverity::Error,
                                    code: "INVALID_CHECK_EXPECT".to_string(),
                                    message: "postFixCheck 'expect' must be 'exit_0', 'exit_nonzero', or 'output_matches'".to_string(),
                                }),
                            }
                        }
                    }

                    inspect_raw_outputs(
                        yaml_get(step_val, "outputs"),
                        &format!("{}.outputs", step_path),
                        line_map,
                        &mut diags,
                    );
                    if let Some(eval_val) = yaml_get(step_val, "evaluator") {
                        inspect_raw_outputs(
                            yaml_get(eval_val, "outputs"),
                            &format!("{}.evaluator.outputs", step_path),
                            line_map,
                            &mut diags,
                        );
                    }
                    if let Some(opt_val) =
                        yaml_get(step_val, "optimizer").or_else(|| yaml_get(step_val, "fixer"))
                    {
                        inspect_raw_outputs(
                            yaml_get(opt_val, "outputs"),
                            &format!("{}.optimizer.outputs", step_path),
                            line_map,
                            &mut diags,
                        );
                    }
                }
            }
        }
    }

    diags
}

fn inspect_raw_outputs(
    outputs_val: Option<&YamlValue>,
    base_path: &str,
    line_map: &HashMap<String, usize>,
    diags: &mut Vec<WorkflowValidationDiagnostic>,
) {
    let Some(map) = outputs_val.and_then(|v| v.as_mapping()) else {
        return;
    };
    for (k, v) in map {
        let Some(field) = k.as_str() else { continue };
        let field_path = format!("{}.{}", base_path, field);
        if let Some(t_val) = yaml_get(v, "type") {
            match t_val.as_str() {
                Some(
                    "string"
                    | "number"
                    | "boolean"
                    | "enum"
                    | "url"
                    | "file_path"
                    | "string_array"
                    | "file_path_array"
                    | "json",
                ) => {}
                Some(other) => diags.push(WorkflowValidationDiagnostic {
                    path: format!("{}.type", field_path),
                    line: line_map
                        .get(&field_path)
                        .or_else(|| line_map.get(base_path))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_OUTPUT_TYPE".to_string(),
                    message: format!(
                        "Invalid output type '{}' for '{}'; expected string, number, boolean, enum, url, file_path, string_array, file_path_array, or json",
                        other, field
                    ),
                }),
                None => diags.push(WorkflowValidationDiagnostic {
                    path: format!("{}.type", field_path),
                    line: line_map
                        .get(&field_path)
                        .or_else(|| line_map.get(base_path))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_OUTPUT_TYPE".to_string(),
                    message: format!("Output '{}' type must be a string", field),
                }),
            }
        } else {
            diags.push(WorkflowValidationDiagnostic {
                path: format!("{}.type", field_path),
                line: line_map
                    .get(&field_path)
                    .or_else(|| line_map.get(base_path))
                    .copied(),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "MISSING_OUTPUT_TYPE".to_string(),
                message: format!("Output '{}' is missing required 'type' field", field),
            });
        }
    }
}

/// Scans a YAML document and maps canonical schema paths (e.g. `stages[0].steps[1].command`,
/// `inputs.goal.primary`, `apiVersion`) to 1-based line numbers.
pub(crate) fn build_yaml_line_map(raw: &str, line_offset: usize) -> HashMap<String, usize> {
    let mut map = HashMap::new();
    let lines: Vec<&str> = raw.split('\n').collect();

    #[derive(Debug, Clone)]
    enum Ctx {
        Top,
        Inputs,
        InputField(String),
        Team,
        Roles,
        RoleBinding(String),
        ConfigOptions(String),
        Triggers,
        TriggersWebhook,
        TriggersWebhookChild(String),
        Stages,
        Stage(usize),
        Steps(usize),
        Step(usize, usize),
        StepChild(usize, usize, String),
        StepSubChild(usize, usize, String, String),
    }

    let mut stack: Vec<(usize, Ctx)> = vec![(0, Ctx::Top)];
    let mut stage_idx: Option<usize> = None;
    let mut step_idx: Option<usize> = None;
    let mut in_block_scalar_indent: Option<usize> = None;

    for (idx, line) in lines.iter().enumerate() {
        let line_no = idx + 1 + line_offset;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed == "---" || trimmed == "..." {
            continue;
        }
        let indent = line.bytes().take_while(|&b| b == b' ').count();

        if let Some(block_indent) = in_block_scalar_indent {
            if indent > block_indent {
                continue;
            }
            in_block_scalar_indent = None;
        }

        // Pop contexts that are at >= current indent (except list items at same indent)
        let is_seq_item = trimmed.starts_with("- ") || trimmed == "-";
        while stack.len() > 1 {
            let (top_indent, ref top_ctx) = stack[stack.len() - 1];
            let keep = match top_ctx {
                Ctx::Stages | Ctx::Steps(_) if is_seq_item && indent >= top_indent => true,
                _ => indent > top_indent,
            };
            if keep {
                break;
            }
            stack.pop();
        }

        let current_ctx = stack.last().map(|(_, c)| c.clone()).unwrap_or(Ctx::Top);

        if is_seq_item {
            let after_dash = trimmed.strip_prefix('-').unwrap_or("").trim();
            match current_ctx {
                Ctx::Stages => {
                    let next_si = stage_idx.map(|s| s + 1).unwrap_or(0);
                    stage_idx = Some(next_si);
                    step_idx = None;
                    let path = format!("stages[{}]", next_si);
                    map.entry(path.clone()).or_insert(line_no);
                    stack.push((indent, Ctx::Stage(next_si)));
                    if let Some((k, v)) = split_yaml_kv(after_dash) {
                        map.entry(format!("{}.{}", path, k)).or_insert(line_no);
                        if is_block_scalar(v) {
                            in_block_scalar_indent = Some(indent);
                        }
                    }
                    continue;
                }
                Ctx::Steps(si) => {
                    let next_ti = step_idx.map(|t| t + 1).unwrap_or(0);
                    step_idx = Some(next_ti);
                    let path = format!("stages[{}].steps[{}]", si, next_ti);
                    map.entry(path.clone()).or_insert(line_no);
                    stack.push((indent, Ctx::Step(si, next_ti)));
                    if let Some((k, v)) = split_yaml_kv(after_dash) {
                        map.entry(format!("{}.{}", path, k)).or_insert(line_no);
                        if is_block_scalar(v) {
                            in_block_scalar_indent = Some(indent);
                        }
                    }
                    continue;
                }
                _ => continue,
            }
        }

        let Some((key, val)) = split_yaml_kv(trimmed) else {
            continue;
        };

        if is_block_scalar(val) {
            in_block_scalar_indent = Some(indent);
        }

        match current_ctx {
            Ctx::Top => {
                map.entry(key.to_string()).or_insert(line_no);
                match key {
                    "inputs" => stack.push((indent, Ctx::Inputs)),
                    "team" => stack.push((indent, Ctx::Team)),
                    "roles" => stack.push((indent, Ctx::Roles)),
                    "triggers" => stack.push((indent, Ctx::Triggers)),
                    "stages" => stack.push((indent, Ctx::Stages)),
                    _ => {}
                }
            }
            Ctx::Team => {
                map.entry(format!("team.{}", key)).or_insert(line_no);
            }
            Ctx::Roles => {
                map.entry(format!("roles.{}", key)).or_insert(line_no);
                stack.push((indent, Ctx::RoleBinding(key.to_string())));
            }
            Ctx::RoleBinding(role_key) => {
                map.entry(format!("roles.{}.{}", role_key, key))
                    .or_insert(line_no);
                if key == "configOptions" {
                    stack.push((
                        indent,
                        Ctx::ConfigOptions(format!("roles.{}.configOptions", role_key)),
                    ));
                }
            }
            Ctx::ConfigOptions(prefix) => {
                map.entry(format!("{}.{}", prefix, key)).or_insert(line_no);
            }
            Ctx::Triggers => {
                map.entry(format!("triggers.{}", key)).or_insert(line_no);
                if key == "webhook" {
                    stack.push((indent, Ctx::TriggersWebhook));
                }
            }
            Ctx::TriggersWebhook => {
                map.entry(format!("triggers.webhook.{}", key))
                    .or_insert(line_no);
                if matches!(
                    key,
                    "inputMapping" | "input_mapping" | "inputsMap" | "filterRules" | "filter_rules" | "filters"
                ) {
                    let canonical = match key {
                        "input_mapping" | "inputsMap" => "inputMapping",
                        "filter_rules" | "filters" => "filterRules",
                        other => other,
                    };
                    stack.push((indent, Ctx::TriggersWebhookChild(canonical.to_string())));
                }
            }
            Ctx::TriggersWebhookChild(ref child) => {
                map.entry(format!("triggers.webhook.{}.{}", child, key))
                    .or_insert(line_no);
            }
            Ctx::Inputs => {
                let p = format!("inputs.{}", key);
                map.entry(p).or_insert(line_no);
                stack.push((indent, Ctx::InputField(key.to_string())));
            }
            Ctx::InputField(ref name) => {
                map.entry(format!("inputs.{}.{}", name, key))
                    .or_insert(line_no);
            }
            Ctx::Stage(si) => {
                let p = format!("stages[{}].{}", si, key);
                map.entry(p).or_insert(line_no);
                if key == "steps" {
                    step_idx = None;
                    stack.push((indent, Ctx::Steps(si)));
                }
            }
            Ctx::Step(si, ti) => {
                let p = format!("stages[{}].steps[{}].{}", si, ti, key);
                map.entry(p).or_insert(line_no);
                if key == "fixer" {
                    map.entry(format!("stages[{}].steps[{}].optimizer", si, ti))
                        .or_insert(line_no);
                } else if key == "pass_when" {
                    map.entry(format!("stages[{}].steps[{}].passWhen", si, ti))
                        .or_insert(line_no);
                }
                if key == "configOptions" {
                    stack.push((
                        indent,
                        Ctx::ConfigOptions(format!(
                            "stages[{}].steps[{}].configOptions",
                            si, ti
                        )),
                    ));
                }
                if matches!(
                    key,
                    "onFail"
                        | "actions"
                        | "outputs"
                        | "evaluator"
                        | "optimizer"
                        | "fixer"
                        | "postFixCheck"
                ) {
                    let child_key = if key == "fixer" { "optimizer" } else { key };
                    stack.push((indent, Ctx::StepChild(si, ti, child_key.to_string())));
                }
            }
            Ctx::StepChild(si, ti, ref child) => {
                let p = format!("stages[{}].steps[{}].{}.{}", si, ti, child, key);
                map.entry(p).or_insert(line_no);
                if key == "configOptions" {
                    stack.push((
                        indent,
                        Ctx::ConfigOptions(format!(
                            "stages[{}].steps[{}].{}.configOptions",
                            si, ti, child
                        )),
                    ));
                } else if matches!(key, "approve" | "rework" | "reject" | "outputs") {
                    stack.push((
                        indent,
                        Ctx::StepSubChild(si, ti, child.clone(), key.to_string()),
                    ));
                }
            }
            Ctx::StepSubChild(si, ti, ref child, ref sub) => {
                let p = format!("stages[{}].steps[{}].{}.{}.{}", si, ti, child, sub, key);
                map.entry(p).or_insert(line_no);
            }
            Ctx::Stages | Ctx::Steps(_) => {}
        }
    }

    map
}

fn split_yaml_kv(trimmed: &str) -> Option<(&str, &str)> {
    let (k, v) = trimmed.split_once(':')?;
    let key = k.trim().trim_matches(|c| c == '"' || c == '\'');
    if key.is_empty() || key.contains(' ') {
        return None;
    }
    Some((key, v.trim()))
}

fn is_block_scalar(val: &str) -> bool {
    matches!(val, "|" | "|-" | "|+" | ">" | ">-" | ">+")
}

// ---------------------------------------------------------------------------
// Markdown frontmatter + `## Step:` shorthand parser
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MarkdownFrontmatter {
    pub api_version: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_md_version")]
    pub version: i64,
    #[serde(default = "default_md_category")]
    pub category: String,
    #[serde(default)]
    pub mode: WorkflowMode,
    #[serde(default)]
    pub binding_policy: WorkflowBindingPolicy,
    #[serde(default)]
    pub team: Option<WorkflowTeamDefaults>,
    #[serde(default)]
    pub roles: BTreeMap<String, WorkflowRoleBinding>,
    #[serde(default)]
    pub inputs: BTreeMap<String, WorkflowInputSpec>,
    #[serde(default)]
    pub triggers: WorkflowTriggers,
}

fn default_md_version() -> i64 {
    1
}

fn default_md_category() -> String {
    "general".to_string()
}

pub fn parse_workflow_markdown(raw: &str) -> Result<ParsedWorkflow, ParseWorkflowError> {
    let normalized = normalize_line_endings(raw);
    let lines: Vec<&str> = normalized.split('\n').collect();

    if !lines
        .first()
        .is_some_and(|l| l.trim_end_matches([' ', '\t']) == "---")
    {
        return Err(ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line: Some(1),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "MARKDOWN_FRONTMATTER_MISSING".to_string(),
                message: "Markdown workflow must begin with YAML frontmatter fenced by '---'"
                    .to_string(),
            }],
        });
    }

    let Some(close_idx) = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, l)| l.trim_end_matches([' ', '\t']) == "---")
        .map(|(i, _)| i)
    else {
        return Err(ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line: Some(1),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "MARKDOWN_FRONTMATTER_UNCLOSED".to_string(),
                message: "Markdown workflow frontmatter is missing closing '---'".to_string(),
            }],
        });
    };

    let fm_text = lines[1..close_idx].join("\n");
    let mut line_map = build_yaml_line_map(&fm_text, 1);

    let fm_yaml: YamlValue = serde_yaml::from_str(&fm_text).map_err(|err| {
        let line = err.location().map(|loc| loc.line() + 1);
        ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line,
                severity: WorkflowDiagnosticSeverity::Error,
                code: "YAML_SYNTAX_ERROR".to_string(),
                message: format!("Invalid YAML frontmatter: {}", err),
            }],
        }
    })?;

    let precheck = inspect_raw_yaml_schema(&fm_yaml, &line_map);
    if !precheck.is_empty() {
        return Err(ParseWorkflowError {
            diagnostics: precheck,
        });
    }

    let fm: MarkdownFrontmatter = serde_yaml::from_value(fm_yaml).map_err(|err| {
        let line = err.location().map(|loc| loc.line() + 1);
        ParseWorkflowError {
            diagnostics: vec![WorkflowValidationDiagnostic {
                path: String::new(),
                line,
                severity: WorkflowDiagnosticSeverity::Error,
                code: "YAML_SCHEMA_ERROR".to_string(),
                message: format!("Invalid Markdown workflow frontmatter: {}", err),
            }],
        }
    })?;

    let mut stages: Vec<WorkflowStage> = Vec::new();
    let mut explicit_stage_active = false;
    let mut diags: Vec<WorkflowValidationDiagnostic> = Vec::new();

    // Collect sections starting at `## Stage:` or `## Step:`
    enum SectionKind {
        Stage { header: String, line_no: usize },
        Step { header: String, line_no: usize },
    }
    struct RawSection {
        kind: SectionKind,
        body_lines: Vec<(usize, String)>,
    }

    let mut sections: Vec<RawSection> = Vec::new();
    let mut in_fence = false;

    for (rel_idx, &line) in lines[close_idx + 1..].iter().enumerate() {
        let line_no = close_idx + 2 + rel_idx;
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            if let Some(sec) = sections.last_mut() {
                sec.body_lines.push((line_no, line.to_string()));
            }
            continue;
        }
        if !in_fence {
            if let Some(rest) = strip_heading_prefix(trimmed, "Stage:") {
                sections.push(RawSection {
                    kind: SectionKind::Stage {
                        header: rest.to_string(),
                        line_no,
                    },
                    body_lines: Vec::new(),
                });
                continue;
            }
            if let Some(rest) = strip_heading_prefix(trimmed, "Step:") {
                sections.push(RawSection {
                    kind: SectionKind::Step {
                        header: rest.to_string(),
                        line_no,
                    },
                    body_lines: Vec::new(),
                });
                continue;
            }
        }
        if let Some(sec) = sections.last_mut() {
            sec.body_lines.push((line_no, line.to_string()));
        }
    }

    for section in sections {
        match section.kind {
            SectionKind::Stage { header, line_no } => {
                explicit_stage_active = true;
                let (stage_id, stage_name) = parse_stage_heading(&header, stages.len() + 1);
                let si = stages.len();
                line_map.insert(format!("stages[{}]", si), line_no);
                line_map.insert(format!("stages[{}].id", si), line_no);
                line_map.insert(format!("stages[{}].name", si), line_no);
                stages.push(WorkflowStage {
                    id: stage_id,
                    name: stage_name,
                    description: None,
                    steps: Vec::new(),
                });
            }
            SectionKind::Step { header, line_no } => {
                let (si, ti) = if explicit_stage_active && !stages.is_empty() {
                    let si = stages.len() - 1;
                    let ti = stages[si].steps.len();
                    (si, ti)
                } else {
                    let si = stages.len();
                    (si, 0)
                };

                let step_path = format!("stages[{}].steps[{}]", si, ti);
                match parse_markdown_step(
                    &header,
                    line_no,
                    &section.body_lines,
                    &step_path,
                    &mut line_map,
                ) {
                    Ok(step) => {
                        if explicit_stage_active && !stages.is_empty() {
                            stages[si].steps.push(step);
                        } else {
                            let stage_id = format!("stage_{}", step.id);
                            let stage_name = step.title.clone();
                            line_map.insert(format!("stages[{}]", si), line_no);
                            line_map.insert(format!("stages[{}].id", si), line_no);
                            line_map.insert(format!("stages[{}].name", si), line_no);
                            stages.push(WorkflowStage {
                                id: stage_id,
                                name: stage_name,
                                description: None,
                                steps: vec![step],
                            });
                        }
                    }
                    Err(mut step_diags) => diags.append(&mut step_diags),
                }
            }
        }
    }

    if !diags.is_empty() {
        return Err(ParseWorkflowError { diagnostics: diags });
    }

    Ok(ParsedWorkflow {
        definition: WorkflowDefinition {
            api_version: fm.api_version,
            id: fm.id,
            name: fm.name,
            description: fm.description,
            version: fm.version,
            category: fm.category,
            mode: fm.mode,
            binding_policy: fm.binding_policy,
            team: fm.team,
            roles: fm.roles,
            inputs: fm.inputs,
            triggers: fm.triggers,
            stages,
        },
        format: WorkflowFormat::Markdown,
        line_map,
    })
}

fn strip_heading_prefix<'a>(trimmed: &'a str, label: &str) -> Option<&'a str> {
    let rest = trimmed
        .strip_prefix("### ")
        .or_else(|| trimmed.strip_prefix("## "))?;
    let rest_trimmed = rest.trim_start();
    if rest_trimmed.len() >= label.len()
        && rest_trimmed[..label.len()].eq_ignore_ascii_case(label)
    {
        Some(rest_trimmed[label.len()..].trim())
    } else {
        None
    }
}

fn sanitize_ident(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_underscore = false;
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }
    out.trim_matches('_').to_string()
}

fn humanize_id(id: &str) -> String {
    id.split(['_', '-'])
        .filter(|s| !s.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_stage_heading(header: &str, ordinal: usize) -> (String, String) {
    let trimmed = header.trim();
    if let Some((left, right)) = trimmed
        .split_once(" — ")
        .or_else(|| trimmed.split_once(" - "))
        .or_else(|| trimmed.split_once(": "))
    {
        let id = sanitize_ident(left);
        let name = right.trim().to_string();
        let final_id = if id.is_empty() {
            format!("stage_{}", ordinal)
        } else {
            id
        };
        let final_name = if name.is_empty() {
            humanize_id(&final_id)
        } else {
            name
        };
        return (final_id, final_name);
    }
    let id = sanitize_ident(trimmed);
    let final_id = if id.is_empty() {
        format!("stage_{}", ordinal)
    } else {
        id
    };
    let final_name = if trimmed.is_empty() {
        format!("Stage {}", ordinal)
    } else {
        trimmed.to_string()
    };
    (final_id, final_name)
}

fn parse_step_heading(
    header: &str,
    line_no: usize,
    step_path: &str,
) -> Result<(String, String, WorkflowStepKind), WorkflowValidationDiagnostic> {
    let mut main = header.trim();
    let mut kind = WorkflowStepKind::Agent;

    if let Some(open_paren) = main.rfind('(') {
        if main.ends_with(')') && open_paren > 0 {
            let kind_raw = main[open_paren + 1..main.len() - 1].trim();
            kind = match kind_raw.to_ascii_lowercase().as_str() {
                "agent" => WorkflowStepKind::Agent,
                "check" => WorkflowStepKind::Check,
                "human_gate" | "gate" => WorkflowStepKind::HumanGate,
                "loop" => WorkflowStepKind::Loop,
                other => {
                    return Err(WorkflowValidationDiagnostic {
                        path: format!("{}.kind", step_path),
                        line: Some(line_no),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_STEP_KIND".to_string(),
                        message: format!(
                            "Invalid step kind '{}' in Markdown heading; expected agent, check, human_gate, or loop",
                            other
                        ),
                    });
                }
            };
            main = main[..open_paren].trim();
        }
    }

    if let Some((left, right)) = main
        .split_once(" — ")
        .or_else(|| main.split_once(" - "))
        .or_else(|| main.split_once(": "))
    {
        let id = sanitize_ident(left);
        let title = right.trim().to_string();
        return Ok((
            id.clone(),
            if title.is_empty() {
                humanize_id(&id)
            } else {
                title
            },
            kind,
        ));
    }

    let raw_id = main.trim();
    let is_snake_or_kebab = !raw_id.is_empty()
        && !raw_id.contains(' ')
        && raw_id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if is_snake_or_kebab {
        Ok((raw_id.to_string(), humanize_id(raw_id), kind))
    } else {
        let id = sanitize_ident(raw_id);
        Ok((id, raw_id.to_string(), kind))
    }
}

fn parse_markdown_step(
    header: &str,
    header_line: usize,
    body_lines: &[(usize, String)],
    step_path: &str,
    line_map: &mut HashMap<String, usize>,
) -> Result<WorkflowStep, Vec<WorkflowValidationDiagnostic>> {
    line_map.insert(step_path.to_string(), header_line);
    line_map.insert(format!("{}.id", step_path), header_line);
    line_map.insert(format!("{}.kind", step_path), header_line);
    line_map.insert(format!("{}.title", step_path), header_line);

    let (mut id, mut title, mut kind) =
        parse_step_heading(header, header_line, step_path).map_err(|d| vec![d])?;

    let mut meta_yaml_lines: Vec<(usize, String)> = Vec::new();
    let mut prompt_start_idx = 0usize;

    // Skip leading blank lines before metadata
    while prompt_start_idx < body_lines.len() && body_lines[prompt_start_idx].1.trim().is_empty() {
        prompt_start_idx += 1;
    }

    // Option A: Leading fenced ```yaml ... ``` metadata block
    if prompt_start_idx < body_lines.len()
        && matches!(
            body_lines[prompt_start_idx].1.trim().to_ascii_lowercase().as_str(),
            "```yaml" | "```yml"
        )
    {
        let start = prompt_start_idx + 1;
        let mut idx = start;
        let mut closed = false;
        while idx < body_lines.len() {
            if body_lines[idx].1.trim() == "```" {
                closed = true;
                idx += 1;
                break;
            }
            meta_yaml_lines.push(body_lines[idx].clone());
            idx += 1;
        }
        if !closed {
            return Err(vec![WorkflowValidationDiagnostic {
                path: step_path.to_string(),
                line: Some(body_lines[prompt_start_idx].0),
                severity: WorkflowDiagnosticSeverity::Error,
                code: "MARKDOWN_PARSE_ERROR".to_string(),
                message: "Unclosed YAML metadata fence inside Markdown step".to_string(),
            }]);
        }
        prompt_start_idx = idx;
    } else {
        // Option B: Leading key: value lines until first blank line or non-metadata line
        let mut idx = prompt_start_idx;
        let mut in_nested = false;
        while idx < body_lines.len() {
            let (ln, ref text) = body_lines[idx];
            let trimmed = text.trim();
            if trimmed.is_empty() {
                idx += 1;
                break;
            }
            let indent = text.bytes().take_while(|&b| b == b' ').count();
            if indent > 0 && in_nested {
                meta_yaml_lines.push((ln, text.clone()));
                idx += 1;
                continue;
            }
            if let Some((k, _)) = split_yaml_kv(trimmed) {
                if is_known_step_meta_key(k) {
                    meta_yaml_lines.push((ln, text.clone()));
                    in_nested = true;
                    idx += 1;
                    continue;
                }
            }
            break;
        }
        prompt_start_idx = idx;
    }

    let mut when: Option<String> = None;
    let mut depends_on: Vec<String> = Vec::new();
    let mut role: Option<String> = None;
    let mut skills: Vec<String> = Vec::new();
    let mut use_worktree: Option<bool> = None;
    let mut agent_connection_id: Option<String> = None;
    let mut agent_kind: Option<String> = None;
    let mut agent_name: Option<String> = None;
    let mut model: Option<String> = None;
    let mut target_node_id: Option<String> = None;
    let mut target_node_name: Option<String> = None;
    let mut config_options: BTreeMap<String, String> = BTreeMap::new();
    let mut acceptance_criteria: Option<String> = None;
    let mut outputs: BTreeMap<String, WorkflowOutputField> = BTreeMap::new();
    let mut command: Option<String> = None;
    let mut expect: Option<CheckExpectation> = None;
    let mut pattern: Option<String> = None;
    let mut timeout_seconds: Option<u64> = None;
    let mut on_fail: Option<CheckOnFail> = None;
    let mut preview_artifacts: Vec<String> = Vec::new();
    let mut actions: Option<HumanGateActions> = None;
    let mut timeout_hours: Option<u32> = None;
    let mut max_iterations: Option<u32> = None;
    let mut pass_when: Option<String> = None;
    let mut on_exhausted: Option<LoopExhaustedPolicy> = None;
    let mut evaluator: Option<LoopAgentSpec> = None;
    let mut optimizer: Option<LoopAgentSpec> = None;
    let mut post_fix_check: Option<LoopCheckSpec> = None;
    let mut meta_prompt: Option<String> = None;

    if !meta_yaml_lines.is_empty() {
        let mut current_parent: Option<String> = None;
        for (ln, text) in &meta_yaml_lines {
            let indent = text.bytes().take_while(|&b| b == b' ').count();
            if let Some((k, _)) = split_yaml_kv(text.trim()) {
                if indent == 0 {
                    line_map.insert(format!("{}.{}", step_path, k), *ln);
                    if k == "fixer" {
                        line_map.insert(format!("{}.optimizer", step_path), *ln);
                        current_parent = Some("optimizer".to_string());
                    } else if k == "pass_when" {
                        line_map.insert(format!("{}.passWhen", step_path), *ln);
                        current_parent = Some("passWhen".to_string());
                    } else {
                        current_parent = Some(k.to_string());
                    }
                } else if let Some(ref parent) = current_parent {
                    line_map
                        .entry(format!("{}.{}.{}", step_path, parent, k))
                        .or_insert(*ln);
                }
            }
        }
        let first_meta_line = meta_yaml_lines[0].0;
        let yaml_block = meta_yaml_lines
            .iter()
            .map(|(_, s)| s.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let val: YamlValue = serde_yaml::from_str(&yaml_block).map_err(|err| {
            let line = err
                .location()
                .map(|l| first_meta_line + l.line().saturating_sub(1))
                .or(Some(first_meta_line));
            vec![WorkflowValidationDiagnostic {
                path: step_path.to_string(),
                line,
                severity: WorkflowDiagnosticSeverity::Error,
                code: "YAML_SYNTAX_ERROR".to_string(),
                message: format!("Invalid step metadata YAML: {}", err),
            }]
        })?;

        if let Some(s) = yaml_str(&val, "id") {
            id = s.trim().to_string();
        }
        if let Some(s) = yaml_str(&val, "title") {
            title = s.trim().to_string();
        }
        if let Some(k_str) = yaml_str(&val, "kind") {
            kind = match k_str {
                "agent" => WorkflowStepKind::Agent,
                "check" => WorkflowStepKind::Check,
                "human_gate" => WorkflowStepKind::HumanGate,
                "loop" => WorkflowStepKind::Loop,
                other => {
                    return Err(vec![WorkflowValidationDiagnostic {
                        path: format!("{}.kind", step_path),
                        line: line_map.get(&format!("{}.kind", step_path)).copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_STEP_KIND".to_string(),
                        message: format!(
                            "Invalid step kind '{}'; expected agent, check, human_gate, or loop",
                            other
                        ),
                    }]);
                }
            };
        }
        if let Some(v) = yaml_get(&val, "when") {
            when = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "dependsOn") {
            depends_on = parse_yaml_string_list(v);
        }
        if let Some(v) = yaml_get(&val, "role") {
            role = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "skills") {
            skills = parse_yaml_string_list(v);
        }
        if let Some(v) = yaml_get(&val, "useWorktree") {
            use_worktree = v.as_bool();
        }
        if let Some(v) = yaml_get(&val, "agentConnectionId") {
            agent_connection_id = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "agentKind") {
            agent_kind = v
                .as_str()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        if let Some(v) = yaml_get(&val, "agentName") {
            agent_name = v
                .as_str()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        if let Some(v) = yaml_get(&val, "model") {
            match v.as_str() {
                Some(s) => {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        model = Some(trimmed.to_string());
                    }
                }
                None => {
                    return Err(vec![WorkflowValidationDiagnostic {
                        path: format!("{}.model", step_path),
                        line: line_map.get(&format!("{}.model", step_path)).copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_MODEL".to_string(),
                        message: "Step 'model' must be a string".to_string(),
                    }]);
                }
            }
        }
        if let Some(v) = yaml_get(&val, "targetNodeId") {
            target_node_id = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "targetNodeName") {
            if !v.is_string() {
                return Err(vec![WorkflowValidationDiagnostic {
                    path: format!("{}.targetNodeName", step_path),
                    line: line_map
                        .get(&format!("{}.targetNodeName", step_path))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_TARGET_NODE_NAME".to_string(),
                    message: "Step 'targetNodeName' must be a string".to_string(),
                }]);
            }
            target_node_name = v
                .as_str()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        if let (Some(id), Some(name)) = (target_node_id.as_deref(), target_node_name.as_deref()) {
            let id = id.trim();
            let name = name.trim();
            if !id.is_empty() && !name.is_empty() && id != name {
                return Err(vec![WorkflowValidationDiagnostic {
                    path: format!("{}.targetNodeName", step_path),
                    line: line_map
                        .get(&format!("{}.targetNodeName", step_path))
                        .or_else(|| line_map.get(&format!("{}.targetNodeId", step_path)))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "CONFLICTING_TARGET_NODE".to_string(),
                    message: format!(
                        "targetNodeName '{}' conflicts with targetNodeId '{}'; specify only one target node reference",
                        name, id
                    ),
                }]);
            }
        }
        for sub_name in ["evaluator", "optimizer"] {
            let sub_val = match sub_name {
                "evaluator" => yaml_get(&val, "evaluator"),
                _ => yaml_get(&val, "optimizer").or_else(|| yaml_get(&val, "fixer")),
            };
            let Some(sub_val) = sub_val else { continue };
            if !sub_val.is_mapping() {
                continue;
            }
            let (Some(sub_id), Some(sub_node_name)) = (
                yaml_get(sub_val, "targetNodeId"),
                yaml_get(sub_val, "targetNodeName"),
            ) else {
                continue;
            };
            let (Some(sub_id), Some(sub_node_name)) = (sub_id.as_str(), sub_node_name.as_str())
            else {
                continue;
            };
            let sub_id = sub_id.trim();
            let sub_node_name = sub_node_name.trim();
            if !sub_id.is_empty() && !sub_node_name.is_empty() && sub_id != sub_node_name {
                let base = format!("{}.{}", step_path, sub_name);
                return Err(vec![WorkflowValidationDiagnostic {
                    path: format!("{}.targetNodeName", base),
                    line: line_map
                        .get(&format!("{}.targetNodeName", base))
                        .or_else(|| line_map.get(&format!("{}.targetNodeId", base)))
                        .copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "CONFLICTING_TARGET_NODE".to_string(),
                    message: format!(
                        "targetNodeName '{}' conflicts with targetNodeId '{}'; specify only one target node reference",
                        sub_node_name, sub_id
                    ),
                }]);
            }
        }
        if let Some(pfc) = yaml_get(&val, "postFixCheck") {
            if pfc.is_mapping() {
                if let (Some(id), Some(name)) = (
                    yaml_get(pfc, "targetNodeId").and_then(|v| v.as_str()),
                    yaml_get(pfc, "targetNodeName").and_then(|v| v.as_str()),
                ) {
                    let id = id.trim();
                    let name = name.trim();
                    if !id.is_empty() && !name.is_empty() && id != name {
                        let base = format!("{}.postFixCheck", step_path);
                        return Err(vec![WorkflowValidationDiagnostic {
                            path: format!("{}.targetNodeName", base),
                            line: line_map
                                .get(&format!("{}.targetNodeName", base))
                                .or_else(|| line_map.get(&format!("{}.targetNodeId", base)))
                                .copied(),
                            severity: WorkflowDiagnosticSeverity::Error,
                            code: "CONFLICTING_TARGET_NODE".to_string(),
                            message: format!(
                                "targetNodeName '{}' conflicts with targetNodeId '{}'; specify only one target node reference",
                                name, id
                            ),
                        }]);
                    }
                }
            }
        }
        if let Some(v) = yaml_get(&val, "configOptions") {
            config_options = serde_yaml::from_value(v.clone()).unwrap_or_default();
        }
        if let Some(v) = yaml_get(&val, "prompt") {
            meta_prompt = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "acceptanceCriteria") {
            acceptance_criteria = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "outputs") {
            let mut out_diags = Vec::new();
            inspect_raw_outputs(Some(v), &format!("{}.outputs", step_path), line_map, &mut out_diags);
            if !out_diags.is_empty() {
                return Err(out_diags);
            }
            outputs = serde_yaml::from_value(v.clone()).map_err(|e| {
                vec![WorkflowValidationDiagnostic {
                    path: format!("{}.outputs", step_path),
                    line: line_map.get(&format!("{}.outputs", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "YAML_SCHEMA_ERROR".to_string(),
                    message: format!("Invalid outputs schema: {}", e),
                }]
            })?;
        }
        if let Some(v) = yaml_get(&val, "command") {
            command = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "expect") {
            expect = match v.as_str() {
                Some("exit_0") => Some(CheckExpectation::Exit0),
                Some("exit_nonzero") => Some(CheckExpectation::ExitNonzero),
                Some("output_matches") => Some(CheckExpectation::OutputMatches),
                other => {
                    return Err(vec![WorkflowValidationDiagnostic {
                        path: format!("{}.expect", step_path),
                        line: line_map.get(&format!("{}.expect", step_path)).copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_CHECK_EXPECT".to_string(),
                        message: format!(
                            "Invalid check expectation '{}'; expected 'exit_0', 'exit_nonzero', or 'output_matches'",
                            other.unwrap_or("<non-string>")
                        ),
                    }]);
                }
            };
        }
        if let Some(v) = yaml_get(&val, "pattern")
            .or_else(|| yaml_get(&val, "outputPattern"))
            .or_else(|| yaml_get(&val, "output_pattern"))
            .or_else(|| yaml_get(&val, "matchPattern"))
        {
            pattern = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "timeoutSeconds") {
            timeout_seconds = v.as_u64();
        }
        if let Some(v) = yaml_get(&val, "onFail") {
            on_fail = serde_yaml::from_value(v.clone()).map_err(|e| {
                vec![WorkflowValidationDiagnostic {
                    path: format!("{}.onFail", step_path),
                    line: line_map.get(&format!("{}.onFail", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "YAML_SCHEMA_ERROR".to_string(),
                    message: format!("Invalid onFail configuration: {}", e),
                }]
            })?;
        }
        if let Some(v) = yaml_get(&val, "previewArtifacts") {
            preview_artifacts = parse_yaml_string_list(v);
        }
        if let Some(v) = yaml_get(&val, "actions") {
            actions = serde_yaml::from_value(v.clone()).map_err(|e| {
                vec![WorkflowValidationDiagnostic {
                    path: format!("{}.actions", step_path),
                    line: line_map.get(&format!("{}.actions", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "YAML_SCHEMA_ERROR".to_string(),
                    message: format!("Invalid human_gate actions: {}", e),
                }]
            })?;
        }
        if let Some(v) = yaml_get(&val, "timeoutHours") {
            timeout_hours = v.as_u64().and_then(|n| u32::try_from(n).ok());
        }
        if let Some(v) = yaml_get(&val, "maxIterations") {
            if let Some(n) = v.as_i64() {
                if n < 0 {
                    return Err(vec![WorkflowValidationDiagnostic {
                        path: format!("{}.maxIterations", step_path),
                        line: line_map.get(&format!("{}.maxIterations", step_path)).copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
                        message: format!(
                            "Loop step '{}' maxIterations must be between {} and {} (got {})",
                            id, MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS, n
                        ),
                    }]);
                }
                max_iterations = u32::try_from(n).ok();
            } else if v.is_u64() {
                return Err(vec![WorkflowValidationDiagnostic {
                    path: format!("{}.maxIterations", step_path),
                    line: line_map.get(&format!("{}.maxIterations", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
                    message: format!(
                        "Loop step '{}' maxIterations must be between {} and {} (got {:?})",
                        id, MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS, v
                    ),
                }]);
            } else {
                return Err(vec![WorkflowValidationDiagnostic {
                    path: format!("{}.maxIterations", step_path),
                    line: line_map.get(&format!("{}.maxIterations", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "INVALID_LOOP_MAX_ITERATIONS".to_string(),
                    message: format!(
                        "Loop step '{}' maxIterations must be a literal integer {}..={}; templates are not allowed",
                        id, MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS
                    ),
                }]);
            }
        }
        if let Some(v) = yaml_get(&val, "passWhen").or_else(|| yaml_get(&val, "pass_when")) {
            pass_when = v.as_str().map(str::to_string);
        }
        if let Some(v) = yaml_get(&val, "onExhausted") {
            on_exhausted = match v.as_str() {
                Some("human_gate") => Some(LoopExhaustedPolicy::HumanGate),
                Some("fail") => Some(LoopExhaustedPolicy::Fail),
                other => {
                    return Err(vec![WorkflowValidationDiagnostic {
                        path: format!("{}.onExhausted", step_path),
                        line: line_map.get(&format!("{}.onExhausted", step_path)).copied(),
                        severity: WorkflowDiagnosticSeverity::Error,
                        code: "INVALID_LOOP_ON_EXHAUSTED".to_string(),
                        message: format!(
                            "Invalid loop onExhausted policy '{}'; expected 'human_gate' or 'fail'",
                            other.unwrap_or("<non-string>")
                        ),
                    }]);
                }
            };
        }
        if let Some(v) = yaml_get(&val, "evaluator") {
            evaluator = serde_yaml::from_value(v.clone()).map_err(|e| {
                vec![WorkflowValidationDiagnostic {
                    path: format!("{}.evaluator", step_path),
                    line: line_map.get(&format!("{}.evaluator", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "YAML_SCHEMA_ERROR".to_string(),
                    message: format!("Invalid loop evaluator: {}", e),
                }]
            })?;
        }
        if let Some(v) = yaml_get(&val, "optimizer").or_else(|| yaml_get(&val, "fixer")) {
            optimizer = serde_yaml::from_value(v.clone()).map_err(|e| {
                vec![WorkflowValidationDiagnostic {
                    path: format!("{}.optimizer", step_path),
                    line: line_map.get(&format!("{}.optimizer", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "YAML_SCHEMA_ERROR".to_string(),
                    message: format!("Invalid loop optimizer/fixer: {}", e),
                }]
            })?;
        }
        if let Some(v) = yaml_get(&val, "postFixCheck") {
            post_fix_check = serde_yaml::from_value(v.clone()).map_err(|e| {
                vec![WorkflowValidationDiagnostic {
                    path: format!("{}.postFixCheck", step_path),
                    line: line_map.get(&format!("{}.postFixCheck", step_path)).copied(),
                    severity: WorkflowDiagnosticSeverity::Error,
                    code: "YAML_SCHEMA_ERROR".to_string(),
                    message: format!("Invalid loop postFixCheck: {}", e),
                }]
            })?;
        }
    }

    let prompt_body = body_lines[prompt_start_idx..]
        .iter()
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();

    if !prompt_body.is_empty() {
        if let Some((ln, _)) = body_lines[prompt_start_idx..]
            .iter()
            .find(|(_, l)| !l.trim().is_empty())
        {
            line_map
                .entry(format!("{}.prompt", step_path))
                .or_insert(*ln);
        }
    }

    let prompt = if !prompt_body.is_empty() {
        Some(prompt_body)
    } else {
        meta_prompt
    };

    Ok(WorkflowStep {
        id,
        kind,
        title,
        when,
        depends_on,
        role,
        skills,
        use_worktree,
        agent_connection_id,
        agent_kind,
        agent_name,
        model,
        target_node_id,
        target_node_name,
        config_options,
        prompt,
        acceptance_criteria,
        outputs,
        command,
        expect,
        pattern,
        timeout_seconds,
        on_fail,
        preview_artifacts,
        actions,
        timeout_hours,
        max_iterations,
        pass_when,
        on_exhausted,
        evaluator,
        optimizer,
        post_fix_check,
    })
}

fn is_known_step_meta_key(key: &str) -> bool {
    matches!(
        key,
        "id" | "kind"
            | "title"
            | "when"
            | "dependsOn"
            | "role"
            | "skills"
            | "useWorktree"
            | "agentConnectionId"
            | "agentKind"
            | "agentName"
            | "model"
            | "targetNodeId"
            | "targetNodeName"
            | "configOptions"
            | "prompt"
            | "acceptanceCriteria"
            | "outputs"
            | "command"
            | "expect"
            | "pattern"
            | "outputPattern"
            | "output_pattern"
            | "matchPattern"
            | "timeoutSeconds"
            | "onFail"
            | "previewArtifacts"
            | "actions"
            | "timeoutHours"
            | "maxIterations"
            | "passWhen"
            | "pass_when"
            | "onExhausted"
            | "evaluator"
            | "optimizer"
            | "fixer"
            | "postFixCheck"
    )
}

fn parse_yaml_string_list(val: &YamlValue) -> Vec<String> {
    if let Some(seq) = val.as_sequence() {
        return seq
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect();
    }
    if let Some(s) = val.as_str() {
        return s
            .split(',')
            .map(|part| part.trim().to_string())
            .filter(|part| !part.is_empty())
            .collect();
    }
    Vec::new()
}

/// Rewrites top-level `id:` in YAML or Markdown frontmatter while preserving comments & formatting.
pub fn rewrite_workflow_id(raw: &str, format: WorkflowFormat, new_slug: &str) -> String {
    let normalized = normalize_line_endings(raw);
    let mut lines: Vec<String> = normalized.split('\n').map(String::from).collect();
    let mut in_frontmatter = matches!(format, WorkflowFormat::Yaml);
    let mut replaced = false;

    for (idx, line) in lines.iter_mut().enumerate() {
        if matches!(format, WorkflowFormat::Markdown) {
            if idx == 0 && line.trim() == "---" {
                in_frontmatter = true;
                continue;
            }
            if idx > 0 && line.trim() == "---" {
                break;
            }
        }
        if !in_frontmatter {
            continue;
        }
        if !line.starts_with(' ') && !line.starts_with('\t') {
            if let Some(rest) = line.strip_prefix("id:") {
                let comment_suffix = rest
                    .find(" #")
                    .map(|pos| &rest[pos..])
                    .unwrap_or("");
                *line = format!("id: {}{}", new_slug, comment_suffix);
                replaced = true;
                break;
            }
        }
    }

    if !replaced {
        match format {
            WorkflowFormat::Yaml => {
                lines.insert(0, format!("id: {}", new_slug));
            }
            WorkflowFormat::Markdown => {
                if lines.first().is_some_and(|l| l.trim() == "---") {
                    lines.insert(1, format!("id: {}", new_slug));
                }
            }
        }
    }

    lines.join("\n")
}
