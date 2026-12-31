use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::future::Future;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::Db;
use crate::events::EventSink;
use crate::secrets::SecretStore;
use crate::service;

use super::parser::{detect_workflow_format, normalize_line_endings, parse_workflow_yaml};
use super::schema::{
    WorkflowDefinition, WorkflowDiagnosticSeverity, WorkflowFormat, WorkflowValidationDiagnostic,
    WorkflowValidationResult, MAX_LOOP_ITERATIONS, MAX_WORKFLOW_FILE_BYTES, MIN_LOOP_ITERATIONS,
    WORKFLOW_API_VERSION,
};
use super::validator::validate_workflow;

pub const MAX_WORKFLOW_AI_PROMPT_LEN: usize = 4000;
pub const MAX_WORKFLOW_AI_REPAIR_ATTEMPTS: u32 = 3;
pub const MAX_WORKFLOW_AI_HISTORY_TURNS: usize = 8;
pub const MAX_STACK_INSPECT_FILE_BYTES: usize = 64 * 1024;
pub const WORKFLOW_AI_GENERATION_TIMEOUT_SECS: u64 = 120;
pub const WORKFLOW_AI_PROGRESS_EVENT: &str = "workflow-ai-progress";
const MAX_STACK_SIGNALS: usize = 10;
const MAX_SUGGESTED_COMMANDS: usize = 12;
const MAX_SUMMARY_CHARS: usize = 240;
const MAX_HISTORY_TURN_CHARS: usize = 2000;
const MAX_UNSUPPORTED_MESSAGE_CHARS: usize = 1200;
const MAX_UNSUPPORTED_SUGGESTIONS: usize = 6;

const DEFAULT_UNSUPPORTED_MESSAGE: &str = "I can't express that as a Helix workflow. Helix workflows support staged agent prompts, deterministic shell checks, human approval gates, and bounded evaluate-and-fix loops. Try describing the delivery pipeline you want to automate instead.";
const DEFAULT_UNSUPPORTED_SUGGESTIONS: [&str; 3] = [
    "Describe the stages you want: implementation, verification check, optional approval gate.",
    "Ask for a CI check + human approval workflow.",
    "Use a bounded review-fix loop instead of an unbounded repeat.",
];

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowAiOutcome {
    #[default]
    Generated,
    Invalid,
    Unsupported,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowAiConversationRole {
    User,
    Assistant,
}

impl WorkflowAiConversationRole {
    fn prompt_label(self) -> &'static str {
        match self {
            WorkflowAiConversationRole::User => "User",
            WorkflowAiConversationRole::Assistant => "Assistant",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAiConversationTurn {
    pub role: WorkflowAiConversationRole,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowAiProgressPhase {
    Generating,
    Repairing,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowAiProgressEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub phase: WorkflowAiProgressPhase,
    pub attempt: u32,
    pub max_repair_attempts: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GenerateWorkflowWithAiInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_yaml: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<WorkflowFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_options: Option<BTreeMap<String, String>>,
    /// Client-generated identifier echoed on `workflow-ai-progress` events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Optional prior chat turns for follow-up refinement requests.
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "deserialize_null_as_default"
    )]
    pub history: Vec<WorkflowAiConversationTurn>,
}

fn deserialize_null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedWorkflowResult {
    pub raw_content: String,
    pub format: WorkflowFormat,
    pub definition: Option<WorkflowDefinition>,
    pub diagnostics: Vec<WorkflowValidationDiagnostic>,
    pub valid: bool,
    pub summary: String,
    pub repair_attempts: u32,
    pub stack_signals: Vec<String>,
    pub outcome: WorkflowAiOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_message: Option<String>,
    #[serde(default)]
    pub suggestions: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepoStackContext {
    pub project_name: Option<String>,
    pub project_description: Option<String>,
    pub stack_signals: Vec<String>,
    pub suggested_commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedWorkflowReply {
    pub raw_content: String,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsupportedWorkflowRequest {
    pub message: String,
    pub suggestions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtractedModelReply {
    Workflow(ExtractedWorkflowReply),
    Unsupported(UnsupportedWorkflowRequest),
}

fn push_unique_capped(target: &mut Vec<String>, value: impl Into<String>, cap: usize) {
    if target.len() >= cap {
        return;
    }
    let candidate = value.into();
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return;
    }
    if !target.iter().any(|existing| existing == trimmed) {
        target.push(trimmed.to_string());
    }
}

fn safe_resolve_child_path(canonical_root: &Path, relative_path: &str) -> Option<PathBuf> {
    let rel = Path::new(relative_path);
    if rel.is_absolute() {
        return None;
    }
    let mut joined = canonical_root.to_path_buf();
    let mut has_component = false;
    for comp in rel.components() {
        match comp {
            Component::Normal(part) => {
                has_component = true;
                joined.push(part);
            }
            _ => return None,
        }
    }
    if !has_component {
        return None;
    }

    // Reject symlinks on every intermediate segment and the final target
    let mut cur = canonical_root.to_path_buf();
    for comp in rel.components() {
        if let Component::Normal(part) = comp {
            cur.push(part);
            let meta = fs::symlink_metadata(&cur).ok()?;
            if meta.file_type().is_symlink() {
                return None;
            }
        }
    }

    let canonical_target = fs::canonicalize(&joined).ok()?;
    if !canonical_target.starts_with(canonical_root) {
        return None;
    }
    Some(canonical_target)
}

fn root_file_exists_safely(canonical_root: &Path, relative_path: &str) -> bool {
    safe_resolve_child_path(canonical_root, relative_path)
        .and_then(|p| fs::metadata(p).ok())
        .is_some_and(|m| m.is_file())
}

fn read_bounded_root_file(canonical_root: &Path, relative_path: &str) -> Option<String> {
    let target = safe_resolve_child_path(canonical_root, relative_path)?;
    let meta = fs::metadata(&target).ok()?;
    if !meta.is_file() {
        return None;
    }
    let file = fs::File::open(&target).ok()?;
    let mut bytes = Vec::with_capacity(
        (meta.len() as usize).min(MAX_STACK_INSPECT_FILE_BYTES),
    );
    file.take(MAX_STACK_INSPECT_FILE_BYTES as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn format_node_script_command(pm: &str, script_name: &str) -> String {
    match (pm, script_name) {
        ("pnpm", "test") => "pnpm test".to_string(),
        ("pnpm", name) => format!("pnpm run {}", name),
        ("npm", "test") => "npm test".to_string(),
        ("npm", name) => format!("npm run {}", name),
        ("yarn", name) => format!("yarn {}", name),
        ("bun", "test") => "bun run test".to_string(),
        ("bun", name) => format!("bun run {}", name),
        (_, name) => format!("npm run {}", name),
    }
}

fn detect_makefile_targets(contents: &str) -> Vec<String> {
    let interesting = ["test", "build", "lint", "check", "ci", "fmt", "format", "verify"];
    let mut found = Vec::new();
    for line in contents.lines().take(500) {
        if line.starts_with([' ', '\t', '#', '.']) {
            continue;
        }
        let Some((lhs, _)) = line.split_once(':') else {
            continue;
        };
        if lhs.contains('=') {
            continue;
        }
        let target = lhs.trim();
        if interesting.contains(&target) && !found.iter().any(|existing| existing == target) {
            found.push(target.to_string());
            if found.len() >= 4 {
                break;
            }
        }
    }
    found
}

/// Safely inspects a repository root directory (read-only, bounded reads, no path traversal or
/// symlink escapes) to discover language/tooling stack signals and real verification commands.
pub fn inspect_repo_stack(working_dir: &Path) -> RepoStackContext {
    let mut ctx = RepoStackContext::default();
    let Ok(canonical_root) = fs::canonicalize(working_dir) else {
        return ctx;
    };
    if !canonical_root.is_dir() {
        return ctx;
    }

    // 1. Rust (Cargo.toml & optional Tauri)
    if let Some(cargo_toml) = read_bounded_root_file(&canonical_root, "Cargo.toml") {
        let is_workspace = cargo_toml.contains("[workspace]");
        if is_workspace {
            push_unique_capped(&mut ctx.stack_signals, "Rust workspace (Cargo)", MAX_STACK_SIGNALS);
        } else {
            push_unique_capped(&mut ctx.stack_signals, "Rust (Cargo)", MAX_STACK_SIGNALS);
        }

        let has_nextest_config = root_file_exists_safely(&canonical_root, ".config/nextest.toml")
            || cargo_toml.contains("nextest");
        if is_workspace {
            if has_nextest_config {
                push_unique_capped(
                    &mut ctx.suggested_commands,
                    "cargo nextest run --workspace",
                    MAX_SUGGESTED_COMMANDS,
                );
            }
            push_unique_capped(
                &mut ctx.suggested_commands,
                "cargo test --workspace",
                MAX_SUGGESTED_COMMANDS,
            );
            push_unique_capped(
                &mut ctx.suggested_commands,
                "cargo check --workspace",
                MAX_SUGGESTED_COMMANDS,
            );
        } else {
            if has_nextest_config {
                push_unique_capped(
                    &mut ctx.suggested_commands,
                    "cargo nextest run",
                    MAX_SUGGESTED_COMMANDS,
                );
            }
            push_unique_capped(&mut ctx.suggested_commands, "cargo test", MAX_SUGGESTED_COMMANDS);
            push_unique_capped(&mut ctx.suggested_commands, "cargo check", MAX_SUGGESTED_COMMANDS);
        }

        if root_file_exists_safely(&canonical_root, "src-tauri/Cargo.toml") {
            push_unique_capped(&mut ctx.stack_signals, "Tauri", MAX_STACK_SIGNALS);
        }
    }

    // 2. Node.js / TypeScript (package.json + lockfiles)
    if let Some(package_json_text) = read_bounded_root_file(&canonical_root, "package.json") {
        let parsed_pkg = serde_json::from_str::<Value>(&package_json_text).ok();

        let pm = if root_file_exists_safely(&canonical_root, "pnpm-lock.yaml") {
            "pnpm"
        } else if root_file_exists_safely(&canonical_root, "yarn.lock") {
            "yarn"
        } else if root_file_exists_safely(&canonical_root, "bun.lockb")
            || root_file_exists_safely(&canonical_root, "bun.lock")
        {
            "bun"
        } else if root_file_exists_safely(&canonical_root, "package-lock.json") {
            "npm"
        } else if let Some(pm_field) = parsed_pkg
            .as_ref()
            .and_then(|v| v.get("packageManager"))
            .and_then(Value::as_str)
        {
            if pm_field.starts_with("pnpm") {
                "pnpm"
            } else if pm_field.starts_with("yarn") {
                "yarn"
            } else if pm_field.starts_with("bun") {
                "bun"
            } else {
                "npm"
            }
        } else {
            "npm"
        };

        let has_dep = |dep_name: &str| -> bool {
            parsed_pkg.as_ref().is_some_and(|v| {
                v.get("dependencies")
                    .and_then(Value::as_object)
                    .is_some_and(|m| m.contains_key(dep_name))
                    || v.get("devDependencies")
                        .and_then(Value::as_object)
                        .is_some_and(|m| m.contains_key(dep_name))
            })
        };

        let is_ts = root_file_exists_safely(&canonical_root, "tsconfig.json")
            || has_dep("typescript");
        if is_ts {
            push_unique_capped(
                &mut ctx.stack_signals,
                format!("TypeScript ({})", pm),
                MAX_STACK_SIGNALS,
            );
        } else {
            push_unique_capped(
                &mut ctx.stack_signals,
                format!("Node.js ({})", pm),
                MAX_STACK_SIGNALS,
            );
        }

        if has_dep("react") {
            push_unique_capped(&mut ctx.stack_signals, "React", MAX_STACK_SIGNALS);
        } else if has_dep("next") {
            push_unique_capped(&mut ctx.stack_signals, "Next.js", MAX_STACK_SIGNALS);
        } else if has_dep("vue") {
            push_unique_capped(&mut ctx.stack_signals, "Vue", MAX_STACK_SIGNALS);
        }

        if has_dep("vitest") {
            push_unique_capped(&mut ctx.stack_signals, "Vitest", MAX_STACK_SIGNALS);
        } else if has_dep("jest") {
            push_unique_capped(&mut ctx.stack_signals, "Jest", MAX_STACK_SIGNALS);
        }

        if let Some(scripts) = parsed_pkg
            .as_ref()
            .and_then(|v| v.get("scripts"))
            .and_then(Value::as_object)
        {
            let priority_scripts = [
                "test",
                "build",
                "typecheck",
                "lint",
                "check",
                "ci",
                "format",
                "e2e",
            ];
            for script_name in priority_scripts {
                if scripts.contains_key(script_name) {
                    push_unique_capped(
                        &mut ctx.suggested_commands,
                        format_node_script_command(pm, script_name),
                        MAX_SUGGESTED_COMMANDS,
                    );
                }
            }
        }
    }

    // 3. Python (pyproject.toml / requirements.txt)
    if let Some(pyproject) = read_bounded_root_file(&canonical_root, "pyproject.toml") {
        let has_uv = root_file_exists_safely(&canonical_root, "uv.lock");
        let has_poetry = root_file_exists_safely(&canonical_root, "poetry.lock")
            || pyproject.contains("[tool.poetry]");
        if has_uv {
            push_unique_capped(&mut ctx.stack_signals, "Python (uv)", MAX_STACK_SIGNALS);
            push_unique_capped(&mut ctx.suggested_commands, "uv run pytest", MAX_SUGGESTED_COMMANDS);
            if pyproject.contains("ruff") {
                push_unique_capped(
                    &mut ctx.suggested_commands,
                    "uv run ruff check .",
                    MAX_SUGGESTED_COMMANDS,
                );
            }
        } else if has_poetry {
            push_unique_capped(&mut ctx.stack_signals, "Python (Poetry)", MAX_STACK_SIGNALS);
            push_unique_capped(
                &mut ctx.suggested_commands,
                "poetry run pytest",
                MAX_SUGGESTED_COMMANDS,
            );
            if pyproject.contains("ruff") {
                push_unique_capped(
                    &mut ctx.suggested_commands,
                    "poetry run ruff check .",
                    MAX_SUGGESTED_COMMANDS,
                );
            }
        } else {
            push_unique_capped(&mut ctx.stack_signals, "Python", MAX_STACK_SIGNALS);
            push_unique_capped(&mut ctx.suggested_commands, "pytest", MAX_SUGGESTED_COMMANDS);
            if pyproject.contains("ruff") {
                push_unique_capped(
                    &mut ctx.suggested_commands,
                    "ruff check .",
                    MAX_SUGGESTED_COMMANDS,
                );
            }
        }
    } else if root_file_exists_safely(&canonical_root, "requirements.txt") {
        push_unique_capped(&mut ctx.stack_signals, "Python", MAX_STACK_SIGNALS);
        push_unique_capped(&mut ctx.suggested_commands, "pytest", MAX_SUGGESTED_COMMANDS);
    }

    // 4. Go (go.mod)
    if root_file_exists_safely(&canonical_root, "go.mod") {
        push_unique_capped(&mut ctx.stack_signals, "Go", MAX_STACK_SIGNALS);
        push_unique_capped(&mut ctx.suggested_commands, "go test ./...", MAX_SUGGESTED_COMMANDS);
        push_unique_capped(&mut ctx.suggested_commands, "go vet ./...", MAX_SUGGESTED_COMMANDS);
    }

    // 5. Makefile / Justfile
    if let Some(makefile) = read_bounded_root_file(&canonical_root, "Makefile") {
        push_unique_capped(&mut ctx.stack_signals, "Makefile", MAX_STACK_SIGNALS);
        for target in detect_makefile_targets(&makefile) {
            push_unique_capped(
                &mut ctx.suggested_commands,
                format!("make {}", target),
                MAX_SUGGESTED_COMMANDS,
            );
        }
    }
    if root_file_exists_safely(&canonical_root, "justfile")
        || root_file_exists_safely(&canonical_root, "Justfile")
    {
        push_unique_capped(&mut ctx.stack_signals, "Justfile", MAX_STACK_SIGNALS);
    }

    ctx
}

fn schema_rules_prompt_section(format: WorkflowFormat) -> String {
    let format_note = match format {
        WorkflowFormat::Yaml => {
            "Output format: Helix Declarative Workflow YAML (`apiVersion: helix.workflow/v1`).\n\
             Return a single concise `Summary: <one sentence>` line followed by ONE fenced ```yaml code block containing ONLY the complete workflow YAML."
        }
        WorkflowFormat::Markdown => {
            "Output format: Helix Markdown Workflow (YAML frontmatter delimited by `---` with `apiVersion: helix.workflow/v1`, followed by `## Step: <step_id>` sections).\n\
             Return a single concise `Summary: <one sentence>` line followed by ONE fenced ```markdown code block containing ONLY the complete Markdown workflow."
        }
    };

    format!(
        r##"## Helix Declarative Workflow Schema (`{api_version}`)
You MUST strictly obey every rule below so the output passes Helix's static workflow validator with ZERO errors:

1. Top-level fields:
   - `apiVersion: {api_version}` (REQUIRED exact value)
   - `id`: kebab-case slug (`^[a-z0-9]+(-[a-z0-9]+)*$`, max 64 chars, no leading/trailing `-`, no `--`)
   - `name`: non-empty human-readable workflow title
   - `description`: concise one-line summary of the pipeline
   - `version`: integer >= 1 (use `1` for new workflows)
   - `category`: e.g. `shipping`, `review`, `debugging`, `testing`, `release`, `general`
   - `mode`: `strict` or `guided` (prefer `strict` for deterministic multi-stage pipelines)
   - `team` (optional): `preset`, `maxParallelWorkers` (`1..=8`), `autoMergeWorktrees` (bool), `autoApproveWorkers` (bool), `maxRetries` (int)
   - `inputs` (optional map of `<identifier>` -> object):
     - Identifiers must start with a letter or `_` and contain only letters, digits, `_`, or `-`.
     - `type`: one of `string`, `text`, `boolean`, `number`, `enum` (REQUIRED)
     - Optional: `label`, `placeholder`, `description`, `default` (MUST match `type`), `required` (bool), `primary` (AT MOST ONE input may have `primary: true`), `values` (REQUIRED non-empty string list when `type: enum`).
   - `stages`: REQUIRED non-empty array of stage objects:
     - `id`: unique valid identifier
     - `name`: non-empty stage display name
     - `description` (optional)
     - `steps`: REQUIRED non-empty array of step objects. Steps in the same stage execute in parallel unless ordered via `dependsOn`. Subsequent stages implicitly wait for earlier stages.

2. Step kinds (`kind` is REQUIRED, step `id` must be globally unique across all stages, `title` is REQUIRED):
   - `kind: agent` (AI agent worker step):
     - REQUIRED: `prompt` (non-empty string)
     - Optional: `role`, `skills` (array of strings — YAML 1.2 rule: ALWAYS double-quote strings starting with `@`, e.g. `skills: ["@code-review", "@testing"]`), `useWorktree` (bool), `when` (quoted template condition), `dependsOn` (list of existing step IDs without cycles), `acceptanceCriteria`, `outputs` (map of `<field>` -> `{{ type: string|number|boolean|enum|url|file_path|string_array|file_path_array|json, required?, values?, description? }}`; `enum` requires non-empty `values`).
   - `kind: check` (deterministic shell command verification):
     - REQUIRED: `command` (non-empty shell command), `expect` (`exit_0` | `exit_nonzero` | `output_matches`)
     - If `expect: output_matches`, `pattern` (non-empty string) is REQUIRED.
     - Optional: `timeoutSeconds` (> 0), `when`, `dependsOn`, `onFail: {{ routeTo?: <other_step_id>, maxIterations?: {min_iter}..={max_iter}, action?: fail|human_gate|continue }}`.
     - Built-in outputs available downstream: `exit_code`, `stdout_tail`, `stderr_tail`, `duration_ms`, `passed`. When `onFail.action: human_gate`, the resolved gate outputs `decision`, `note`, `resolvedAt`, and `approvedByHuman` are also available downstream.
   - `kind: human_gate` (human approval checkpoint):
     - REQUIRED: `prompt` (non-empty review summary)
     - Optional: `previewArtifacts` (array of file paths or template refs), `timeoutHours` (> 0), `actions: {{ approve?: {{ label?, next?: continue|cancel|fail }}, rework?: {{ label?, routeTo?: <other_step_id> }}, reject?: {{ label?, next?: continue|cancel|fail }} }}`.
     - Built-in outputs available downstream: `decision`, `note`.
   - `kind: loop` (bounded evaluate-and-fix cycle — use this instead of cyclic `dependsOn`):
     - REQUIRED: `maxIterations` (integer strictly within `{min_iter}..={max_iter}`), `evaluator` (`kind: agent`, `prompt` non-empty, optional `role`, `useWorktree`, `outputs`), `optimizer` (`kind: agent`, `prompt` non-empty, optional `role`, `useWorktree`, `outputs`).
     - Optional: `passWhen`, `onExhausted` (`human_gate` | `fail`), `postFixCheck` (`kind: check`, `command` non-empty, `expect: exit_0|exit_nonzero|output_matches`, `pattern` if `output_matches`, `timeoutSeconds` > 0).
     - Built-in outputs available downstream: `verdict`, `findings`, `iterations`, `iterationsUsed`, `iterations_used`, `history`, plus any outputs declared on `evaluator.outputs`.

3. Template expressions (`${{{{ ... }}}}`):
   - `${{{{ inputs.<name> }}}}`: `<name>` MUST be declared under `inputs:`.
   - `${{{{ steps.<step_id>.outputs.<field> }}}}`: `<step_id>` MUST be strictly upstream (in an earlier stage or transitive `dependsOn`, NEVER self or an unordered sibling in the same stage), and `<field>` MUST be declared in that step's `outputs` (or be a built-in output for `check`/`human_gate`/`loop`).
   - `${{{{ run.<field> }}}}`: ONLY `id`, `integrationBranch`, `artifactsDir`, `workingDir`, `workflowId`, `workflowSlug` are valid.
   - Inside `kind: loop` steps ONLY: `${{{{ loop.iteration }}}}`, `${{{{ loop.maxIterations }}}}`, `${{{{ loop.previousFindings }}}}`, `${{{{ loop.previousCheckStderr }}}}`, `${{{{ loop.lastCheckStderr }}}}`, `${{{{ loop.lastCheckExitCode }}}}`, `${{{{ loop.lastEvaluatorOutputs.<field> }}}}`, `${{{{ loop.lastPostFixCheck.<field> }}}}`.
   - Never use any other root namespace inside `${{{{ ... }}}}`.

4. YAML 1.2 safety & quoting:
   - Always double-quote strings starting with `@`, `#`, `*`, `&`, `!`, `%`, `{{`, `[`, or `?` (especially `skills: ["@skill-name"]` and placeholders like `"#412"`).
   - Always double-quote single-line scalars containing `${{{{ ... }}}}` such as `when: "${{{{ inputs.include_ui == true }}}}"` or `command: "${{{{ inputs.test_command }}}}"`.
   - Never create dependency cycles in `dependsOn` or stage ordering.

{format_note}"##,
        api_version = WORKFLOW_API_VERSION,
        min_iter = MIN_LOOP_ITERATIONS,
        max_iter = MAX_LOOP_ITERATIONS,
        format_note = format_note,
    )
}

fn repo_context_prompt_section(stack: &RepoStackContext) -> String {
    let mut lines = Vec::new();
    if let Some(ref name) = stack.project_name {
        let desc = stack
            .project_description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(d) = desc {
            lines.push(format!("- Project: {} — {}", name, d));
        } else {
            lines.push(format!("- Project: {}", name));
        }
    }
    if !stack.stack_signals.is_empty() {
        lines.push(format!(
            "- Detected repository stack: {}",
            stack.stack_signals.join(", ")
        ));
    }
    if !stack.suggested_commands.is_empty() {
        lines.push(format!(
            "- Real repository commands available for `check` / `postFixCheck` steps: {}",
            stack
                .suggested_commands
                .iter()
                .map(|c| format!("`{}`", c))
                .collect::<Vec<_>>()
                .join(", ")
        ));
        lines.push(
            "- Prefer these real repository commands in deterministic shell check steps rather than inventing unrelated build/test tools.".to_string(),
        );
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("\n\n## Repository Context\n{}", lines.join("\n"))
    }
}

fn conversation_history_prompt_section(history: &[WorkflowAiConversationTurn]) -> String {
    let start = history.len().saturating_sub(MAX_WORKFLOW_AI_HISTORY_TURNS);
    let mut lines = Vec::new();
    for turn in &history[start..] {
        let collapsed = turn
            .content
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let clamped: String = collapsed.chars().take(MAX_HISTORY_TURN_CHARS).collect();
        let trimmed = clamped.trim();
        if !trimmed.is_empty() {
            lines.push(format!("{}: {}", turn.role.prompt_label(), trimmed));
        }
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("\n\n## Conversation History\n{}", lines.join("\n"))
    }
}

fn response_protocol_prompt_section(format: WorkflowFormat) -> String {
    let fence_lang = match format {
        WorkflowFormat::Yaml => "yaml",
        WorkflowFormat::Markdown => "markdown",
    };
    format!(
        r##"## Response Protocol
- Normal response: output `Summary: <one sentence>` followed by ONE fenced ```{fence_lang} code block containing the complete workflow (or a JSON object with `summary` and `rawContent`).
- If the request CANNOT be represented by the Helix workflow schema (for example: arbitrary UI, real-time chat, reading secrets, hosting/deploying services, unbounded loops, or cron-only scheduling with no workflow stages), do NOT invent invalid YAML and do NOT refuse in prose only. Respond with ONE fenced ```json block exactly like:
```json
{{"status":"unsupported","message":"Friendly explanation of what Helix workflows cannot do for this request.","suggestions":["Concrete alternative workflow request 1","Concrete alternative workflow request 2"]}}
```
- Keep `message` concise, friendly, and specific to the user's request. Never return an unsupported request as invalid YAML."##
    )
}

pub fn build_workflow_generation_prompt(
    input: &GenerateWorkflowWithAiInput,
    format: WorkflowFormat,
    stack: &RepoStackContext,
) -> String {
    let schema_section = schema_rules_prompt_section(format);
    let repo_section = repo_context_prompt_section(stack);
    let protocol_section = response_protocol_prompt_section(format);
    let history_section = conversation_history_prompt_section(&input.history);
    let user_prompt = input.prompt.trim();

    let current_section = match input
        .current_yaml
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(existing) => format!(
            "\n\n## Mode: Refine Existing Workflow\n\
             Update the existing workflow below according to the user's request.\n\
             Preserve existing stages, step IDs, inputs, and conventions unless the user explicitly asks to change or remove them.\n\
             Return the COMPLETE updated workflow (not a diff or snippet).\n\n\
             ### Current Workflow\n```yaml\n{}\n```",
            existing
        ),
        None => "\n\n## Mode: Create New Workflow From Scratch\n\
                 Design a practical, clean, idiomatic multi-stage workflow matching the user's goal and repository stack."
            .to_string(),
    };

    format!(
        "You are Helix's AI Workflow Builder. Design valid, deterministic declarative workflows for Helix.\n\n\
         {schema_section}{repo_section}{protocol_section}{history_section}{current_section}\n\n\
         ## User Request\n{user_prompt}\n\n\
         Remember: use the Response Protocol above. Do not use tools or modify files."
    )
}

pub fn build_workflow_repair_prompt(
    input: &GenerateWorkflowWithAiInput,
    format: WorkflowFormat,
    stack: &RepoStackContext,
    failed_content: &str,
    diagnostics: &[WorkflowValidationDiagnostic],
    repair_attempt: u32,
    max_repair_attempts: u32,
) -> String {
    let diag_lines: Vec<String> = diagnostics
        .iter()
        .enumerate()
        .map(|(idx, d)| {
            let sev = match d.severity {
                WorkflowDiagnosticSeverity::Error => "ERROR",
                WorkflowDiagnosticSeverity::Warning => "WARNING",
            };
            let loc = match (d.path.trim(), d.line) {
                ("", Some(line)) => format!("line {}", line),
                (p, Some(line)) => format!("{} (line {})", p, line),
                ("", None) => "root".to_string(),
                (p, None) => p.to_string(),
            };
            format!("{}. [{}] {} at {}: {}", idx + 1, sev, d.code, loc, d.message)
        })
        .collect();

    let fence_lang = match format {
        WorkflowFormat::Yaml => "yaml",
        WorkflowFormat::Markdown => "markdown",
    };

    let repo_section = repo_context_prompt_section(stack);
    let schema_section = schema_rules_prompt_section(format);
    let protocol_section = response_protocol_prompt_section(format);
    let history_section = conversation_history_prompt_section(&input.history);

    format!(
        "Repair attempt {repair_attempt} of {max_repair_attempts}. Your previous Helix workflow draft failed static validation. Fix EVERY error listed below while preserving the user's intent.\n\n\
         ## Validator Diagnostics\n{diagnostics}\n\n\
         ## Previous Invalid Draft\n```{fence_lang}\n{failed_content}\n```\n\n\
         ## Original User Request\n{user_prompt}\n\n\
         {schema_section}{repo_section}{protocol_section}{history_section}\n\n\
         Output `Summary: <one sentence>` followed by ONE fenced ```{fence_lang} code block containing the complete repaired workflow with ZERO validation errors. If the request itself cannot be represented by Helix workflows, follow the Response Protocol and return the `unsupported` JSON object instead of another draft.",
        repair_attempt = repair_attempt,
        max_repair_attempts = max_repair_attempts,
        diagnostics = diag_lines.join("\n"),
        fence_lang = fence_lang,
        failed_content = failed_content.trim(),
        user_prompt = input.prompt.trim(),
        schema_section = schema_section,
        repo_section = repo_section,
        protocol_section = protocol_section,
        history_section = history_section,
    )
}

fn sanitize_summary(raw: &str) -> Option<String> {
    let single_line = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let stripped = single_line
        .trim()
        .trim_start_matches(['-', '*', '>', '#'])
        .trim();
    let stripped = stripped
        .strip_prefix("**Summary:**")
        .or_else(|| stripped.strip_prefix("Summary:"))
        .or_else(|| stripped.strip_prefix("summary:"))
        .map(str::trim)
        .unwrap_or(stripped)
        .trim_matches('*')
        .trim();
    if stripped.is_empty() {
        return None;
    }
    let clamped: String = stripped.chars().take(MAX_SUMMARY_CHARS).collect();
    let final_str = clamped.trim();
    if final_str.is_empty() {
        None
    } else {
        Some(final_str.to_string())
    }
}

fn clamp_chars(value: &str, max_chars: usize) -> String {
    let clamped: String = value.chars().take(max_chars).collect();
    clamped.trim().to_string()
}

fn sanitize_assistant_message(raw: &str) -> Option<String> {
    let single_line = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let cleaned = single_line.trim().trim_matches('"').trim();
    if cleaned.is_empty() {
        return None;
    }
    Some(clamp_chars(cleaned, MAX_UNSUPPORTED_MESSAGE_CHARS))
}

fn sanitize_suggestion(raw: &str) -> Option<String> {
    let single_line = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let cleaned = single_line
        .trim()
        .trim_start_matches(['-', '*', '•', '>', '#'])
        .trim()
        .replace("**", "")
        .replace('`', "");
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        return None;
    }
    Some(clamp_chars(cleaned, 300))
}

fn extract_summary_from_prose(prose: &str) -> Option<String> {
    for line in prose.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("summary:") || lower.starts_with("**summary:**") {
            if let Some(s) = sanitize_summary(trimmed) {
                return Some(s);
            }
        }
    }
    for line in prose.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("```")
            || trimmed.starts_with("~~~")
            || trimmed.starts_with("apiVersion:")
            || trimmed.starts_with("---")
        {
            continue;
        }
        if let Some(s) = sanitize_summary(trimmed) {
            return Some(s);
        }
    }
    None
}

fn build_unsupported_reply(
    message: Option<String>,
    suggestions: Vec<String>,
) -> UnsupportedWorkflowRequest {
    let message = message
        .and_then(|m| sanitize_assistant_message(&m))
        .unwrap_or_else(|| DEFAULT_UNSUPPORTED_MESSAGE.to_string());
    let mut cleaned_suggestions: Vec<String> = Vec::new();
    for suggestion in suggestions {
        if cleaned_suggestions.len() >= MAX_UNSUPPORTED_SUGGESTIONS {
            break;
        }
        if let Some(cleaned) = sanitize_suggestion(&suggestion) {
            if !cleaned_suggestions.iter().any(|existing| existing == &cleaned) {
                cleaned_suggestions.push(cleaned);
            }
        }
    }
    if cleaned_suggestions.is_empty() {
        cleaned_suggestions = DEFAULT_UNSUPPORTED_SUGGESTIONS
            .iter()
            .map(|s| s.to_string())
            .collect();
    }
    UnsupportedWorkflowRequest {
        message,
        suggestions: cleaned_suggestions,
    }
}

#[derive(Debug, Clone)]
struct FencedBlock {
    lang: String,
    content: String,
    start_byte: usize,
    end_byte: usize,
}

fn extract_fenced_blocks(text: &str) -> Vec<FencedBlock> {
    let mut blocks = Vec::new();
    let mut offset = 0usize;
    let lines: Vec<&str> = text.split('\n').collect();
    let mut i = 0usize;

    while i < lines.len() {
        let line = lines[i];
        let line_start = offset;
        let line_len = line.len() + if i + 1 < lines.len() { 1 } else { 0 };
        let trimmed = line.trim_start();

        let Some(fence_char) = trimmed.chars().next().filter(|c| *c == '`' || *c == '~') else {
            offset += line_len;
            i += 1;
            continue;
        };
        let fence_char_len = trimmed.chars().take_while(|c| *c == fence_char).count();
        if fence_char_len >= 3 {
            let rest = &trimmed[fence_char.len_utf8() * fence_char_len..];
            let lang = rest
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_matches(['`', '~'])
                .to_ascii_lowercase();
            let mut body_lines = Vec::new();
            let mut j = i + 1;
            let mut cur_offset = line_start + line_len;
            let mut closed_end = text.len();
            let mut found_close = false;

            while j < lines.len() {
                let inner = lines[j];
                let inner_len = inner.len() + if j + 1 < lines.len() { 1 } else { 0 };
                let inner_trimmed = inner.trim();
                let closing_len = inner_trimmed.chars().take_while(|c| *c == fence_char).count();
                if closing_len >= fence_char_len
                    && inner_trimmed[fence_char.len_utf8() * closing_len..]
                        .trim()
                        .is_empty()
                {
                    closed_end = cur_offset + inner_len;
                    found_close = true;
                    j += 1;
                    break;
                }
                body_lines.push(inner);
                cur_offset += inner_len;
                j += 1;
            }

            if found_close {
                blocks.push(FencedBlock {
                    lang,
                    content: body_lines.join("\n").trim().to_string(),
                    start_byte: line_start,
                    end_byte: closed_end,
                });
                offset = closed_end;
                i = j;
                continue;
            }
        }

        offset += line_len;
        i += 1;
    }

    blocks
}

fn strip_outer_code_fence(text: &str) -> String {
    let trimmed = text.trim();
    let Some(first_line_end) = trimmed.find('\n') else {
        return trimmed.to_string();
    };
    let first_line = trimmed[..first_line_end].trim_start();
    let Some(fence_char) = first_line.chars().next().filter(|c| *c == '`' || *c == '~') else {
        return trimmed.to_string();
    };
    let fence_len = first_line.chars().take_while(|c| *c == fence_char).count();
    if fence_len < 3 {
        return trimmed.to_string();
    }
    let rest = &trimmed[first_line_end + 1..];
    let mut body = Vec::new();
    for line in rest.lines() {
        let t = line.trim();
        let closing_len = t.chars().take_while(|c| *c == fence_char).count();
        if closing_len >= fence_len
            && t[fence_char.len_utf8() * closing_len..].trim().is_empty()
        {
            break;
        }
        body.push(line);
    }
    body.join("\n").trim().to_string()
}

fn first_json_string<'a>(obj: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .filter_map(|key| obj.get(*key).and_then(Value::as_str))
        .find(|value| !value.trim().is_empty())
}

fn extract_json_suggestions(obj: &serde_json::Map<String, Value>) -> Vec<String> {
    let value = obj
        .get("suggestions")
        .or_else(|| obj.get("alternatives"));
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        Some(Value::String(raw)) => raw
            .lines()
            .flat_map(|line| {
                let trimmed = line.trim();
                let without_bullet = trimmed
                    .strip_prefix("- ")
                    .or_else(|| trimmed.strip_prefix("* "))
                    .unwrap_or(trimmed);
                without_bullet
                    .split("; ")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_json_reply_object(obj: &serde_json::Map<String, Value>) -> Option<ExtractedModelReply> {
    let status = obj
        .get("status")
        .or_else(|| obj.get("outcome"))
        .or_else(|| obj.get("kind"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());
    let unsupported_flag = obj.get("unsupported").and_then(Value::as_bool) == Some(true)
        || obj.get("feasible").and_then(Value::as_bool) == Some(false)
        || matches!(
            status.as_deref(),
            Some("unsupported" | "infeasible" | "impossible" | "not_supported" | "cannot")
        );

    let raw = first_json_string(
        obj,
        &[
            "rawContent",
            "raw_content",
            "workflowYaml",
            "workflow_yaml",
            "yaml",
            "content",
            "workflow",
        ],
    )
    .map(|value| strip_outer_code_fence(&normalize_line_endings(value)))
    .filter(|value| !value.trim().is_empty());
    let message = first_json_string(
        obj,
        &[
            "message",
            "assistantMessage",
            "assistant_message",
            "explanation",
            "reason",
            "summary",
            "text",
        ],
    );
    let suggestions = extract_json_suggestions(obj);
    let summary = obj
        .get("summary")
        .and_then(Value::as_str)
        .and_then(sanitize_summary);

    if unsupported_flag {
        return Some(ExtractedModelReply::Unsupported(build_unsupported_reply(
            message.map(str::to_string),
            suggestions,
        )));
    }

    if let Some(raw_content) = raw {
        return Some(ExtractedModelReply::Workflow(ExtractedWorkflowReply {
            raw_content,
            summary,
        }));
    }

    // Tolerate a model that replies with a plain { "message", "suggestions" } refusal
    // instead of the exact `status: unsupported` envelope.
    if let Some(message) = message {
        if !suggestions.is_empty() {
            return Some(ExtractedModelReply::Unsupported(build_unsupported_reply(
                Some(message.to_string()),
                suggestions,
            )));
        }
    }

    None
}

fn try_parse_json_reply(text: &str) -> Option<ExtractedModelReply> {
    let trimmed = text.trim();
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')) {
        return None;
    }
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    parse_json_reply_object(parsed.as_object()?)
}

fn find_matching_brace(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    let mut idx = start;
    while idx < bytes.len() {
        let b = bytes[idx];
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
        } else {
            match b {
                b'"' => in_string = true,
                b'{' => depth += 1,
                b'}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(idx);
                    }
                }
                _ => {}
            }
        }
        idx += 1;
    }
    None
}

fn try_parse_embedded_json_reply(text: &str) -> Option<ExtractedModelReply> {
    let bytes = text.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        if bytes[idx] == b'{' {
            if let Some(end) = find_matching_brace(text, idx) {
                if let Some(parsed) = try_parse_json_reply(&text[idx..=end]) {
                    return Some(parsed);
                }
                idx = end + 1;
                continue;
            }
        }
        idx += 1;
    }
    None
}

fn strip_list_bullet(line: &str) -> Option<&str> {
    let t = line.trim_start();
    for prefix in ["- ", "* ", "• ", "+ "] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return Some(rest.trim());
        }
    }
    let digits = t.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits > 0 {
        let rest = &t[digits..];
        if let Some(after) = rest.strip_prefix(". ").or_else(|| rest.strip_prefix(") ")) {
            return Some(after.trim());
        }
    }
    None
}

fn clean_inline_markdown(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(['#', '>', '*', ' '])
        .trim()
        .replace("**", "")
        .replace('`', "")
        .trim()
        .to_string()
}

fn try_parse_plain_unsupported(text: &str) -> Option<UnsupportedWorkflowRequest> {
    const MARKERS: [&str; 6] = [
        "unsupported",
        "infeasible",
        "not supported",
        "impossible",
        "cannot build this workflow",
        "can't build this workflow",
    ];

    let lines: Vec<&str> = text.lines().collect();
    let mut found: Option<(usize, String)> = None;
    for (idx, line) in lines.iter().enumerate() {
        let cleaned = line
            .trim()
            .trim_start_matches(['#', '>', '*', '_', '-', ' '])
            .trim();
        if cleaned.is_empty() {
            continue;
        }
        let lower = cleaned.to_ascii_lowercase();
        for marker in MARKERS {
            let is_exact = lower == marker;
            let has_colon = lower
                .strip_prefix(marker)
                .is_some_and(|rest| rest.starts_with(':') || rest.starts_with(" -"));
            if !is_exact && !has_colon {
                continue;
            }
            let rest = if is_exact {
                String::new()
            } else {
                let after_marker = &cleaned[marker.len()..];
                let trimmed = after_marker.trim_start();
                let trimmed = trimmed
                    .strip_prefix(": -")
                    .or_else(|| trimmed.strip_prefix(':'))
                    .or_else(|| trimmed.strip_prefix('-'))
                    .unwrap_or(trimmed);
                trimmed.trim().to_string()
            };
            found = Some((idx, rest));
            break;
        }
        if found.is_some() {
            break;
        }
    }

    let (marker_idx, rest) = found?;
    let mut message_parts = Vec::new();
    let leading = clean_inline_markdown(&rest);
    if !leading.is_empty() {
        message_parts.push(leading);
    }
    let mut suggestions = Vec::new();
    for line in lines.iter().skip(marker_idx + 1) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            continue;
        }
        if let Some(bullet) = strip_list_bullet(trimmed) {
            suggestions.push(bullet.to_string());
            continue;
        }
        if trimmed.starts_with('#') || trimmed.ends_with(':') {
            continue;
        }
        let cleaned = clean_inline_markdown(trimmed);
        if !cleaned.is_empty() {
            message_parts.push(cleaned);
        }
    }
    Some(build_unsupported_reply(
        Some(message_parts.join(" ")),
        suggestions,
    ))
}

fn looks_like_plain_prose_refusal(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let refusal_phrases = [
        "i can't",
        "i cannot",
        "i can’t",
        "can't build",
        "cannot build",
        "can't express",
        "cannot express",
        "i'm unable",
        "i am unable",
        "unable to build",
        "not able to build",
        "not supported",
        "isn't supported",
        "is not supported",
        "cannot be represented",
        "can't be represented",
        "not possible",
        "isn't possible",
        "is not possible",
        "doesn't support",
        "does not support",
        "unsupported",
        "impossible",
    ];
    if !refusal_phrases.iter().any(|phrase| lower.contains(phrase)) {
        return false;
    }
    // Avoid misclassifying truncated/invalid YAML that happens to mention a refusal phrase.
    let yaml_keys = [
        "apiVersion:",
        "id:",
        "name:",
        "version:",
        "category:",
        "mode:",
        "stages:",
        "inputs:",
        "team:",
    ];
    !text.lines().any(|line| {
        let trimmed = line.trim_start();
        yaml_keys.iter().any(|key| trimmed.starts_with(key))
    })
}

fn block_score(block: &FencedBlock) -> i64 {
    let mut score = block.content.len().min(400) as i64;
    if block.content.contains("apiVersion:") {
        score += 1000;
    }
    if block.content.contains("stages:") {
        score += 500;
    }
    score
}

fn pick_best_block<'a>(
    blocks: impl Iterator<Item = &'a FencedBlock>,
) -> Option<&'a FencedBlock> {
    blocks.max_by_key(|block| (block_score(block), block.start_byte))
}

fn prose_outside_fenced_blocks(text: &str, blocks: &[FencedBlock]) -> String {
    let mut prose = String::new();
    let mut cursor = 0usize;
    for block in blocks {
        if block.start_byte >= cursor && block.start_byte <= text.len() {
            prose.push_str(&text[cursor..block.start_byte]);
            prose.push('\n');
            cursor = block.end_byte.min(text.len());
        }
    }
    if cursor <= text.len() {
        prose.push_str(&text[cursor..]);
    }
    prose
}

/// Parses a model reply into either a workflow draft or a structured unsupported-request
/// signal. Supports direct/fenced JSON envelopes, backtick and tilde fenced YAML/Markdown
/// blocks, raw YAML/Markdown frontmatter fallback, and plain-text `UNSUPPORTED:` refusals.
pub fn extract_model_reply(reply: &str, format: WorkflowFormat) -> ExtractedModelReply {
    let normalized = normalize_line_endings(reply);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return ExtractedModelReply::Workflow(ExtractedWorkflowReply {
            raw_content: String::new(),
            summary: None,
        });
    }

    // 1. Direct JSON object response (workflow wrapper or unsupported envelope)
    if let Some(parsed) = try_parse_json_reply(trimmed) {
        return parsed;
    }

    let blocks = extract_fenced_blocks(&normalized);
    let prose_outside = prose_outside_fenced_blocks(&normalized, &blocks);

    // 2. Fenced JSON envelopes (e.g. ```json {"status":"unsupported", ...} ```)
    for block in &blocks {
        if block.lang != "json" && block.lang != "jsonc" {
            continue;
        }
        if let Some(parsed) = try_parse_json_reply(&block.content) {
            if let ExtractedModelReply::Workflow(mut wrapped) = parsed {
                if wrapped.summary.is_none() {
                    let prose = format!(
                        "{}\n{}",
                        &normalized[..block.start_byte],
                        &normalized[block.end_byte..]
                    );
                    wrapped.summary = extract_summary_from_prose(&prose);
                }
                return ExtractedModelReply::Workflow(wrapped);
            }
            return parsed;
        }
    }

    // Refusal markers / embedded JSON in raw prose must only be considered before any
    // unfenced workflow body starts, otherwise prompt text inside YAML could look like a refusal.
    let prose_before_workflow = find_line_prefix_byte(&prose_outside, "apiVersion:")
        .map(|idx| &prose_outside[..idx])
        .unwrap_or(prose_outside.as_str());

    // 3. JSON envelope embedded in prose without a code fence
    if let Some(parsed) = try_parse_embedded_json_reply(prose_before_workflow) {
        return parsed;
    }

    // 4. Plain-text explicit refusal marker (`UNSUPPORTED: ...`), including text fences
    if let Some(unsupported) = try_parse_plain_unsupported(prose_before_workflow) {
        return ExtractedModelReply::Unsupported(unsupported);
    }
    for block in &blocks {
        if !matches!(
            block.lang.as_str(),
            "yaml" | "yml" | "markdown" | "md" | "json" | "jsonc"
        ) {
            if let Some(unsupported) = try_parse_plain_unsupported(&block.content) {
                return ExtractedModelReply::Unsupported(unsupported);
            }
        }
    }

    // 5. Markdown workflow extraction: prefer ```markdown / ```md fence, else raw frontmatter
    if format == WorkflowFormat::Markdown {
        let md_block = pick_best_block(
            blocks
                .iter()
                .filter(|b| matches!(b.lang.as_str(), "markdown" | "md")),
        );
        if let Some(md_block) = md_block {
            let prose = format!(
                "{}\n{}",
                &normalized[..md_block.start_byte],
                &normalized[md_block.end_byte..]
            );
            return ExtractedModelReply::Workflow(ExtractedWorkflowReply {
                raw_content: md_block.content.clone(),
                summary: extract_summary_from_prose(&prose),
            });
        }
        if let Some(fm_start) = find_frontmatter_start(&normalized) {
            let prose = &normalized[..fm_start];
            return ExtractedModelReply::Workflow(ExtractedWorkflowReply {
                raw_content: normalized[fm_start..].trim().to_string(),
                summary: extract_summary_from_prose(prose),
            });
        }
    }

    // 6. YAML fenced code blocks (prefer explicit yaml/yml fences, then content-bearing blocks)
    let chosen_block = pick_best_block(
        blocks
            .iter()
            .filter(|b| matches!(b.lang.as_str(), "yaml" | "yml")),
    )
    .or_else(|| {
        pick_best_block(blocks.iter().filter(|b| {
            !matches!(b.lang.as_str(), "json" | "jsonc" | "markdown" | "md")
                && (b.content.contains("apiVersion:") || b.content.contains("stages:"))
        }))
    })
    .or_else(|| {
        if blocks.len() == 1
            && !matches!(
                blocks[0].lang.as_str(),
                "json" | "jsonc" | "markdown" | "md"
            )
        {
            blocks.first()
        } else {
            None
        }
    });

    if let Some(block) = chosen_block {
        let prose = format!(
            "{}\n{}",
            &normalized[..block.start_byte],
            &normalized[block.end_byte..]
        );
        return ExtractedModelReply::Workflow(ExtractedWorkflowReply {
            raw_content: block.content.clone(),
            summary: extract_summary_from_prose(&prose),
        });
    }

    // 7. Raw YAML fallback: strip conversational preamble before `apiVersion:`
    if let Some(api_idx) = find_line_prefix_byte(&normalized, "apiVersion:") {
        let prose = &normalized[..api_idx];
        return ExtractedModelReply::Workflow(ExtractedWorkflowReply {
            raw_content: normalized[api_idx..].trim().to_string(),
            summary: extract_summary_from_prose(prose),
        });
    }

    // 8. Plain-prose refusal fallback (model ignored the JSON/UNSUPPORTED protocol but clearly
    // explained that the request is impossible and returned no workflow draft).
    if looks_like_plain_prose_refusal(trimmed) {
        return ExtractedModelReply::Unsupported(build_unsupported_reply(
            Some(trimmed.to_string()),
            Vec::new(),
        ));
    }

    ExtractedModelReply::Workflow(ExtractedWorkflowReply {
        raw_content: trimmed.to_string(),
        summary: None,
    })
}

fn find_line_prefix_byte(text: &str, prefix: &str) -> Option<usize> {
    let mut offset = 0usize;
    for line in text.split('\n') {
        if line.trim_start().starts_with(prefix) {
            return Some(offset);
        }
        offset += line.len() + 1;
    }
    None
}

fn find_frontmatter_start(text: &str) -> Option<usize> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut offset = 0usize;
    for (idx, line) in lines.iter().enumerate() {
        if line.trim() == "---" {
            let lookahead = lines.iter().skip(idx + 1).take(12).any(|l| {
                l.trim_start().starts_with("apiVersion:")
            });
            if lookahead {
                return Some(offset);
            }
        }
        offset += line.len() + 1;
    }
    None
}

fn validate_generated_content(
    raw_content: &str,
    format: WorkflowFormat,
) -> WorkflowValidationResult {
    if format == WorkflowFormat::Yaml {
        // Explicit parse_workflow_yaml pre-check followed by full static validate_workflow
        if let Err(err) = parse_workflow_yaml(raw_content) {
            return WorkflowValidationResult {
                valid: false,
                diagnostics: err.diagnostics,
                definition: None,
            };
        }
    }
    validate_workflow(raw_content, Some(format))
}

fn has_error_diagnostics(validation: &WorkflowValidationResult) -> bool {
    !validation.valid
        || validation
            .diagnostics
            .iter()
            .any(|d| d.severity == WorkflowDiagnosticSeverity::Error)
}

fn synthesize_summary(
    definition: Option<&WorkflowDefinition>,
    is_refine: bool,
    valid: bool,
) -> String {
    if let Some(def) = definition {
        let counts = def.compute_counts();
        let verb = if is_refine { "Refined" } else { "Generated" };
        let stage_word = if counts.stage_count == 1 {
            "stage"
        } else {
            "stages"
        };
        let step_word = if counts.step_count == 1 {
            "step"
        } else {
            "steps"
        };
        if valid {
            format!(
                "{} workflow '{}' ({} {}, {} {}).",
                verb, def.name, counts.stage_count, stage_word, counts.step_count, step_word
            )
        } else {
            format!(
                "{} workflow draft '{}' ({} {}, {} {}) with validation diagnostics to review.",
                verb, def.name, counts.stage_count, stage_word, counts.step_count, step_word
            )
        }
    } else if is_refine {
        "Refined workflow draft with validation diagnostics to review.".to_string()
    } else {
        "Generated workflow draft with validation diagnostics to review.".to_string()
    }
}

fn validate_input(input: &GenerateWorkflowWithAiInput) -> Result<(), String> {
    let trimmed_prompt = input.prompt.trim();
    if trimmed_prompt.is_empty() {
        return Err(
            "Describe the workflow you want to build or how to refine the current workflow."
                .to_string(),
        );
    }
    if trimmed_prompt.chars().count() > MAX_WORKFLOW_AI_PROMPT_LEN {
        return Err(format!(
            "Workflow prompt must be {} characters or fewer.",
            MAX_WORKFLOW_AI_PROMPT_LEN
        ));
    }
    if let Some(ref current) = input.current_yaml {
        if current.len() as u64 > MAX_WORKFLOW_FILE_BYTES {
            return Err(format!(
                "Current workflow content exceeds the {} byte limit.",
                MAX_WORKFLOW_FILE_BYTES
            ));
        }
    }
    Ok(())
}

fn emit_workflow_ai_progress(
    sink: Option<&Arc<dyn EventSink>>,
    request_id: Option<&str>,
    phase: WorkflowAiProgressPhase,
    attempt: u32,
    max_repair_attempts: u32,
) {
    let Some(sink) = sink else {
        return;
    };
    let event = WorkflowAiProgressEvent {
        request_id: request_id.map(str::to_string),
        phase,
        attempt,
        max_repair_attempts,
    };
    if let Ok(payload) = serde_json::to_value(event) {
        sink.emit(WORKFLOW_AI_PROGRESS_EVENT, payload);
    }
}

fn unique_stack_signals(stack_signals: &[String]) -> Vec<String> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for sig in stack_signals {
        if seen.insert(sig.clone()) {
            unique.push(sig.clone());
        }
    }
    unique
}

fn build_unsupported_result(
    target_format: WorkflowFormat,
    repair_attempts: u32,
    stack_signals: Vec<String>,
    unsupported: UnsupportedWorkflowRequest,
) -> GeneratedWorkflowResult {
    GeneratedWorkflowResult {
        raw_content: String::new(),
        format: target_format,
        definition: None,
        diagnostics: Vec::new(),
        valid: false,
        summary: unsupported.message.clone(),
        repair_attempts,
        stack_signals,
        outcome: WorkflowAiOutcome::Unsupported,
        assistant_message: Some(unsupported.message),
        suggestions: unsupported.suggestions,
    }
}

fn summarize_error_diagnostics(diagnostics: &[WorkflowValidationDiagnostic]) -> String {
    let mut parts = Vec::new();
    for diagnostic in diagnostics
        .iter()
        .filter(|d| d.severity == WorkflowDiagnosticSeverity::Error)
        .take(3)
    {
        let location = match (diagnostic.path.trim(), diagnostic.line) {
            ("", Some(line)) => format!("line {}", line),
            (path, Some(line)) => format!("{} (line {})", path, line),
            ("", None) => String::new(),
            (path, None) => path.to_string(),
        };
        if location.is_empty() {
            parts.push(diagnostic.message.clone());
        } else {
            parts.push(format!("{}: {}", location, diagnostic.message));
        }
    }
    if parts.is_empty() {
        "validation still reported errors".to_string()
    } else {
        clamp_chars(&parts.join("; "), 500)
    }
}

fn build_invalid_assistant_message(
    repair_attempts: u32,
    diagnostics: &[WorkflowValidationDiagnostic],
) -> String {
    let attempts = if repair_attempts == 1 {
        "1 repair attempt".to_string()
    } else {
        format!("{} repair attempts", repair_attempts)
    };
    let issues = summarize_error_diagnostics(diagnostics);
    sanitize_assistant_message(&format!(
        "I couldn't get this workflow fully valid after {}. Remaining issues: {}. Review the issues below, apply the draft to fix them by hand, or send a follow-up to simplify the request.",
        attempts, issues
    ))
    .unwrap_or_else(|| {
        "I couldn't get this workflow fully valid after automatic repairs. Review the validation issues below or send a follow-up to simplify the request."
            .to_string()
    })
}

/// Core testable generation + validation + bounded auto-repair pipeline.
/// Calls the model once to generate, then runs up to `MAX_WORKFLOW_AI_REPAIR_ATTEMPTS` (3)
/// validation-driven repair passes, feeding exact parser/validator diagnostics back to the
/// model each time. Emits `workflow-ai-progress` events through `sink` when provided.
pub async fn generate_workflow_with_runner<F, Fut>(
    input: &GenerateWorkflowWithAiInput,
    stack_context: RepoStackContext,
    sink: Option<Arc<dyn EventSink>>,
    mut run_prompt: F,
) -> Result<GeneratedWorkflowResult, String>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<String, String>>,
{
    validate_input(input)?;

    let is_refine = input
        .current_yaml
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());

    let target_format = input.format.unwrap_or_else(|| {
        input
            .current_yaml
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|existing| detect_workflow_format(existing, None))
            .unwrap_or(WorkflowFormat::Yaml)
    });

    let request_id = input
        .request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let max_repairs = MAX_WORKFLOW_AI_REPAIR_ATTEMPTS;
    let stack_signals = unique_stack_signals(&stack_context.stack_signals);

    emit_workflow_ai_progress(
        sink.as_ref(),
        request_id,
        WorkflowAiProgressPhase::Generating,
        0,
        max_repairs,
    );

    let initial_prompt = build_workflow_generation_prompt(input, target_format, &stack_context);
    let first_reply = run_prompt(initial_prompt).await?;

    let mut pending = extract_model_reply(&first_reply, target_format);
    let mut repair_attempts: u32 = 0;
    let mut latest_summary_hint: Option<String> = None;
    let mut last_repair_error: Option<String> = None;
    let mut any_usable_repair_reply = false;

    loop {
        let (extracted, validation) = match &pending {
            ExtractedModelReply::Unsupported(unsupported) => {
                return Ok(build_unsupported_result(
                    target_format,
                    repair_attempts,
                    stack_signals,
                    unsupported.clone(),
                ));
            }
            ExtractedModelReply::Workflow(extracted) => {
                if let Some(summary) = extracted
                    .summary
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    latest_summary_hint = Some(summary.to_string());
                }
                let validation = validate_generated_content(&extracted.raw_content, target_format);
                if !has_error_diagnostics(&validation) {
                    let summary = extracted
                        .summary
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| {
                            synthesize_summary(
                                validation.definition.as_ref(),
                                is_refine,
                                validation.valid,
                            )
                        });
                    return Ok(GeneratedWorkflowResult {
                        raw_content: extracted.raw_content.clone(),
                        format: target_format,
                        definition: validation.definition.clone(),
                        diagnostics: validation.diagnostics.clone(),
                        valid: validation.valid,
                        summary,
                        repair_attempts,
                        stack_signals,
                        outcome: WorkflowAiOutcome::Generated,
                        assistant_message: None,
                        suggestions: Vec::new(),
                    });
                }
                (extracted.clone(), validation)
            }
        };

        if repair_attempts >= max_repairs {
            if repair_attempts > 0 && !any_usable_repair_reply {
                if let Some(err) = last_repair_error.take() {
                    return Err(format!(
                        "AI agent failed while repairing the workflow: {}",
                        err
                    ));
                }
            }
            let summary = extracted
                .summary
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    synthesize_summary(
                        validation.definition.as_ref(),
                        is_refine,
                        validation.valid,
                    )
                });
            let assistant_message =
                build_invalid_assistant_message(repair_attempts, &validation.diagnostics);
            return Ok(GeneratedWorkflowResult {
                raw_content: extracted.raw_content,
                format: target_format,
                definition: validation.definition,
                diagnostics: validation.diagnostics,
                valid: validation.valid,
                summary,
                repair_attempts,
                stack_signals,
                outcome: WorkflowAiOutcome::Invalid,
                assistant_message: Some(assistant_message),
                suggestions: Vec::new(),
            });
        }

        repair_attempts += 1;
        emit_workflow_ai_progress(
            sink.as_ref(),
            request_id,
            WorkflowAiProgressPhase::Repairing,
            repair_attempts,
            max_repairs,
        );
        let repair_prompt = build_workflow_repair_prompt(
            input,
            target_format,
            &stack_context,
            &extracted.raw_content,
            &validation.diagnostics,
            repair_attempts,
            max_repairs,
        );

        match run_prompt(repair_prompt).await {
            Ok(reply) => match extract_model_reply(&reply, target_format) {
                ExtractedModelReply::Unsupported(unsupported) => {
                    pending = ExtractedModelReply::Unsupported(unsupported);
                }
                ExtractedModelReply::Workflow(mut repaired) => {
                    if repaired.raw_content.trim().is_empty() {
                        // Empty/truncated repair reply: keep the previous draft + diagnostics
                        // and spend the remaining repair attempts on a fresh prompt.
                        continue;
                    }
                    any_usable_repair_reply = true;
                    if repaired.summary.is_none() {
                        repaired.summary = latest_summary_hint.clone();
                    }
                    pending = ExtractedModelReply::Workflow(repaired);
                }
            },
            Err(err) => {
                // Transient transport/agent error during a repair pass: consume this attempt
                // and retry with the same draft/diagnostics while attempts remain.
                last_repair_error = Some(err);
            }
        }
    }
}

/// Generates or refines a Helix declarative workflow using the user's configured ACP agent.
/// Inspects read-only project root signals for real repo commands and runs up to 3 automatic
/// validation-driven repair passes, feeding exact parser/validator errors back to the model.
pub async fn generate_workflow_with_ai(
    db: &Db,
    secret_store: &SecretStore,
    sink: Option<Arc<dyn EventSink>>,
    input: GenerateWorkflowWithAiInput,
) -> Result<GeneratedWorkflowResult, String> {
    validate_input(&input)?;

    let project = match input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
        None => None,
    };

    let working_dir = project
        .as_ref()
        .map(|p| p.working_dir.clone())
        .filter(|d| !d.trim().is_empty());

    let mut stack_context = working_dir
        .as_deref()
        .map(Path::new)
        .map(inspect_repo_stack)
        .unwrap_or_default();

    if let Some(ref p) = project {
        if !p.name.trim().is_empty() {
            stack_context.project_name = Some(p.name.trim().to_string());
        }
        if !p.description.trim().is_empty() {
            stack_context.project_description = Some(p.description.trim().to_string());
        }
    }

    let agent_id = input
        .agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            project
                .as_ref()
                .and_then(|p| p.default_agent_connection_id.clone())
        });

    let config_options = input.config_options.clone();
    let timeout = Duration::from_secs(WORKFLOW_AI_GENERATION_TIMEOUT_SECS);

    generate_workflow_with_runner(&input, stack_context, sink, move |prompt_text| {
        let agent_id = agent_id.clone();
        let working_dir = working_dir.clone();
        let config_options = config_options.clone();
        async move {
            let (reply_text, _resolved_agent_id) =
                service::run_ephemeral_acp_prompt_with_config_options(
                    db,
                    secret_store,
                    agent_id,
                    working_dir,
                    prompt_text,
                    config_options,
                    timeout,
                )
                .await?;
            Ok(reply_text)
        }
    })
    .await
}
