import type {
  Project,
  WorkflowInputSpec,
  WorkflowStagePreview,
  WorkflowStepKind,
  WorkflowSummary,
} from "../types";

export interface PrimaryWorkflowInput {
  key: string;
  spec: WorkflowInputSpec;
}

export interface WorkflowInputValidationResult {
  valid: boolean;
  /** Required secondary input keys (rendered in WorkflowLaunchBar) that are currently empty or invalid. */
  missingKeys: string[];
  /** True when the workflow declares a required primary text/string input and primaryText is empty. */
  missingPrimary: boolean;
}

/** Maximum number of Unicode code points kept in a workflow run session title. */
export const WORKFLOW_RUN_TITLE_MAX_CHARS = 60;
const WORKFLOW_TITLE_FRAGMENT_MIN_BUDGET = 8;

function collapseWorkflowTitleWhitespace(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

function stripSurroundingWorkflowTitleQuotes(raw: string): string {
  let current = raw;
  while (current.length >= 2) {
    const first = current[0];
    const last = current[current.length - 1];
    if (first === last && (first === '"' || first === "'" || first === "`")) {
      current = current.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return current;
}

function isInternalOrBracketedWorkflowTitle(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return true;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("[helix ")) return true;
  const markers = [
    "0-token wakeups",
    "0-token wakeup",
    "helix wakeups",
    "helix-wakeups",
    "helix-native wakeup",
    "helix agent teamwork",
  ];
  return markers.some((marker) => lower.includes(marker));
}

function normalizeWorkflowTitleFragment(raw: string): string | null {
  const collapsed = collapseWorkflowTitleWhitespace(raw);
  if (!collapsed) return null;
  const unquoted = stripSurroundingWorkflowTitleQuotes(collapsed);
  const trimmed = unquoted.replace(/[.,:;]+$/u, "").trimEnd();
  if (!trimmed || isInternalOrBracketedWorkflowTitle(trimmed)) return null;
  return trimmed;
}

function valueAsWorkflowTitleFragment(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return normalizeWorkflowTitleFragment(value);
}

function workflowTitleFragment(
  inputs: Record<string, WorkflowInputSpec> | null | undefined,
  values: Record<string, unknown> | null | undefined,
  goalOverride?: string | null,
): string | null {
  const valueMap = values ?? {};
  if (typeof goalOverride === "string") {
    const goalFragment = normalizeWorkflowTitleFragment(goalOverride);
    if (goalFragment) return goalFragment;
  }

  const primary = findPrimaryWorkflowInput({
    inputs: inputs ?? undefined,
  });
  if (primary) {
    const primaryValue = valueAsWorkflowTitleFragment(valueMap[primary.key]);
    if (primaryValue) return primaryValue;
    const primaryDefault = valueAsWorkflowTitleFragment(primary.spec.default);
    if (primaryDefault) return primaryDefault;
  }

  for (const [key, spec] of Object.entries(inputs ?? {})) {
    if (!spec.required) continue;
    if (spec.type !== "string" && spec.type !== "text") continue;
    const supplied = valueAsWorkflowTitleFragment(valueMap[key]);
    if (supplied) return supplied;
    const fallback = valueAsWorkflowTitleFragment(spec.default);
    if (fallback) return fallback;
  }
  return null;
}

function normalizeWorkflowTitleName(
  workflowName: string | null | undefined,
  workflowId?: string | null,
): string {
  const collapsed = collapseWorkflowTitleWhitespace(workflowName ?? "");
  if (collapsed) return collapsed;
  const idTail = (workflowId ?? "").split(":").pop() ?? "";
  const tail = collapseWorkflowTitleWhitespace(idTail);
  if (tail) return tail;
  return "Workflow";
}

function truncateWorkflowTitle(raw: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = [...raw];
  if (chars.length <= maxChars) return raw;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

/**
 * Deterministically derive an auto-created workflow run session title from the
 * workflow name and its primary input / goal override. Mirrors the Rust helper
 * `derive_workflow_run_title` in `crates/helix-core/src/workflows/title.rs`.
 */
export function deriveWorkflowRunTitle(
  workflow: Pick<WorkflowSummary, "name" | "inputs"> | null | undefined,
  inputs: Record<string, unknown> | null | undefined,
  options?: { workflowId?: string | null; goalOverride?: string | null },
): string {
  const name = normalizeWorkflowTitleName(workflow?.name, options?.workflowId);
  const fragment = workflowTitleFragment(
    workflow?.inputs,
    inputs,
    options?.goalOverride,
  );
  const nameChars = [...name].length;
  const fragmentBudget = Math.max(
    0,
    WORKFLOW_RUN_TITLE_MAX_CHARS - (nameChars + 2),
  );
  const useFragment =
    fragment !== null && fragmentBudget >= WORKFLOW_TITLE_FRAGMENT_MIN_BUDGET;
  const base = useFragment ? `${name}: ${fragment}` : `Workflow: ${name}`;
  return truncateWorkflowTitle(base, WORKFLOW_RUN_TITLE_MAX_CHARS);
}

/**
 * Find the workflow's primary text/string input bound directly to the main composer textarea.
 */
export function findPrimaryWorkflowInput(
  workflow: Pick<WorkflowSummary, "inputs"> | null | undefined,
): PrimaryWorkflowInput | null {
  if (!workflow?.inputs) return null;
  for (const [key, spec] of Object.entries(workflow.inputs)) {
    if (spec.primary && (spec.type === "text" || spec.type === "string")) {
      return { key, spec };
    }
  }
  return null;
}

/**
 * Normalize a workflow input label for display: lowercase schema labels such as
 * "issue" become "Issue" while already-cased labels ("UI Changes", "CI Run URL")
 * are left untouched.
 */
export function formatWorkflowInputLabel(
  rawLabel: string | null | undefined,
): string {
  const trimmed = (rawLabel ?? "").trim();
  if (!trimmed) return "";
  if (/[A-Z]/.test(trimmed)) return trimmed;
  return trimmed
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Return ordered `[key, WorkflowInputSpec]` pairs for all inputs other than the primary textarea input.
 */
export function getSecondaryWorkflowInputs(
  workflow: WorkflowSummary | null | undefined,
): Array<[string, WorkflowInputSpec]> {
  if (!workflow?.inputs) return [];
  const primary = findPrimaryWorkflowInput(workflow);
  return Object.entries(workflow.inputs).filter(
    ([key]) => !primary || key !== primary.key,
  );
}

/**
 * Initialize launch parameter values from a workflow's input spec defaults.
 */
export function buildInitialWorkflowInputs(
  workflow: WorkflowSummary | null | undefined,
): Record<string, unknown> {
  if (!workflow?.inputs) return {};
  const result: Record<string, unknown> = {};

  for (const [key, spec] of Object.entries(workflow.inputs)) {
    if (spec.type === "boolean") {
      result[key] =
        spec.default !== undefined && spec.default !== null
          ? Boolean(spec.default)
          : false;
      continue;
    }

    if (spec.type === "number") {
      if (typeof spec.default === "number" && Number.isFinite(spec.default)) {
        result[key] = spec.default;
      } else if (
        typeof spec.default === "string" &&
        spec.default.trim() !== "" &&
        Number.isFinite(Number(spec.default))
      ) {
        result[key] = Number(spec.default);
      } else {
        result[key] = "";
      }
      continue;
    }

    if (spec.default !== undefined && spec.default !== null) {
      result[key] = String(spec.default);
    } else {
      result[key] = "";
    }
  }

  return result;
}

function isMissingRequiredValue(
  spec: WorkflowInputSpec,
  rawValue: unknown,
): boolean {
  if (spec.type === "boolean") {
    return typeof rawValue !== "boolean";
  }

  if (spec.type === "number") {
    if (rawValue === undefined || rawValue === null || rawValue === "") {
      return true;
    }
    if (typeof rawValue === "number") {
      return !Number.isFinite(rawValue);
    }
    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      return trimmed === "" || !Number.isFinite(Number(trimmed));
    }
    return true;
  }

  if (rawValue === undefined || rawValue === null) {
    return true;
  }
  return String(rawValue).trim().length === 0;
}

/**
 * Validate required workflow inputs.
 * - `missingKeys` reports missing required secondary inputs (rendered in WorkflowLaunchBar).
 * - `missingPrimary` reports whether a required primary textarea input is empty.
 */
export function validateWorkflowInputs(
  workflow: WorkflowSummary | null | undefined,
  values: Record<string, unknown>,
  primaryText: string,
): WorkflowInputValidationResult {
  if (!workflow) {
    return { valid: true, missingKeys: [], missingPrimary: false };
  }

  const primary = findPrimaryWorkflowInput(workflow);
  const missingPrimary = Boolean(
    primary?.spec.required && primaryText.trim().length === 0,
  );

  const missingKeys: string[] = [];
  for (const [key, spec] of getSecondaryWorkflowInputs(workflow)) {
    if (!spec.required) continue;
    if (isMissingRequiredValue(spec, values[key])) {
      missingKeys.push(key);
    }
  }

  return {
    valid: missingKeys.length === 0 && !missingPrimary,
    missingKeys,
    missingPrimary,
  };
}

/**
 * Collect normalized typed inputs ready to pass into `startWorkflowRun({ inputs })`,
 * binding `primaryText` to the workflow's `primary: true` input when declared.
 */
export function collectWorkflowLaunchInputs(
  workflow: WorkflowSummary | null | undefined,
  values: Record<string, unknown>,
  primaryText: string,
): Record<string, unknown> {
  if (!workflow?.inputs) return {};
  const primary = findPrimaryWorkflowInput(workflow);
  const payload: Record<string, unknown> = {};

  for (const [key, spec] of Object.entries(workflow.inputs)) {
    if (primary && key === primary.key) {
      payload[key] = primaryText.trim();
      continue;
    }

    const raw = values[key];
    if (spec.type === "boolean") {
      payload[key] =
        typeof raw === "boolean"
          ? raw
          : spec.default !== undefined && spec.default !== null
            ? Boolean(spec.default)
            : false;
      continue;
    }

    if (spec.type === "number") {
      if (typeof raw === "number" && Number.isFinite(raw)) {
        payload[key] = raw;
      } else if (
        typeof raw === "string" &&
        raw.trim() !== "" &&
        Number.isFinite(Number(raw))
      ) {
        payload[key] = Number(raw);
      }
      continue;
    }

    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0 || spec.required) {
        payload[key] = trimmed;
      }
    } else if (raw !== undefined && raw !== null) {
      payload[key] = String(raw);
    }
  }

  return payload;
}

function stepKindFallbackLabel(kind: WorkflowStepKind | undefined): string {
  switch (kind) {
    case "human_gate":
      return "Gate";
    case "check":
      return "Check";
    case "loop":
      return "Loop";
    case "agent":
    default:
      return "Stage";
  }
}

function formatStagePreviewToken(stage: WorkflowStagePreview): string {
  const rawName = (stage.name || stage.id || "").trim();
  const baseName = rawName || stepKindFallbackLabel(stage.stepKinds?.[0]);

  if (
    stage.stepCount > 1 &&
    stage.stepKinds?.includes("agent") &&
    !/^\d/.test(baseName)
  ) {
    const withoutParallel = baseName.replace(/^parallel\s+/i, "").trim();
    return `${stage.stepCount}|| ${withoutParallel || baseName}`;
  }

  return baseName;
}

/**
 * Format a concise inline stage pipeline summary for picker rows & cards, e.g.:
 * `Spec → Gate → 2|| Impl → Check → Loop(3) → PR`.
 * Falls back to stage/gate/check/loop counts when `stages` previews are absent.
 */
export function formatWorkflowPipelineSummary(
  workflow: WorkflowSummary,
): string {
  if (workflow.stages && workflow.stages.length > 0) {
    return workflow.stages.map(formatStagePreviewToken).join(" → ");
  }

  const parts: string[] = [
    `${workflow.stageCount} ${workflow.stageCount === 1 ? "stage" : "stages"}`,
  ];
  if (workflow.gateCount > 0) {
    parts.push(
      `${workflow.gateCount} ${workflow.gateCount === 1 ? "gate" : "gates"}`,
    );
  }
  if (workflow.checkCount > 0) {
    parts.push(
      `${workflow.checkCount} ${workflow.checkCount === 1 ? "check" : "checks"}`,
    );
  }
  if (workflow.loopCount > 0) {
    parts.push(
      `${workflow.loopCount} ${workflow.loopCount === 1 ? "loop" : "loops"}`,
    );
  }
  return parts.join(" · ");
}

function tokenizeSearchTarget(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s\-_/→&:]+/)
    .filter(Boolean);
}

function isFuzzySubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      ni += 1;
    }
  }
  return ni === needle.length;
}

export interface ComposerWorkflowListScope {
  projectId: string | null;
  allProjects: boolean;
}

/**
 * Workspace Captain (Captain session without a project) lists workflows across
 * all projects. Project Captain and regular sessions stay project-scoped.
 */
export function resolveComposerWorkflowListScope(params: {
  isWorkspaceCaptain: boolean;
  sessionProjectId?: string | null;
}): ComposerWorkflowListScope {
  if (params.isWorkspaceCaptain) {
    return { projectId: null, allProjects: true };
  }
  return {
    projectId: (params.sessionProjectId ?? "").trim() || null,
    allProjects: false,
  };
}

/**
 * Resolve the display name of the project that owns a repo workflow.
 * Returns null for workspace/builtin workflows and when no matching project exists.
 */
export function resolveWorkflowProjectName(
  workflow: WorkflowSummary | null | undefined,
  projects?: Project[] | null,
): string | null {
  if (!workflow || workflow.sourceKind !== "repo") return null;
  const projectId = (workflow.projectId ?? "").trim();
  if (!projectId || !projects || projects.length === 0) return null;
  const project = projects.find((candidate) => candidate.id === projectId);
  const name = (project?.name ?? "").trim();
  return name || null;
}

export interface ResolvedWorkflowLaunchProject {
  projectId: string | null;
  workingDir: string | null;
  projectName: string | null;
}

function resolveProjectContextForLaunch(
  projectId: string | null,
  projects?: Project[] | null,
): ResolvedWorkflowLaunchProject {
  const project =
    projectId && projects
      ? (projects.find((candidate) => candidate.id === projectId) ?? null)
      : null;
  return {
    projectId,
    workingDir: (project?.working_dir ?? "").trim() || null,
    projectName: (project?.name ?? "").trim() || null,
  };
}

/**
 * Resolve the project and working directory a workflow launch should target.
 * A repo workflow's own project wins in Workspace Captain; otherwise the
 * dispatch target project then the session project apply. A project-scoped
 * workspace row falls back to its owning project only when both are absent.
 */
export function resolveWorkflowLaunchProject(params: {
  workflow: WorkflowSummary | null | undefined;
  dispatchProjectId?: string | null;
  sessionProjectId?: string | null;
  projects?: Project[] | null;
}): ResolvedWorkflowLaunchProject {
  const workflow = params.workflow ?? null;
  const workflowProjectId = (workflow?.projectId ?? "").trim() || null;
  if (
    workflow?.sourceKind === "repo" &&
    workflowProjectId
  ) {
    return resolveProjectContextForLaunch(workflowProjectId, params.projects);
  }
  const dispatchProjectId = (params.dispatchProjectId ?? "").trim() || null;
  if (dispatchProjectId) {
    return resolveProjectContextForLaunch(dispatchProjectId, params.projects);
  }
  const sessionProjectId = (params.sessionProjectId ?? "").trim() || null;
  if (sessionProjectId) {
    return resolveProjectContextForLaunch(sessionProjectId, params.projects);
  }
  if (workflow?.sourceKind === "workspace" && workflowProjectId) {
    return resolveProjectContextForLaunch(workflowProjectId, params.projects);
  }
  return { projectId: null, workingDir: null, projectName: null };
}

/**
 * Ranked fuzzy/prefix filter matching workflow `slug`, `name`, `category`, and `description`.
 * When `projects` is provided, a repo workflow's project name also participates.
 * Preserves input ordering on ties.
 */
export function filterWorkflowsForPicker(
  workflows: WorkflowSummary[],
  rawQuery: string,
  projects?: Project[] | null,
): WorkflowSummary[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...workflows];

  const compactQuery = query.replace(/[\s\-_]+/g, "");
  const ranked: Array<{ workflow: WorkflowSummary; rank: number; index: number }> =
    [];

  workflows.forEach((workflow, index) => {
    const slug = workflow.slug.toLowerCase();
    const name = workflow.name.toLowerCase();
    const category = (workflow.category || "").toLowerCase();
    const description = (workflow.description || "").toLowerCase();
    const projectName =
      (resolveWorkflowProjectName(workflow, projects) ?? "").toLowerCase();

    let rank: number | null = null;

    if (slug === query || name === query || projectName === query) {
      rank = 0;
    } else if (
      slug.startsWith(query) ||
      name.startsWith(query) ||
      projectName.startsWith(query)
    ) {
      rank = 1;
    } else if (
      category === query ||
      tokenizeSearchTarget(slug).some((tok) => tok.startsWith(query)) ||
      tokenizeSearchTarget(name).some((tok) => tok.startsWith(query)) ||
      tokenizeSearchTarget(projectName).some((tok) => tok.startsWith(query))
    ) {
      rank = 2;
    } else if (
      slug.includes(query) ||
      name.includes(query) ||
      projectName.includes(query)
    ) {
      rank = 3;
    } else if (category.includes(query) || description.includes(query)) {
      rank = 4;
    } else if (
      compactQuery.length >= 2 &&
      (isFuzzySubsequence(compactQuery, slug.replace(/[\s\-_]+/g, "")) ||
        isFuzzySubsequence(compactQuery, name.replace(/[\s\-_]+/g, "")) ||
        isFuzzySubsequence(
          compactQuery,
          projectName.replace(/[\s\-_]+/g, ""),
        ))
    ) {
      rank = 5;
    }

    if (rank !== null) {
      ranked.push({ workflow, rank, index });
    }
  });

  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((entry) => entry.workflow);
}
