# Helix Workflows (YAML Stage-DAG, Loops & Human Gates)

**Helix Workflows** let you turn repeatable engineering pipelines into versioned, Git-tracked `helix.workflow/v1` YAML (or Markdown frontmatter) definitions. Instead of re-prompting agents from scratch, you combine parallel ACP agent stages, deterministic shell checks, bounded `Review ⇄ Fix` loops, and durable Human Approval Gates inside one unified Stage-DAG runtime.

---

## Why Declarative Workflows?

[Agent Teamwork](agent-teamwork) excels at open-ended goals where a Planner invents the task graph on the fly. **Helix Workflows** complement dynamic Auto Team runs when your repository needs predictable, auditable execution every time:

- **Strict or Guided Execution**: Run in `mode: strict` (default) to execute the exact compiled Stage-DAG verbatim, or `mode: guided` to let a Planner adapt task details while honoring your declared stages, checks, and gates.
- **Typed Inputs & Output Contracts**: Validate required parameters at launch time and enforce structured step outputs (`string`, `number`, `boolean`, `enum`, `url`, `file_path`, `string_array`, `file_path_array`, `json`), including verifying that declared `file_path` artifacts exist on disk inside the worktree or run artifacts directory.
- **Git-Tracked Team Templates**: Commit `.helix/workflows/*.yaml` directly alongside your code so every teammate, Captain, scheduled Automation, and [Inbound Webhook](webhooks-and-api) runs the same vetted pipeline.

---

## Discovery & Precedence (`.helix/workflows/`)

Helix automatically discovers workflows across four layers in strict precedence order:

| Priority | Source | Location / Storage | Editable |
| --- | --- | --- | --- |
| 1 (Highest) | **Repo Workflows** | `<working_dir>/.helix/workflows/*.{yaml,yml,md}` | Yes (Git-tracked, dirty-state badge) |
| 2 | **Workspace SQLite** | Project-scoped DB workflows, then global DB workflows | Yes |
| 3 | **User Home Files** | `~/.helix/workflows/*.{yaml,yml,md}` | Yes |
| 4 (Lowest) | **Built-in Blueprints** | Bundled templates (`feature-ship`, `pr-review-fix`, `bug-repro-fix`) | Read-only (fork to Repo or Workspace) |

### Shadowing, Slugs & Safety Rules

- **Precedence & Shadowing**: If a Repo workflow shares the same `id` slug as a Workspace workflow or Built-in Blueprint (for example, overriding `feature-ship` in `.helix/workflows/feature-ship.yaml`), the higher-precedence definition wins. Lower-precedence entries remain visible in the **Workflow Library** with a `Shadowed by ...` badge.
- **Extension Priority**: Within the same directory, `.yaml` takes priority over `.yml`, which takes priority over `.md`.
- **Slug Rules**: Workflow `id` values (and filenames) must be 1 to 64 characters using lowercase letters (`a-z`), digits (`0-9`), and single hyphens (`-`), with no leading, trailing, or consecutive (`--`) hyphens.
- **Security Limits**: Workflow files are capped at 256 KB and `.helix/workflows/` enforces canonical symlink containment inside the project or home directory.

---

## Workflow Schema (`helix.workflow/v1`)

Every YAML workflow starts with `apiVersion: helix.workflow/v1` and defines metadata, optional `team` defaults, typed `inputs`, optional `triggers`, and an ordered list of `stages`:

```yaml
apiVersion: helix.workflow/v1
id: feature-ship
name: Feature Ship Pipeline
description: Spec -> Human Sign-Off -> Parallel Implementation -> Shell Checks -> Review-Fix Loop -> PR
version: 1
category: shipping
mode: strict

team:
  preset: full-stack-eng
  maxParallelWorkers: 3
  autoMergeWorktrees: true
  autoApproveWorkers: true

inputs:
  issue:
    type: string
    label: Issue / Ticket
    placeholder: "#412 or URL"
    required: true
  goal:
    type: text
    label: Feature Requirements
    required: true
    primary: true
  include_ui:
    type: boolean
    label: Includes UI Changes
    default: true

stages:
  - id: design
    name: Spec & Architecture
    steps:
      - id: draft_spec
        kind: agent
        title: Draft Implementation Spec
        role: architect
        useWorktree: false
        prompt: |
          Analyze issue ${{ inputs.issue }}: ${{ inputs.goal }}
          Write a concise spec to `${{ run.artifactsDir }}/spec.md`.
        outputs:
          spec_path:
            type: file_path
            required: true
          risk_level:
            type: enum
            values: [low, medium, high]
            required: true

  - id: spec_gate
    name: Spec Sign-Off
    steps:
      - id: approve_spec
        kind: human_gate
        title: Approve Technical Spec Before Coding
        prompt: |
          Review the technical spec for ${{ inputs.issue }} (Risk: **${{ steps.draft_spec.outputs.risk_level }}**).
        previewArtifacts:
          - ${{ steps.draft_spec.outputs.spec_path }}
        actions:
          approve:
            label: Approve & Build
            next: continue
          rework:
            label: Revise Spec
            routeTo: draft_spec
          reject:
            label: Cancel Run
            next: cancel
        timeoutHours: 48

  - id: implement
    name: Parallel Implementation
    steps:
      - id: impl_backend
        kind: agent
        title: Implement Backend & Tests
        role: backend_engineer
        useWorktree: true
        prompt: Implement the backend changes from `${{ steps.draft_spec.outputs.spec_path }}`.
        outputs:
          changed_files:
            type: string_array
            required: true

      - id: impl_frontend
        kind: agent
        title: Implement UI & Tests
        role: frontend_engineer
        when: "${{ inputs.include_ui == true }}"
        useWorktree: true
        prompt: Implement the UI changes from `${{ steps.draft_spec.outputs.spec_path }}`.
        outputs:
          changed_files:
            type: string_array
            required: true

  - id: verify
    name: Deterministic Verification
    steps:
      - id: check_backend
        kind: check
        title: Backend Test Suite
        command: cargo test --workspace
        expect: exit_0
        timeoutSeconds: 600
        onFail:
          routeTo: impl_backend
          maxIterations: 3

  - id: quality_loop
    name: Review-Fix Loop
    steps:
      - id: review_fix
        kind: loop
        title: Code Review & Fix Cycle
        maxIterations: 3
        onExhausted: human_gate
        evaluator:
          kind: agent
          role: reviewer
          useWorktree: false
          prompt: |
            Review the diff against `${{ steps.draft_spec.outputs.spec_path }}`.
            Return verdict `pass` or `needs_rework` with concrete file:line findings.
          outputs:
            verdict:
              type: enum
              values: [pass, needs_rework]
              required: true
            findings:
              type: string_array
              required: false
        optimizer:
          kind: agent
          role: implementer
          useWorktree: true
          prompt: |
            Address every finding (Iteration ${{ loop.iteration }}/${{ loop.maxIterations }}):
            ${{ loop.lastEvaluatorOutputs.findings }}
        postFixCheck:
          kind: check
          title: Post-Fix Build Check
          command: pnpm run build
          expect: exit_0
          timeoutSeconds: 300
```

### Top-Level Fields

| Key | Description |
| --- | --- |
| `apiVersion` | Required. Must be `helix.workflow/v1`. |
| `id` | Required workflow slug (`a-z`, `0-9`, `-`, max 64 chars). |
| `name` | Required display title shown in the Composer picker and Workflow Library. |
| `description` | Summary shown on library cards and launch headers. |
| `version` | Integer >= `1` (defaults to `1`). |
| `category` | Library category (`shipping`, `review`, `debugging`, `qa`, `release`, `ops`, or `general`). |
| `mode` | `strict` (default, runs exact Stage-DAG) or `guided`. |
| `team` | Defaults for `preset`, `maxParallelWorkers` (`1` to `8`), `autoMergeWorktrees`, `autoApproveWorkers`, `maxRetries`, and workflow-wide agent/model fallbacks (`defaultAgentConnectionId`, `defaultModel`). |
| `roles` | Optional map of role-level default agent + model bindings (`agentConnectionId`, `model`, `configOptions`) applied to every agent step or loop evaluator/optimizer running that role. |
| `inputs` | Map of launch parameters (`string`, `text`, `boolean`, `number`, `enum`). At most one input can set `primary: true` so composer prompt text maps directly into it. |
| `triggers` | Optional trigger metadata, including declarative `triggers.webhook` settings (see [Workflow Webhooks & OpenAPI 3.1 API](webhooks-and-api)). |
| `stages` | Ordered list of stages (`id`, `name`, optional `description`, and `steps`). |

### Per-Step & Per-Role Agent + Model Selection

Any agent-involving step — including a loop's `evaluator` and `optimizer` — can declare which agent connection and model runs it, either inline on the step or centrally under top-level `roles`:

| Where | Accepted fields | Scope |
| --- | --- | --- |
| `roles.<role>` | `agentConnectionId`, `model`, `configOptions` | Shared binding for every agent step or loop actor whose `role` resolves to `<role>`. |
| Agent step (`steps[].kind: agent`) | `agentConnectionId`, `model`, `configOptions` | That step only. |
| Loop step (`steps[].kind: loop`) | `role`, `agentConnectionId`, `model`, `targetNodeId`, `configOptions` | Parent loop binding inherited by both `evaluator` and `optimizer`. The visual editor/formatter preserves all parent fields; **Loop Step Binding** in the Step Inspector edits the shared parent `agentConnectionId` and `model`. Parent `role`, `targetNodeId`, `skills`, and `useWorktree` are set in YAML (role/target selectors in the actor tabs edit the active evaluator/optimizer), and parent `configOptions` are preserved in YAML/parent layer. |
| Loop actor (`evaluator`, `optimizer` / `fixer`) | `role`, `agentConnectionId`, `model`, `targetNodeId`, `configOptions` | That actor only; takes precedence over the step and role bindings. |
| `team` | `defaultAgentConnectionId`, `defaultModel` | Workflow-wide fallback applied when no higher layer binds an agent or model. |

```yaml
team:
  defaultAgentConnectionId: agent-default
  defaultModel: claude-sonnet-4-5

roles:
  reviewer:
    agentConnectionId: agent-claude
    model: claude-opus-4-1
  implementer:
    agentConnectionId: agent-gemini
    model: gemini-2.5-pro

stages:
  - id: build
    name: Build & Review
    steps:
      - id: implement
        kind: agent
        title: Implement Feature
        role: implementer
        model: gemini-2.5-flash   # overrides the implementer role for this step only
        prompt: Implement the feature.
      - id: review_fix
        kind: loop
        title: Review -> Fix
        maxIterations: 3
        evaluator:
          role: reviewer
          agentConnectionId: agent-claude
          model: claude-opus-4-1
          prompt: Review the change.
        optimizer:
          role: implementer
          model: gemini-2.5-pro
          prompt: Address the review findings.
```

In the loop above, `optimizer` declares only `model`; its `agentConnectionId` is still inherited from `roles.implementer`, because precedence is resolved per field rather than all-or-nothing per actor.

- `agentConnectionId` accepts an agent connection **id** or an exact unique connection **name**; Helix canonicalizes it to the connection id.
- `model` accepts a catalog model value, a case-insensitive friendly name, or a unique prefix; Helix canonicalizes it to the catalog `value` and emits it under that agent's model config option id (usually `model`, or an agent-specific id such as `devinVersion`).
- `configOptions` maps session config option ids to values. Options merge from lower to higher precedence layers; within one layer, first-class `model` wins over `configOptions.model`.
- With no explicit model at any layer, no model key is emitted and the session, project, and agent connection defaults apply unchanged.

**Precedence** (highest to lowest, resolved per field so an upper layer's model never discards a lower layer's agent):

| Priority | Layer | Where |
| --- | --- | --- |
| 1 | Loop substep override | `evaluator.*` / `optimizer.*` (`agentConnectionId`, `model`, `configOptions`) |
| 2 | Step override | `step.*` (also inherited by loop substeps) |
| 3 | Workflow role binding | top-level `roles.<role>` |
| 4 | Selected team preset role | `team.preset` role entry (or the preset chosen at launch via `preset_id`) |
| 5 | Run-launch defaults | Launch bar / `start_workflow_run` `agentConnectionId` + `configOptions` |
| 6 | Workflow team defaults | `team.defaultAgentConnectionId`, `team.defaultModel` |
| 7 | Runtime defaults | session / project default agent |
| 8 | Agent connection defaults | agent `default_config_options` |

- Role keys are normalized (`trim`, lowercase, `-` -> `_`), so `code-reviewer` and `code_reviewer` refer to the same role; colliding normalized keys are rejected.
- Within a single layer, first-class `model` wins over a legacy `configOptions.model`; other `configOptions` merge from lower to higher layers.

**Catalog validation** (`validate_workflow` with optional `projectId` context; `save_workflow` rejects definitions with errors and saves definitions that only have warnings):

| Situation | Result | Code |
| --- | --- | --- |
| Agent reference not found | Error | `UNKNOWN_AGENT_CONNECTION` |
| Agent name matches multiple connections | Error (use the id) | `AMBIGUOUS_AGENT_CONNECTION_NAME` |
| Agent has a known (cached) catalog, but the model is not in it | Error, listing valid models | `UNKNOWN_MODEL` |
| Agent has a known catalog that exposes no model config option | Error | `MODEL_OPTION_UNAVAILABLE` |
| Agent catalog has never been probed/cached | Warning; the raw model passes through unvalidated | `AGENT_CATALOG_UNAVAILABLE` |
| `team.preset` cannot be resolved, so preset role bindings cannot be checked | Warning | `UNRESOLVED_TEAM_PRESET` |
| An explicit model exists, but no agent can be resolved from the workflow, preset, or project default | Warning; runtime defaults apply | `UNRESOLVED_DEFAULT_AGENT` |
| Actor resolves to a remote worker target statically (`targetNodeId` on the actor/loop step or a preset role's `targetNodeId`) | No local agent lookup, catalog validation, or canonicalization; remote agent/model refs pass through opaquely to the worker. Local runtime/session/project default agents are not inherited. | — |

Validation checks every effective per-actor binding (loop container parent step, loop actor, agent step, workflow `roles`, preset role from `team.preset`, and `team` defaults) against persisted agent catalogs — it never spawns an agent — and reports diagnostics at the declaration path (for example `roles.reviewer.model`, `stages[0].steps[1].model`, or `stages[0].steps[1].evaluator.model`).

**Remote-targeted actors:** when an agent step, loop step/actor, or preset role statically targets a remote worker (`targetNodeId` on the actor/loop step, or a preset role's `targetNodeId`), Helix treats its agent connection id, model values, and config options as opaque remote values. Validation and saving skip local `UNKNOWN_AGENT_CONNECTION`/`UNKNOWN_MODEL` checks for that actor, compilation preserves the raw references instead of canonicalizing them locally, and dispatch forwards them to the worker. Remote-targeted actors also **never inherit the local session/project/runtime default agent** (or local agent-connection defaults): if no workflow, preset, run-launch, or team layer names an agent/model, the reference stays unset so the remote worker can resolve its mapped agent/node/worker default.

Remote-ref rules and limitations:

- **Remote agent references must be agent connection IDs on the remote worker.** Friendly connection names resolve locally only; remote-targeted values are forwarded verbatim and the remote worker looks up the agent by ID. Declaring a static `targetNodeId` makes validation/save treat the reference as opaque, but does not translate a friendly name for the remote worker.
- **First-class remote `model` is forwarded under the config-option id `model`.** If the remote agent's model option id differs (for example `devinVersion` or a provider-specific id), declare `configOptions.<remoteOptionId>` instead; a first-class `model` and a lower `configOptions.<id>` may both forward if both are present.
- **Run `workerNodeId` overrides are applied at launch time, not save-time validation.** Validation/save only sees static `targetNodeId` values (actor/loop step and preset role targets). A targetless actor whose workflow role names a remote-only agent must be saved with a static `targetNodeId` (or local-valid agent binding); launching a saved targetless workflow later with a remote `workerNodeId` cannot bypass save-time validation. When an agent step targets a remote worker, or every actor in a loop targets a remote worker, compilation omits the local runtime default agent so the remote worker can resolve its own mapped default. A role shared by both local and remote actors also omits local runtime defaults from its role-level config; local actors still resolve runtime defaults at their own task layer, and remote loop substeps never inherit the local parent task's agent.
- **Loop container targeting:** a non-executing loop container is not a local role consumer. If the container role is inherited from a remote-only evaluator or optimizer while another actor runs locally, the container resolves only its explicit parent-step layer; remote role bindings are resolved per actual actor. When a loop container itself targets a remote worker (`step.targetNodeId`) or all of its actors target remote workers, an explicit container role distinct from the actor roles resolves opaquely like remote actor roles, matching validation even when actors override to local.

Local-targeted actors still resolve agents and validate models against local persisted catalogs exactly as above. A local unknown agent, local unknown model, or local catalog mismatch remains an error.

### Markdown Frontmatter Shorthand (`.md`)

Helix also supports Markdown workflow files under `.helix/workflows/<slug>.md`. Put top-level metadata (`apiVersion`, `id`, `name`, `roles`, `inputs`, `team`, `triggers`) inside YAML frontmatter fenced by `---`, and author stages and steps using `## Stage:` and `## Step:` headings. Step metadata lives in a fenced `yaml` block immediately after the heading (or leading `key: value` lines) and accepts the same agent/model fields as YAML, including loop `evaluator` and `optimizer` blocks:

````markdown
---
apiVersion: helix.workflow/v1
id: review-fix
name: Review-Fix Loop
team:
  defaultAgentConnectionId: agent-default
  defaultModel: claude-sonnet-4-5
roles:
  reviewer:
    agentConnectionId: agent-claude
    model: claude-opus-4-1
  implementer:
    agentConnectionId: agent-gemini
    model: gemini-2.5-pro
---

## Stage: Build

## Step: implement (agent)
```yaml
role: implementer
model: gemini-2.5-flash
useWorktree: true
```

Implement the requested change.

## Step: review_fix (loop)
```yaml
maxIterations: 3
evaluator:
  role: reviewer
  model: claude-opus-4-1
optimizer:
  role: implementer
  model: gemini-2.5-pro
```

Review the diff and address the findings.
````

---

## Stage-DAG Execution & Step Kinds

Stages execute sequentially, while steps inside the same stage execute in parallel (bounded by `team.maxParallelWorkers`) unless constrained by explicit `dependsOn` links. When parallel agent steps use `useWorktree: true`, Helix isolates each worker in its own git worktree and merges completed branches back into the run's integration worktree before downstream verification stages begin.

### 1. Agent Steps (`kind: agent`)

Runs an ACP agent session with role routing, optional linked `$skills`, optional `agentConnectionId` / `model` / `configOptions` overrides (inline or via top-level `roles`; see [Per-Step & Per-Role Agent + Model Selection](#per-step--per-role-agent--model-selection)), and optional [Remote Worker](remote-workers) `targetNodeId` pinning.

- **Conditional Execution (`when`)**: Skip steps cleanly using expressions like `when: "${{ inputs.include_ui == true }}"` or comparisons on upstream outputs (`==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`).
- **Typed Outputs (`outputs`)**: Agents return structured JSON matching your schema; downstream prompts reference them via `${{ steps.<step_id>.outputs.<field> }}`.

### 2. Deterministic Shell Checks (`kind: check`)

Shell checks execute directly in the shell without invoking an LLM, giving your pipeline fast, reproducible verification gates:

| Expectation (`expect`) | Passes When | Common Use Case |
| --- | --- | --- |
| `exit_0` | Command exits with code `0` | Tests, typecheck, lint, production build |
| `exit_nonzero` | Command exits with a non-zero code | Inverted TDD check proving a bug reproduction test fails before coding the fix |
| `output_matches` | Command output matches `pattern` | Verifying specific CLI output, migration status, or version strings |

- **Automatic Failure Routing (`onFail`)**: Route a failing check directly back to an upstream implementation step (`routeTo`, `maxIterations` between `1` and `10`), or set `action` to `fail`, `human_gate`, or `continue`.
- **Built-in Check Outputs**: Downstream steps can read `${{ steps.<id>.outputs.exit_code }}`, `stdout_tail`, `stderr_tail`, `duration_ms`, and `passed`.

### 3. Bounded `Review ⇄ Fix` Loops (`kind: loop`)

A `loop` step pairs an **Evaluator** agent, an **Optimizer** (alias `fixer`) agent, and an optional deterministic **`postFixCheck`** shell command under a strict iteration ceiling:

- **`maxIterations`**: Required integer between `1` and `10` (defaults to `3` in built-in blueprints) so review cycles can never spin indefinitely.
- **Per-Actor Agent + Model**: `evaluator` and `optimizer` each accept `role`, `agentConnectionId`, `model`, and `configOptions`, so (for example) the reviewer can run Claude Opus while the fixer runs Gemini Pro. Substep overrides win over the parent step, workflow `roles`, preset role, run defaults, and `team` defaults.
- **`passWhen`**: Optional guard expression; by default the loop exits cleanly when the evaluator returns `verdict: pass` (or `approve`).
- **`onExhausted`**: Choose `human_gate` (default, escalates to a durable human approval card with full iteration history) or `fail`.
- **Loop Template Context**: Inside loop prompts, reference `${{ loop.iteration }}`, `${{ loop.maxIterations }}`, `${{ loop.lastEvaluatorOutputs.<field> }}`, and `${{ loop.previousCheckStderr }}`.
- **Built-in Loop Outputs**: Downstream steps can inspect `${{ steps.<id>.outputs.verdict }}`, `findings`, `iterationsUsed`, and `history`.

### 4. Durable Human Approval Gates (`kind: human_gate`)

A `human_gate` pauses the workflow run in `awaiting_gate` state and persists full context to SQLite so the pause survives app restarts, closed laptops, and server reboots:

- **Rich Review Context**: Surfaces `previewArtifacts` (Markdown specs, diffs, UI screenshots) alongside upstream shell check badges and loop verdicts in a dedicated **Human Approval Gate** card.
- **Custom Actions**: Configure `actions.approve` (`next: continue`), `actions.rework` (`routeTo: <step_id>` to send feedback back to an earlier step), and `actions.reject` (`next: cancel` or `fail`), plus an optional `timeoutHours` limit.
- **Multi-Surface Resolution**: Resolve gates from the Helix Desktop UI, Unified Inbox, Mobile PWA, Telegram notifications, or programmatically via `POST /api/rpc/resolve_workflow_gate` after receiving a `workflow.gate.awaiting` outbound webhook.
- **Built-in Gate Outputs**: Downstream steps can reference `${{ steps.<id>.outputs.decision }}` and `${{ steps.<id>.outputs.note }}`.

---

## Expressions & Run Context Variables

Use `${{ ... }}` interpolation inside prompts, shell check `command` / `pattern` fields, `previewArtifacts`, `when` guards, and `passWhen` conditions:

| Namespace | Available Expressions |
| --- | --- |
| `inputs.*` | Any declared input value (for example, `${{ inputs.issue }}`, `${{ inputs.target_branch }}`) |
| `steps.<id>.outputs.*` | Declared typed outputs plus built-in outputs from upstream `check`, `loop`, and `human_gate` steps |
| `run.*` | `run.id`, `run.integrationBranch`, `run.artifactsDir`, `run.workingDir`, `run.workflowId`, `run.workflowSlug` |
| `loop.*` | `loop.iteration`, `loop.maxIterations`, `loop.lastEvaluatorOutputs.*`, `loop.lastPostFixCheck.*`, `loop.previousFindings`, `loop.previousCheckStderr` |

---

## Authoring, Workflow Library & Save as Workflow

### Launching from the Composer (`/wf`)

Click the **Orchestration / Workflows** picker in the chat composer or type `/wf` to search across Repo Workflows, Workspace Workflows, and Built-in Blueprints. Selecting a workflow opens the **Launch Bar** above the composer for any required inputs and an optional **Team Preset** override.

### Workflow Library

Open the **Workflow Library** to browse, filter, and manage all discovered workflows:

- Filter by source (**All Workflows**, **Repo Workflows**, **Workspace**, **Blueprints**) or by category (**Shipping**, **PR & Review**, **Debugging**, **QA**, **Release**, **Ops**, **General**).
- Inspect mini Stage-DAG strips, run telemetry (pass rate, average duration, run count), and Git modification badges (`Modified` when a `.helix/workflows/` file has uncommitted changes).
- **Fork to Repo / Workspace** or **Promote to Repo** in one click to customize any Built-in Blueprint (`feature-ship`, `pr-review-fix`, `bug-repro-fix`) or copy a personal workflow into `.helix/workflows/`.
- **Edit from anywhere on a card**: Each workflow card renders its visible content inside a non-interactive `<article>` and layers a dedicated, focusable **Edit workflow** / **Open in editor** opener `<button>` behind the content (sibling to the inner controls, never their ancestor). Click any non-control area of the card, or focus the opener button with `Tab` and press `Enter`/`Space`, to open the **Workflow Editor** with a visible focus ring and hover cue. Inner controls — Edit, Copy YAML, Fork, Duplicate, Delete, Run, confirmation buttons, and overflow menus — stop event propagation so activating them never triggers the card opener. The card does not put a widget role or `aria-label` on the article container, so the visible title, description, badges, and pipeline strip remain exposed to assistive technology.
- **Import YAML**: Paste a `helix.workflow/v1` definition or load a `.yaml`, `.yml`, or `.md` file straight into the editor.

### Visual / YAML / Split Editor

Click **New Workflow**, the **Edit workflow** button, or any non-control area of a workflow card (or focus the card's **Edit workflow** / **Open in editor** opener button with `Tab` and press `Enter`/`Space`) to open the **Workflow Editor**:

- Switch seamlessly between **Visual** (auto-laid-out Stage-DAG canvas + **Step Inspector**), **YAML**, and **Split** side-by-side modes with lossless YAML synchronization.
- Live debounced validation (`validate_workflow`) highlights schema errors and warnings with exact line numbers before saving.
- Per-step/per-role agent and model selectors, a workflow **Role Bindings** panel, a **Loop Step Binding** panel (shared evaluator/optimizer defaults), and a **Workflow Defaults** bar show the effective agent/model and its source (Step, Role, Preset, Workflow default, or Default) in the Step Inspector and DAG preview.
- Format YAML with one click and save directly to **Repo (`.helix/workflows/`)** or **Workspace**. The visual editor preserves loop parent `role`, `agentConnectionId`, `model`, `targetNodeId`, `skills`, `useWorktree`, and `configOptions` fields through formatting and visual edits.

### Save as Workflow (1-Click Run Extraction)

After any successful [Agent Teamwork](agent-teamwork) or Auto Team run completes, click **Save as Workflow** in the Execution Graph or Teamwork Drawer. Helix extracts the run's stages, parallel worktree lanes, shell verification steps, and reworked tasks (automatically converting reworked steps into bounded `Review ⇄ Fix` loops) into an editable `helix.workflow/v1` template ready to commit to `.helix/workflows/`.

---

## Triggering Workflows via Webhooks & API

Every declarative workflow can also be triggered over HTTPS from GitHub Webhooks, GitHub Actions, Linear, Sentry, n8n, Zapier, or custom internal services, and can emit signed outbound lifecycle events (`workflow.run.started`, `workflow.gate.awaiting`, `workflow.gate.resolved`, `workflow.run.completed`, `workflow.run.failed`):

- Read the [Workflow Webhooks & OpenAPI 3.1 API Guide](webhooks-and-api) for HMAC-SHA256 setup, JSONPath input mapping, replay protection, and integration recipes.
- Explore every endpoint and payload schema interactively in the [Helix OpenAPI 3.1 API Reference](api/).
