import type {
  CheckExpectation,
  CheckOnFail,
  HumanGateActions,
  LoopAgentSpec,
  LoopCheckSpec,
  LoopExhaustedPolicy,
  TeamworkNote,
  TeamworkRun,
  TeamworkTask,
  WorkflowApprovalGateActionPayload,
  WorkflowOutputField,
  WorkflowStepKind,
} from "../types";

export type WorkflowNodeKind = WorkflowStepKind;

/**
 * Mirrors `crates/helix-core/src/workflows/compiler.rs::WorkflowNodeConfig`
 * serialized into `teamwork_tasks.node_config_json`.
 */
export interface WorkflowNodeConfig {
  workflowName?: string | null;
  stageId: string;
  stageName: string;
  stageIndex: number;
  when?: string | null;
  skills?: string[];
  // Deterministic Shell Check fields
  command?: string | null;
  expect?: CheckExpectation | null;
  pattern?: string | null;
  timeoutSeconds?: number | null;
  onFail?: CheckOnFail | null;
  // Human Gate fields
  previewArtifacts?: string[];
  actions?: HumanGateActions | null;
  timeoutHours?: number | null;
  // Bounded Loop fields
  loopGroupId?: string | null;
  maxIterations?: number | null;
  passWhen?: string | null;
  onExhausted?: LoopExhaustedPolicy | null;
  evaluator?: LoopAgentSpec | null;
  optimizer?: LoopAgentSpec | null;
  postFixCheck?: LoopCheckSpec | null;
  // Portable/remote binding fields serialized by the compiler for remote-target tasks.
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
  model?: string | null;
  bindingPolicy?: string | null;
  resolvedBinding?: Record<string, unknown> | null;
  bindingLayers?: unknown[];
}

export interface ShellCheckSummary {
  command: string;
  expect: CheckExpectation | string;
  pattern?: string | null;
  exitCode: number | null;
  durationMs: number | null;
  stdoutTail: string;
  stderrTail: string;
  passed: boolean | null;
  timedOut: boolean;
  /** True when expect === "exit_nonzero" and the check passed (non-zero exit was expected). */
  expectedFailure: boolean;
  detail?: string | null;
  routeTo?: string | null;
  maxIterations?: number | null;
}

export interface LoopSubstepTelemetry {
  turns: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
  llmMs: number;
  toolMs: number;
}

export interface LoopPostFixCheckSummary {
  command: string;
  expect: string;
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  durationMs: number | null;
  stdoutTail: string;
  stderrTail: string;
  detail: string;
}

export type LoopLivePhase = "evaluator" | "optimizer" | "post_fix_check";

export interface LoopIterationSummary {
  iteration: number;
  startedAt?: string | null;
  completedAt?: string | null;
  verdict: string;
  passed: boolean;
  findings: string[];
  evaluatorSummary: string;
  evaluatorOutputs: Record<string, unknown>;
  evaluatorSessionId?: string | null;
  evaluatorAgentConnectionId?: string | null;
  evaluatorAgentName?: string | null;
  evaluatorModel?: string | null;
  evaluatorDurationMs: number | null;
  evaluatorTelemetry?: LoopSubstepTelemetry | null;
  optimizerSummary?: string | null;
  optimizerSessionId?: string | null;
  optimizerAgentConnectionId?: string | null;
  optimizerAgentName?: string | null;
  optimizerModel?: string | null;
  optimizerWorktreeBranch?: string | null;
  optimizerDurationMs?: number | null;
  optimizerTelemetry?: LoopSubstepTelemetry | null;
  postFixCheck?: LoopPostFixCheckSummary | null;
  durationMs: number | null;
  totalTokens: number | null;
}

export interface LoopExecutionSummary {
  currentIteration: number;
  maxIterations: number;
  verdict: string | null;
  passed: boolean | null;
  exhausted: boolean;
  findings: string[];
  history: LoopIterationSummary[];
  totalDurationMs: number | null;
  lastPostFixCheck: LoopPostFixCheckSummary | null;
  evaluatorRole?: string | null;
  optimizerRole?: string | null;
  onExhausted?: LoopExhaustedPolicy | string | null;
  evaluatorSpec: LoopAgentSpec | null;
  optimizerSpec: LoopAgentSpec | null;
  /** Live phase while the loop task is actively executing; null otherwise. */
  livePhase: LoopLivePhase | null;
  phaseStartedAt: string | null;
  phaseIteration: number | null;
  /** Role currently executing, derived from the live phase. */
  activeRole: string | null;
  hasPostFixCheck: boolean;
}

export type StructuredOutputValueKind =
  | "url"
  | "file_path"
  | "file_path_array"
  | "string_array"
  | "boolean"
  | "number"
  | "enum"
  | "json"
  | "string";

export interface StructuredOutputEntry {
  key: string;
  value: unknown;
  formattedValue: string;
  schema?: WorkflowOutputField | null;
  kind: StructuredOutputValueKind;
}

export interface RunStructuredOutputItem {
  taskId: string;
  taskKey: string;
  taskTitle: string;
  /** Dotted reference path, e.g. `steps.verify.outputs.tests_passed` */
  path: string;
  entry: StructuredOutputEntry;
}

const INTERNAL_CHECK_OUTPUT_KEYS = new Set([
  "exit_code",
  "exitCode",
  "stdout_tail",
  "stdout",
  "stderr_tail",
  "stderr",
  "duration_ms",
  "durationMs",
  "timed_out",
  "timedOut",
  "command",
  "expect",
]);

const INTERNAL_LOOP_OUTPUT_KEYS = new Set([
  "history",
  "telemetry",
  "totalDurationMs",
  "lastPostFixCheck",
  "iterationsUsed",
  "iterations_used",
  "maxIterations",
]);

function safeParseJsonObject(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  if (typeof value === "string") return value;
  return null;
}

function asTrimmedNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  return null;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (item === null || item === undefined) return "";
        return String(item).trim();
      })
      .filter((item) => item.length > 0);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return [value.trim()];
  }
  return [];
}

/**
 * Normalize a task's `node_kind` into one of the four first-class workflow step kinds.
 */
export function getTaskNodeKind(
  task: Pick<TeamworkTask, "node_kind"> | null | undefined,
): WorkflowNodeKind {
  const raw = (task?.node_kind ?? "agent").trim().toLowerCase();
  switch (raw) {
    case "check":
      return "check";
    case "human_gate":
    case "gate":
      return "human_gate";
    case "loop":
      return "loop";
    case "agent":
    default:
      return "agent";
  }
}

/**
 * Returns true if the run was compiled from a workflow (strict or guided) or
 * contains workflow-specific node kinds / configs.
 */
export function isWorkflowRun(
  run: TeamworkRun | null | undefined,
  tasks?: TeamworkTask[],
): boolean {
  if (!run) return false;
  if (run.workflow_id || run.workflow_slug) return true;
  if (
    run.execution_mode === "strict_workflow" ||
    run.execution_mode === "guided_workflow"
  ) {
    return true;
  }
  if (tasks && tasks.length > 0) {
    return tasks.some((t) => {
      const kind = getTaskNodeKind(t);
      return kind !== "agent" || Boolean(t.node_config_json);
    });
  }
  return false;
}

/**
 * Crash-safe parser for `teamwork_runs.workflow_inputs_json`.
 */
export function parseWorkflowInputs(
  raw: string | null | undefined,
): Record<string, unknown> {
  return safeParseJsonObject(raw) ?? {};
}

/**
 * Crash-safe parser for `teamwork_tasks.node_config_json`.
 */
export function parseWorkflowNodeConfig(
  raw: string | null | undefined,
): WorkflowNodeConfig | null {
  const obj = safeParseJsonObject(raw);
  if (!obj) return null;

  const stageId =
    asTrimmedNonEmpty(obj.stageId) ?? asTrimmedNonEmpty(obj.stage_id) ?? "";
  const stageName =
    asTrimmedNonEmpty(obj.stageName) ??
    asTrimmedNonEmpty(obj.stage_name) ??
    stageId;
  const stageIndex =
    asFiniteNumber(obj.stageIndex) ?? asFiniteNumber(obj.stage_index) ?? 0;

  return {
    workflowName:
      asTrimmedNonEmpty(obj.workflowName) ??
      asTrimmedNonEmpty(obj.workflow_name) ??
      null,
    stageId,
    stageName,
    stageIndex,
    when: asTrimmedNonEmpty(obj.when) ?? null,
    skills: asStringArray(obj.skills),
    command: asTrimmedNonEmpty(obj.command) ?? null,
    expect: (asTrimmedNonEmpty(obj.expect) as CheckExpectation | null) ?? null,
    pattern: asTrimmedNonEmpty(obj.pattern) ?? null,
    timeoutSeconds:
      asFiniteNumber(obj.timeoutSeconds) ??
      asFiniteNumber(obj.timeout_seconds) ??
      null,
    onFail:
      obj.onFail && typeof obj.onFail === "object"
        ? (obj.onFail as CheckOnFail)
        : obj.on_fail && typeof obj.on_fail === "object"
          ? (obj.on_fail as CheckOnFail)
          : null,
    previewArtifacts: asStringArray(
      obj.previewArtifacts ?? obj.preview_artifacts,
    ),
    actions:
      obj.actions && typeof obj.actions === "object"
        ? (obj.actions as HumanGateActions)
        : null,
    timeoutHours:
      asFiniteNumber(obj.timeoutHours) ??
      asFiniteNumber(obj.timeout_hours) ??
      null,
    loopGroupId:
      asTrimmedNonEmpty(obj.loopGroupId) ??
      asTrimmedNonEmpty(obj.loop_group_id) ??
      null,
    maxIterations:
      asFiniteNumber(obj.maxIterations) ??
      asFiniteNumber(obj.max_iterations) ??
      null,
    passWhen:
      asTrimmedNonEmpty(obj.passWhen) ??
      asTrimmedNonEmpty(obj.pass_when) ??
      null,
    onExhausted:
      (asTrimmedNonEmpty(obj.onExhausted) as LoopExhaustedPolicy | null) ??
      (asTrimmedNonEmpty(obj.on_exhausted) as LoopExhaustedPolicy | null) ??
      null,
    evaluator:
      obj.evaluator && typeof obj.evaluator === "object"
        ? (obj.evaluator as LoopAgentSpec)
        : null,
    optimizer:
      obj.optimizer && typeof obj.optimizer === "object"
        ? (obj.optimizer as LoopAgentSpec)
        : obj.fixer && typeof obj.fixer === "object"
          ? (obj.fixer as LoopAgentSpec)
          : null,
    postFixCheck:
      obj.postFixCheck && typeof obj.postFixCheck === "object"
        ? (obj.postFixCheck as LoopCheckSpec)
        : obj.post_fix_check && typeof obj.post_fix_check === "object"
          ? (obj.post_fix_check as LoopCheckSpec)
          : null,
    agentConnectionId:
      asTrimmedNonEmpty(obj.agentConnectionId) ??
      asTrimmedNonEmpty(obj.agent_connection_id) ??
      null,
    agentKind:
      asTrimmedNonEmpty(obj.agentKind) ??
      asTrimmedNonEmpty(obj.agent_kind) ??
      null,
    agentName:
      asTrimmedNonEmpty(obj.agentName) ??
      asTrimmedNonEmpty(obj.agent_name) ??
      null,
    model: asTrimmedNonEmpty(obj.model) ?? null,
    bindingPolicy:
      asTrimmedNonEmpty(obj.bindingPolicy) ??
      asTrimmedNonEmpty(obj.binding_policy) ??
      null,
    resolvedBinding:
      obj.resolvedBinding &&
      typeof obj.resolvedBinding === "object" &&
      !Array.isArray(obj.resolvedBinding)
        ? (obj.resolvedBinding as Record<string, unknown>)
        : obj.resolved_binding &&
            typeof obj.resolved_binding === "object" &&
            !Array.isArray(obj.resolved_binding)
          ? (obj.resolved_binding as Record<string, unknown>)
          : null,
    bindingLayers: Array.isArray(obj.bindingLayers)
      ? obj.bindingLayers
      : Array.isArray(obj.binding_layers)
        ? obj.binding_layers
        : [],
  };
}

/**
 * Crash-safe parser for `teamwork_tasks.outputs_json`.
 */
export function parseTaskOutputs(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  return safeParseJsonObject(raw);
}

/**
 * Crash-safe parser for `teamwork_tasks.output_schema_json`.
 */
export function parseTaskOutputSchema(
  raw: string | null | undefined,
): Record<string, WorkflowOutputField> | null {
  const obj = safeParseJsonObject(raw);
  if (!obj) return null;
  const result: Record<string, WorkflowOutputField> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      const typeStr = asTrimmedNonEmpty(rec.type);
      if (typeStr) {
        result[key] = {
          type: typeStr as WorkflowOutputField["type"],
          required: Boolean(rec.required),
          values: asStringArray(rec.values),
          description: asTrimmedNonEmpty(rec.description) ?? null,
        };
      }
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Resolved display title for a Teamwork task. Workflow tasks carry a
 * backend-interpolated `resolved_title`; plain tasks and unresolved templates
 * fall back to the raw title.
 */
export function resolveTaskTitle(
  task: Pick<TeamworkTask, "title" | "resolved_title">,
): string {
  return task.resolved_title ?? task.title;
}

/** Resolved display brief for a Teamwork task, falling back to the raw description. */
export function resolveTaskDescription(
  task: Pick<TeamworkTask, "description" | "resolved_description">,
): string {
  return task.resolved_description ?? task.description;
}

/** Resolved display acceptance criteria, falling back to the raw criteria. */
export function resolveTaskAcceptanceCriteria(
  task: Pick<TeamworkTask, "acceptance_criteria" | "resolved_acceptance_criteria">,
): string {
  return task.resolved_acceptance_criteria ?? task.acceptance_criteria;
}

/**
 * True when a task field still shows raw `${{ ... }}` template text that the
 * backend could not resolve yet (e.g. pending `steps.*.outputs.*` references).
 */
export function isTaskFieldTemplateUnresolved(
  raw: string | null | undefined,
  resolved: string | null | undefined,
): boolean {
  return Boolean(raw && raw.includes("${{") && resolved == null);
}

/**
 * Crash-safe parser for `teamwork_tasks.gate_payload_json`.
 * Supports both camelCase (direct serde serialization of `WorkflowGatePayload`)
 * and graceful defaults for missing arrays.
 */
export function parseGatePayload(
  task: Pick<
    TeamworkTask,
    | "id"
    | "run_id"
    | "task_key"
    | "title"
    | "description"
    | "gate_payload_json"
    | "created_at"
    | "resolved_title"
    | "resolved_description"
  >,
): WorkflowApprovalGateActionPayload | null {
  const obj = safeParseJsonObject(task.gate_payload_json);
  if (!obj) return null;

  const availableRaw =
    obj.availableActions && typeof obj.availableActions === "object"
      ? (obj.availableActions as Record<string, unknown>)
      : {};

  const parseActionOpt = (
    rawOpt: unknown,
    fallbackLabel: string,
    defaultEnabled: boolean,
  ) => {
    const rec =
      rawOpt && typeof rawOpt === "object"
        ? (rawOpt as Record<string, unknown>)
        : {};
    return {
      enabled:
        typeof rec.enabled === "boolean" ? rec.enabled : defaultEnabled,
      label: asTrimmedNonEmpty(rec.label) ?? fallbackLabel,
      routeTo:
        asTrimmedNonEmpty(rec.routeTo) ??
        asTrimmedNonEmpty(rec.route_to) ??
        null,
    };
  };

  const previewArtifacts = Array.isArray(obj.previewArtifacts)
    ? obj.previewArtifacts.filter(
        (item): item is WorkflowApprovalGateActionPayload["previewArtifacts"][number] =>
          Boolean(item && typeof item === "object"),
      )
    : [];

  const summaryPills = Array.isArray(obj.summaryPills)
    ? obj.summaryPills.filter(
        (item): item is WorkflowApprovalGateActionPayload["summaryPills"][number] =>
          Boolean(item && typeof item === "object"),
      )
    : [];

  const upstreamOutputs =
    obj.upstreamOutputs &&
    typeof obj.upstreamOutputs === "object" &&
    !Array.isArray(obj.upstreamOutputs)
      ? (obj.upstreamOutputs as Record<string, unknown>)
      : {};

  return {
    runId: asTrimmedNonEmpty(obj.runId) ?? task.run_id,
    taskId: asTrimmedNonEmpty(obj.taskId) ?? task.id,
    taskKey: asTrimmedNonEmpty(obj.taskKey) ?? task.task_key,
    sessionId: asTrimmedNonEmpty(obj.sessionId) ?? null,
    workflowId: asTrimmedNonEmpty(obj.workflowId) ?? null,
    workflowSlug: asTrimmedNonEmpty(obj.workflowSlug) ?? null,
    workflowName: asTrimmedNonEmpty(obj.workflowName) ?? null,
    stageId: asTrimmedNonEmpty(obj.stageId) ?? null,
    stageName: asTrimmedNonEmpty(obj.stageName) ?? null,
    title:
      asTrimmedNonEmpty(obj.title) ??
      asTrimmedNonEmpty(task.resolved_title) ??
      task.title,
    prompt:
      asString(obj.prompt) ??
      task.resolved_description ??
      task.description ??
      "",
    summary: asTrimmedNonEmpty(obj.summary) ?? null,
    previewArtifacts,
    upstreamOutputs,
    summaryPills,
    availableActions: {
      approve: parseActionOpt(availableRaw.approve, "Approve", true),
      requestChanges: parseActionOpt(
        availableRaw.requestChanges ?? availableRaw.rework,
        "Request Changes",
        true,
      ),
      abort: parseActionOpt(
        availableRaw.abort ?? availableRaw.reject,
        "Abort",
        true,
      ),
    },
    timeoutHours:
      asFiniteNumber(obj.timeoutHours) ??
      asFiniteNumber(obj.timeout_hours) ??
      null,
    createdAt: asTrimmedNonEmpty(obj.createdAt) ?? task.created_at,
  };
}

/**
 * Parse Shell Check execution metadata from a `check` task's `node_config_json`
 * and `outputs_json` (with fallback to `result_summary` / `rework_feedback` / notes).
 */
export function parseShellCheckSummary(
  task: TeamworkTask,
  notes?: TeamworkNote[],
): ShellCheckSummary | null {
  const kind = getTaskNodeKind(task);
  const cfg = parseWorkflowNodeConfig(task.node_config_json);
  const outputs = parseTaskOutputs(task.outputs_json);

  if (kind !== "check" && !cfg?.command) {
    return null;
  }

  const command =
    asTrimmedNonEmpty(outputs?.command) ??
    cfg?.command ??
    asTrimmedNonEmpty(task.description) ??
    "";
  const expect =
    asTrimmedNonEmpty(outputs?.expect) ?? cfg?.expect ?? "exit_0";
  const exitCode =
    asFiniteNumber(outputs?.exitCode) ??
    asFiniteNumber(outputs?.exit_code) ??
    null;
  const durationMs =
    asFiniteNumber(outputs?.durationMs) ??
    asFiniteNumber(outputs?.duration_ms) ??
    null;
  const stdoutTail =
    asString(outputs?.stdout_tail) ?? asString(outputs?.stdout) ?? "";
  let stderrTail =
    asString(outputs?.stderr_tail) ?? asString(outputs?.stderr) ?? "";
  const timedOut =
    asBoolean(outputs?.timed_out) ?? asBoolean(outputs?.timedOut) ?? false;

  let passed = asBoolean(outputs?.passed);
  if (passed === null) {
    if (task.status === "completed") passed = true;
    else if (task.status === "failed" || task.status === "needs_rework") {
      passed = false;
    }
  }

  if (!stderrTail && task.status === "failed" && task.rework_feedback) {
    stderrTail = task.rework_feedback;
  }

  let detail =
    asTrimmedNonEmpty(outputs?.detail) ??
    asTrimmedNonEmpty(task.result_summary) ??
    null;

  if (!detail && notes && notes.length > 0) {
    const taskCheckNote = [...notes]
      .reverse()
      .find(
        (n) =>
          n.run_id === task.run_id &&
          n.task_id === task.id &&
          (n.author_role === "check" || n.author_label.includes("Shell Check")),
      );
    if (taskCheckNote) {
      detail = taskCheckNote.content;
    }
  }

  const expectedFailure =
    expect === "exit_nonzero" &&
    passed === true &&
    exitCode !== null &&
    exitCode !== 0;

  return {
    command,
    expect,
    pattern: cfg?.pattern ?? null,
    exitCode,
    durationMs,
    stdoutTail,
    stderrTail,
    passed,
    timedOut,
    expectedFailure,
    detail,
    routeTo: cfg?.onFail?.routeTo ?? null,
    maxIterations: cfg?.onFail?.maxIterations ?? null,
  };
}

function parseLoopTelemetry(raw: unknown): LoopSubstepTelemetry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  return {
    turns: asFiniteNumber(obj.turns) ?? 0,
    steps: asFiniteNumber(obj.steps) ?? 0,
    inputTokens:
      asFiniteNumber(obj.inputTokens) ?? asFiniteNumber(obj.input_tokens) ?? 0,
    outputTokens:
      asFiniteNumber(obj.outputTokens) ??
      asFiniteNumber(obj.output_tokens) ??
      0,
    cachedReadTokens:
      asFiniteNumber(obj.cachedReadTokens) ??
      asFiniteNumber(obj.cached_read_tokens) ??
      0,
    totalTokens:
      asFiniteNumber(obj.totalTokens) ?? asFiniteNumber(obj.total_tokens) ?? 0,
    llmMs: asFiniteNumber(obj.llmMs) ?? asFiniteNumber(obj.llm_ms) ?? 0,
    toolMs: asFiniteNumber(obj.toolMs) ?? asFiniteNumber(obj.tool_ms) ?? 0,
  };
}

function parsePostFixCheck(raw: unknown): LoopPostFixCheckSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const command = asTrimmedNonEmpty(obj.command) ?? "";
  if (!command && obj.exitCode === undefined && obj.exit_code === undefined) {
    return null;
  }
  return {
    command,
    expect: asTrimmedNonEmpty(obj.expect) ?? "exit_0",
    exitCode:
      asFiniteNumber(obj.exitCode) ?? asFiniteNumber(obj.exit_code) ?? null,
    passed: asBoolean(obj.passed) ?? false,
    timedOut: asBoolean(obj.timedOut) ?? asBoolean(obj.timed_out) ?? false,
    durationMs:
      asFiniteNumber(obj.durationMs) ?? asFiniteNumber(obj.duration_ms) ?? null,
    stdoutTail:
      asString(obj.stdoutTail) ??
      asString(obj.stdout_tail) ??
      asString(obj.stdout) ??
      "",
    stderrTail:
      asString(obj.stderrTail) ??
      asString(obj.stderr_tail) ??
      asString(obj.stderr) ??
      "",
    detail: asString(obj.detail) ?? "",
  };
}

function parseLoopIterationRecord(raw: unknown): LoopIterationSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const iteration = asFiniteNumber(obj.iteration);
  if (iteration === null || iteration <= 0) return null;

  const evalOutputs =
    obj.evaluatorOutputs &&
    typeof obj.evaluatorOutputs === "object" &&
    !Array.isArray(obj.evaluatorOutputs)
      ? (obj.evaluatorOutputs as Record<string, unknown>)
      : obj.evaluator_outputs &&
          typeof obj.evaluator_outputs === "object" &&
          !Array.isArray(obj.evaluator_outputs)
        ? (obj.evaluator_outputs as Record<string, unknown>)
        : {};

  return {
    iteration,
    startedAt:
      asTrimmedNonEmpty(obj.startedAt) ??
      asTrimmedNonEmpty(obj.started_at) ??
      null,
    completedAt:
      asTrimmedNonEmpty(obj.completedAt) ??
      asTrimmedNonEmpty(obj.completed_at) ??
      null,
    verdict: asTrimmedNonEmpty(obj.verdict) ?? "unknown",
    passed: asBoolean(obj.passed) ?? false,
    findings: asStringArray(obj.findings),
    evaluatorSummary:
      asString(obj.evaluatorSummary) ?? asString(obj.evaluator_summary) ?? "",
    evaluatorOutputs: evalOutputs,
    evaluatorSessionId:
      asTrimmedNonEmpty(obj.evaluatorSessionId) ??
      asTrimmedNonEmpty(obj.evaluator_session_id) ??
      null,
    evaluatorAgentConnectionId:
      asTrimmedNonEmpty(obj.evaluatorAgentConnectionId) ??
      asTrimmedNonEmpty(obj.evaluator_agent_connection_id) ??
      null,
    evaluatorAgentName:
      asTrimmedNonEmpty(obj.evaluatorAgentName) ??
      asTrimmedNonEmpty(obj.evaluator_agent_name) ??
      null,
    evaluatorModel:
      asTrimmedNonEmpty(obj.evaluatorModel) ??
      asTrimmedNonEmpty(obj.evaluator_model) ??
      null,
    evaluatorDurationMs:
      asFiniteNumber(obj.evaluatorDurationMs) ??
      asFiniteNumber(obj.evaluator_duration_ms) ??
      null,
    evaluatorTelemetry: parseLoopTelemetry(
      obj.evaluatorTelemetry ?? obj.evaluator_telemetry,
    ),
    optimizerSummary:
      asString(obj.optimizerSummary) ??
      asString(obj.optimizer_summary) ??
      null,
    optimizerSessionId:
      asTrimmedNonEmpty(obj.optimizerSessionId) ??
      asTrimmedNonEmpty(obj.optimizer_session_id) ??
      null,
    optimizerAgentConnectionId:
      asTrimmedNonEmpty(obj.optimizerAgentConnectionId) ??
      asTrimmedNonEmpty(obj.optimizer_agent_connection_id) ??
      null,
    optimizerAgentName:
      asTrimmedNonEmpty(obj.optimizerAgentName) ??
      asTrimmedNonEmpty(obj.optimizer_agent_name) ??
      null,
    optimizerModel:
      asTrimmedNonEmpty(obj.optimizerModel) ??
      asTrimmedNonEmpty(obj.optimizer_model) ??
      null,
    optimizerWorktreeBranch:
      asTrimmedNonEmpty(obj.optimizerWorktreeBranch) ??
      asTrimmedNonEmpty(obj.optimizer_worktree_branch) ??
      null,
    optimizerDurationMs:
      asFiniteNumber(obj.optimizerDurationMs) ??
      asFiniteNumber(obj.optimizer_duration_ms) ??
      null,
    optimizerTelemetry: parseLoopTelemetry(
      obj.optimizerTelemetry ?? obj.optimizer_telemetry,
    ),
    postFixCheck: parsePostFixCheck(obj.postFixCheck ?? obj.post_fix_check),
    durationMs:
      asFiniteNumber(obj.durationMs) ?? asFiniteNumber(obj.duration_ms) ?? null,
    totalTokens:
      asFiniteNumber(obj.totalTokens) ??
      asFiniteNumber(obj.total_tokens) ??
      null,
  };
}

/**
 * Parse Bounded Loop (`Review ⇄ Fix`) execution state & per-iteration history
 * matching `crates/helix-core/src/teamwork/engine.rs::build_loop_outputs_value`.
 */
export function parseLoopExecutionSummary(
  task: TeamworkTask,
  notes?: TeamworkNote[],
): LoopExecutionSummary | null {
  const kind = getTaskNodeKind(task);
  const cfg = parseWorkflowNodeConfig(task.node_config_json);
  const outputs = parseTaskOutputs(task.outputs_json);

  if (
    kind !== "loop" &&
    !cfg?.evaluator &&
    !cfg?.optimizer &&
    !outputs?.history
  ) {
    return null;
  }

  const rawHistory = Array.isArray(outputs?.history) ? outputs.history : [];
  const history = rawHistory
    .map(parseLoopIterationRecord)
    .filter((entry): entry is LoopIterationSummary => entry !== null)
    .sort((a, b) => a.iteration - b.iteration);

  const maxIterations =
    asFiniteNumber(outputs?.maxIterations) ??
    task.loop_max_iterations ??
    cfg?.maxIterations ??
    3;

  const isActiveLoop =
    task.status === "in_progress" || task.status === "running";
  const liveLoopIteration =
    typeof task.loop_iteration === "number" && task.loop_iteration > 0
      ? task.loop_iteration
      : 0;
  const outputIteration =
    asFiniteNumber(outputs?.iterationsUsed) ??
    asFiniteNumber(outputs?.iterations_used) ??
    asFiniteNumber(outputs?.iterations) ??
    null;
  const historyIteration =
    history.length > 0 ? history[history.length - 1].iteration : 0;
  // Prefer the live `loop_iteration` counter (advanced when a pass starts) so
  // stale `outputs.iterationsUsed` from the previous pass never regress the badge.
  const currentIteration = Math.max(
    liveLoopIteration,
    outputIteration ?? 0,
    historyIteration,
  );

  const rawPhase = asTrimmedNonEmpty(
    outputs?.currentPhase ?? outputs?.current_phase,
  );
  const livePhase: LoopLivePhase | null =
    isActiveLoop &&
    (rawPhase === "evaluator" ||
      rawPhase === "optimizer" ||
      rawPhase === "post_fix_check")
      ? rawPhase
      : null;
  const phaseStartedAt = livePhase
    ? (asTrimmedNonEmpty(outputs?.phaseStartedAt) ??
      asTrimmedNonEmpty(outputs?.phase_started_at) ??
      null)
    : null;
  const phaseIteration = livePhase
    ? (asFiniteNumber(outputs?.phaseIteration) ??
      asFiniteNumber(outputs?.phase_iteration) ??
      currentIteration)
    : null;

  const evaluatorRole = cfg?.evaluator?.role ?? null;
  const optimizerRole = cfg?.optimizer?.role ?? null;
  const activeRole =
    livePhase === "evaluator"
      ? evaluatorRole
      : livePhase === "optimizer"
        ? optimizerRole
        : null;

  // While a new pass is running, outputs from the previous pass (or a cleared
  // live-start payload) must not leak a stale verdict/findings into the current pass.
  const hasFreshPassOutputs =
    !isActiveLoop ||
    (livePhase !== "evaluator" &&
      outputIteration !== null &&
      (liveLoopIteration === 0 || outputIteration >= liveLoopIteration));

  const lastEntry = history.length > 0 ? history[history.length - 1] : null;
  const verdict = hasFreshPassOutputs
    ? (asTrimmedNonEmpty(outputs?.verdict) ?? lastEntry?.verdict ?? null)
    : null;

  let passed = hasFreshPassOutputs ? asBoolean(outputs?.passed) : null;
  if (passed === null && hasFreshPassOutputs && lastEntry) {
    passed = lastEntry.passed;
  } else if (passed === null && hasFreshPassOutputs && task.status === "completed") {
    passed = true;
  }

  const exhausted = asBoolean(outputs?.exhausted) ?? false;
  let findings = hasFreshPassOutputs ? asStringArray(outputs?.findings) : [];
  if (
    hasFreshPassOutputs &&
    findings.length === 0 &&
    lastEntry &&
    lastEntry.findings.length > 0
  ) {
    findings = lastEntry.findings;
  }

  // Fallback: if no structured history yet but rework/finding notes exist for this loop task
  if (hasFreshPassOutputs && findings.length === 0 && notes && notes.length > 0) {
    const noteFindings = notes
      .filter(
        (n) =>
          n.run_id === task.run_id &&
          n.task_id === task.id &&
          (n.kind === "finding" || n.kind === "rework_request"),
      )
      .map((n) => n.content.trim())
      .filter(Boolean);
    if (noteFindings.length > 0) {
      findings = noteFindings;
    }
  }

  const lastPostFixCheck =
    parsePostFixCheck(outputs?.lastPostFixCheck) ??
    [...history].reverse().find((h) => h.postFixCheck)?.postFixCheck ??
    null;

  const totalDurationMs =
    asFiniteNumber(outputs?.totalDurationMs) ??
    (history.length > 0
      ? history.reduce((acc, item) => acc + (item.durationMs ?? 0), 0)
      : null);

  return {
    currentIteration,
    maxIterations,
    verdict,
    passed,
    exhausted,
    findings,
    history,
    totalDurationMs,
    lastPostFixCheck,
    evaluatorRole,
    optimizerRole,
    onExhausted: cfg?.onExhausted ?? null,
    evaluatorSpec: cfg?.evaluator ?? null,
    optimizerSpec: cfg?.optimizer ?? null,
    livePhase,
    phaseStartedAt,
    phaseIteration,
    activeRole,
    hasPostFixCheck: Boolean(cfg?.postFixCheck?.command?.trim()),
  };
}

function looksLikeUrl(val: string): boolean {
  return /^https?:\/\/\S+/i.test(val.trim());
}

function looksLikeFilePath(val: string): boolean {
  const s = val.trim();
  if (!s || s.includes("\n") || s.length > 260) return false;
  if (looksLikeUrl(s)) return false;
  return (
    /(^|[/\\])[\w.-]+\.[a-z0-9]{1,8}$/i.test(s) ||
    /^\.?\.?[/\\]/.test(s) ||
    /^[A-Za-z]:[/\\]/.test(s)
  );
}

function inferOutputKind(
  value: unknown,
  schema?: WorkflowOutputField | null,
): StructuredOutputValueKind {
  if (schema?.type) return schema.type;
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (Array.isArray(value)) {
    const strings = value.filter((v): v is string => typeof v === "string");
    if (strings.length === value.length && strings.length > 0) {
      if (strings.every(looksLikeFilePath)) return "file_path_array";
      return "string_array";
    }
    return "json";
  }
  if (typeof value === "string") {
    if (looksLikeUrl(value)) return "url";
    if (looksLikeFilePath(value)) return "file_path";
    return "string";
  }
  return "json";
}

export function formatStructuredOutputValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string" || typeof item === "number")) {
      return value.join(", ");
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Extract typed structured outputs from a task's `outputs_json` paired with
 * optional `output_schema_json` metadata.
 */
export function extractStructuredOutputs(
  task: Pick<
    TeamworkTask,
    "node_kind" | "outputs_json" | "output_schema_json"
  >,
  options?: { includeInternal?: boolean },
): StructuredOutputEntry[] {
  const outputs = parseTaskOutputs(task.outputs_json);
  if (!outputs) return [];
  const schema = parseTaskOutputSchema(task.output_schema_json);
  const kind = getTaskNodeKind(task);
  const includeInternal = options?.includeInternal ?? false;

  const entries: StructuredOutputEntry[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (!includeInternal) {
      if (kind === "check" && INTERNAL_CHECK_OUTPUT_KEYS.has(key)) continue;
      if (kind === "loop" && INTERNAL_LOOP_OUTPUT_KEYS.has(key)) continue;
    }
    const fieldSchema = schema?.[key] ?? null;
    entries.push({
      key,
      value,
      formattedValue: formatStructuredOutputValue(value),
      schema: fieldSchema,
      kind: inferOutputKind(value, fieldSchema),
    });
  }
  return entries;
}

/**
 * Flatten structured step outputs across all tasks in a run for the Live Run
 * `Structured Step Outputs` summary panel (e.g. `steps.verify.outputs.tests_passed`).
 */
export function collectRunStructuredOutputs(
  tasks: TeamworkTask[],
  options?: { includeInternal?: boolean },
): RunStructuredOutputItem[] {
  const items: RunStructuredOutputItem[] = [];
  for (const task of tasks) {
    const entries = extractStructuredOutputs(task, options);
    for (const entry of entries) {
      items.push({
        taskId: task.id,
        taskKey: task.task_key,
        taskTitle: resolveTaskTitle(task),
        path: `steps.${task.task_key}.outputs.${entry.key}`,
        entry,
      });
    }
  }
  return items;
}
