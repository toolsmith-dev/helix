import type {
  AgentConnection,
  CheckExpectation,
  TeamPreset,
  TeamRoleConfig,
  WorkflowBindingPolicy,
  WorkflowDefinition,
  WorkflowMode,
  WorkflowOutputField,
  WorkflowRoleBinding,
  WorkflowStage,
  WorkflowStep,
  WorkflowStepKind,
  WorkerNode,
} from "../../types";
import {
  sanitizeWorkflowIdentifier,
  slugifyWorkflowId,
} from "../../utils/extractWorkflowFromRun";
import {
  buildPortableAgentRef,
  findAgentConnectionByRef,
  findWorkflowRoleBindingKey,
  findWorkerNodeByRef,
  isUuidShaped,
  sanitizeRoleBinding,
} from "./workflowAgentBinding";

export interface SelectedStepLocation {
  stageIndex: number;
  stepIndex: number;
  stage: WorkflowStage;
  step: WorkflowStep;
}

export interface ContractDisplayRow {
  direction: "in" | "out";
  name: string;
  detail: string;
  required?: boolean;
}

export const STANDARD_WORKFLOW_ROLES: Array<{ value: string; name: string }> = [
  { value: "architect", name: "Architect" },
  { value: "planner", name: "Planner" },
  { value: "implementer", name: "Implementer" },
  { value: "frontend_engineer", name: "Frontend Engineer" },
  { value: "backend_engineer", name: "Backend Engineer" },
  { value: "reviewer", name: "Reviewer" },
  { value: "qa", name: "QA Engineer" },
  { value: "release", name: "Release Assistant" },
];

export function cloneWorkflowDefinition(
  def: WorkflowDefinition,
): WorkflowDefinition {
  return JSON.parse(JSON.stringify(def)) as WorkflowDefinition;
}

export function createStarterWorkflowDefinition(options?: {
  slug?: string | null;
  title?: string | null;
}): WorkflowDefinition {
  const name = options?.title?.trim() || "New Team Pipeline";
  const slug = slugifyWorkflowId(options?.slug || name, "new-workflow");
  return {
    apiVersion: "helix.workflow/v1",
    id: slug,
    name,
    description: "Structured stage pipeline with deterministic verification.",
    version: 1,
    category: "general",
    mode: "strict",
    team: {
      maxParallelWorkers: 2,
      autoMergeWorktrees: true,
      autoApproveWorkers: true,
    },
    inputs: {
      goal: {
        type: "text",
        label: "Goal",
        placeholder: "Describe the objective and acceptance criteria...",
        required: true,
        primary: true,
      },
    },
    stages: [
      {
        id: "plan",
        name: "Spec & Plan",
        steps: [
          {
            id: "spec",
            kind: "agent",
            title: "Architect · Spec & Plan",
            role: "architect",
            useWorktree: false,
            prompt:
              "Analyze ${{ inputs.goal }} and produce a clear technical implementation plan and test matrix.",
            outputs: {
              plan_path: {
                type: "file_path",
                required: true,
              },
            },
          },
        ],
      },
      {
        id: "implement",
        name: "Implement",
        steps: [
          {
            id: "impl",
            kind: "agent",
            title: "Implement Changes",
            role: "implementer",
            useWorktree: true,
            prompt:
              "Implement the approved plan from ${{ steps.spec.outputs.plan_path }} with unit test coverage.",
            outputs: {
              changed_files: {
                type: "string_array",
                required: false,
              },
            },
          },
        ],
      },
      {
        id: "verify",
        name: "Verify",
        steps: [
          {
            id: "check_build",
            kind: "check",
            title: "Verify Build & Tests",
            command: "pnpm test && pnpm run build",
            expect: "exit_0",
            timeoutSeconds: 300,
            onFail: {
              routeTo: "impl",
              maxIterations: 2,
            },
          },
        ],
      },
    ],
  };
}

export function collectStepIds(def: WorkflowDefinition | null): string[] {
  if (!def) return [];
  const ids: string[] = [];
  for (const stage of def.stages) {
    for (const step of stage.steps) {
      if (step.id) ids.push(step.id);
    }
  }
  return ids;
}

export function findStepById(
  def: WorkflowDefinition | null,
  stepId: string | null,
): SelectedStepLocation | null {
  if (!def || !stepId) return null;
  for (let stageIndex = 0; stageIndex < def.stages.length; stageIndex += 1) {
    const stage = def.stages[stageIndex];
    for (let stepIndex = 0; stepIndex < stage.steps.length; stepIndex += 1) {
      const step = stage.steps[stepIndex];
      if (step.id === stepId) {
        return { stageIndex, stepIndex, stage, step };
      }
    }
  }
  return null;
}

export function getFirstStepId(def: WorkflowDefinition | null): string | null {
  if (!def) return null;
  for (const stage of def.stages) {
    if (stage.steps.length > 0) return stage.steps[0].id;
  }
  return null;
}

function makeUniqueId(base: string, existing: Set<string>): string {
  let candidate = sanitizeWorkflowIdentifier(base, "step");
  let idx = 2;
  while (existing.has(candidate)) {
    candidate = `${sanitizeWorkflowIdentifier(base, "step")}_${idx}`;
    idx += 1;
  }
  return candidate;
}

export function createDefaultStepForKind(
  kind: WorkflowStepKind,
  id: string,
  title?: string,
): WorkflowStep {
  if (kind === "check") {
    return {
      id,
      kind: "check",
      title: title || "Verify Build & Tests",
      command: "pnpm test",
      expect: "exit_0",
      timeoutSeconds: 300,
    };
  }
  if (kind === "human_gate") {
    return {
      id,
      kind: "human_gate",
      title: title || "Human Approval Gate",
      prompt:
        "Review stage outputs for ${{ inputs.goal }} and approve to proceed.",
      actions: {
        approve: { label: "Approve & Continue", next: "continue" },
        reject: { label: "Abort Run", next: "cancel" },
      },
      timeoutHours: 48,
    };
  }
  if (kind === "loop") {
    return {
      id,
      kind: "loop",
      title: title || "Review ⇄ Fix Loop",
      maxIterations: 3,
      onExhausted: "human_gate",
      evaluator: {
        kind: "agent",
        role: "reviewer",
        useWorktree: false,
        prompt:
          "Review the changes against ${{ inputs.goal }} and return verdict `pass` or `needs_rework` with actionable findings.",
        outputs: {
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
        role: "implementer",
        useWorktree: true,
        prompt:
          "Fix every finding reported by the reviewer (Iteration ${{ loop.iteration }}/${{ loop.maxIterations }}):\n${{ loop.lastEvaluatorOutputs.findings }}",
      },
    };
  }
  return {
    id,
    kind: "agent",
    title: title || "Agent Task",
    role: "implementer",
    useWorktree: true,
    prompt: "Complete this stage for ${{ inputs.goal }}.",
  };
}

export function convertStepKind(
  step: WorkflowStep,
  nextKind: WorkflowStepKind,
): WorkflowStep {
  if (step.kind === nextKind) return step;
  const fresh = createDefaultStepForKind(nextKind, step.id, step.title);
  if (step.when) fresh.when = step.when;
  if (step.dependsOn && step.dependsOn.length > 0) {
    fresh.dependsOn = [...step.dependsOn];
  }
  if (step.targetNodeId && (nextKind === "agent" || nextKind === "check")) {
    fresh.targetNodeId = step.targetNodeId;
  }
  return fresh;
}

export function addStageToDefinition(
  def: WorkflowDefinition,
  kind: WorkflowStepKind = "agent",
): { definition: WorkflowDefinition; createdStepId: string } {
  const next = cloneWorkflowDefinition(def);
  const usedStageIds = new Set(next.stages.map((s) => s.id));
  const usedStepIds = new Set(collectStepIds(next));
  const stageNum = next.stages.length + 1;
  const stageId = makeUniqueId(`stage_${stageNum}`, usedStageIds);
  const stepBase =
    kind === "check"
      ? "check"
      : kind === "human_gate"
        ? "approve"
        : kind === "loop"
          ? "review_fix"
          : `step_${stageNum}`;
  const stepId = makeUniqueId(stepBase, usedStepIds);
  const stageName =
    kind === "check"
      ? "Auto Check"
      : kind === "human_gate"
        ? "Sign-Off"
        : kind === "loop"
          ? "Quality Loop"
          : `Stage ${stageNum}`;
  const step = createDefaultStepForKind(kind, stepId);
  next.stages.push({
    id: stageId,
    name: stageName,
    steps: [step],
  });
  return { definition: next, createdStepId: stepId };
}

export function addParallelStepToStage(
  def: WorkflowDefinition,
  stageIndex: number,
  kind: WorkflowStepKind = "agent",
): { definition: WorkflowDefinition; createdStepId: string } | null {
  if (stageIndex < 0 || stageIndex >= def.stages.length) return null;
  const next = cloneWorkflowDefinition(def);
  const usedStepIds = new Set(collectStepIds(next));
  const stage = next.stages[stageIndex];
  const stepId = makeUniqueId(
    `${stage.id}_${stage.steps.length + 1}`,
    usedStepIds,
  );
  const step = createDefaultStepForKind(
    kind,
    stepId,
    `Lane ${stage.steps.length + 1}`,
  );
  stage.steps.push(step);
  return { definition: next, createdStepId: stepId };
}

export function removeStepFromDefinition(
  def: WorkflowDefinition,
  stageIndex: number,
  stepIndex: number,
): WorkflowDefinition {
  const next = cloneWorkflowDefinition(def);
  const stage = next.stages[stageIndex];
  if (!stage) return next;
  stage.steps.splice(stepIndex, 1);
  if (stage.steps.length === 0 && next.stages.length > 1) {
    next.stages.splice(stageIndex, 1);
  }
  return next;
}

export function removeStageFromDefinition(
  def: WorkflowDefinition,
  stageIndex: number,
): WorkflowDefinition {
  const next = cloneWorkflowDefinition(def);
  if (next.stages.length <= 1) return next;
  next.stages.splice(stageIndex, 1);
  return next;
}

export function moveStageInDefinition(
  def: WorkflowDefinition,
  stageIndex: number,
  direction: -1 | 1,
): WorkflowDefinition {
  const targetIndex = stageIndex + direction;
  if (targetIndex < 0 || targetIndex >= def.stages.length) return def;
  const next = cloneWorkflowDefinition(def);
  const [moved] = next.stages.splice(stageIndex, 1);
  next.stages.splice(targetIndex, 0, moved);
  return next;
}

export function updateStepInDefinition(
  def: WorkflowDefinition,
  stageIndex: number,
  stepIndex: number,
  updater: (step: WorkflowStep) => WorkflowStep,
): WorkflowDefinition {
  const next = cloneWorkflowDefinition(def);
  const stage = next.stages[stageIndex];
  if (!stage || !stage.steps[stepIndex]) return next;
  stage.steps[stepIndex] = updater(stage.steps[stepIndex]);
  return next;
}

export function updateStageNameInDefinition(
  def: WorkflowDefinition,
  stageIndex: number,
  name: string,
): WorkflowDefinition {
  const next = cloneWorkflowDefinition(def);
  if (!next.stages[stageIndex]) return next;
  next.stages[stageIndex].name = name;
  return next;
}

export function updateRoleBindingInDefinition(
  def: WorkflowDefinition,
  roleKey: string,
  binding: WorkflowRoleBinding | null,
): WorkflowDefinition {
  const next = cloneWorkflowDefinition(def);
  const existingKey = findWorkflowRoleBindingKey(next.roles, roleKey);
  const targetKey = existingKey ?? roleKey.trim();
  if (!targetKey) return next;
  const nextRoles: Record<string, WorkflowRoleBinding> = {
    ...(next.roles ?? {}),
  };
  const cleaned = binding ? sanitizeRoleBinding(binding) : null;
  if (cleaned) {
    nextRoles[targetKey] = cleaned;
  } else {
    delete nextRoles[targetKey];
  }
  if (Object.keys(nextRoles).length > 0) {
    next.roles = nextRoles;
  } else {
    delete next.roles;
  }
  return next;
}

export function updateWorkflowMeta(
  def: WorkflowDefinition,
  patch: {
    id?: string;
    name?: string;
    mode?: WorkflowMode;
    bindingPolicy?: WorkflowBindingPolicy | null;
    preset?: string | null;
    maxParallelWorkers?: number;
    defaultAgentConnectionId?: string | null;
    defaultAgentKind?: string | null;
    defaultAgentName?: string | null;
    defaultModel?: string | null;
    defaultConfigOptions?: Record<string, string> | null;
  },
): WorkflowDefinition {
  const next = cloneWorkflowDefinition(def);
  if (patch.id !== undefined) next.id = patch.id;
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.mode !== undefined) next.mode = patch.mode;
  if (patch.bindingPolicy !== undefined) {
    if (patch.bindingPolicy === "fallback") {
      next.bindingPolicy = "fallback";
    } else {
      delete next.bindingPolicy;
    }
  }
  const hasTeamPatch =
    patch.preset !== undefined ||
    patch.maxParallelWorkers !== undefined ||
    patch.defaultAgentConnectionId !== undefined ||
    patch.defaultAgentKind !== undefined ||
    patch.defaultAgentName !== undefined ||
    patch.defaultModel !== undefined ||
    patch.defaultConfigOptions !== undefined;
  if (hasTeamPatch) {
    next.team = { ...(next.team ?? {}) };
    if (patch.preset !== undefined) {
      if (patch.preset) {
        next.team.preset = patch.preset;
      } else {
        delete next.team.preset;
      }
    }
    if (patch.maxParallelWorkers !== undefined) {
      next.team.maxParallelWorkers = Math.min(
        8,
        Math.max(1, Math.round(patch.maxParallelWorkers)),
      );
    }
    if (patch.defaultAgentConnectionId !== undefined) {
      const value = patch.defaultAgentConnectionId?.trim();
      if (value) next.team.defaultAgentConnectionId = value;
      else delete next.team.defaultAgentConnectionId;
    }
    if (patch.defaultAgentKind !== undefined) {
      const value = patch.defaultAgentKind?.trim();
      if (value) next.team.defaultAgentKind = value;
      else delete next.team.defaultAgentKind;
    }
    if (patch.defaultAgentName !== undefined) {
      const value = patch.defaultAgentName?.trim();
      if (value) next.team.defaultAgentName = value;
      else delete next.team.defaultAgentName;
    }
    if (patch.defaultModel !== undefined) {
      const value = patch.defaultModel?.trim();
      if (value) next.team.defaultModel = value;
      else delete next.team.defaultModel;
    }
    if (patch.defaultConfigOptions !== undefined) {
      const cleaned: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        patch.defaultConfigOptions ?? {},
      )) {
        const trimmedKey = key.trim();
        const trimmedValue = (value ?? "").trim();
        if (trimmedKey && trimmedValue) cleaned[trimmedKey] = trimmedValue;
      }
      if (Object.keys(cleaned).length > 0) {
        next.team.defaultConfigOptions = cleaned;
      } else {
        delete next.team.defaultConfigOptions;
      }
    }
  }
  return next;
}

export interface MakeWorkflowPortableResult {
  definition: WorkflowDefinition;
  convertedAgents: number;
  convertedNodes: number;
  skippedAgents: number;
  skippedNodes: number;
  presetWarning: boolean;
  changed: boolean;
}

interface AgentBindingLike {
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
}

function convertAgentPin(
  target: AgentBindingLike,
  agentConnections: AgentConnection[] | undefined,
): "converted" | "skipped" | "unchanged" {
  const raw = typeof target.agentConnectionId === "string"
    ? target.agentConnectionId.trim()
    : "";
  if (!raw || !isUuidShaped(raw)) return "unchanged";
  const agent = findAgentConnectionByRef(agentConnections, raw);
  const portable = buildPortableAgentRef(agent);
  if (!portable) return "skipped";
  delete target.agentConnectionId;
  target.agentKind = portable.agentKind;
  target.agentName = portable.agentName;
  return "converted";
}

function convertNodePin(
  target: { targetNodeId?: string | null; targetNodeName?: string | null },
  workerNodes: WorkerNode[] | undefined,
): "converted" | "skipped" | "unchanged" {
  const raw = typeof target.targetNodeId === "string"
    ? target.targetNodeId.trim()
    : "";
  if (!raw || !isUuidShaped(raw)) return "unchanged";
  const node = findWorkerNodeByRef(workerNodes, raw);
  if (!node || !node.name.trim()) return "skipped";
  delete target.targetNodeId;
  target.targetNodeName = node.name.trim();
  return "converted";
}

/**
 * Explicitly converts resolvable local UUID pins into portable logical refs:
 * `agentConnectionId` -> `agentKind`/`agentName`, `targetNodeId` -> `targetNodeName`.
 * Never called implicitly; UI "Make portable" actions invoke this only on user click.
 */
export function makeWorkflowDefinitionPortable(
  def: WorkflowDefinition,
  agentConnections: AgentConnection[] | undefined,
  workerNodes: WorkerNode[] | undefined,
): MakeWorkflowPortableResult {
  const next = cloneWorkflowDefinition(def);
  let convertedAgents = 0;
  let convertedNodes = 0;
  let skippedAgents = 0;
  let skippedNodes = 0;
  const presetWarning = Boolean(next.team?.preset?.trim());

  const countAgent = (outcome: "converted" | "skipped" | "unchanged") => {
    if (outcome === "converted") convertedAgents += 1;
    else if (outcome === "skipped") skippedAgents += 1;
  };
  const countNode = (outcome: "converted" | "skipped" | "unchanged") => {
    if (outcome === "converted") convertedNodes += 1;
    else if (outcome === "skipped") skippedNodes += 1;
  };

  if (next.team) {
    const teamRef = {
      agentConnectionId: next.team.defaultAgentConnectionId,
      agentKind: next.team.defaultAgentKind,
      agentName: next.team.defaultAgentName,
    };
    const outcome = convertAgentPin(teamRef, agentConnections);
    countAgent(outcome);
    if (outcome === "converted") {
      delete next.team.defaultAgentConnectionId;
      next.team.defaultAgentKind = teamRef.agentKind;
      next.team.defaultAgentName = teamRef.agentName;
    }
  }
  for (const binding of Object.values(next.roles ?? {})) {
    if (!binding) continue;
    countAgent(convertAgentPin(binding, agentConnections));
  }
  for (const stage of next.stages ?? []) {
    for (const step of stage.steps ?? []) {
      countAgent(convertAgentPin(step, agentConnections));
      countNode(convertNodePin(step, workerNodes));
      if (step.kind === "loop") {
        for (const spec of [step.evaluator, step.optimizer]) {
          if (!spec) continue;
          countAgent(convertAgentPin(spec, agentConnections));
          countNode(convertNodePin(spec, workerNodes));
        }
        if (step.postFixCheck) {
          countNode(convertNodePin(step.postFixCheck, workerNodes));
        }
      }
    }
  }

  return {
    definition: next,
    convertedAgents,
    convertedNodes,
    skippedAgents,
    skippedNodes,
    presetWarning,
    changed:
      convertedAgents > 0 || convertedNodes > 0,
  };
}

export function formatOutputFieldType(field: WorkflowOutputField): string {
  if (field.type === "enum" && field.values && field.values.length > 0) {
    return `enum(${field.values.join(" | ")})`;
  }
  if (field.type === "string_array") {
    return field.required ? "string[] (required)" : "string[]";
  }
  if (field.type === "file_path_array") {
    return field.required ? "file_path[] (required)" : "file_path[]";
  }
  return field.required ? `${field.type} (required)` : field.type;
}

const TEMPLATE_TOKEN_RE = /\$\{\{\s*([^}]+?)\s*\}\}/g;

export function extractTemplateExpressions(
  texts: Array<string | null | undefined>,
): string[] {
  const seen = new Set<string>();
  const results: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    let match: RegExpExecArray | null;
    TEMPLATE_TOKEN_RE.lastIndex = 0;
    while ((match = TEMPLATE_TOKEN_RE.exec(text)) !== null) {
      const expr = match[1].trim();
      if (expr && !seen.has(expr)) {
        seen.add(expr);
        results.push(expr);
      }
    }
  }
  return results;
}

export function buildStepContractRows(step: WorkflowStep): ContractDisplayRow[] {
  const rows: ContractDisplayRow[] = [];

  const textSources: Array<string | null | undefined> = [
    step.prompt,
    step.command,
    step.when,
    ...(step.previewArtifacts ?? []),
    step.evaluator?.prompt,
    step.optimizer?.prompt,
    step.postFixCheck?.command,
  ];
  const exprs = extractTemplateExpressions(textSources);
  for (const expr of exprs) {
    if (expr.startsWith("loop.")) continue;
    const parts = expr.split(".");
    const shortName = parts[parts.length - 1] || expr;
    rows.push({
      direction: "in",
      name: shortName,
      detail: `\${{ ${expr} }}`,
    });
  }

  if (step.kind === "agent" && step.outputs) {
    for (const [key, field] of Object.entries(step.outputs)) {
      rows.push({
        direction: "out",
        name: key,
        detail: formatOutputFieldType(field),
        required: field.required,
      });
    }
  } else if (step.kind === "loop") {
    const evalOutputs = step.evaluator?.outputs ?? {
      verdict: {
        type: "enum",
        values: ["pass", "needs_rework"],
        required: true,
      },
      findings: {
        type: "string_array",
        required: false,
      },
    };
    for (const [key, field] of Object.entries(evalOutputs)) {
      rows.push({
        direction: "out",
        name: key,
        detail: formatOutputFieldType(field),
        required: field.required,
      });
    }
  } else if (step.kind === "check") {
    const expectLabel =
      step.expect === "exit_nonzero"
        ? "number (expect ≠0)"
        : step.expect === "output_matches"
          ? `matches(${step.pattern || "*"})`
          : "number (expect 0)";
    rows.push({
      direction: "out",
      name: "exit_code",
      detail: expectLabel,
    });
  } else if (step.kind === "human_gate") {
    rows.push({
      direction: "out",
      name: "decision",
      detail: "enum(approve | request_changes | abort)",
    });
  }

  return rows;
}

export function extractRoleChoices(
  teamPresets: TeamPreset[] | undefined,
  currentRole?: string | null,
): Array<{ value: string; name: string; description?: string; group?: string }> {
  const map = new Map<
    string,
    { value: string; name: string; description?: string; group?: string }
  >();

  for (const preset of teamPresets ?? []) {
    try {
      const parsed = JSON.parse(preset.roles_json || "[]") as TeamRoleConfig[];
      if (Array.isArray(parsed)) {
        for (const r of parsed) {
          const val = r.role?.trim();
          if (!val || map.has(val)) continue;
          map.set(val, {
            value: val,
            name: val
              .split(/[_-]+/)
              .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
              .join(" "),
            description: preset.name,
            group: "Team Preset Roles",
          });
        }
      }
    } catch {
      // ignore malformed preset roles_json
    }
  }

  for (const std of STANDARD_WORKFLOW_ROLES) {
    if (!map.has(std.value)) {
      map.set(std.value, {
        ...std,
        group: "Standard Roles",
      });
    }
  }

  const trimmed = currentRole?.trim();
  if (trimmed && !map.has(trimmed)) {
    map.set(trimmed, {
      value: trimmed,
      name: trimmed,
      group: "Custom Role",
    });
  }

  return Array.from(map.values());
}

export function resolveWorkerLabel(
  targetNodeId: string | null | undefined,
  workerNodes: WorkerNode[] | undefined,
  localLabel: string,
): { label: string; isRemote: boolean } {
  if (!targetNodeId || targetNodeId === "local") {
    return { label: localLabel, isRemote: false };
  }
  const found = (workerNodes ?? []).find(
    (n) => n.id === targetNodeId || n.name === targetNodeId,
  );
  if (found) {
    return { label: `Remote · ${found.name}`, isRemote: true };
  }
  return { label: `Remote · ${targetNodeId}`, isRemote: true };
}

export function formatExpectBadge(expect?: CheckExpectation | null): string {
  if (expect === "exit_nonzero") return "Exit ≠0";
  if (expect === "output_matches") return "Matches";
  return "Exit 0";
}

export function humanizeRoleLabel(role?: string | null): string {
  if (!role || !role.trim()) return "Agent";
  return role
    .trim()
    .split(/[_-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}
