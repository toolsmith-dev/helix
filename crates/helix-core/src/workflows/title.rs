use std::collections::BTreeMap;

use serde_json::Value;

use crate::workflows::schema::{WorkflowInputSpec, WorkflowInputType};

/// Maximum number of Unicode code points kept in a workflow run session title.
pub const WORKFLOW_RUN_TITLE_MAX_CHARS: usize = 60;
const WORKFLOW_TITLE_FRAGMENT_MIN_BUDGET: usize = 8;
const WORKFLOW_TITLE_PROMPT_DESCRIPTION_MAX_CHARS: usize = 400;
/// Longest supplied input value rendered into the AI title prompt.
pub const WORKFLOW_TITLE_PROMPT_VALUE_MAX_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowRunTitle {
    pub title: String,
    /// True when a usable goal/input fragment existed, even if a long workflow
    /// name forced the generic fallback title.
    pub has_fragment: bool,
}

fn collapse_whitespace(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_workflow_name(workflow_name: &str, workflow_id: Option<&str>) -> String {
    let name = collapse_whitespace(workflow_name);
    if !name.is_empty() {
        return name;
    }
    if let Some(id) = workflow_id {
        let tail = id.rsplit(':').next().unwrap_or("");
        let tail = collapse_whitespace(tail);
        if !tail.is_empty() {
            return tail;
        }
    }
    "Workflow".to_string()
}

fn strip_surrounding_quotes(raw: &str) -> &str {
    let mut current = raw;
    loop {
        let mut chars = current.chars();
        let Some(first) = chars.next() else {
            break;
        };
        let Some(last) = chars.next_back() else {
            break;
        };
        if first == last && matches!(first, '"' | '\'' | '`') {
            let start = first.len_utf8();
            let end = current.len() - last.len_utf8();
            current = current[start..end].trim();
        } else {
            break;
        }
    }
    current
}

fn normalize_workflow_title_fragment(raw: &str) -> Option<String> {
    let collapsed = collapse_whitespace(raw);
    if collapsed.is_empty() {
        return None;
    }
    let unquoted = strip_surrounding_quotes(&collapsed);
    let trimmed = unquoted
        .trim_end_matches(|c: char| matches!(c, '.' | ',' | ':' | ';'))
        .trim_end();
    if trimmed.is_empty() || crate::service::is_internal_or_bracketed_title(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

fn value_as_fragment(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .and_then(normalize_workflow_title_fragment)
}

fn is_string_like_input(spec: &WorkflowInputSpec) -> bool {
    matches!(
        spec.input_type,
        WorkflowInputType::String | WorkflowInputType::Text
    )
}

/// Extract the deterministic title fragment from an explicit goal override,
/// the primary text/string input, or the first required text/string input.
pub fn workflow_title_fragment(
    inputs: &BTreeMap<String, WorkflowInputSpec>,
    values: &BTreeMap<String, Value>,
    goal_override: Option<&str>,
) -> Option<String> {
    if let Some(goal) = goal_override.and_then(normalize_workflow_title_fragment) {
        return Some(goal);
    }

    if let Some((key, spec)) = inputs
        .iter()
        .find(|(_, spec)| spec.primary && is_string_like_input(spec))
    {
        if let Some(fragment) = value_as_fragment(values.get(key)) {
            return Some(fragment);
        }
        if let Some(fragment) = value_as_fragment(spec.default.as_ref()) {
            return Some(fragment);
        }
    }

    for (key, spec) in inputs {
        if !spec.required || !is_string_like_input(spec) {
            continue;
        }
        if let Some(fragment) = value_as_fragment(values.get(key)) {
            return Some(fragment);
        }
        if let Some(fragment) = value_as_fragment(spec.default.as_ref()) {
            return Some(fragment);
        }
    }
    None
}

fn truncate_title_with_ellipsis(raw: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if raw.chars().count() <= max_chars {
        return raw.to_string();
    }
    let mut out: String = raw.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

/// Derive a deterministic workflow run title and report whether an input/goal
/// fragment contributed to it.
pub fn derive_workflow_run_title_detailed(
    workflow_name: &str,
    workflow_id: Option<&str>,
    inputs: &BTreeMap<String, WorkflowInputSpec>,
    values: &BTreeMap<String, Value>,
    goal_override: Option<&str>,
) -> WorkflowRunTitle {
    let name = normalize_workflow_name(workflow_name, workflow_id);
    let fragment = workflow_title_fragment(inputs, values, goal_override);
    let name_chars = name.chars().count();
    let fragment_budget = WORKFLOW_RUN_TITLE_MAX_CHARS.saturating_sub(name_chars + 2);
    let use_fragment =
        fragment.is_some() && fragment_budget >= WORKFLOW_TITLE_FRAGMENT_MIN_BUDGET;
    let base = if use_fragment {
        format!("{}: {}", name, fragment.as_deref().unwrap_or(""))
    } else {
        format!("Workflow: {}", name)
    };
    WorkflowRunTitle {
        title: truncate_title_with_ellipsis(&base, WORKFLOW_RUN_TITLE_MAX_CHARS),
        has_fragment: fragment.is_some(),
    }
}

/// Derive the deterministic auto-created workflow run session title.
pub fn derive_workflow_run_title(
    workflow_name: &str,
    inputs: &BTreeMap<String, WorkflowInputSpec>,
    values: &BTreeMap<String, Value>,
    goal_override: Option<&str>,
) -> String {
    derive_workflow_run_title_detailed(
        workflow_name,
        None,
        inputs,
        values,
        goal_override,
    )
    .title
}

/// Gate for the optional post-start AI title refinement. Only auto-created
/// local sessions with the generic fallback title and an available agent are
/// refined.
pub fn should_refine_workflow_run_title(
    has_explicit_title: bool,
    has_fragment: bool,
    is_remote_worker: bool,
    has_agent_connection: bool,
) -> bool {
    !has_explicit_title && !has_fragment && !is_remote_worker && has_agent_connection
}

fn truncate_prompt_text(raw: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if raw.chars().count() <= max_chars {
        return raw.to_string();
    }
    let mut out: String = raw.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

fn prompt_input_value(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(s) => {
            let normalized = collapse_whitespace(s);
            if normalized.is_empty() || crate::service::is_internal_or_bracketed_title(&normalized)
            {
                None
            } else {
                Some(truncate_prompt_text(
                    &normalized,
                    WORKFLOW_TITLE_PROMPT_VALUE_MAX_CHARS,
                ))
            }
        }
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// Build the post-start title refinement prompt from workflow metadata and
/// declared inputs. Long values are truncated and internal/bracketed values
/// are skipped.
pub fn build_workflow_run_title_prompt(
    workflow_name: &str,
    workflow_description: Option<&str>,
    project_name: Option<&str>,
    inputs: &BTreeMap<String, WorkflowInputSpec>,
    values: &BTreeMap<String, Value>,
) -> String {
    let name = collapse_whitespace(workflow_name);
    let name = if name.is_empty() {
        "Workflow".to_string()
    } else {
        name
    };
    let mut sections: Vec<String> = vec![
        "Generate a concise 3 to 5 word title for this workflow run session. Reply with ONLY the plain title text (no quotes, no markdown, no prefix, no trailing punctuation)."
            .to_string(),
        format!("Workflow: {}", name),
    ];
    if let Some(description) = workflow_description
        .map(collapse_whitespace)
        .filter(|d| !d.is_empty())
    {
        sections.push(format!(
            "Description: {}",
            truncate_prompt_text(&description, WORKFLOW_TITLE_PROMPT_DESCRIPTION_MAX_CHARS)
        ));
    }
    if let Some(project) = project_name
        .map(collapse_whitespace)
        .filter(|p| !p.is_empty())
    {
        sections.push(format!("Project: {}", project));
    }
    if !inputs.is_empty() {
        let mut lines = vec!["Inputs:".to_string()];
        for (key, spec) in inputs {
            let label = spec
                .label
                .as_deref()
                .map(collapse_whitespace)
                .filter(|l| !l.is_empty())
                .unwrap_or_else(|| key.clone());
            let mut meta = vec![key.clone()];
            if spec.required {
                meta.push("required".to_string());
            }
            if spec.primary {
                meta.push("primary".to_string());
            }
            let mut line = format!("- {} ({})", label, meta.join(", "));
            if let Some(value) = prompt_input_value(values.get(key)) {
                line.push_str(&format!(": {}", value));
            }
            lines.push(line);
        }
        sections.push(lines.join("\n"));
    }
    sections.join("\n\n")
}
