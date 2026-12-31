import type {
  AgentConnection,
  CheckExpectation,
  TeamworkNote,
  TeamworkRun,
  TeamworkTask,
  WorkflowDefinition,
  WorkflowInputSpec,
  WorkflowOutputField,
  WorkflowRoleBinding,
  WorkflowStage,
  WorkflowStep,
  WorkflowTeamDefaults,
  WorkerNode,
} from "../types";
import {
  parseTaskConfigOptions,
  parseTeamworkRunConfig,
  type ParsedTeamRoleConfig,
} from "./teamworkConfig";
import { isModelConfigOptionKey } from "./workflowConfigOptions";
import {
  getTaskNodeKind,
  parseTaskOutputSchema,
  parseWorkflowInputs,
  parseWorkflowNodeConfig,
  type WorkflowNodeConfig,
} from "./workflowTaskMeta";

export interface ExtractWorkflowRunSnapshot {
  run: TeamworkRun;
  tasks: TeamworkTask[];
  notes?: TeamworkNote[];
}

export interface ExtractWorkflowOptions {
  /** Override generated workflow name. */
  name?: string;
  /** Override generated workflow slug (must be valid lowercase kebab-case). */
  slug?: string;
  /** Override category (default inferred from tasks/workflow). */
  category?: string;
}

/** Local metadata used to emit portable logical refs instead of per-install UUID pins. */
export interface ExtractWorkflowContext {
  agentConnections?: AgentConnection[];
  workerNodes?: WorkerNode[];
}

export interface ExtractedWorkflowDraft {
  slug: string;
  name: string;
  rawYaml: string;
  definition: WorkflowDefinition;
  /** Step IDs that were converted from reworked agent tasks into bounded loops. */
  convertedReworkStepIds: string[];
  /** Marks the extracted draft as a template derived from a run. */
  isTemplate: true;
  /** Non-portable pins kept because no portable metadata was available. */
  nonPortableNotes: string[];
}

function normalizeRefName(raw: string): string {
  return raw.trim().toLowerCase();
}

function isUuidRef(raw: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    raw.trim(),
  );
}

function findContextAgent(
  agentConnections: AgentConnection[] | undefined,
  rawRef: string,
): AgentConnection | null {
  const ref = rawRef.trim();
  if (!ref) return null;
  const list = agentConnections ?? [];
  const byId = list.find((agent) => agent.id === ref);
  if (byId) return byId;
  const normalized = normalizeRefName(ref);
  const matches = list.filter(
    (agent) => normalizeRefName(agent.name) === normalized,
  );
  return matches.length === 1 ? matches[0] : null;
}

function findContextWorkerNode(
  workerNodes: WorkerNode[] | undefined,
  rawRef: string,
): WorkerNode | null {
  const ref = rawRef.trim();
  if (!ref) return null;
  const list = workerNodes ?? [];
  const byId = list.find((node) => node.id === ref);
  if (byId) return byId;
  const normalized = normalizeRefName(ref);
  const matches = list.filter(
    (node) => normalizeRefName(node.name) === normalized,
  );
  return matches.length === 1 ? matches[0] : null;
}

function portableAgentBindingFields(
  rawAgentConnectionId: string | null | undefined,
  context: ExtractWorkflowContext,
  notes: Set<string>,
): Pick<WorkflowStep, "agentConnectionId" | "agentKind" | "agentName"> {
  const ref = rawAgentConnectionId?.trim();
  if (!ref) return {};
  const agent = findContextAgent(context.agentConnections, ref);
  const kind = agent?.agent_kind?.trim().toLowerCase() ?? "";
  const agentName = agent?.name?.trim() ?? "";
  if (agent && kind && agentName) {
    return { agentKind: kind, agentName };
  }
  if (agent) {
    notes.add(
      `Agent '${agent.name}' (${ref}) has no detected kind; kept local agentConnectionId pin.`,
    );
  } else if (isUuidRef(ref)) {
    notes.add(
      `Agent connection '${ref}' was not found in context; kept local agentConnectionId pin.`,
    );
  }
  return { agentConnectionId: ref };
}

function resolvedBindingFields(cfg: WorkflowNodeConfig | null): {
  agentKind?: string;
  agentName?: string;
  model?: string;
} {
  const binding = cfg?.resolvedBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return {};
  }
  const out: { agentKind?: string; agentName?: string; model?: string } = {};
  const agent =
    binding.agent && typeof binding.agent === "object" && !Array.isArray(binding.agent)
      ? (binding.agent as Record<string, unknown>)
      : null;
  if (agent) {
    const kind = typeof agent.kind === "string" ? agent.kind.trim().toLowerCase() : "";
    const name = typeof agent.name === "string" ? agent.name.trim() : "";
    if (kind) out.agentKind = kind;
    if (name) out.agentName = name;
  }
  const model =
    binding.model && typeof binding.model === "object" && !Array.isArray(binding.model)
      ? (binding.model as Record<string, unknown>)
      : null;
  if (model && typeof model.value === "string" && model.value.trim()) {
    out.model = model.value.trim();
  }
  return out;
}

/** Portable agent fields for an agent/loop step, including remote node_config bindings. */
function portableBindingFieldsForTask(
  task: TeamworkTask,
  cfg: WorkflowNodeConfig | null,
  context: ExtractWorkflowContext,
  notes: Set<string>,
): Pick<WorkflowStep, "agentConnectionId" | "agentKind" | "agentName"> {
  const resolved = resolvedBindingFields(cfg);
  const declaredKind = cfg?.agentKind?.trim().toLowerCase() ?? "";
  const declaredName = cfg?.agentName?.trim() ?? "";
  const kind = resolved.agentKind ?? declaredKind;
  const name = resolved.agentName ?? declaredName;
  if (kind || name) {
    return {
      ...(kind ? { agentKind: kind } : {}),
      ...(name ? { agentName: name } : {}),
    };
  }
  return portableAgentBindingFields(task.agent_connection_id, context, notes);
}

function portableLoopAgentFields(
  spec: { agentConnectionId?: string | null; agentKind?: string | null; agentName?: string | null } | null | undefined,
  context: ExtractWorkflowContext,
  notes: Set<string>,
): Pick<WorkflowStep, "agentConnectionId" | "agentKind" | "agentName"> {
  const kind = spec?.agentKind?.trim().toLowerCase() ?? "";
  const name = spec?.agentName?.trim() ?? "";
  if (kind || name) {
    return {
      ...(kind ? { agentKind: kind } : {}),
      ...(name ? { agentName: name } : {}),
    };
  }
  return portableAgentBindingFields(spec?.agentConnectionId, context, notes);
}

function taskModelAndConfig(
  task: TeamworkTask,
  cfg: WorkflowNodeConfig | null,
): { model: string | null; configOptions: Record<string, string> | undefined } {
  const split = splitModelConfigOptions(
    parseTaskConfigOptions(task.config_options_json),
  );
  if (split.model) return split;
  const resolved = resolvedBindingFields(cfg);
  const model = resolved.model ?? (cfg?.model?.trim() || null);
  return { ...split, model };
}

function portableTargetNodeFields(
  rawTargetNodeId: string | null | undefined,
  context: ExtractWorkflowContext,
  notes: Set<string>,
): { targetNodeId?: string; targetNodeName?: string } {
  const ref = rawTargetNodeId?.trim();
  if (!ref) return {};
  const node = findContextWorkerNode(context.workerNodes, ref);
  if (node && node.name.trim()) {
    return { targetNodeName: node.name.trim() };
  }
  if (isUuidRef(ref)) {
    notes.add(
      `Worker node '${ref}' was not found in context; kept local targetNodeId pin.`,
    );
    return { targetNodeId: ref };
  }
  return { targetNodeName: ref };
}

const WORKFLOW_ROLE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Mirrors `bindings::normalize_role_key` (trim, lowercase, `-` → `_`). */
function normalizeWorkflowRoleKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/-/g, "_");
}

function collectReferencedRoleKeys(stages: WorkflowStage[]): Set<string> {
  const keys = new Set<string>();
  const add = (role: string | null | undefined) => {
    const trimmed = role?.trim();
    if (trimmed) keys.add(normalizeWorkflowRoleKey(trimmed));
  };
  for (const stage of stages) {
    for (const step of stage.steps) {
      if (step.kind === "agent") {
        add(step.role || "implementer");
      } else if (step.kind === "loop") {
        if (step.role) add(step.role);
        add(step.evaluator?.role || step.role || "reviewer");
        add(step.optimizer?.role || step.role || "implementer");
      }
    }
  }
  return keys;
}

/**
 * Rewrites step roles whose raw team role key is not a valid workflow identifier so
 * they match the sanitized key emitted under `roles:`.
 */
function remapInvalidRoleKeys(
  stages: WorkflowStage[],
  replacements: Map<string, string>,
): void {
  if (replacements.size === 0) return;
  const remap = (role: string | undefined): string | undefined => {
    if (!role) return role;
    return replacements.get(normalizeWorkflowRoleKey(role)) ?? role;
  };
  for (const stage of stages) {
    for (const step of stage.steps) {
      if (step.role) step.role = remap(step.role)!;
      if (step.evaluator?.role) {
        step.evaluator.role = remap(step.evaluator.role);
      }
      if (step.optimizer?.role) {
        step.optimizer.role = remap(step.optimizer.role);
      }
    }
  }
}

function buildRoleBinding(
  roleConfig: ParsedTeamRoleConfig,
  context: ExtractWorkflowContext,
  notes: Set<string>,
): WorkflowRoleBinding | null {
  const binding: WorkflowRoleBinding = {};
  const declaredKind =
    typeof roleConfig.agentKind === "string"
      ? roleConfig.agentKind.trim().toLowerCase()
      : "";
  const declaredName =
    typeof roleConfig.agentName === "string" ? roleConfig.agentName.trim() : "";
  if (declaredKind || declaredName) {
    if (declaredKind) binding.agentKind = declaredKind;
    if (declaredName) binding.agentName = declaredName;
  } else {
    const resolved = portableAgentBindingFields(
      typeof roleConfig.agentConnectionId === "string"
        ? roleConfig.agentConnectionId
        : null,
      context,
      notes,
    );
    if (resolved.agentConnectionId) {
      binding.agentConnectionId = resolved.agentConnectionId;
    }
    if (resolved.agentKind) binding.agentKind = resolved.agentKind;
    if (resolved.agentName) binding.agentName = resolved.agentName;
  }
  const { model, configOptions } = splitModelConfigOptions(
    roleConfig.configOptions,
  );
  if (model) binding.model = model;
  if (configOptions) binding.configOptions = configOptions;
  if (
    !binding.agentConnectionId &&
    !binding.agentKind &&
    !binding.agentName &&
    !binding.model &&
    !binding.configOptions
  ) {
    return null;
  }
  return binding;
}

function extractRunRoleBindings(
  roleConfigs: ParsedTeamRoleConfig[],
  referencedRoleKeys: Set<string>,
  context: ExtractWorkflowContext,
  notes: Set<string>,
): Record<string, WorkflowRoleBinding> | undefined {
  const roles: Record<string, WorkflowRoleBinding> = {};
  const usedKeys = new Set<string>();
  for (const roleConfig of roleConfigs) {
    const rawKey =
      typeof roleConfig.role === "string" ? roleConfig.role.trim() : "";
    if (!rawKey) continue;
    const key = WORKFLOW_ROLE_KEY_RE.test(rawKey)
      ? rawKey
      : sanitizeWorkflowIdentifier(rawKey, "role");
    const normalizedKey = normalizeWorkflowRoleKey(key);
    if (!referencedRoleKeys.has(normalizedKey) || usedKeys.has(normalizedKey)) {
      continue;
    }
    const binding = buildRoleBinding(roleConfig, context, notes);
    if (!binding) continue;
    roles[key] = binding;
    usedKeys.add(normalizedKey);
  }
  return Object.keys(roles).length > 0 ? roles : undefined;
}

const MAX_SLUG_LEN = 64;
const DEFAULT_LOOP_MAX_ITERATIONS = 3;

/**
 * Convert arbitrary text into a valid workflow slug matching
 * `crates/helix-core/src/workflows/schema.rs::validate_workflow_slug`
 * (`^[a-z0-9]+(-[a-z0-9]+)*$`, max 64 chars).
 */
export function slugifyWorkflowId(raw: string, fallback = "saved-workflow"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const sliced = cleaned.slice(0, MAX_SLUG_LEN).replace(/-+$/g, "");
  return sliced.length > 0 ? sliced : fallback;
}

/**
 * Convert arbitrary text into a valid workflow identifier matching
 * `crates/helix-core/src/workflows/schema.rs::is_valid_identifier`
 * (`^[A-Za-z_][A-Za-z0-9_-]*$`).
 */
export function sanitizeWorkflowIdentifier(raw: string, fallback: string): string {
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
  if (!cleaned) cleaned = fallback;
  if (!/^[a-z_]/i.test(cleaned)) {
    cleaned = `s_${cleaned}`;
  }
  return cleaned.slice(0, 48);
}

function makeUniqueIdentifier(base: string, used: Set<string>): string {
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function humanizeTitleFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function deriveWorkflowName(run: TeamworkRun, explicitName?: string): string {
  if (explicitName && explicitName.trim().length > 0) {
    return explicitName.trim();
  }
  if (run.workflow_slug && run.workflow_slug.trim().length > 0) {
    return humanizeTitleFromSlug(run.workflow_slug.trim());
  }
  const firstLine = (run.goal_prompt || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (firstLine) {
    const clean = firstLine
      .replace(/^#+\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length <= 56) return clean;
    return `${clean.slice(0, 53).trimEnd()}…`;
  }
  return "Saved Teamwork Workflow";
}

function inferCategory(run: TeamworkRun, tasks: TeamworkTask[]): string {
  const haystack = `${run.workflow_slug ?? ""} ${run.goal_prompt} ${tasks.map((t) => `${t.title} ${t.assigned_role}`).join(" ")}`.toLowerCase();
  if (/\b(bug|repro|fix|regression|debug)\b/.test(haystack)) return "debugging";
  if (/\b(review|audit|security)\b/.test(haystack)) return "review";
  if (/\b(release|tag|changelog|deploy)\b/.test(haystack)) return "release";
  if (/\b(pr|pull request|ship|feature)\b/.test(haystack)) return "shipping";
  return "general";
}

function parseDependsOn(task: TeamworkTask): string[] {
  try {
    const parsed: unknown = JSON.parse(task.depends_on_json || "[]");
    if (Array.isArray(parsed)) {
      return parsed
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim());
    }
  } catch {
    // ignore malformed depends_on_json
  }
  return [];
}

/**
 * Pure topological stage layering (mirrors `TeamworkDagGraph::computeDagStages`)
 * without React dependencies.
 */
function computeTaskLayers(tasks: TeamworkTask[]): TeamworkTask[][] {
  if (tasks.length === 0) return [];

  // Preserve explicit compiled stage grouping when all tasks carry stageId/stageIndex.
  const configs = tasks.map((t) => parseWorkflowNodeConfig(t.node_config_json));
  const allHaveStages =
    configs.length > 0 && configs.every((c) => c && c.stageId.length > 0);
  if (allHaveStages) {
    const stageOrder: string[] = [];
    const grouped = new Map<
      string,
      { index: number; tasks: TeamworkTask[] }
    >();
    tasks.forEach((task, idx) => {
      const cfg = configs[idx]!;
      const key = `${cfg.stageIndex}:${cfg.stageId}`;
      if (!grouped.has(key)) {
        grouped.set(key, { index: cfg.stageIndex, tasks: [] });
        stageOrder.push(key);
      }
      grouped.get(key)!.tasks.push(task);
    });
    return stageOrder
      .sort((a, b) => grouped.get(a)!.index - grouped.get(b)!.index)
      .map((key) =>
        grouped
          .get(key)!
          .tasks.slice()
          .sort((a, b) => a.position - b.position),
      );
  }

  const byKey = new Map<string, TeamworkTask>();
  for (const t of tasks) byKey.set(t.task_key, t);

  const stageByKey = new Map<string, number>();
  const visiting = new Set<string>();

  const getStage = (key: string): number => {
    if (stageByKey.has(key)) return stageByKey.get(key)!;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    const task = byKey.get(key);
    let stage = 0;
    if (task) {
      for (const dep of parseDependsOn(task)) {
        if (byKey.has(dep)) {
          stage = Math.max(stage, getStage(dep) + 1);
        }
      }
    }
    visiting.delete(key);
    stageByKey.set(key, stage);
    return stage;
  };

  for (const t of tasks) getStage(t.task_key);

  const maxStage = Math.max(0, ...Array.from(stageByKey.values()));
  const layers: TeamworkTask[][] = Array.from(
    { length: maxStage + 1 },
    () => [],
  );
  for (const t of tasks) {
    const layer = stageByKey.get(t.task_key) ?? 0;
    layers[layer].push(t);
  }
  return layers
    .filter((l) => l.length > 0)
    .map((l) => l.slice().sort((a, b) => a.position - b.position));
}

function taskExperiencedRework(
  task: TeamworkTask,
  notes: TeamworkNote[],
): boolean {
  if ((task.retry_count ?? 0) > 0) return true;
  if (task.rework_feedback && task.rework_feedback.trim().length > 0) {
    return true;
  }
  const keyLower = task.task_key.toLowerCase();
  return notes.some((note) => {
    if (note.kind !== "rework_request") return false;
    if (note.task_id && note.task_id === task.id) return true;
    const contentLower = note.content.toLowerCase();
    return (
      contentLower.includes(`[${keyLower}]`) ||
      new RegExp(`\\b${keyLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(
        contentLower,
      )
    );
  });
}

const ALLOWED_TEMPLATE_ROOTS = new Set(["inputs", "steps", "run", "loop"]);

/**
 * Rewrite stray non-Helix `${{ ... }}` expressions (e.g., GitHub Actions `${{ secrets.TOKEN }}`)
 * from raw Auto-DAG task prose so extracted YAML never triggers `UNKNOWN_TEMPLATE_ROOT`
 * in `crates/helix-core/src/workflows/validator.rs`.
 */
function sanitizeUnknownTemplateExpressions(text: string): string {
  if (!text.includes("${{")) return text;
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (fullMatch, expr: string) => {
    const trimmedExpr = expr.trim();
    const rootMatch = trimmedExpr.match(/^([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (rootMatch && ALLOWED_TEMPLATE_ROOTS.has(rootMatch[1])) {
      return fullMatch;
    }
    return `{{${expr}}}`;
  });
}

function parameterizeText(text: string, goalPrompt: string): string {
  const trimmed = text.trim();
  const goal = goalPrompt.trim();
  if (!trimmed) return "";
  const sanitized = sanitizeUnknownTemplateExpressions(trimmed);
  const sanitizedGoal = sanitizeUnknownTemplateExpressions(goal);
  if (sanitizedGoal.length >= 12 && sanitized.includes(sanitizedGoal)) {
    return sanitized.split(sanitizedGoal).join("${{ inputs.goal }}");
  }
  return sanitized;
}

function buildInputsSpec(run: TeamworkRun): Record<string, WorkflowInputSpec> {
  const inputs: Record<string, WorkflowInputSpec> = {};
  const existingInputs = parseWorkflowInputs(run.workflow_inputs_json);

  let hasGoal = false;
  for (const [rawKey, val] of Object.entries(existingInputs)) {
    const key = sanitizeWorkflowIdentifier(rawKey, "input");
    if (key === "goal") hasGoal = true;
    const label = humanizeTitleFromSlug(key);
    if (typeof val === "boolean") {
      inputs[key] = {
        type: "boolean",
        label,
        default: val,
        required: false,
      };
    } else if (typeof val === "number" && Number.isFinite(val)) {
      inputs[key] = {
        type: "number",
        label,
        default: val,
        required: false,
      };
    } else if (typeof val === "string") {
      const isLong = val.length > 80 || val.includes("\n") || key === "goal";
      inputs[key] = {
        type: isLong ? "text" : "string",
        label,
        placeholder: val.length > 0 && val.length <= 60 ? val : undefined,
        required: key === "goal",
        primary: key === "goal" ? true : undefined,
      };
    }
  }

  if (!hasGoal) {
    inputs.goal = {
      type: "text",
      label: "Goal",
      placeholder:
        "Describe the objective, constraints, and acceptance criteria...",
      required: true,
      primary: true,
    };
  } else {
    inputs.goal = {
      ...inputs.goal,
      type: "text",
      required: true,
      primary: true,
    };
  }

  return inputs;
}

function inferStageName(
  layerTasks: TeamworkTask[],
  layerIndex: number,
  configs: Array<WorkflowNodeConfig | null>,
): string {
  const firstStageName = configs.find((c) => c?.stageName)?.stageName;
  if (firstStageName) return firstStageName;

  if (layerTasks.length === 1) {
    return layerTasks[0].title.trim() || `Stage ${layerIndex + 1}`;
  }

  const kinds = new Set(layerTasks.map((t) => getTaskNodeKind(t)));
  if (kinds.size === 1 && kinds.has("check")) {
    return "Verification Checks";
  }
  if (kinds.size === 1 && kinds.has("human_gate")) {
    return "Approval Gate";
  }

  const roles = Array.from(
    new Set(
      layerTasks
        .map((t) => t.assigned_role.trim())
        .filter(Boolean)
        .map(humanizeTitleFromSlug),
    ),
  );
  if (roles.length === 1) {
    return `Parallel ${roles[0]}`;
  }
  return `Parallel Stage ${layerIndex + 1}`;
}

function buildStepOutputs(
  task: TeamworkTask,
): Record<string, WorkflowOutputField> | undefined {
  const schema = parseTaskOutputSchema(task.output_schema_json);
  if (schema && Object.keys(schema).length > 0) return schema;
  return undefined;
}

/**
 * Splits a persisted config options map into a first-class `model` value and the
 * remaining config options (matching the backend's model option detection,
 * including legacy catalog ids such as `devinVersion`).
 */
function splitModelConfigOptions(
  rawOptions: Record<string, unknown> | null | undefined,
): { model: string | null; configOptions: Record<string, string> | undefined } {
  let model: string | null = null;
  const rest: Record<string, string> = {};
  if (!rawOptions || typeof rawOptions !== "object" || Array.isArray(rawOptions)) {
    return { model, configOptions: undefined };
  }
  for (const [key, value] of Object.entries(rawOptions)) {
    if (typeof value !== "string") continue;
    const trimmedValue = value.trim();
    if (!trimmedValue) continue;
    if (isModelConfigOptionKey(key) && !model) {
      model = trimmedValue;
      continue;
    }
    rest[key] = trimmedValue;
  }
  return {
    model,
    configOptions: Object.keys(rest).length > 0 ? rest : undefined,
  };
}

function convertTaskToWorkflowStep(
  task: TeamworkTask,
  stepId: string,
  cfg: WorkflowNodeConfig | null,
  run: TeamworkRun,
  notes: TeamworkNote[],
  keyToStepId: Map<string, string>,
  convertedReworkStepIds: string[],
  context: ExtractWorkflowContext,
  nonPortableNotes: Set<string>,
): WorkflowStep {
  const kind = getTaskNodeKind(task);
  const title = task.title.trim() || `Step ${stepId}`;
  const parameterizedDesc = parameterizeText(task.description || "", run.goal_prompt);
  const parameterizedCriteria = parameterizeText(
    task.acceptance_criteria || "",
    run.goal_prompt,
  );
  const outputs = buildStepOutputs(task);

  const validStepIds = new Set(keyToStepId.values());
  const remapStepRef = (ref: string | null | undefined): string | undefined => {
    if (!ref) return undefined;
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    const mapped =
      keyToStepId.get(trimmed) ??
      (validStepIds.has(trimmed) ? trimmed : undefined);
    if (!mapped || mapped === stepId) return undefined;
    return mapped;
  };

  if (kind === "check") {
    const expect: CheckExpectation = cfg?.expect ?? "exit_0";
    const command =
      cfg?.command?.trim() ||
      parameterizedDesc ||
      "echo 'Configure shell check command'";
    const remappedFailRoute = remapStepRef(cfg?.onFail?.routeTo);
    const onFail = cfg?.onFail
      ? {
          ...(remappedFailRoute ? { routeTo: remappedFailRoute } : {}),
          ...(cfg.onFail.maxIterations
            ? {
                maxIterations: Math.min(
                  10,
                  Math.max(1, cfg.onFail.maxIterations),
                ),
              }
            : {}),
          ...(cfg.onFail.action ? { action: cfg.onFail.action } : {}),
        }
      : undefined;

    return {
      id: stepId,
      kind: "check",
      title,
      ...(cfg?.when ? { when: cfg.when } : {}),
      command,
      expect,
      ...(expect === "output_matches"
        ? { pattern: cfg?.pattern?.trim() || "PASS" }
        : {}),
      timeoutSeconds:
        cfg?.timeoutSeconds && cfg.timeoutSeconds > 0
          ? cfg.timeoutSeconds
          : 300,
      ...(onFail && Object.keys(onFail).length > 0 ? { onFail } : {}),
    };
  }

  if (kind === "human_gate") {
    const prompt =
      parameterizedDesc ||
      `Review outputs for "${title}" on \${{ inputs.goal }} and approve to continue.`;
    const remappedReworkRoute = remapStepRef(cfg?.actions?.rework?.routeTo);
    const actions = cfg?.actions
      ? {
          ...(cfg.actions.approve ? { approve: cfg.actions.approve } : {}),
          ...(cfg.actions.rework
            ? {
                rework: {
                  ...(cfg.actions.rework.label
                    ? { label: cfg.actions.rework.label }
                    : {}),
                  ...(cfg.actions.rework.next
                    ? { next: cfg.actions.rework.next }
                    : {}),
                  ...(remappedReworkRoute
                    ? { routeTo: remappedReworkRoute }
                    : {}),
                },
              }
            : {}),
          ...(cfg.actions.reject ? { reject: cfg.actions.reject } : {}),
        }
      : {
          approve: { label: "Approve & Continue", next: "continue" },
          reject: { label: "Cancel Run", next: "cancel" },
        };

    return {
      id: stepId,
      kind: "human_gate",
      title,
      ...(cfg?.when ? { when: cfg.when } : {}),
      prompt,
      ...(cfg?.previewArtifacts && cfg.previewArtifacts.length > 0
        ? { previewArtifacts: cfg.previewArtifacts }
        : {}),
      actions,
      timeoutHours:
        cfg?.timeoutHours && cfg.timeoutHours > 0 ? cfg.timeoutHours : 48,
    };
  }

  if (kind === "loop") {
    const maxIterations = Math.min(
      10,
      Math.max(
        1,
        cfg?.maxIterations ??
          task.loop_max_iterations ??
          DEFAULT_LOOP_MAX_ITERATIONS,
      ),
    );
    const evaluatorPrompt =
      cfg?.evaluator?.prompt?.trim() ||
      `Review changes for "${title}" against \${{ inputs.goal }} and return verdict \`pass\` or \`needs_rework\` with concrete findings.`;
    const optimizerPrompt =
      cfg?.optimizer?.prompt?.trim() ||
      `Address every finding reported by the reviewer (Iteration \${{ loop.iteration }}/\${{ loop.maxIterations }}):\n\${{ loop.lastEvaluatorOutputs.findings }}`;

    return {
      id: stepId,
      kind: "loop",
      title,
      ...(cfg?.when ? { when: cfg.when } : {}),
      maxIterations,
      ...(cfg?.passWhen ? { passWhen: cfg.passWhen } : {}),
      onExhausted: cfg?.onExhausted ?? "human_gate",
      evaluator: {
        kind: "agent",
        ...(cfg?.evaluator?.title ? { title: cfg.evaluator.title } : {}),
        role: cfg?.evaluator?.role || "reviewer",
        ...(cfg?.evaluator?.skills && cfg.evaluator.skills.length > 0
          ? { skills: cfg.evaluator.skills }
          : {}),
        useWorktree: cfg?.evaluator?.useWorktree ?? false,
        ...portableLoopAgentFields(
          cfg?.evaluator,
          context,
          nonPortableNotes,
        ),
        ...(cfg?.evaluator?.model
          ? { model: cfg.evaluator.model }
          : {}),
        ...portableTargetNodeFields(
          cfg?.evaluator?.targetNodeId,
          context,
          nonPortableNotes,
        ),
        ...(cfg?.evaluator?.configOptions &&
        Object.keys(cfg.evaluator.configOptions).length > 0
          ? { configOptions: cfg.evaluator.configOptions }
          : {}),
        prompt: evaluatorPrompt,
        outputs:
          cfg?.evaluator?.outputs &&
          Object.keys(cfg.evaluator.outputs).length > 0
            ? cfg.evaluator.outputs
            : {
                ...(outputs ?? {}),
                verdict: {
                  type: "enum",
                  values: ["pass", "needs_rework"],
                  required: true,
                },
                findings: {
                  type: "string_array",
                  required: false,
                },
              },
      },
      optimizer: {
        kind: "agent",
        ...(cfg?.optimizer?.title ? { title: cfg.optimizer.title } : {}),
        role: cfg?.optimizer?.role || task.assigned_role || "implementer",
        ...(cfg?.optimizer?.skills && cfg.optimizer.skills.length > 0
          ? { skills: cfg.optimizer.skills }
          : {}),
        useWorktree: cfg?.optimizer?.useWorktree ?? task.use_worktree,
        ...portableLoopAgentFields(
          cfg?.optimizer,
          context,
          nonPortableNotes,
        ),
        ...(cfg?.optimizer?.model
          ? { model: cfg.optimizer.model }
          : {}),
        ...portableTargetNodeFields(
          cfg?.optimizer?.targetNodeId,
          context,
          nonPortableNotes,
        ),
        ...(cfg?.optimizer?.configOptions &&
        Object.keys(cfg.optimizer.configOptions).length > 0
          ? { configOptions: cfg.optimizer.configOptions }
          : {}),
        prompt: optimizerPrompt,
        ...(cfg?.optimizer?.outputs &&
        Object.keys(cfg.optimizer.outputs).length > 0
          ? { outputs: cfg.optimizer.outputs }
          : {}),
      },
      ...(cfg?.postFixCheck?.command
        ? {
            postFixCheck: {
              kind: "check",
              title: cfg.postFixCheck.title || "Post-Fix Check",
              command: cfg.postFixCheck.command,
              expect: cfg.postFixCheck.expect || "exit_0",
              ...(cfg.postFixCheck.pattern
                ? { pattern: cfg.postFixCheck.pattern }
                : {}),
              ...(cfg.postFixCheck.timeoutSeconds
                ? { timeoutSeconds: cfg.postFixCheck.timeoutSeconds }
                : {}),
              ...(cfg.postFixCheck.targetNodeId
                ? portableTargetNodeFields(
                    cfg.postFixCheck.targetNodeId,
                    context,
                    nonPortableNotes,
                  )
                : {}),
            },
          }
        : {}),
    };
  }

  // Agent step: convert tasks that experienced rework into a bounded Review <-> Fix loop!
  const basePrompt =
    parameterizedDesc ||
    `Complete "${title}" for:\n\${{ inputs.goal }}`;
  const fullPrompt =
    parameterizedCriteria && !basePrompt.includes(parameterizedCriteria)
      ? `${basePrompt}\n\nAcceptance criteria:\n${parameterizedCriteria}`
      : basePrompt;

  if (taskExperiencedRework(task, notes)) {
    convertedReworkStepIds.push(stepId);
    const implRole = task.assigned_role?.trim() || "implementer";
    const taskModelConfig = taskModelAndConfig(task, cfg);
    return {
      id: stepId,
      kind: "loop",
      title: `${title} (Review & Fix Loop)`,
      ...(cfg?.when ? { when: cfg.when } : {}),
      maxIterations: DEFAULT_LOOP_MAX_ITERATIONS,
      onExhausted: "human_gate",
      evaluator: {
        kind: "agent",
        role: "reviewer",
        useWorktree: false,
        prompt: [
          `Review the implementation of "${title}" for \${{ inputs.goal }}.`,
          parameterizedCriteria
            ? `Verify acceptance criteria:\n${parameterizedCriteria}`
            : "Verify correctness, edge cases, and test coverage.",
          "Return verdict `pass` when ready or `needs_rework` with actionable findings.",
        ].join("\n\n"),
        outputs: {
          ...(outputs ?? {}),
          verdict: {
            type: "enum",
            values: ["pass", "needs_rework"],
            required: true,
          },
          findings: {
            type: "string_array",
            required: false,
          },
        },
      },
      optimizer: {
        kind: "agent",
        role: implRole,
        useWorktree: task.use_worktree,
        ...portableBindingFieldsForTask(
          task,
          cfg,
          context,
          nonPortableNotes,
        ),
        ...(taskModelConfig.model ? { model: taskModelConfig.model } : {}),
        ...(taskModelConfig.configOptions
          ? { configOptions: taskModelConfig.configOptions }
          : {}),
        prompt: [
          fullPrompt,
          "",
          "Address every review finding (Iteration ${{ loop.iteration }}/${{ loop.maxIterations }}):",
          "${{ loop.lastEvaluatorOutputs.findings }}",
        ].join("\n"),
      },
    };
  }

  const taskModelConfig = taskModelAndConfig(task, cfg);
  return {
    id: stepId,
    kind: "agent",
    title,
    ...(cfg?.when ? { when: cfg.when } : {}),
    role: task.assigned_role?.trim() || "implementer",
    ...(cfg?.skills && cfg.skills.length > 0 ? { skills: cfg.skills } : {}),
    useWorktree: task.use_worktree,
    ...portableBindingFieldsForTask(
      task,
      cfg,
      context,
      nonPortableNotes,
    ),
    ...(taskModelConfig.model ? { model: taskModelConfig.model } : {}),
    ...(taskModelConfig.configOptions
      ? { configOptions: taskModelConfig.configOptions }
      : {}),
    ...portableTargetNodeFields(
      task.target_node_id,
      context,
      nonPortableNotes,
    ),
    prompt: fullPrompt,
    ...(parameterizedCriteria ? { acceptanceCriteria: parameterizedCriteria } : {}),
    ...(outputs ? { outputs } : {}),
  };
}

/**
 * Deterministically convert any completed Auto-DAG or Workflow Teamwork run
 * into a valid, editable `apiVersion: helix.workflow/v1` YAML template.
 */
export function extractWorkflowFromRun(
  snapshot: ExtractWorkflowRunSnapshot,
  options?: ExtractWorkflowOptions,
  context?: ExtractWorkflowContext,
): ExtractedWorkflowDraft {
  const { run, tasks } = snapshot;
  const notes = snapshot.notes ?? [];
  const portableContext = context ?? {};
  const nonPortableNotes = new Set<string>();

  const name = deriveWorkflowName(run, options?.name);
  const slug = slugifyWorkflowId(
    options?.slug ?? run.workflow_slug ?? name,
    "saved-workflow",
  );
  const category = options?.category?.trim() || inferCategory(run, tasks);

  const runConfig = parseTeamworkRunConfig(run.config_json);
  const hasFallbackPolicy =
    runConfig?.bindingPolicy === "fallback" ||
    tasks.some(
      (task) =>
        parseWorkflowNodeConfig(task.node_config_json)?.bindingPolicy === "fallback",
    );
  const clampedParallel = Math.min(
    8,
    Math.max(1, runConfig?.maxParallelWorkers ?? 3),
  );
  const team: WorkflowTeamDefaults = {
    ...(run.preset_id ? { preset: run.preset_id } : {}),
    maxParallelWorkers: clampedParallel,
    autoMergeWorktrees: runConfig?.autoMergeWorktrees ?? true,
    autoApproveWorkers: runConfig?.autoApproveWorkers ?? true,
  };

  const inputs = buildInputsSpec(run);
  const layers = computeTaskLayers(tasks);

  const usedStageIds = new Set<string>();
  const usedStepIds = new Set<string>();
  const keyToStepId = new Map<string, string>();
  const convertedReworkStepIds: string[] = [];

  // First pass: assign deterministic, valid, globally unique step IDs.
  for (const layer of layers) {
    for (const task of layer) {
      const baseStepId = sanitizeWorkflowIdentifier(
        task.task_key || task.title,
        "step",
      );
      const uniqueStepId = makeUniqueIdentifier(baseStepId, usedStepIds);
      keyToStepId.set(task.task_key, uniqueStepId);
    }
  }

  const stages: WorkflowStage[] = layers.map((layerTasks, layerIndex) => {
    const configs = layerTasks.map((t) =>
      parseWorkflowNodeConfig(t.node_config_json),
    );
    const stageName = inferStageName(layerTasks, layerIndex, configs);
    const rawStageId =
      configs.find((c) => c?.stageId)?.stageId ||
      sanitizeWorkflowIdentifier(stageName, `stage_${layerIndex + 1}`);
    const stageId = makeUniqueIdentifier(
      sanitizeWorkflowIdentifier(rawStageId, `stage_${layerIndex + 1}`),
      usedStageIds,
    );

    const prevLayerKeys = new Set(
      layerIndex > 0 ? layers[layerIndex - 1].map((t) => t.task_key) : [],
    );

    const steps: WorkflowStep[] = layerTasks.map((task, idx) => {
      const stepId = keyToStepId.get(task.task_key)!;
      const step = convertTaskToWorkflowStep(
        task,
        stepId,
        configs[idx],
        run,
        notes,
        keyToStepId,
        convertedReworkStepIds,
        portableContext,
        nonPortableNotes,
      );

      // Keep explicit dependsOn when dependencies differ from the implicit full previous stage.
      const rawDeps = parseDependsOn(task)
        .map((k) => keyToStepId.get(k))
        .filter((id): id is string => Boolean(id) && id !== stepId);

      const isImplicitAllPrev =
        layerIndex === 0
          ? rawDeps.length === 0
          : rawDeps.length === prevLayerKeys.size &&
            parseDependsOn(task).every((k) => prevLayerKeys.has(k));

      if (rawDeps.length > 0 && !isImplicitAllPrev) {
        step.dependsOn = Array.from(new Set(rawDeps));
      }

      return step;
    });

    return {
      id: stageId,
      name: stageName,
      steps,
    };
  });

  // Ensure validator requirement: at least one stage with at least one step.
  if (stages.length === 0) {
    stages.push({
      id: "execute",
      name: "Execute Goal",
      steps: [
        {
          id: "run_task",
          kind: "agent",
          title: "Complete Goal",
          role: "implementer",
          useWorktree: true,
          prompt: "Accomplish the requested goal:\n${{ inputs.goal }}",
        },
      ],
    });
  }

  const invalidRoleKeyReplacements = new Map<string, string>();
  for (const roleConfig of runConfig.roles) {
    const rawKey =
      typeof roleConfig.role === "string" ? roleConfig.role.trim() : "";
    if (!rawKey || WORKFLOW_ROLE_KEY_RE.test(rawKey)) continue;
    const replacement = sanitizeWorkflowIdentifier(rawKey, "role");
    const normalizedRaw = normalizeWorkflowRoleKey(rawKey);
    if (normalizeWorkflowRoleKey(replacement) !== normalizedRaw) {
      invalidRoleKeyReplacements.set(normalizedRaw, replacement);
    }
  }
  remapInvalidRoleKeys(stages, invalidRoleKeyReplacements);
  const referencedRoleKeys = collectReferencedRoleKeys(stages);
  const roles = extractRunRoleBindings(
    runConfig.roles,
    referencedRoleKeys,
    portableContext,
    nonPortableNotes,
  );

  const stageSummary = stages.map((s) => s.name).join(" -> ");
  const definition: WorkflowDefinition = {
    apiVersion: "helix.workflow/v1",
    id: slug,
    name,
    description: `Extracted workflow: ${stageSummary}`,
    version: 1,
    category,
    mode: "strict",
    ...(hasFallbackPolicy ? { bindingPolicy: "fallback" as const } : {}),
    team,
    ...(roles ? { roles } : {}),
    inputs,
    stages,
  };

  const rawYaml = serializeWorkflowDefinitionToYaml(definition);

  return {
    slug,
    name,
    rawYaml,
    definition,
    convertedReworkStepIds,
    isTemplate: true,
    nonPortableNotes: Array.from(nonPortableNotes),
  };
}

// ============================================================================
// Deterministic YAML Serializer for WorkflowDefinition (lossless & serde_yaml safe)
// ============================================================================

// YAML 1.2 plain scalars MUST NOT start with reserved indicator characters
// (`@`, `` ` ``, `+`, `-`, `?`, `:`, `,`, `[`, `]`, `{`, `}`, `#`, `&`, `*`, `!`, `|`, `>`, `'`, `"`, `%`).
const YAML_SAFE_PLAIN_RE = /^[A-Za-z0-9_./][A-Za-z0-9_./\- ]*$/;
const YAML_SAFE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const YAML_RESERVED_WORDS = new Set([
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "null",
  "~",
  ".inf",
  "+.inf",
  "-.inf",
  ".nan",
  "inf",
  "nan",
]);

function formatYamlKey(key: string): string {
  if (
    key.length > 0 &&
    YAML_SAFE_KEY_RE.test(key) &&
    !YAML_RESERVED_WORDS.has(key.toLowerCase())
  ) {
    return key;
  }
  return JSON.stringify(key);
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  const str = String(value).replace(/\r\n?/g, "\n");
  if (str.length === 0) return '""';
  const lower = str.toLowerCase();
  const isNumericLike =
    /^[+-]?(\d+(\.\d+)?([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?|0x[0-9a-f]+|0o[0-7]+|0b[01]+)$/i.test(
      str,
    );
  const hasLeadingOrTrailingSpace = str.trim() !== str;
  const hasControlChars = /[\x00-\x1f\x7f]/.test(str);
  if (
    !hasLeadingOrTrailingSpace &&
    !hasControlChars &&
    !YAML_RESERVED_WORDS.has(lower) &&
    !isNumericLike &&
    YAML_SAFE_PLAIN_RE.test(str) &&
    !str.includes(": ") &&
    !str.endsWith(":") &&
    !str.includes(" #") &&
    !str.includes("${{") &&
    !str.startsWith("-") &&
    !str.startsWith("+")
  ) {
    return str;
  }
  return JSON.stringify(str);
}

function pushYamlField(
  lines: string[],
  indent: number,
  key: string,
  value: unknown,
): void {
  if (value === undefined || value === null) return;
  const pad = " ".repeat(indent);
  const formattedKey = formatYamlKey(key);

  if (typeof value === "string") {
    const normalized = value.replace(/\r\n?/g, "\n");
    if (normalized.includes("\n")) {
      // If string contains non-printable control chars (other than newline), fall back to JSON double-quoted scalar.
      if (/[\x00-\x08\x0b-\x1f\x7f]/.test(normalized)) {
        lines.push(`${pad}${formattedKey}: ${JSON.stringify(normalized)}`);
        return;
      }
      const splitLines = normalized.split("\n");
      const firstNonEmpty = splitLines.find((line) => line.length > 0);
      const needsExplicitIndent =
        firstNonEmpty !== undefined && /^[ \t]/.test(firstNonEmpty);
      const hasTrailingNewline = normalized.endsWith("\n");
      const blockHeader = needsExplicitIndent
        ? hasTrailingNewline
          ? "|2"
          : "|2-"
        : "|";
      lines.push(`${pad}${formattedKey}: ${blockHeader}`);
      const contentLines =
        needsExplicitIndent && hasTrailingNewline
          ? splitLines.slice(0, -1)
          : splitLines;
      for (const line of contentLines) {
        lines.push(line.length > 0 ? `${pad}  ${line}` : "");
      }
      return;
    }
    lines.push(`${pad}${formattedKey}: ${formatYamlScalar(normalized)}`);
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return;
    if (
      value.every(
        (item) =>
          typeof item === "string" ||
          typeof item === "number" ||
          typeof item === "boolean",
      ) &&
      value.length <= 5 &&
      value.every(
        (item) =>
          !String(item).replace(/\r\n?/g, "\n").includes("\n") &&
          String(item).length < 40,
      )
    ) {
      lines.push(
        `${pad}${formattedKey}: [${value.map((item) => formatYamlScalar(item)).join(", ")}]`,
      );
      return;
    }
    lines.push(`${pad}${formattedKey}:`);
    for (const item of value) {
      lines.push(`${pad}  - ${formatYamlScalar(item)}`);
    }
    return;
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined && v !== null,
    );
    if (entries.length === 0) return;
    lines.push(`${pad}${formattedKey}:`);
    for (const [childKey, childVal] of entries) {
      pushYamlField(lines, indent + 2, childKey, childVal);
    }
    return;
  }

  lines.push(`${pad}${formattedKey}: ${formatYamlScalar(value)}`);
}

function serializeOutputsMap(
  lines: string[],
  indent: number,
  outputs: Record<string, WorkflowOutputField> | undefined,
): void {
  if (!outputs) return;
  const entries = Object.entries(outputs);
  if (entries.length === 0) return;
  const pad = " ".repeat(indent);
  lines.push(`${pad}outputs:`);
  for (const [fieldName, field] of entries) {
    lines.push(`${pad}  ${formatYamlKey(fieldName)}:`);
    pushYamlField(lines, indent + 4, "type", field.type);
    if (field.values && field.values.length > 0) {
      pushYamlField(lines, indent + 4, "values", field.values);
    }
    if (field.required !== undefined) {
      pushYamlField(lines, indent + 4, "required", field.required);
    }
    if (field.description) {
      pushYamlField(lines, indent + 4, "description", field.description);
    }
  }
}

function serializeStep(lines: string[], indent: number, step: WorkflowStep): void {
  const pad = " ".repeat(indent);
  const inner = indent + 2;
  lines.push(`${pad}- id: ${formatYamlScalar(step.id)}`);
  pushYamlField(lines, inner, "kind", step.kind);
  pushYamlField(lines, inner, "title", step.title);
  if (step.when) pushYamlField(lines, inner, "when", step.when);
  if (step.dependsOn && step.dependsOn.length > 0) {
    pushYamlField(lines, inner, "dependsOn", step.dependsOn);
  }

  if (step.kind === "agent") {
    if (step.role) pushYamlField(lines, inner, "role", step.role);
    if (step.skills && step.skills.length > 0) {
      pushYamlField(lines, inner, "skills", step.skills);
    }
    if (step.useWorktree !== undefined && step.useWorktree !== null) {
      pushYamlField(lines, inner, "useWorktree", step.useWorktree);
    }
    if (step.agentConnectionId) {
      pushYamlField(lines, inner, "agentConnectionId", step.agentConnectionId);
    }
    if (step.agentKind?.trim()) {
      pushYamlField(lines, inner, "agentKind", step.agentKind);
    }
    if (step.agentName?.trim()) {
      pushYamlField(lines, inner, "agentName", step.agentName);
    }
    if (step.model?.trim()) {
      pushYamlField(lines, inner, "model", step.model);
    }
    if (step.targetNodeId) {
      pushYamlField(lines, inner, "targetNodeId", step.targetNodeId);
    }
    if (step.targetNodeName?.trim()) {
      pushYamlField(lines, inner, "targetNodeName", step.targetNodeName);
    }
    if (step.configOptions && Object.keys(step.configOptions).length > 0) {
      pushYamlField(lines, inner, "configOptions", step.configOptions);
    }
    if (step.prompt) pushYamlField(lines, inner, "prompt", step.prompt);
    if (step.acceptanceCriteria) {
      pushYamlField(lines, inner, "acceptanceCriteria", step.acceptanceCriteria);
    }
    serializeOutputsMap(lines, inner, step.outputs);
    return;
  }

  if (step.kind === "check") {
    if (step.command) pushYamlField(lines, inner, "command", step.command);
    if (step.expect) pushYamlField(lines, inner, "expect", step.expect);
    if (step.pattern) pushYamlField(lines, inner, "pattern", step.pattern);
    if (step.timeoutSeconds) {
      pushYamlField(lines, inner, "timeoutSeconds", step.timeoutSeconds);
    }
    if (step.targetNodeId) {
      pushYamlField(lines, inner, "targetNodeId", step.targetNodeId);
    }
    if (step.targetNodeName?.trim()) {
      pushYamlField(lines, inner, "targetNodeName", step.targetNodeName);
    }
    if (step.onFail) {
      pushYamlField(lines, inner, "onFail", step.onFail);
    }
    return;
  }

  if (step.kind === "human_gate") {
    if (step.prompt) pushYamlField(lines, inner, "prompt", step.prompt);
    if (step.previewArtifacts && step.previewArtifacts.length > 0) {
      pushYamlField(lines, inner, "previewArtifacts", step.previewArtifacts);
    }
    if (step.actions) {
      pushYamlField(lines, inner, "actions", step.actions);
    }
    if (step.timeoutHours) {
      pushYamlField(lines, inner, "timeoutHours", step.timeoutHours);
    }
    return;
  }

  if (step.kind === "loop") {
    // Parent loop binding fields are inherited by both evaluator and optimizer;
    // preserve them through visual edits and "Format YAML" round-trips.
    if (step.role) pushYamlField(lines, inner, "role", step.role);
    if (step.skills && step.skills.length > 0) {
      pushYamlField(lines, inner, "skills", step.skills);
    }
    if (step.useWorktree !== undefined && step.useWorktree !== null) {
      pushYamlField(lines, inner, "useWorktree", step.useWorktree);
    }
    if (step.agentConnectionId) {
      pushYamlField(lines, inner, "agentConnectionId", step.agentConnectionId);
    }
    if (step.agentKind?.trim()) {
      pushYamlField(lines, inner, "agentKind", step.agentKind);
    }
    if (step.agentName?.trim()) {
      pushYamlField(lines, inner, "agentName", step.agentName);
    }
    if (step.model?.trim()) {
      pushYamlField(lines, inner, "model", step.model);
    }
    if (step.targetNodeId) {
      pushYamlField(lines, inner, "targetNodeId", step.targetNodeId);
    }
    if (step.targetNodeName?.trim()) {
      pushYamlField(lines, inner, "targetNodeName", step.targetNodeName);
    }
    if (step.configOptions && Object.keys(step.configOptions).length > 0) {
      pushYamlField(lines, inner, "configOptions", step.configOptions);
    }
    if (step.maxIterations) {
      pushYamlField(lines, inner, "maxIterations", step.maxIterations);
    }
    if (step.passWhen) {
      pushYamlField(lines, inner, "passWhen", step.passWhen);
    }
    if (step.onExhausted) {
      pushYamlField(lines, inner, "onExhausted", step.onExhausted);
    }
    if (step.evaluator) {
      lines.push(`${" ".repeat(inner)}evaluator:`);
      pushYamlField(lines, inner + 2, "kind", step.evaluator.kind ?? "agent");
      if (step.evaluator.title) {
        pushYamlField(lines, inner + 2, "title", step.evaluator.title);
      }
      if (step.evaluator.role) {
        pushYamlField(lines, inner + 2, "role", step.evaluator.role);
      }
      if (step.evaluator.skills && step.evaluator.skills.length > 0) {
        pushYamlField(lines, inner + 2, "skills", step.evaluator.skills);
      }
      if (
        step.evaluator.useWorktree !== undefined &&
        step.evaluator.useWorktree !== null
      ) {
        pushYamlField(
          lines,
          inner + 2,
          "useWorktree",
          step.evaluator.useWorktree,
        );
      }
      if (step.evaluator.agentConnectionId) {
        pushYamlField(
          lines,
          inner + 2,
          "agentConnectionId",
          step.evaluator.agentConnectionId,
        );
      }
      if (step.evaluator.agentKind?.trim()) {
        pushYamlField(lines, inner + 2, "agentKind", step.evaluator.agentKind);
      }
      if (step.evaluator.agentName?.trim()) {
        pushYamlField(lines, inner + 2, "agentName", step.evaluator.agentName);
      }
      if (step.evaluator.model?.trim()) {
        pushYamlField(lines, inner + 2, "model", step.evaluator.model);
      }
      if (step.evaluator.targetNodeId) {
        pushYamlField(
          lines,
          inner + 2,
          "targetNodeId",
          step.evaluator.targetNodeId,
        );
      }
      if (step.evaluator.targetNodeName?.trim()) {
        pushYamlField(
          lines,
          inner + 2,
          "targetNodeName",
          step.evaluator.targetNodeName,
        );
      }
      if (
        step.evaluator.configOptions &&
        Object.keys(step.evaluator.configOptions).length > 0
      ) {
        pushYamlField(
          lines,
          inner + 2,
          "configOptions",
          step.evaluator.configOptions,
        );
      }
      pushYamlField(lines, inner + 2, "prompt", step.evaluator.prompt);
      serializeOutputsMap(lines, inner + 2, step.evaluator.outputs);
    }
    if (step.optimizer) {
      lines.push(`${" ".repeat(inner)}optimizer:`);
      pushYamlField(lines, inner + 2, "kind", step.optimizer.kind ?? "agent");
      if (step.optimizer.title) {
        pushYamlField(lines, inner + 2, "title", step.optimizer.title);
      }
      if (step.optimizer.role) {
        pushYamlField(lines, inner + 2, "role", step.optimizer.role);
      }
      if (step.optimizer.skills && step.optimizer.skills.length > 0) {
        pushYamlField(lines, inner + 2, "skills", step.optimizer.skills);
      }
      if (
        step.optimizer.useWorktree !== undefined &&
        step.optimizer.useWorktree !== null
      ) {
        pushYamlField(
          lines,
          inner + 2,
          "useWorktree",
          step.optimizer.useWorktree,
        );
      }
      if (step.optimizer.agentConnectionId) {
        pushYamlField(
          lines,
          inner + 2,
          "agentConnectionId",
          step.optimizer.agentConnectionId,
        );
      }
      if (step.optimizer.agentKind?.trim()) {
        pushYamlField(lines, inner + 2, "agentKind", step.optimizer.agentKind);
      }
      if (step.optimizer.agentName?.trim()) {
        pushYamlField(lines, inner + 2, "agentName", step.optimizer.agentName);
      }
      if (step.optimizer.model?.trim()) {
        pushYamlField(lines, inner + 2, "model", step.optimizer.model);
      }
      if (step.optimizer.targetNodeId) {
        pushYamlField(
          lines,
          inner + 2,
          "targetNodeId",
          step.optimizer.targetNodeId,
        );
      }
      if (step.optimizer.targetNodeName?.trim()) {
        pushYamlField(
          lines,
          inner + 2,
          "targetNodeName",
          step.optimizer.targetNodeName,
        );
      }
      if (
        step.optimizer.configOptions &&
        Object.keys(step.optimizer.configOptions).length > 0
      ) {
        pushYamlField(
          lines,
          inner + 2,
          "configOptions",
          step.optimizer.configOptions,
        );
      }
      pushYamlField(lines, inner + 2, "prompt", step.optimizer.prompt);
      serializeOutputsMap(lines, inner + 2, step.optimizer.outputs);
    }
    if (step.postFixCheck) {
      lines.push(`${" ".repeat(inner)}postFixCheck:`);
      pushYamlField(
        lines,
        inner + 2,
        "kind",
        step.postFixCheck.kind ?? "check",
      );
      if (step.postFixCheck.title) {
        pushYamlField(lines, inner + 2, "title", step.postFixCheck.title);
      }
      pushYamlField(lines, inner + 2, "command", step.postFixCheck.command);
      if (step.postFixCheck.expect) {
        pushYamlField(lines, inner + 2, "expect", step.postFixCheck.expect);
      }
      if (step.postFixCheck.pattern) {
        pushYamlField(lines, inner + 2, "pattern", step.postFixCheck.pattern);
      }
      if (step.postFixCheck.timeoutSeconds) {
        pushYamlField(
          lines,
          inner + 2,
          "timeoutSeconds",
          step.postFixCheck.timeoutSeconds,
        );
      }
      if (step.postFixCheck.targetNodeId) {
        pushYamlField(
          lines,
          inner + 2,
          "targetNodeId",
          step.postFixCheck.targetNodeId,
        );
      }
      if (step.postFixCheck.targetNodeName?.trim()) {
        pushYamlField(
          lines,
          inner + 2,
          "targetNodeName",
          step.postFixCheck.targetNodeName,
        );
      }
    }
  }
}

/**
 * Serialize a `WorkflowDefinition` into clean, Git-diff-friendly `helix.workflow/v1` YAML.
 */
export function serializeWorkflowDefinitionToYaml(
  definition: WorkflowDefinition,
): string {
  const lines: string[] = [];

  pushYamlField(lines, 0, "apiVersion", definition.apiVersion || "helix.workflow/v1");
  pushYamlField(lines, 0, "id", definition.id);
  pushYamlField(lines, 0, "name", definition.name);
  pushYamlField(lines, 0, "description", definition.description);
  pushYamlField(lines, 0, "version", definition.version || 1);
  pushYamlField(lines, 0, "category", definition.category || "general");
  pushYamlField(lines, 0, "mode", definition.mode || "strict");
  if (definition.bindingPolicy === "fallback") {
    pushYamlField(lines, 0, "bindingPolicy", "fallback");
  }

  if (definition.team) {
    lines.push("");
    pushYamlField(lines, 0, "team", definition.team);
  }

  if (definition.roles && Object.keys(definition.roles).length > 0) {
    const roleLines: string[] = [];
    for (const [roleKey, binding] of Object.entries(definition.roles)) {
      if (!binding) continue;
      const agentRef =
        typeof binding.agentConnectionId === "string" &&
        binding.agentConnectionId.trim()
          ? binding.agentConnectionId
          : "";
      const agentKind =
        typeof binding.agentKind === "string" && binding.agentKind.trim()
          ? binding.agentKind.trim()
          : "";
      const agentName =
        typeof binding.agentName === "string" && binding.agentName.trim()
          ? binding.agentName.trim()
          : "";
      const model =
        typeof binding.model === "string" && binding.model.trim()
          ? binding.model
          : "";
      const configOptions: Record<string, string> = {};
      for (const [key, value] of Object.entries(binding.configOptions ?? {})) {
        if (key.trim() && typeof value === "string" && value.trim()) {
          configOptions[key] = value;
        }
      }
      if (
        !agentRef &&
        !agentKind &&
        !agentName &&
        !model &&
        Object.keys(configOptions).length === 0
      ) {
        continue;
      }
      roleLines.push(`  ${formatYamlKey(roleKey)}:`);
      if (agentRef) {
        pushYamlField(roleLines, 4, "agentConnectionId", agentRef);
      }
      if (agentKind) {
        pushYamlField(roleLines, 4, "agentKind", agentKind);
      }
      if (agentName) {
        pushYamlField(roleLines, 4, "agentName", agentName);
      }
      if (model) {
        pushYamlField(roleLines, 4, "model", model);
      }
      if (Object.keys(configOptions).length > 0) {
        pushYamlField(roleLines, 4, "configOptions", configOptions);
      }
    }
    if (roleLines.length > 0) {
      lines.push("");
      lines.push("roles:");
      lines.push(...roleLines);
    }
  }

  if (definition.inputs && Object.keys(definition.inputs).length > 0) {
    lines.push("");
    lines.push("inputs:");
    for (const [key, spec] of Object.entries(definition.inputs)) {
      lines.push(`  ${formatYamlKey(key)}:`);
      pushYamlField(lines, 4, "type", spec.type);
      if (spec.label) pushYamlField(lines, 4, "label", spec.label);
      if (spec.placeholder) {
        pushYamlField(lines, 4, "placeholder", spec.placeholder);
      }
      if (spec.description) {
        pushYamlField(lines, 4, "description", spec.description);
      }
      if (spec.values && spec.values.length > 0) {
        pushYamlField(lines, 4, "values", spec.values);
      }
      if (spec.default !== undefined && spec.default !== null) {
        pushYamlField(lines, 4, "default", spec.default);
      }
      if (spec.required !== undefined) {
        pushYamlField(lines, 4, "required", spec.required);
      }
      if (spec.primary) {
        pushYamlField(lines, 4, "primary", true);
      }
    }
  }

  if (Array.isArray(definition.triggers)) {
    if (definition.triggers.length > 0) {
      lines.push("");
      lines.push("triggers:");
      for (const trig of definition.triggers) {
        lines.push(`  - type: ${formatYamlScalar(trig.type)}`);
        if (trig.label) pushYamlField(lines, 4, "label", trig.label);
        if (trig.cron) pushYamlField(lines, 4, "cron", trig.cron);
        if (trig.inputsMap && Object.keys(trig.inputsMap).length > 0) {
          pushYamlField(lines, 4, "inputsMap", trig.inputsMap);
        }
      }
    }
  } else if (
    definition.triggers &&
    (definition.triggers.webhook ||
      (definition.triggers.items && definition.triggers.items.length > 0))
  ) {
    lines.push("");
    lines.push("triggers:");
    if (definition.triggers.webhook) {
      pushYamlField(lines, 2, "webhook", definition.triggers.webhook);
    }
    if (definition.triggers.items && definition.triggers.items.length > 0) {
      lines.push("  items:");
      for (const trig of definition.triggers.items) {
        lines.push(`    - type: ${formatYamlScalar(trig.type)}`);
        if (trig.label) pushYamlField(lines, 6, "label", trig.label);
        if (trig.cron) pushYamlField(lines, 6, "cron", trig.cron);
        if (trig.inputsMap && Object.keys(trig.inputsMap).length > 0) {
          pushYamlField(lines, 6, "inputsMap", trig.inputsMap);
        }
      }
    }
  }

  lines.push("");
  lines.push("stages:");
  for (let i = 0; i < definition.stages.length; i += 1) {
    const stage = definition.stages[i];
    if (i > 0) lines.push("");
    lines.push(`  - id: ${formatYamlScalar(stage.id)}`);
    pushYamlField(lines, 4, "name", stage.name);
    if (stage.description) {
      pushYamlField(lines, 4, "description", stage.description);
    }
    lines.push("    steps:");
    for (let j = 0; j < stage.steps.length; j += 1) {
      if (j > 0) lines.push("");
      serializeStep(lines, 6, stage.steps[j]);
    }
  }

  return `${lines.join("\n")}\n`;
}
