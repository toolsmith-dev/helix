//! Compact, model-facing schema contract for Helix declarative workflows.
//!
//! The contract text is generated from the same constants that drive the parser and
//! validator (`schema.rs` / `webhooks.rs`) and cached once per process. A drift test in
//! `tests/integration/workflows_schema_contract_tests.rs` serializes every author-facing
//! workflow struct and asserts that its field names appear in this contract, so adding
//! a field to `schema.rs` without documenting it here fails the test suite.

use std::sync::LazyLock;

use super::schema::{
    MAX_LOOP_ITERATIONS, MAX_WORKFLOW_SLUG_LEN, MIN_LOOP_ITERATIONS, WORKFLOW_API_VERSION,
};
use super::webhooks::{
    MAX_REPLAY_WINDOW_SECONDS, WORKFLOW_WEBHOOK_AUTH_BEARER, WORKFLOW_WEBHOOK_AUTH_EITHER,
    WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256,
};

/// Minimum number of options in a clarifying question envelope.
pub const CLARIFY_QUESTION_MIN_OPTIONS: usize = 2;
/// Maximum number of options in a clarifying question envelope.
pub const CLARIFY_QUESTION_MAX_OPTIONS: usize = 5;
/// Maximum number of clarifying questions accepted in one round.
pub const CLARIFY_MAX_QUESTIONS: usize = 4;

static SCHEMA_CONTRACT: LazyLock<String> = LazyLock::new(build_schema_contract);

pub fn workflow_schema_contract() -> &'static str {
    SCHEMA_CONTRACT.as_str()
}

fn build_schema_contract() -> String {
    format!(
        r##"### Helix Declarative Workflow Schema (`{api_version}`)

#### Top-level fields
- `apiVersion`: REQUIRED exact string `{api_version}`
- `id`: kebab-case slug (`^[a-z0-9]+(-[a-z0-9]+)*$`, max {max_slug} chars, no leading/trailing `-`, no `--`)
- `name`: REQUIRED non-empty string
- `description`: optional string
- `version`: integer >= 1 (use `1`)
- `category`: string (e.g. `shipping`, `review`, `debugging`, `testing`, `release`, `general`)
- `mode`: `strict` | `guided` (default `strict`)
- `bindingPolicy`: `strict` | `fallback` (default `strict`)
- `team`: optional TeamDefaults object
- `roles`: optional map<role_key, RoleBinding>
- `inputs`: optional map<identifier, InputSpec>
- `triggers`: optional list<Trigger> OR `{{ webhook: WebhookTrigger }}`
- `stages`: REQUIRED non-empty array of Stage objects

#### TeamDefaults (`team`, all optional)
- `preset`: string (team preset ref)
- `maxParallelWorkers`: integer 1..=8 (LITERAL)
- `autoMergeWorktrees`: boolean (LITERAL)
- `autoApproveWorkers`: boolean (LITERAL)
- `maxRetries`: integer >= 0 (LITERAL)
- `defaultAgentConnectionId`: string
- `defaultAgentKind`: string
- `defaultAgentName`: string
- `defaultModel`: string
- `defaultConfigOptions`: map<string, string> (e.g. `thinking: high`; option ids follow the selected agent's config catalog)

#### RoleBinding (`roles.<role_key>`, optional)
- role_key: identifier (`^[A-Za-z_][A-Za-z0-9_-]*$`); keys that collide after normalization are rejected
- `agentConnectionId`: string (machine-specific; omit unless the user names one)
- `agentKind`: string (e.g. `claude-code`)
- `agentName`: string
- `model`: string
- `configOptions`: map<string, string>
- Binding precedence: step > loop evaluator/optimizer > workflow role > team defaults. Never invent an `agentConnectionId`; omit it to use the user's default agent.

#### InputSpec (`inputs.<name>`)
- name: identifier (`^[A-Za-z_][A-Za-z0-9_-]*$`)
- `type`: REQUIRED `string` | `text` | `boolean` | `number` | `enum`
- `label`: optional string
- `placeholder`: optional string
- `description`: optional string
- `default`: value matching `type` (for `enum`, must be one of `values`)
- `required`: boolean (default false)
- `primary`: boolean (default false; AT MOST ONE input may be `primary: true`)
- `values`: non-empty string array, REQUIRED when `type: enum`

#### Triggers
- List entry object:
  - `type`: string (e.g. `webhook`)
  - `label`: optional string
  - `cron`: optional string (schedule trigger only; stages are still required)
  - `inputsMap`: optional map<input_name, JSONPath>
- Declarative mapping form: `triggers: {{ webhook: WebhookTrigger }}`
  - `webhook`: declarative WebhookTrigger object (fields below)
  - `enabled`: boolean (default true, LITERAL)
  - `authMode`: `{auth_hmac}` | `{auth_bearer}` | `{auth_either}`
  - `requireTimestamp`: boolean (LITERAL)
  - `replayWindowSeconds`: integer 1..={replay_max} (LITERAL)
  - `inputMapping`: map<input_name, JSONPath>
  - `filterRules`: object with optional list of event filters:
    - `eventTypes`: string[]
    - `actions`: string[]
    - `branches`: string[]
    - `labels`: string[]
    - `rules`: array of objects with `path`: JSONPath, `operator`: `equals` | `not_equals` | `contains` | `starts_with` | `exists` | `in`, `value`: optional string
- Mapping form may also contain `items`: list<Trigger> (combined form); prefer the list form for non-webhook triggers.
- `inputMapping` / `inputsMap` targets MUST be declared workflow inputs; JSONPath examples: `$.issue.number`, `$.commits[0].id`, `$headers.x-github-event`.

#### Stage
- `id`: unique identifier; `name`: non-empty string; `description`: optional string; `steps`: REQUIRED non-empty array.
- Steps in the same stage run in parallel unless ordered via `dependsOn`; later stages implicitly wait for earlier stages.

#### Step common fields (`kind` REQUIRED)
- `id`: globally unique identifier; `title`: non-empty string; `kind`: `agent` | `check` | `human_gate` | `loop`
- `when`: optional template condition string; `dependsOn`: optional list of existing step IDs (no cycles)
- `role`: optional string matching a declared `roles` key
- `skills`: optional list of strings (double-quote entries starting with `@`, e.g. `["@code-review"]`)
- `useWorktree`: optional boolean (LITERAL)
- `agentConnectionId`: optional string; `agentKind`: optional string; `agentName`: optional string; `model`: optional string
- `configOptions`: optional map<string, string>
- `targetNodeId`: optional string; `targetNodeName`: optional string; never set both unless they are equal
- `acceptanceCriteria`: optional string
- `outputs`: optional map<field_name, OutputField>
- OutputField object:
  - `type`: REQUIRED `string` | `number` | `boolean` | `enum` | `url` | `file_path` | `string_array` | `file_path_array` | `json`
  - `required`: optional boolean (LITERAL)
  - `values`: non-empty string[] REQUIRED for `enum`
  - `description`: optional string

#### Step kind: `kind: agent`
- `prompt`: REQUIRED non-empty string.
- Optional: `role`, `skills`, `useWorktree`, `when`, `dependsOn`, `acceptanceCriteria`, `outputs`.

#### Step kind: `kind: check`
- `command`: REQUIRED non-empty shell command string
- `expect`: REQUIRED `exit_0` | `exit_nonzero` | `output_matches`
- `pattern`: non-empty string REQUIRED when `expect: output_matches`
- `timeoutSeconds`: integer > 0 (LITERAL)
- `onFail`: object
  - `routeTo`: optional existing step ID (not self)
  - `maxIterations`: optional integer {min_iter}..={max_iter} (LITERAL)
  - `action`: optional `fail` | `human_gate` | `continue`
  - `routeTo` takes precedence over `action` and is only compatible with `action: continue` or an omitted action.
- Built-in outputs: `exit_code`, `stdout_tail`, `stderr_tail`, `duration_ms`, `passed`; with `onFail.action: human_gate` also `decision`, `note`, `resolvedAt`, `approvedByHuman`.

#### Step kind: `kind: human_gate`
- `prompt`: REQUIRED non-empty review summary string
- `previewArtifacts`: optional list of file paths or template strings
- `timeoutHours`: integer > 0 (LITERAL)
- `actions`: object
  - `approve`: object with `label`: optional string, `next`: optional `continue` | `cancel` | `fail`
  - `rework`: object with `label`: optional string, `routeTo`: optional existing step ID (not self)
  - `reject`: object with `label`: optional string, `next`: optional `continue` | `cancel` | `fail`
- Built-in outputs: `decision`, `note`, `resolvedAt`.

#### Step kind: `kind: loop`
- `maxIterations`: REQUIRED integer {min_iter}..={max_iter}, MUST be a literal YAML integer (template expressions are NOT allowed)
- `evaluator`: REQUIRED object
  - `kind`: `agent`; `title`: optional string; `role`: optional string; `skills`: optional string[]; `useWorktree`: optional boolean (LITERAL)
  - `agentConnectionId`, `agentKind`, `agentName`, `model`: optional strings; `configOptions`: optional map<string, string>; `targetNodeId`, `targetNodeName`: optional strings
  - `prompt`: REQUIRED non-empty string; `outputs`: optional map<field_name, OutputField>
- `optimizer` (alias `fixer`): REQUIRED object with the same shape as `evaluator` and a non-empty `prompt`
- `passWhen`: optional guard expression string
- `onExhausted`: `human_gate` | `fail` (default `human_gate`)
- `postFixCheck`: optional object
  - `kind`: `check`; `title`: optional string
  - `command`: REQUIRED non-empty string
  - `expect`: REQUIRED `exit_0` | `exit_nonzero` | `output_matches`
  - `pattern`: REQUIRED non-empty string for `output_matches`
  - `timeoutSeconds`: integer > 0 (LITERAL)
  - `targetNodeId`, `targetNodeName`: optional strings
- Built-in outputs: `verdict`, `passed`, `exhausted`, `findings`, `iterations`, `iterationsUsed`, `iterations_used`, `maxIterations`, `history`, `telemetry`, `totalDurationMs`, `lastPostFixCheck`, plus fields declared in `evaluator.outputs`; with `onExhausted: human_gate` also `decision`, `note`, `resolvedAt`, `approvedByHuman`.

#### Literal-only fields (templates are NOT allowed)
- `${{{{ ... }}}}` template expressions are valid ONLY inside string fields: `prompt`, `when`, `passWhen`, `command`, `acceptanceCriteria`, `previewArtifacts` entries, `pattern`, `evaluator.prompt`, `optimizer.prompt`, `postFixCheck.command`, `postFixCheck.pattern`.
- Integer, boolean, and enum fields MUST be literal YAML values, never template strings: `maxIterations` (loop and `onFail`), `timeoutSeconds`, `timeoutHours`, `useWorktree`, `required`, `primary`, `enabled`, `requireTimestamp`, `maxParallelWorkers`, `maxRetries`, `replayWindowSeconds`, `version`, `kind`, `expect`, `onExhausted`, `onFail.action`, human-gate action `next`, `mode`, `bindingPolicy`, input `type`, output `type`, `values`.

#### Template expressions (`${{{{ ... }}}}`)
- `${{{{ inputs.<name> }}}}`: `<name>` MUST be declared under `inputs`.
- `${{{{ steps.<step_id>.outputs.<field> }}}}`: `<step_id>` MUST be upstream (earlier stage or transitive `dependsOn`) and `<field>` MUST be declared or built-in.
- `${{{{ run.<field> }}}}`: ONLY `id`, `integrationBranch`, `artifactsDir`, `workingDir`, `workflowId`, `workflowSlug`.
- Inside `kind: loop` steps ONLY: `${{{{ loop.iteration }}}}`, `${{{{ loop.maxIterations }}}}`, `${{{{ loop.previousFindings }}}}`, `${{{{ loop.previousCheckStderr }}}}`, `${{{{ loop.lastCheckStderr }}}}`, `${{{{ loop.lastCheckExitCode }}}}`, `${{{{ loop.lastEvaluatorOutputs.<field> }}}}`, `${{{{ loop.lastPostFixCheck.<field> }}}}`.
- Never use any other root namespace.

#### YAML 1.2 safety & ordering
- Double-quote strings starting with `@`, `#`, `*`, `&`, `!`, `%`, `{{`, `[`, or `?` (especially `skills: ["@skill-name"]` and placeholders like `"#412"`).
- Double-quote single-line scalars containing `${{{{ ... }}}}` (e.g. `when: "${{{{ inputs.include_ui == true }}}}"`).
- Never create dependency cycles in `dependsOn` or stage ordering; use a `loop` step for bounded repetition."##,
        api_version = WORKFLOW_API_VERSION,
        max_slug = MAX_WORKFLOW_SLUG_LEN,
        min_iter = MIN_LOOP_ITERATIONS,
        max_iter = MAX_LOOP_ITERATIONS,
        auth_hmac = WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256,
        auth_bearer = WORKFLOW_WEBHOOK_AUTH_BEARER,
        auth_either = WORKFLOW_WEBHOOK_AUTH_EITHER,
        replay_max = MAX_REPLAY_WINDOW_SECONDS,
    )
}

/// Guard derived from the schema constants so a constant drift (e.g. changing loop
/// bounds) is immediately visible in the contract text.
pub fn loop_bounds_label() -> String {
    format!("{}..={}", MIN_LOOP_ITERATIONS, MAX_LOOP_ITERATIONS)
}
