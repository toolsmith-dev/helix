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
| `bindingPolicy` | `strict` (default) or `fallback`. Controls unresolved explicit agent/model bindings: `strict` fails fast; `fallback` skips unresolved layers and walks lower layers, recording every skip. See [Binding Policy: strict vs fallback](#binding-policy-strict-vs-fallback). |
| `team` | Defaults for `preset`, `maxParallelWorkers` (`1` to `8`), `autoMergeWorktrees`, `autoApproveWorkers`, `maxRetries`, and workflow-wide logical/local agent + model fallbacks (`defaultAgentKind`, `defaultAgentName`, `defaultAgentConnectionId`, `defaultModel`). |
| `roles` | Optional map of role-level default agent + model bindings (`agentKind`, `agentName`, `agentConnectionId`, `model`, `configOptions`) applied to every agent step or loop evaluator/optimizer running that role. |
| `inputs` | Map of launch parameters (`string`, `text`, `boolean`, `number`, `enum`). At most one input can set `primary: true` so composer prompt text maps directly into it. |
| `triggers` | Optional trigger metadata, including declarative `triggers.webhook` settings (see [Workflow Webhooks & OpenAPI 3.1 API](webhooks-and-api)). |
| `stages` | Ordered list of stages (`id`, `name`, optional `description`, and `steps`). |

### Portable Agent & Model Bindings

Workflows should declare **which agent product and model** they need, not which local connection UUIDs happen to exist on the authoring machine. Helix resolves every agent-involving actor (agent step, loop evaluator, loop optimizer) per field — agent independently from model — against the executing host's connections and persisted model catalogs. Declared identity in YAML is logical; resolved identity (concrete connection id + canonical model value) is local and ephemeral and is never written back to the workflow file.

```yaml
apiVersion: helix.workflow/v1
id: feature-ship
bindingPolicy: strict          # strict (default) or fallback

team:
  defaultAgentKind: omp        # workflow-wide logical fallback
  defaultAgentName: Oh My Pi   # optional disambiguator
  defaultModel: homelab/auto

roles:
  reviewer:
    agentKind: claude-code     # canonical agent kind (discovery preset id)
    agentName: Claude Code     # optional; disambiguates same-kind connections
    model: claude-opus-4-1     # canonical value, display name, or unique prefix
  implementer:
    agentKind: omp
    model: homelab/auto

stages:
  - id: build
    name: Build & Review
    steps:
      - id: implement
        kind: agent
        role: implementer
        targetNodeName: Linux  # name-based node ref (portable alias for targetNodeId)
        # agentConnectionId: <uuid-or-name>   # optional explicit local pin
        prompt: Implement the feature.
      - id: review_fix
        kind: loop
        maxIterations: 3
        evaluator:
          role: reviewer
          model: claude-opus-4-1
          prompt: Review the change.
        optimizer:
          role: implementer
          agentKind: omp       # overrides the implementer role for this actor only
          model: homelab/auto
          prompt: Address the review findings.
```

In the loop above, `optimizer` declares only `agentKind` and `model`; its `agentName`/`agentConnectionId` are still inherited from `roles.implementer` (or another lower layer), because precedence is resolved per field rather than all-or-nothing per actor. A loop step's own binding fields are inherited by both `evaluator` and `optimizer` and are preserved when workflow YAML is serialized or extracted.

#### Binding Fields

| Where | Accepted fields | Scope |
| --- | --- | --- |
| `roles.<role>` | `agentKind`, `agentName`, `agentConnectionId`, `model`, `configOptions` | Shared binding for every agent step or loop actor whose `role` resolves to `<role>`. |
| Agent step (`steps[].kind: agent`) | `agentKind`, `agentName`, `agentConnectionId`, `model`, `configOptions`, `targetNodeName` | That step only. |
| Loop step (`steps[].kind: loop`) | `agentKind`, `agentName`, `agentConnectionId`, `model`, `configOptions`, `targetNodeName` | Parent loop binding inherited by both `evaluator` and `optimizer`. |
| Loop actor (`evaluator`, `optimizer` / `fixer`) | `role`, `agentKind`, `agentName`, `agentConnectionId`, `model`, `configOptions`, `targetNodeName` | That actor only; takes precedence over the parent step and role bindings. |
| `team` | `defaultAgentKind`, `defaultAgentName`, `defaultAgentConnectionId`, `defaultModel` | Workflow-wide fallback applied when no higher layer binds an agent or model. |
| Team preset role (`TeamRoleConfig`) | `agentKind`, `agentName` (plus existing `agentConnectionId`, `configOptions`; preset models use `configOptions.model`) | Preset role binding; presets can store logical refs that resolve on the executing host (or remote worker). |

- `agentConnectionId` — explicit local pin: exact connection id, then a normalized (trim + case-insensitive) unique connection name. A UUID pin is machine-local and non-portable.
- `agentKind` — canonical agent product kind matching the persisted `agent_connections.agent_kind` column. Canonical kinds are the ACP discovery preset ids (for example `antigravity`, `omp`, `claude-code`, `codex`, `gemini-cli`, `opencode`, `hermes`, `devin-cli`, `jcode`, `deepseek-harness`), matched after trim + lowercase.
- `agentName` — optional normalized (trim + case-insensitive) connection name used to disambiguate multiple connections of the same kind, or as a standalone name reference when no kind/id is declared.
- `model` — single model string resolved against the winning agent's catalog (see [Model Matching & Catalogs](#model-matching--catalogs)).
- `targetNodeName` — name-based worker-node reference; portable alias for `targetNodeId`, accepted anywhere `targetNodeId` is accepted (including loop actors and `postFixCheck`).
- `configOptions` maps session config option ids to values. Options merge from lower to higher precedence layers; within one layer, first-class `model` wins over `configOptions.model`. With no explicit model at any layer, no model key is emitted and the session, project, and agent connection defaults apply unchanged.
- Role keys are normalized (`trim`, lowercase, `-` -> `_`), so `code-reviewer` and `code_reviewer` refer to the same role; colliding normalized keys are rejected.

#### Agent Kinds, Pins & Name Matching

- `agent_connections.agent_kind` is persisted on every agent connection. The migration adds the column and backfills existing rows at database initialization using the ACP discovery preset matcher on each connection's transport command/args; newly created and bulk-created connections store the detected preset id. It is exposed as `AgentConnection.agentKind` and editable in **Settings → Agents** and via `create_agent_connection` / `update_agent_connection` (`agentKind`).
- Logical references (`agentKind` + optional `agentName`) keep working when a connection is renamed or recreated with a new UUID on another machine, provided that machine has a connection of the same kind (and normalized name when given).
- A UUID-shaped `agentConnectionId` is interpreted **only** as an exact local connection id. If no connection has that id, it is a pin mismatch — never reinterpreted as a name or kind. Under `strict` this is `UNKNOWN_AGENT_CONNECTION` with a portable-fix hint; under `fallback` the layer is skipped and recorded as `PINNED_AGENT_ID_NOT_FOUND`.
- A non-UUID `agentConnectionId` falls back to normalized exact-name matching: 0 matches -> not found, 1 -> resolved, more than 1 -> ambiguous.

**Per-layer agent resolution order**:

1. **`agentConnectionId` is set** -> exact id match -> (non-UUID only) normalized unique name match -> otherwise pin mismatch, not found, or ambiguous (rules above).
2. **Else `agentKind` is set** -> candidates are all local connections whose normalized stored `agent_kind` equals the normalized `agentKind`.
   - With `agentName`: filter candidates by normalized name. 0 -> `AGENT_KIND_NAME_MISMATCH` (lists same-kind connections); 1 -> resolved; more than 1 -> only the local override map can break the tie, otherwise `AMBIGUOUS_AGENT_KIND`.
   - Without `agentName` and more than one candidate, disambiguate deterministically — never "first row": (1) a matching entry in the optional local override map; (2) the project default agent connection if its kind matches; (3) the launch/session-selected agent connection (interactive launch only) if its kind matches; (4) the connection of that kind flagged `is_default`, if exactly one exists; (5) a single remaining candidate; (6) otherwise `AMBIGUOUS_AGENT_KIND` listing candidates. Under `fallback`, ambiguity is skipped and recorded, never auto-picked.
   - 0 candidates -> `UNKNOWN_AGENT_KIND`, listing locally available kinds.
3. **Else `agentName` is set** -> normalized exact-name match across all connections: 1 -> resolved; 0 -> not found; more than 1 -> `AMBIGUOUS_AGENT_CONNECTION_NAME` listing ids.
4. **Layer declares none** -> it contributes nothing; resolution continues to the next lower layer for that field.

If no explicit layer resolves an agent, the runtime chain applies: session agent -> project default agent -> global default agent. If the machine has no agent connection at all, launch/compile fails with `NO_LOCAL_AGENT` (validation emits a warning so the workflow can still be saved/shared on an agent-less machine). Under `fallback`, the first lower layer that resolves wins and every skipped layer is recorded in the binding report and run notes — Helix never jumps straight to a user/runtime default while a declared lower layer remains to be tried.

**Optional local override map**: ambiguous same-kind setups can be disambiguated locally without editing shared YAML via the `workflow_agent_binding_overrides` app setting — a JSON object mapping a normalized `kind` or `kind/name` key to a local connection id (for example `{"claude-code": "<local-connection-id>"}`). It is per-user local state, never part of a workflow file, and never follows the workflow to another host.

#### Model Matching & Catalogs

Model strings resolve only against the **winning agent's** persisted catalog; Helix never searches other agents' catalogs and v1 has no cross-agent alias table. If fallback changes the winning agent, the model is re-resolved against that new agent's catalog. The model config option id comes from the catalog (category/name "Model"; usually `model`, or an agent-specific id such as `devinVersion`), defaulting to `model` when no catalog is available. Matching order — first hit wins and every ambiguous step is an error:

1. **Exact value** (case-sensitive) -> canonical catalog value.
2. **Case-insensitive value** -> canonical catalog value.
3. **Case-insensitive display name** -> must match exactly one choice; more than one -> `AMBIGUOUS_MODEL` (lists matching values; never first-match).
4. **Unique prefix** across values or display names (case-insensitive) -> must match exactly one choice; more than one -> `AMBIGUOUS_MODEL`; none -> `UNKNOWN_MODEL` (lists valid values).

The resolved **canonical catalog value** is emitted under the winning agent's model option id. Editors' model pickers save the canonical value; display names and unique prefixes remain accepted at resolve time.

| Catalog situation | `strict` | `fallback` |
| --- | --- | --- |
| Catalog not yet probed/persisted (no catalog row) | Error `AGENT_CATALOG_UNAVAILABLE` — open/probe the agent once before launching | Raw model string passed through under the model option id; warning `MODEL_UNVERIFIED` in the binding report and run notes |
| Catalog known; model unknown, ambiguous, or no model option | Error `UNKNOWN_MODEL`, `AMBIGUOUS_MODEL`, or `MODEL_OPTION_UNAVAILABLE` at the declaration path | Drop the model from that layer and try the next lower model layer; if none exists, omit the model so session/agent defaults apply; record `MODEL_FALLBACK` |
| Agent rejects the model when applied (`set_session_config_option` error at runtime) | Task fails with `MODEL_APPLY_FAILED` | Warning + run note `MODEL_APPLY_FAILED`; task continues with the agent's default model |

Executors no longer swallow `set_session_config_option` errors — apply failures are recorded as `MODEL_APPLY_FAILED` in both local and remote-worker runs.

#### Precedence & Layered Fallback

**Precedence** (highest to lowest, resolved per field so an upper layer's model never discards a lower layer's agent):

| Priority | Layer | Where | Report source label |
| --- | --- | --- | --- |
| 1 | Loop substep override | `evaluator.*` / `optimizer.*` (`agentConnectionId`, `agentKind`, `agentName`, `model`, `configOptions`) | `loopSpec` |
| 2 | Step override | `step.*` (also inherited by loop substeps) | `step` |
| 3 | Workflow role binding | top-level `roles.<role>` | `workflowRole:<role>` |
| 4 | Selected team preset role | `team.preset` role entry (or explicit launch `preset_id` override) | `presetRole:<role>` |
| 5 | Run-launch defaults | only explicit launch-bar / `start_workflow_run` selections (`agentConnectionId`, `configOptions`) — never ambient session state | `runDefaults` |
| 6 | Workflow team defaults | `team.defaultAgentKind`, `team.defaultAgentName`, `team.defaultAgentConnectionId`, `team.defaultModel` | `teamDefaults` |
| 7 | Runtime defaults | session agent -> project default agent (+ project default config options) | `runtimeDefaults` / `projectDefaults` |
| 8 | Agent connection defaults | `agent_connections.default_config_options`, applied when the session connects | `agentDefaults` |
| 9 | Global default agent | default agent (`fetch_default_agent_id`), else first local connection | `globalDefault` |

- **Ambient vs explicit launch state**: the launching session's current agent, model, and whole `configOptions` are **not** copied into `StartWorkflowRunInput` (RunDefaults). Ambient session/project state resolves only at the runtime layer (priority 7), below workflow role, preset, and team defaults. Only an explicit launch-bar / pick selection becomes RunDefaults, so a workflow's `team.defaultModel` is not silently overridden by whichever session clicks Launch.
- **`StartWorkflowRunInput.bindingPolicyOverride`** (`"strict"` or `"fallback"`) overrides the workflow's `bindingPolicy` for that launch; the effective policy is `bindingPolicyOverride` if present, else the workflow's `bindingPolicy`, else `strict`. Headless triggers never set it.
- Under `fallback`, an unresolved layer is skipped and resolution continues through the remaining lower layers in this exact order; each skip is recorded as `{layer, code, reference, reason}` in the actor's `warnings` and as a run note. Under `strict`, the first declaring layer that fails is a hard error at its declaration path.

#### Binding Policy: strict vs fallback

`bindingPolicy: strict` or `fallback` (top-level; default `strict`, omitted from serialized YAML when strict). Policy is shown as a badge in the editor and library.

- **`strict`** — deterministic fail-fast. The first declared agent or model layer that cannot be resolved is a validation error, compile/launch error, and blocks `save_workflow`. Headless runs never silently substitute a different agent or model.
- **`fallback`** — explicit author opt-in. Unresolved/ambiguous layers are skipped and lower layers are tried; every skipped layer is reported in `bindingReport` / `bindingWarnings` and run notes. If nothing explicit resolves, runtime (session -> project) and global defaults apply; a machine with no agent at all still fails with `NO_LOCAL_AGENT`.

| Trigger | Preflight | Default policy | Fallback allowed | Warnings / errors surface |
| --- | --- | --- | --- | --- |
| Interactive UI launch | `preview_workflow_run` summary per actor (kind/name/model, source layer, skipped layers, warnings/errors) | Strict unless the workflow opts in | Yes — explicit confirmation checkbox (`Use my defaults for missing bindings`), which sends `bindingPolicyOverride: "fallback"` | Preflight dialog; run notes; binding report; `workflow.run.started` |
| `app_start_workflow` (Captain/agent tool) | Tool validation/compile | Strict unless the workflow opts in | Only workflow opt-in | Tool result `bindingReport` + `bindingWarnings`; run notes |
| Inbound webhook / replay / automation | No human present | Strict (per-workflow `fallback` opt-in only) | Workflow opt-in only | Strict failure: HTTP **422** `{code:"BINDING_UNRESOLVED", error, details}`, delivery status `rejected_bindings`, no run row. Fallback run starts normally with warnings in run notes + `workflow.run.started` |

`preview_workflow_run` (RPC) takes the same `{input: StartWorkflowRunInput}` request body as `start_workflow_run` and returns `{policy, bindingReport, bindingWarnings, errors, requiresFallbackConfirmation}`. For a strict workflow where strict fails but fallback resolves, it returns `policy: "strict"`, `requiresFallbackConfirmation: true`, the strict failure details in `errors`, and the fallback plan in `bindingReport`/`bindingWarnings`; the UI shows the plan and only after the user confirms sends `bindingPolicyOverride: "fallback"`. Hard failures (fallback cannot resolve) set `requiresFallbackConfirmation: false` and block launch with per-actor `errors`.

Security: silent substitution of a different agent or product can change permissions, cost, and data egress (for example a cloud gateway vs local OMP). Headless runs therefore default to `strict`, fallback requires an explicit workflow flag or interactive confirmation, and the resolved agent/model plus every skipped layer is always recorded and emitted.

#### Failure & Fallback Matrix

| Situation | `strict` (default) | `fallback` (opt-in) | Recorded / reported |
| --- | --- | --- | --- |
| `agentConnectionId` UUID not on this machine | Error `UNKNOWN_AGENT_CONNECTION` with portable-ref hint | Skip layer, continue lower layers | `PINNED_AGENT_ID_NOT_FOUND` |
| `agentConnectionId` / `agentName` name not found | Error `UNKNOWN_AGENT_CONNECTION` | Skip layer, continue | `AGENT_NOT_FOUND` |
| Connection name matches multiple | Error `AMBIGUOUS_AGENT_CONNECTION_NAME` (lists ids) | Skip + record | `AGENT_AMBIGUOUS` |
| `agentKind` has no local connection | Error `UNKNOWN_AGENT_KIND` (lists available kinds) | Skip layer, continue lower layers/defaults | `UNKNOWN_AGENT_KIND` |
| `agentKind` + `agentName` do not match | Error `AGENT_KIND_NAME_MISMATCH` | Skip + record | `AGENT_KIND_NAME_MISMATCH` |
| Multiple same-kind connections, no deterministic disambiguation | Error `AMBIGUOUS_AGENT_KIND` (candidate list) | Skip + record (never auto-pick) | `AMBIGUOUS_AGENT_KIND` |
| Agent resolves; model unknown / ambiguous / option unavailable | Error `UNKNOWN_MODEL` / `AMBIGUOUS_MODEL` / `MODEL_OPTION_UNAVAILABLE` | Drop model layer, try next lower model layer or agent/session default | `MODEL_FALLBACK` |
| Agent resolves; catalog unavailable | Error `AGENT_CATALOG_UNAVAILABLE` (probe/open the agent once) | Raw model passed through unverified | `MODEL_UNVERIFIED` |
| No explicit agent anywhere | Runtime chain (session -> project -> global default); none -> `NO_LOCAL_AGENT` error (validation warns so the workflow stays savable) | Same | Report source `runtimeDefaults` / `projectDefaults` / `globalDefault` |
| `targetNodeId` / `targetNodeName` unresolved | Error `TARGET_NODE_NOT_FOUND` (validation/compile) | Runs locally with warning + note | `TARGET_NODE_FALLBACK_LOCAL` |
| Launch-level `workerNodeId` unresolved | Launch error (never silently forced to a raw node id) | Same | Error |
| Model rejected at runtime (`set_session_config_option` error) | Task fails with `MODEL_APPLY_FAILED` | Warning + run note; continues with agent default | `MODEL_APPLY_FAILED` |

#### Validation Diagnostics

`validate_workflow` accepts an optional `projectId` and `targetScope` (`repo` or `workspace`); `save_workflow` passes the save scope. Validation is DB-aware, checks every effective per-actor binding (loop actor, step, workflow `roles`, preset role from `team.preset` or launch override, and `team` defaults) against local connections and persisted catalogs, never spawns an agent, and reports diagnostics at the declaration path (for example `roles.reviewer.model`, `stages[0].steps[1].agentKind`, or `stages[0].steps[1].evaluator.model`). `save_workflow` rejects definitions with errors and saves definitions that only have warnings.

| Code | Severity | Meaning |
| --- | --- | --- |
| `UNKNOWN_AGENT_CONNECTION` | Error (strict) | Pinned id or name not found; message includes the portable fix. |
| `AMBIGUOUS_AGENT_CONNECTION_NAME` | Error | Normalized name matches multiple connections; lists ids. |
| `UNKNOWN_AGENT_KIND` | Error | No local connection carries that `agent_kind`; lists available kinds. |
| `AGENT_KIND_NAME_MISMATCH` | Error | Kind exists locally, but no connection of that kind matches `agentName`. |
| `AMBIGUOUS_AGENT_KIND` | Error | Multiple same-kind connections remain after deterministic disambiguation. |
| `UNKNOWN_MODEL` | Error | Model not in the resolved agent's catalog; lists valid values. |
| `AMBIGUOUS_MODEL` | Error | Display name or prefix matches multiple catalog choices; lists matching values. |
| `MODEL_OPTION_UNAVAILABLE` | Error | Resolved agent's catalog exposes no model option. |
| `AGENT_CATALOG_UNAVAILABLE` | Error (strict) | Catalog not persisted yet; probe/open the agent once. Under fallback this becomes warning `MODEL_UNVERIFIED` with raw pass-through. |
| `MODEL_FALLBACK` | Warning (fallback) | Model layer skipped; a lower model layer or agent/session default applies. |
| `MODEL_APPLY_FAILED` | Runtime error (strict) / warning (fallback) | Agent rejected `set_session_config_option`; strict fails the task, fallback notes it and continues. |
| `BINDING_WOULD_FALLBACK` | Warning | An explicit layer cannot resolve and would be skipped under `bindingPolicy: fallback` (message includes the skip code and reason). |
| `UNRESOLVED_TEAM_PRESET` | Warning | YAML `team.preset` is not available on this machine; preset role bindings are ignored and lower layers apply. |
| `NON_PORTABLE_AGENT_ID` | Warning (repo scope) | UUID-shaped `agentConnectionId` pin; replace with `agentKind`/`agentName`. |
| `NON_PORTABLE_TARGET_NODE` | Warning (repo scope) | UUID-shaped `targetNodeId`; use `targetNodeName`. |
| `NON_PORTABLE_TEAM_PRESET` | Warning (repo scope) | `team.preset` is local-only; inline `roles:` instead. |
| `TARGET_NODE_NOT_FOUND` | Error (strict) | `targetNodeId`/`targetNodeName` does not resolve to an enabled worker node. |
| `TARGET_NODE_FALLBACK_LOCAL` | Warning (fallback) | Unknown target node; the step will run locally. |
| `UNRESOLVED_DEFAULT_AGENT` | Warning | An explicit model exists, but validation could not resolve an agent from the workflow, preset, or project default (runtime defaults apply). |
| `NO_LOCAL_AGENT` | Warning (validation) / error (launch and compile) | No local agent connections exist on this machine. |

Structured launch/compile failures carry `WorkflowLaunchError { code, message, details: [{code, path?, actor?, message, details?}] }`. Binding failures use top-level code `BINDING_UNRESOLVED`; only that code maps to HTTP 422 for webhooks. Unknown target nodes or an unresolved launch-level `workerNodeId` fail with `TARGET_NODE_NOT_FOUND` (non-binding), and a missing explicit launch preset override fails with `PRESET_NOT_FOUND`.

#### Audit Surfaces & Run Notes

Every run records the resolved bindings and every skipped layer:

- **`teamwork_runs.config_json`** persists `bindingReport` (per actor) and `bindingWarnings` (top-level warnings such as unresolved preset, local-fallback target, or repo-scope portability warnings). Local task rows snapshot the concrete resolved agent id and canonical `config_options`; remote tasks keep logical refs plus the worker's reported resolution snapshot.
- **`bindingReport` entry shape** (model `status` values: `default`, `canonical`, `unverified`, `unknown`, `ambiguous`, `optionUnavailable`; agent `status`: `resolved`, `remote`, `unresolved`):

```json
{
  "actor": "stages[0].steps[0] (role: implementer)",
  "role": "implementer",
  "agent": {
    "refKind": "kind",
    "ref": "omp",
    "resolvedId": "<local connection uuid>",
    "resolvedName": "Oh My Pi (OMP)",
    "resolvedKind": "omp",
    "source": "workflowRole:implementer",
    "pinned": false,
    "status": "resolved"
  },
  "model": {
    "ref": "homelab/auto",
    "resolvedValue": "homelab/auto",
    "displayName": "Auto (Homelab)",
    "source": "workflowRole:implementer",
    "status": "canonical"
  },
  "warnings": [
    {
      "code": "AGENT_KIND_NAME_MISMATCH",
      "layer": "presetRole:reviewer",
      "reference": "claude-code/claude-code",
      "reason": "..."
    }
  ]
}
```

- **Run notes**: compile/persist adds one binding summary note plus one `status` note per skipped layer or warning, visible in the Teamwork Drawer and run snapshot.
- **Outbound `workflow.run.started` event**: its `data` payload includes `bindingReport` and `bindingWarnings`.
- **`app_start_workflow` result**: returns `bindingReport` and `bindingWarnings` alongside the run id.
- **Webhook strict failure**: HTTP **422** with body `{code:"BINDING_UNRESOLVED", error, details}` and delivery status `rejected_bindings` (error text stored; no run row). Non-binding failures remain ordinary failures. **Replay** re-resolves bindings on the current host using the same rules.
- **`preview_workflow_run` RPC**: returns the dry-run `policy`, `bindingReport`, `bindingWarnings`, `errors`, and `requiresFallbackConfirmation` without persisting a run.

#### Team Presets (Local-Only v1)

Team presets are local conveniences stored in the local database; they are not portable artifacts in v1.

- In repo scope, any `team.preset` emits `NON_PORTABLE_TEAM_PRESET`; shared repo workflows should inline `roles:` instead.
- An unresolved YAML `team.preset` (preset not present on this machine) is a **soft** `UNRESOLVED_TEAM_PRESET` warning plus a run note — never a hard error. Preset role bindings are skipped and lower layers/runtime defaults apply.
- Only an **explicit launch override** `preset_id` that does not exist is an error (`PRESET_NOT_FOUND`). The launch bar forwards a preset override only when the user explicitly chooses one; the workflow's own `team.preset` is never sent as an override.
- Preset roles (`TeamRoleConfig`) support logical `agentKind` / `agentName` in addition to `agentConnectionId` and `configOptions` (preset models use `configOptions.model`), so presets created from portable bindings resolve on other machines and remote workers.

#### Target Nodes

- `targetNodeName` is a name-based node reference and portable alias for `targetNodeId`; both names and ids are resolved against enabled worker nodes. Use `targetNodeName` in shared repo workflows.
- Unknown/disabled target nodes under `strict` are validation/compile errors (`TARGET_NODE_NOT_FOUND`). Under `bindingPolicy: fallback`, unknown target nodes emit `TARGET_NODE_FALLBACK_LOCAL` and the step runs locally with a run note.
- An unresolved launch-level `workerNodeId` is always a launch error — Helix no longer silently forces a raw node id.
- Repo workflows with UUID-shaped `targetNodeId` values emit `NON_PORTABLE_TARGET_NODE`; convert them to node names.

#### Repo vs Workspace Portability

Repo workflows (`.helix/workflows/`) are Git-tracked and shared; workspace workflows are local-only.

- **Repo scope writes portable refs by default**: choosing a connection in the editor writes `agentKind` + `agentName` (from the connection's persisted kind and name), not its UUID; the model picker writes the canonical catalog value. Pinning `agentConnectionId` is an explicit **Pin to this machine** toggle. Prefer inline `roles:` over `team.preset` and `targetNodeName` over UUID `targetNodeId`.
- **Workspace scope** is local-only and may keep local UUID pins (`agentConnectionId`); the same logical resolution still works.
- **Portability warnings** (repo scope only; emitted by validation/save and surfaced in the editor and library): `NON_PORTABLE_AGENT_ID` for UUID-shaped `agentConnectionId` (including `team.defaultAgentConnectionId`, role/step/loop fields), `NON_PORTABLE_TARGET_NODE` for UUID-shaped `targetNodeId`, and `NON_PORTABLE_TEAM_PRESET` for any `team.preset`. Warnings do not block saving, but the Workflow Library validates repo entries DB-aware and shows policy and needs-review diagnostics instead of a misleading "valid" status for non-portable workflows.
- **Make portable** is an explicit editor action that converts resolvable UUID agent pins to `agentKind` + `agentName` and UUID target-node pins to `targetNodeName`; unresolvable pins stay untouched and keep their diagnostic. Workflow YAML is **never** silently rewritten on load or save — conversion is always an explicit user action.
- **Save as Workflow** (`extractWorkflowFromRun`) emits portable refs where possible: `agentKind`/`agentName` from resolved connections whose kind is known, `targetNodeName` instead of node UUIDs, and canonical model values; team role bindings from the run's `config_json.roles` (including `agentConnectionId`-only pins) are emitted under inline `roles:` and resolved the same way (with role `configOptions.model` lifted to `model`); if a connection's kind is unknown it keeps the pin and adds a non-portable note, and the extracted workflow id is marked as a template.
- **Backwards compatibility**: existing `agentConnectionId` semantics are unchanged (exact id, then normalized unique name). Existing UUID-bearing workspace workflows keep working. A UUID-bearing repo workflow opened on another machine fails under `strict` with `UNKNOWN_AGENT_CONNECTION` and a portable-fix hint; adding `bindingPolicy: fallback` skips the pin with `PINNED_AGENT_ID_NOT_FOUND` + run note, or use **Make portable**.
- **Override map**: see [Optional local override map](#agent-kinds-pins--name-matching) for local ambiguity resolution without changing shared YAML.

#### Remote Worker Resolution

Resolution authority for tasks targeting a remote worker is the **worker**, not the coordinator.

- **Remote-target bindings stay opaque on the coordinator**: validator/compiler do not resolve a remote-target step's agent/model against coordinator-local connections or catalogs (and do not pre-canonicalize its model).
- **`RemoteTaskSpec` logical fields**: a remote task carries `agentKind`, `agentName`, `model`, `bindingPolicy`, and non-model `configOptions`; `agentConnectionId` is included **only** when explicitly worker-pinned (explicit workflow/role pin or node mapping/worker default selected by the coordinator). The coordinator never writes its own runtime/session/project default agent id into a remote task.
- **Worker-side resolution**: the worker resolves agent and model against its own `agent_connections.agent_kind`, persisted catalogs, node mapping (`project_node_mappings.remote_agent_connection_id`), worker node default, worker project default, and global default using the same algorithm and policy. A strict failure is a structured task failure (`BINDING_UNRESOLVED: ...`), not an opaque DB error; fallback records warnings and continues. Applying `set_session_config_option` failures are recorded as `MODEL_APPLY_FAILED` (strict task failure; fallback warning + run note).
- **`worker:binding_resolved` event**: emitted by the worker with `{agent:{id,name,kind,isDefault,source}, model:{value,displayName,status,source}, warnings:[...]}`; the coordinator records it into the task's binding snapshot and adds run note(s) per warning.
- **Editor remote agent picker**: the coordinator fetches the worker's connection list via the peer RPC `list_agent_connections` (exposed as `list_worker_agent_connections(nodeId)` returning `{id,name,kind,isDefault}`), lists worker agents, writes logical `agentKind`/`agentName` by default (explicit worker pin optional), and probes catalogs with the **worker's** agent id (`probe_worker_agent_config_options(nodeId, workerAgentId)`), never a coordinator-local id.
- **Remote-native team runs** pass logical refs (`agentKind`/`agentName`/`model`) to workers; the existing local-id -> remote-default mapping applies only to explicit local pins.

### Markdown Frontmatter Shorthand (`.md`)

Helix also supports Markdown workflow files under `.helix/workflows/<slug>.md`. Put top-level metadata (`apiVersion`, `id`, `name`, `bindingPolicy`, `roles`, `inputs`, `team`, `triggers`) inside YAML frontmatter fenced by `---`, and author stages and steps using `## Stage:` and `## Step:` headings. Step metadata lives in a fenced `yaml` block immediately after the heading (or leading `key: value` lines) and accepts the same agent/model fields as YAML, including loop `evaluator` and `optimizer` blocks:

````markdown
---
apiVersion: helix.workflow/v1
id: review-fix
name: Review-Fix Loop
team:
  defaultAgentKind: gemini-cli
  defaultModel: gemini-2.5-pro
roles:
  reviewer:
    agentKind: claude-code
    agentName: Claude Code
    model: claude-opus-4-1
  implementer:
    agentKind: gemini-cli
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

Runs an ACP agent session with role routing, optional linked `$skills`, optional portable agent/model bindings (`agentKind`, `agentName`, `agentConnectionId` local pin, `model`, `configOptions`; inline or via top-level `roles`; see [Portable Agent & Model Bindings](#portable-agent--model-bindings)), and optional [Remote Worker](remote-workers) target nodes (`targetNodeName` / `targetNodeId`) whose bindings are resolved worker-side.

- **Conditional Execution (`when`)**: Skip steps cleanly using expressions like `when: "${{ inputs.include_ui == true }}"` or comparisons on upstream outputs (`==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`).
- **Typed Outputs (`outputs`)**: Agents return structured JSON matching your schema; downstream prompts reference them via `${{ steps.<step_id>.outputs.<field> }}`.

### 2. Deterministic Shell Checks (`kind: check`)

Shell checks execute directly in the shell without invoking an LLM, giving your pipeline fast, reproducible verification gates:

| Expectation (`expect`) | Passes When | Common Use Case |
| --- | --- | --- |
| `exit_0` | Command exits with code `0` | Tests, typecheck, lint, production build |
| `exit_nonzero` | Command exits with a non-zero code | Inverted TDD check proving a bug reproduction test fails before coding the fix |
| `output_matches` | Command output matches `pattern` | Verifying specific CLI output, migration status, or version strings |

- **Automatic Failure Handling (`onFail`)**: Route a failing check directly back to an upstream implementation step (`routeTo`, `maxIterations` between `1` and `10`); when the rework cap is exhausted the run pauses for Retry/Skip. `routeTo` takes precedence over `action`, so combining `routeTo` with `action: fail` or `action: human_gate` is rejected; only `action: continue` (or an omitted `action`) may accompany `routeTo`. Otherwise `action` selects the failure policy:
  - `fail`: marks the check failed and terminates the run with status `failed` (persisting the check output error and emitting `workflow.run.failed`; no Retry/Skip pause).
  - `human_gate`: marks the check `awaiting_gate` and pauses the run for a durable Human Approval Gate decision (Approve & Continue or Abort). The resolved gate adds `decision`, `note`, `resolvedAt`, and `approvedByHuman` to the check outputs.
  - `continue`: records the failed check output and continues executing downstream stages.
  - Omitted `onFail`: pauses the run with the failed check output so it can be Retried or Skipped.
- **Built-in Check Outputs**: Downstream steps can read `${{ steps.<id>.outputs.exit_code }}`, `stdout_tail`, `stderr_tail`, `duration_ms`, and `passed`.

### 3. Bounded `Review ⇄ Fix` Loops (`kind: loop`)

A `loop` step pairs an **Evaluator** agent, an **Optimizer** (alias `fixer`) agent, and an optional deterministic **`postFixCheck`** shell command under a strict iteration ceiling:

- **`maxIterations`**: Required integer between `1` and `10` (defaults to `3` in built-in blueprints) so review cycles can never spin indefinitely.
- **Per-Actor Agent + Model**: `evaluator` and `optimizer` each accept `role`, `agentKind`, `agentName`, `agentConnectionId`, `model`, `configOptions`, and `targetNodeName`, so (for example) the reviewer can run Claude Opus while the fixer runs Gemini Pro. Substep overrides win over the parent step, workflow `roles`, preset role, run defaults, and `team` defaults; parent loop bindings are preserved during serialization and extraction.
- **`passWhen`**: Optional guard expression; by default the loop exits cleanly when the evaluator returns `verdict: pass` (or `approve`).
- **`onExhausted`**: Choose `human_gate` (default, escalates to a durable human approval card with full iteration history) or `fail` (marks the loop task failed and terminates the run with status `failed`, persisting the exhaustion details and emitting `workflow.run.failed`; no Retry/Skip pause).
- **Loop Template Context**: Inside loop prompts, reference `${{ loop.iteration }}`, `${{ loop.maxIterations }}`, `${{ loop.lastEvaluatorOutputs.<field> }}`, and `${{ loop.previousCheckStderr }}`.
- **Built-in Loop Outputs**: Downstream steps can inspect `${{ steps.<id>.outputs.verdict }}`, `passed`, `exhausted`, `findings`, `iterations`, `iterationsUsed`, `maxIterations`, `history`, `telemetry`, `totalDurationMs`, and `lastPostFixCheck`. When `onExhausted` resolves through the default `human_gate` policy, the resolved gate adds `decision`, `note`, `resolvedAt`, and `approvedByHuman`.

### 4. Durable Human Approval Gates (`kind: human_gate`)

A `human_gate` pauses the workflow run in `awaiting_gate` state and persists full context to SQLite so the pause survives app restarts, closed laptops, and server reboots:

- **Rich Review Context**: Surfaces `previewArtifacts` (Markdown specs, diffs, UI screenshots) alongside upstream shell check badges and loop verdicts in a dedicated **Human Approval Gate** card.
- **Custom Actions**: Configure `actions.approve` (`next: continue`), `actions.rework` (`routeTo: <step_id>` to send feedback back to an earlier step), and `actions.reject` (`next: cancel` or `fail`), plus an optional `timeoutHours` limit.
- **Multi-Surface Resolution**: Resolve gates from the Helix Desktop UI, Unified Inbox, Mobile PWA, Telegram notifications, or programmatically via `POST /api/rpc/resolve_workflow_gate` after receiving a `workflow.gate.awaiting` outbound webhook.
- **Built-in Gate Outputs**: Downstream steps can reference `${{ steps.<id>.outputs.decision }}`, `${{ steps.<id>.outputs.note }}`, and `${{ steps.<id>.outputs.resolvedAt }}`.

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

Click the **Orchestration / Workflows** picker in the chat composer or type `/wf` to search across Repo Workflows, Workspace Workflows, and Built-in Blueprints. Selecting a workflow opens the **Launch Bar** above the composer for any required inputs and an optional **Team Preset** override (an explicit override must exist; a workflow's own missing `team.preset` is only a warning). Before launch, the preflight (`preview_workflow_run`) summarizes the per-actor resolved agent/model and source layer; when a `strict` workflow would need fallback, confirm `Use my defaults for missing bindings` to launch with `bindingPolicyOverride: "fallback"` (see [Binding Policy: strict vs fallback](#binding-policy-strict-vs-fallback)).

### Workflow Library

Open the **Workflow Library** to browse, filter, and manage all discovered workflows:

- Filter by source (**All Workflows**, **Repo Workflows**, **Workspace**, **Blueprints**) or by category (**Shipping**, **PR & Review**, **Debugging**, **QA**, **Release**, **Ops**, **General**).
- Inspect mini Stage-DAG strips, run telemetry (pass rate, average duration, run count), and Git modification badges (`Modified` when a `.helix/workflows/` file has uncommitted changes).
- Each card shows the workflow's binding policy badge (`strict` / `fallback`). Repo workflows are validated DB-aware when listed; non-portable refs surface `NON_PORTABLE_*` / needs-review diagnostics instead of a misleading valid state.
- **Fork to Repo / Workspace** or **Promote to Repo** in one click to customize any Built-in Blueprint (`feature-ship`, `pr-review-fix`, `bug-repro-fix`) or copy a personal workflow into `.helix/workflows/`.
- **Edit from anywhere on a card**: Every workflow card is a keyboard-focusable edit target (`role="button"` with a visible focus ring and hover cue). Click the card, or focus it with `Tab` and press `Enter` or `Space`, to open the **Workflow Editor**; the explicit card action is labeled **Edit workflow**. Inner controls — Edit, Copy YAML, Fork, Duplicate, Delete, Run, and overflow menus — stop event propagation so clicking them never triggers the card.
- **Import YAML**: Paste a `helix.workflow/v1` definition or load a `.yaml`, `.yml`, or `.md` file straight into the editor.

### Visual / YAML / Split Editor

Click **New Workflow**, the **Edit workflow** button, or anywhere on a workflow card (or press `Enter`/`Space` on a focused card) to open the **Workflow Editor**:

- Switch seamlessly between **Visual** (auto-laid-out Stage-DAG canvas + **Step Inspector**), **YAML**, and **Split** side-by-side modes with lossless YAML synchronization.
- Live debounced validation (`validate_workflow`, including repo-scope `targetScope`) highlights schema errors and warnings with exact line numbers before saving.
- Repo-scope editor pickers write portable `agentKind`/`agentName` refs (not UUIDs); pinning a local `agentConnectionId` is an explicit **Pin to this machine** toggle. A **Make portable** action converts resolvable UUID pins and target nodes, and the policy selector/badge switches `strict` vs `fallback` (see [Repo vs Workspace Portability](#repo-vs-workspace-portability)).
- Format YAML with one click and save directly to **Repo (`.helix/workflows/`)** or **Workspace**.

### Save as Workflow (1-Click Run Extraction)

After any successful [Agent Teamwork](agent-teamwork) or Auto Team run completes, click **Save as Workflow** in the Execution Graph or Teamwork Drawer. Helix extracts the run's stages, parallel worktree lanes, shell verification steps, and reworked tasks (automatically converting reworked steps into bounded `Review ⇄ Fix` loops and preserving loop-step parent bindings) into an editable `helix.workflow/v1` template ready to commit to `.helix/workflows/`. Extracted bindings are portable where possible: `agentKind`/`agentName` from resolved connections with a known kind, `targetNodeName` instead of node UUIDs, and canonical model values; team role bindings from `run.config_json.roles` (including `agentConnectionId`-only role pins) are emitted under inline `roles:` with the same portable resolution, and unknown kinds keep the local pin plus a non-portable note.

---

## Triggering Workflows via Webhooks & API

Every declarative workflow can also be triggered over HTTPS from GitHub Webhooks, GitHub Actions, Linear, Sentry, n8n, Zapier, or custom internal services, and can emit signed outbound lifecycle events (`workflow.run.started`, `workflow.gate.awaiting`, `workflow.gate.resolved`, `workflow.run.completed`, `workflow.run.failed`):

- Read the [Workflow Webhooks & OpenAPI 3.1 API Guide](webhooks-and-api) for HMAC-SHA256 setup, JSONPath input mapping, replay protection, and integration recipes.
- Headless runs default to `bindingPolicy: strict`: unresolved bindings return HTTP **422** `{code:"BINDING_UNRESOLVED", error, details}` with delivery status `rejected_bindings`. Workflows that opt into `bindingPolicy: fallback` start with warnings in run notes and the `workflow.run.started` payload (see [Audit Surfaces & Run Notes](#audit-surfaces--run-notes)); replays re-resolve bindings on the current host.
- Explore every endpoint and payload schema interactively in the [Helix OpenAPI 3.1 API Reference](api/).
