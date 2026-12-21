import type {
  AgentConnection,
  TeamPreset,
  TeamRoleConfig,
  TeamWorkflowDefinition,
  TeamWorkflowEdge,
  TeamWorkflowMode,
  TeamWorkflowNode,
  TeamWorkflowPosition,
  WorkerNode,
} from "../../types";
import {
  validateWorkflowDag,
  type WorkflowValidationResult,
} from "./workflowTemplates";

export const HELIX_TEAM_SCHEMA_VERSION = 1 as const;

export interface ExportedTeamRole {
  role: string;
  label: string;
  instructions: string;
  enabled: boolean;
  configOptions: Record<string, string>;
  agentNameHint?: string | null;
  agentTypeHint?: string | null;
  targetNodeNameHint?: string | null;
}

export interface ExportedWorkflowNode {
  nodeKey: string;
  role: string;
  title: string;
  instructions?: string;
  acceptanceCriteria?: string;
  useWorktree?: boolean;
  configOptions?: Record<string, string>;
  agentNameHint?: string | null;
  agentTypeHint?: string | null;
  targetNodeNameHint?: string | null;
  reworkTargetNodeKey?: string | null;
  position?: TeamWorkflowPosition;
}

export interface ExportedWorkflowDefinition {
  nodes: ExportedWorkflowNode[];
  edges: TeamWorkflowEdge[];
}

export interface PortableTeamPayloadV1 {
  name: string;
  description: string;
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  workflowMode: TeamWorkflowMode;
  roles: ExportedTeamRole[];
  workflow: ExportedWorkflowDefinition | null;
}

export interface PortableTeamExportV1 {
  schemaVersion: typeof HELIX_TEAM_SCHEMA_VERSION;
  exportedAt: string;
  team: PortableTeamPayloadV1;
}

export interface ExportTeamDraftSource {
  name: string;
  description?: string;
  roles: TeamRoleConfig[];
  maxParallelWorkers?: number;
  maxRetries?: number;
  autoRunPlan?: boolean;
  autoApproveWorkers?: boolean;
  workflowMode?: TeamWorkflowMode;
  workflow?: TeamWorkflowDefinition | null;
}

export type AgentMatchKind =
  | "exact_name"
  | "case_insensitive_name"
  | "type_hint"
  | "unmatched"
  | "default";

export type WorkerNodeMatchKind =
  | "exact_name"
  | "case_insensitive_name"
  | "unmatched"
  | "local";

export interface RoleImportMatchInfo {
  role: string;
  label: string;
  agentNameHint?: string | null;
  agentTypeHint?: string | null;
  agentMatchKind: AgentMatchKind;
  matchedAgentId: string | null;
  targetNodeNameHint?: string | null;
  nodeMatchKind: WorkerNodeMatchKind;
  matchedNodeId: string | null;
}

export interface WorkflowNodeImportMatchInfo {
  nodeKey: string;
  title: string;
  role: string;
  agentNameHint?: string | null;
  agentTypeHint?: string | null;
  agentMatchKind: AgentMatchKind;
  matchedAgentId: string | null;
  targetNodeNameHint?: string | null;
  nodeMatchKind: WorkerNodeMatchKind;
  matchedNodeId: string | null;
}

export interface ResolvedImportedTeam {
  name: string;
  description: string;
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  workflowMode: TeamWorkflowMode;
  roles: TeamRoleConfig[];
  workflow: TeamWorkflowDefinition | null;
  roleMatches: RoleImportMatchInfo[];
  nodeMatches: WorkflowNodeImportMatchInfo[];
  workflowValidation: WorkflowValidationResult | null;
}

export interface PortableTeamImportResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  raw?: PortableTeamExportV1;
  resolved?: ResolvedImportedTeam;
}

function sanitizeConfigOptions(
  opts: unknown,
): Record<string, string> {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) return {};
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(opts)) {
    if (typeof val === "string" && val.trim()) {
      result[key] = val;
    }
  }
  return result;
}

function normalizeWorkflowMode(raw: unknown): TeamWorkflowMode | null {
  if (raw === undefined || raw === null || raw === "") return "dynamic";
  if (raw === "dynamic" || raw === "direct" || raw === "planner_hydrated") {
    return raw;
  }
  return null;
}

/**
 * Infers a portable agent family/type hint from an AgentConnection without leaking local paths or IDs.
 */
export function inferAgentTypeHint(agent: AgentConnection): string | null {
  const haystack = `${agent.name} ${agent.transport} ${agent.config ?? ""}`.toLowerCase();
  if (/claude/.test(haystack)) return "claude";
  if (/codex/.test(haystack)) return "codex";
  if (/gemini|antigravity|\bagy\b/.test(haystack)) return "gemini";
  if (/opencode/.test(haystack)) return "opencode";
  if (/goose/.test(haystack)) return "goose";
  if (/devin/.test(haystack)) return "devin";
  if (/hermes/.test(haystack)) return "hermes";
  return agent.transport || null;
}

function isTeamPreset(
  source: TeamPreset | ExportTeamDraftSource,
): source is TeamPreset {
  return "roles_json" in source;
}

/**
 * Converts a TeamPreset or teamwork draft config into a portable `.helix-team.json` (v1) payload.
 * Strips machine-local UUIDs (`agentConnectionId`, `targetNodeId`, preset `id`, `project_id`)
 * and emits portable hints (`agentNameHint`, `agentTypeHint`, `targetNodeNameHint`).
 */
export function exportTeamToPortableJson(
  source: TeamPreset | ExportTeamDraftSource,
  agents: AgentConnection[],
  workerNodes: WorkerNode[] = [],
): PortableTeamExportV1 {
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const nodesById = new Map(workerNodes.map((n) => [n.id, n]));

  let name: string;
  let description: string;
  let maxParallelWorkers: number;
  let maxRetries: number;
  let autoRunPlan: boolean;
  let autoApproveWorkers: boolean;
  let workflowMode: TeamWorkflowMode;
  let roles: TeamRoleConfig[];
  let workflow: TeamWorkflowDefinition | null;

  if (isTeamPreset(source)) {
    name = source.name;
    description = source.description ?? "";
    maxParallelWorkers = source.max_parallel_workers;
    maxRetries = source.max_retries;
    autoRunPlan = Boolean(source.auto_run_plan);
    autoApproveWorkers = Boolean(source.auto_approve_workers);
    workflowMode = normalizeWorkflowMode(source.workflow_mode) ?? "dynamic";
    try {
      const parsedRoles = JSON.parse(source.roles_json);
      roles = Array.isArray(parsedRoles) ? parsedRoles : [];
    } catch {
      roles = [];
    }
    if (source.workflow_json) {
      try {
        workflow = JSON.parse(source.workflow_json) as TeamWorkflowDefinition;
      } catch {
        workflow = null;
      }
    } else {
      workflow = null;
    }
  } else {
    name = source.name;
    description = source.description ?? "";
    maxParallelWorkers = source.maxParallelWorkers ?? 3;
    maxRetries = source.maxRetries ?? 10;
    autoRunPlan = Boolean(source.autoRunPlan);
    autoApproveWorkers = source.autoApproveWorkers ?? true;
    workflowMode = normalizeWorkflowMode(source.workflowMode) ?? "dynamic";
    roles = source.roles ?? [];
    workflow = source.workflow ?? null;
  }

  const exportedRoles: ExportedTeamRole[] = roles.map((r) => {
    const agent = r.agentConnectionId
      ? agentsById.get(r.agentConnectionId)
      : undefined;
    const node = r.targetNodeId ? nodesById.get(r.targetNodeId) : undefined;
    return {
      role: r.role,
      label: r.label,
      instructions: r.instructions ?? "",
      enabled: r.enabled !== false,
      configOptions: sanitizeConfigOptions(r.configOptions),
      agentNameHint: agent?.name ?? null,
      agentTypeHint: agent ? inferAgentTypeHint(agent) : null,
      targetNodeNameHint: node?.name ?? null,
    };
  });

  const exportedWorkflow: ExportedWorkflowDefinition | null =
    workflow && Array.isArray(workflow.nodes) && workflow.nodes.length > 0
      ? {
          nodes: workflow.nodes.map((n) => {
            const agent = n.agentConnectionId
              ? agentsById.get(n.agentConnectionId)
              : undefined;
            const node = n.targetNodeId
              ? nodesById.get(n.targetNodeId)
              : undefined;
            return {
              nodeKey: n.nodeKey,
              role: n.role,
              title: n.title,
              instructions: n.instructions ?? "",
              acceptanceCriteria: n.acceptanceCriteria ?? "",
              useWorktree: Boolean(n.useWorktree),
              configOptions: sanitizeConfigOptions(n.configOptions),
              agentNameHint: agent?.name ?? null,
              agentTypeHint: agent ? inferAgentTypeHint(agent) : null,
              targetNodeNameHint: node?.name ?? null,
              reworkTargetNodeKey: n.reworkTargetNodeKey ?? null,
              position: n.position
                ? { x: n.position.x, y: n.position.y }
                : undefined,
            };
          }),
          edges: Array.isArray(workflow.edges)
            ? workflow.edges.map((e) => ({
                id: e.id,
                source: e.source,
                target: e.target,
              }))
            : [],
        }
      : null;

  return {
    schemaVersion: HELIX_TEAM_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    team: {
      name: name.trim() || "Untitled Team",
      description: description.trim(),
      maxParallelWorkers,
      maxRetries,
      autoRunPlan,
      autoApproveWorkers,
      workflowMode,
      roles: exportedRoles,
      workflow: exportedWorkflow,
    },
  };
}

export function serializePortableTeam(payload: PortableTeamExportV1): string {
  return JSON.stringify(payload, null, 2);
}

export function buildExportFileName(teamName: string): string {
  const slug = teamName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "helix-team"}.helix-team.json`;
}

export function downloadPortableTeamJson(payload: PortableTeamExportV1): void {
  const json = serializePortableTeam(payload);
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = buildExportFileName(payload.team.name);
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Matches portable agent hints against local AgentConnection entries.
 * Falls back to `null` (Project / Session Default) when unmatched.
 */
export function matchLocalAgent(
  nameHint: string | null | undefined,
  typeHint: string | null | undefined,
  agents: AgentConnection[],
): { agentId: string | null; matchKind: AgentMatchKind } {
  const cleanName = nameHint?.trim() || "";
  const cleanType = typeHint?.trim().toLowerCase() || "";

  if (!cleanName && !cleanType) {
    return { agentId: null, matchKind: "default" };
  }

  if (cleanName) {
    const exact = agents.find((a) => a.name === cleanName);
    if (exact) return { agentId: exact.id, matchKind: "exact_name" };

    const lower = cleanName.toLowerCase();
    const ci = agents.find((a) => a.name.trim().toLowerCase() === lower);
    if (ci) return { agentId: ci.id, matchKind: "case_insensitive_name" };
  }

  if (cleanType) {
    const byInferred = agents.find(
      (a) => inferAgentTypeHint(a)?.toLowerCase() === cleanType,
    );
    if (byInferred) return { agentId: byInferred.id, matchKind: "type_hint" };

    const byNameContains = agents.find((a) =>
      a.name.toLowerCase().includes(cleanType),
    );
    if (byNameContains) {
      return { agentId: byNameContains.id, matchKind: "type_hint" };
    }
  }

  return { agentId: null, matchKind: "unmatched" };
}

/**
 * Matches a portable worker node name hint against local WorkerNode entries.
 * Falls back to `null` (Local machine) when unmatched.
 */
export function matchLocalWorkerNode(
  nodeNameHint: string | null | undefined,
  workerNodes: WorkerNode[],
): { nodeId: string | null; matchKind: WorkerNodeMatchKind } {
  const cleanName = nodeNameHint?.trim() || "";
  if (!cleanName) {
    return { nodeId: null, matchKind: "local" };
  }

  const exact = workerNodes.find((n) => n.name === cleanName);
  if (exact) return { nodeId: exact.id, matchKind: "exact_name" };

  const lower = cleanName.toLowerCase();
  const ci = workerNodes.find((n) => n.name.trim().toLowerCase() === lower);
  if (ci) return { nodeId: ci.id, matchKind: "case_insensitive_name" };

  return { nodeId: null, matchKind: "unmatched" };
}

/**
 * Parses, validates, and auto-matches a `.helix-team.json` (v1) string against local agents & worker nodes.
 */
export function parseAndResolvePortableTeam(
  rawJson: string,
  agents: AgentConnection[],
  workerNodes: WorkerNode[] = [],
): PortableTeamImportResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!rawJson || !rawJson.trim()) {
    return { ok: false, errors: ["Paste or upload a .helix-team.json file."], warnings };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      ok: false,
      errors: [
        `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      ],
      warnings,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: ["Root value must be a JSON object."],
      warnings,
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== HELIX_TEAM_SCHEMA_VERSION) {
    errors.push(
      `Unsupported schemaVersion "${String(obj.schemaVersion ?? "missing")}". Expected schemaVersion: ${HELIX_TEAM_SCHEMA_VERSION}.`,
    );
  }

  const teamObj = obj.team as Record<string, unknown> | undefined;
  if (!teamObj || typeof teamObj !== "object" || Array.isArray(teamObj)) {
    errors.push('Missing or invalid "team" object.');
    return { ok: false, errors, warnings };
  }

  const name =
    typeof teamObj.name === "string" ? teamObj.name.trim() : "";
  if (!name) {
    errors.push('Team "name" is required.');
  }

  const description =
    typeof teamObj.description === "string" ? teamObj.description.trim() : "";

  const workflowMode = normalizeWorkflowMode(teamObj.workflowMode);
  if (!workflowMode) {
    errors.push(
      `Invalid workflowMode "${String(teamObj.workflowMode)}". Must be "dynamic", "direct", or "planner_hydrated".`,
    );
  }

  const rawRoles = teamObj.roles;
  if (!Array.isArray(rawRoles) || rawRoles.length === 0) {
    errors.push('Team must include a non-empty "roles" array.');
  }

  const maxParallelWorkers =
    typeof teamObj.maxParallelWorkers === "number" &&
    Number.isFinite(teamObj.maxParallelWorkers) &&
    teamObj.maxParallelWorkers >= 1
      ? Math.round(teamObj.maxParallelWorkers)
      : 3;

  const maxRetries =
    typeof teamObj.maxRetries === "number" && Number.isFinite(teamObj.maxRetries)
      ? Math.round(teamObj.maxRetries)
      : 10;

  const autoRunPlan = Boolean(teamObj.autoRunPlan);
  const autoApproveWorkers =
    typeof teamObj.autoApproveWorkers === "boolean"
      ? teamObj.autoApproveWorkers
      : true;

  const resolvedRoles: TeamRoleConfig[] = [];
  const roleMatches: RoleImportMatchInfo[] = [];
  const normalizedExportedRoles: ExportedTeamRole[] = [];

  if (Array.isArray(rawRoles)) {
    rawRoles.forEach((item, idx) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`Role at index ${idx} must be an object.`);
        return;
      }
      const r = item as Record<string, unknown>;
      const roleKey = typeof r.role === "string" ? r.role.trim() : "";
      if (!roleKey) {
        errors.push(`Role at index ${idx} is missing a "role" key.`);
        return;
      }
      const label =
        typeof r.label === "string" && r.label.trim()
          ? r.label.trim()
          : roleKey;
      const instructions =
        typeof r.instructions === "string" ? r.instructions : "";
      const enabled = r.enabled !== false;
      const configOptions = sanitizeConfigOptions(r.configOptions);

      const agentNameHint =
        typeof r.agentNameHint === "string" && r.agentNameHint.trim()
          ? r.agentNameHint.trim()
          : null;
      const agentTypeHint =
        typeof r.agentTypeHint === "string" && r.agentTypeHint.trim()
          ? r.agentTypeHint.trim()
          : null;
      const targetNodeNameHint =
        typeof r.targetNodeNameHint === "string" && r.targetNodeNameHint.trim()
          ? r.targetNodeNameHint.trim()
          : null;

      const agentMatch = matchLocalAgent(agentNameHint, agentTypeHint, agents);
      const nodeMatch = matchLocalWorkerNode(targetNodeNameHint, workerNodes);

      if (agentMatch.matchKind === "unmatched") {
        warnings.push(
          `Role "${label}" requested agent "${agentNameHint || agentTypeHint}", which was not found locally — falling back to Project / Session Default.`,
        );
      }
      if (nodeMatch.matchKind === "unmatched") {
        warnings.push(
          `Role "${label}" requested worker node "${targetNodeNameHint}", which was not found locally — falling back to Local.`,
        );
      }

      resolvedRoles.push({
        role: roleKey,
        label,
        instructions,
        enabled,
        configOptions,
        agentConnectionId: agentMatch.agentId,
        targetNodeId: nodeMatch.nodeId,
      });

      roleMatches.push({
        role: roleKey,
        label,
        agentNameHint,
        agentTypeHint,
        agentMatchKind: agentMatch.matchKind,
        matchedAgentId: agentMatch.agentId,
        targetNodeNameHint,
        nodeMatchKind: nodeMatch.matchKind,
        matchedNodeId: nodeMatch.nodeId,
      });

      normalizedExportedRoles.push({
        role: roleKey,
        label,
        instructions,
        enabled,
        configOptions,
        agentNameHint,
        agentTypeHint,
        targetNodeNameHint,
      });
    });
  }

  let resolvedWorkflow: TeamWorkflowDefinition | null = null;
  let normalizedExportedWorkflow: ExportedWorkflowDefinition | null = null;
  const nodeMatches: WorkflowNodeImportMatchInfo[] = [];
  let workflowValidation: WorkflowValidationResult | null = null;

  if (teamObj.workflow !== undefined && teamObj.workflow !== null) {
    if (typeof teamObj.workflow !== "object" || Array.isArray(teamObj.workflow)) {
      errors.push('"workflow" must be an object or null.');
    } else {
      const wfObj = teamObj.workflow as Record<string, unknown>;
      const rawNodes = wfObj.nodes;
      const rawEdges = wfObj.edges;

      if (!Array.isArray(rawNodes)) {
        errors.push('"workflow.nodes" must be an array.');
      } else {
        const nodes: TeamWorkflowNode[] = [];
        const exportedNodes: ExportedWorkflowNode[] = [];

        rawNodes.forEach((item, idx) => {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            errors.push(`Workflow node at index ${idx} must be an object.`);
            return;
          }
          const n = item as Record<string, unknown>;
          const nodeKey =
            typeof n.nodeKey === "string" ? n.nodeKey.trim() : "";
          const role = typeof n.role === "string" ? n.role.trim() : "";
          const title = typeof n.title === "string" ? n.title.trim() : "";
          const instructions =
            typeof n.instructions === "string" ? n.instructions : "";
          const acceptanceCriteria =
            typeof n.acceptanceCriteria === "string"
              ? n.acceptanceCriteria
              : "";
          const useWorktree = Boolean(n.useWorktree);
          const configOptions = sanitizeConfigOptions(n.configOptions);
          const reworkTargetNodeKey =
            typeof n.reworkTargetNodeKey === "string" &&
            n.reworkTargetNodeKey.trim()
              ? n.reworkTargetNodeKey.trim()
              : null;

          const posObj = n.position as Record<string, unknown> | undefined;
          const position =
            posObj &&
            typeof posObj.x === "number" &&
            Number.isFinite(posObj.x) &&
            typeof posObj.y === "number" &&
            Number.isFinite(posObj.y)
              ? { x: posObj.x, y: posObj.y }
              : undefined;

          const agentNameHint =
            typeof n.agentNameHint === "string" && n.agentNameHint.trim()
              ? n.agentNameHint.trim()
              : null;
          const agentTypeHint =
            typeof n.agentTypeHint === "string" && n.agentTypeHint.trim()
              ? n.agentTypeHint.trim()
              : null;
          const targetNodeNameHint =
            typeof n.targetNodeNameHint === "string" &&
            n.targetNodeNameHint.trim()
              ? n.targetNodeNameHint.trim()
              : null;

          const agentMatch = matchLocalAgent(
            agentNameHint,
            agentTypeHint,
            agents,
          );
          const nodeMatch = matchLocalWorkerNode(
            targetNodeNameHint,
            workerNodes,
          );

          if (agentMatch.matchKind === "unmatched") {
            warnings.push(
              `Workflow step "${nodeKey || `#${idx + 1}`}" requested agent "${agentNameHint || agentTypeHint}", which was not found locally — falling back to role/project default.`,
            );
          }
          if (nodeMatch.matchKind === "unmatched") {
            warnings.push(
              `Workflow step "${nodeKey || `#${idx + 1}`}" requested worker node "${targetNodeNameHint}", which was not found locally — falling back to role/local default.`,
            );
          }

          nodes.push({
            nodeKey,
            role,
            title,
            instructions,
            acceptanceCriteria,
            useWorktree,
            agentConnectionId: agentMatch.agentId,
            configOptions,
            targetNodeId: nodeMatch.nodeId,
            reworkTargetNodeKey,
            position,
          });

          nodeMatches.push({
            nodeKey,
            title: title || nodeKey,
            role,
            agentNameHint,
            agentTypeHint,
            agentMatchKind: agentMatch.matchKind,
            matchedAgentId: agentMatch.agentId,
            targetNodeNameHint,
            nodeMatchKind: nodeMatch.matchKind,
            matchedNodeId: nodeMatch.nodeId,
          });

          exportedNodes.push({
            nodeKey,
            role,
            title,
            instructions,
            acceptanceCriteria,
            useWorktree,
            configOptions,
            agentNameHint,
            agentTypeHint,
            targetNodeNameHint,
            reworkTargetNodeKey,
            position,
          });
        });

        const edges: TeamWorkflowEdge[] = [];
        if (Array.isArray(rawEdges)) {
          rawEdges.forEach((item, idx) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
              errors.push(`Workflow edge at index ${idx} must be an object.`);
              return;
            }
            const e = item as Record<string, unknown>;
            const source = typeof e.source === "string" ? e.source.trim() : "";
            const target = typeof e.target === "string" ? e.target.trim() : "";
            const id =
              typeof e.id === "string" && e.id.trim()
                ? e.id.trim()
                : `e-${source}-${target}`;
            edges.push({ id, source, target });
          });
        } else if (rawEdges !== undefined) {
          errors.push('"workflow.edges" must be an array.');
        }

        resolvedWorkflow = { nodes, edges };
        normalizedExportedWorkflow = { nodes: exportedNodes, edges };

        workflowValidation = validateWorkflowDag(resolvedWorkflow, resolvedRoles);
        for (const issue of workflowValidation.errors) {
          errors.push(issue.message);
        }
        for (const issue of workflowValidation.warnings) {
          warnings.push(issue.message);
        }
      }
    }
  } else if (workflowMode === "direct" || workflowMode === "planner_hydrated") {
    errors.push(
      `Workflow mode "${workflowMode}" requires a non-empty "workflow" definition.`,
    );
  }

  if (errors.length > 0 || !workflowMode) {
    return {
      ok: false,
      errors,
      warnings,
    };
  }

  const raw: PortableTeamExportV1 = {
    schemaVersion: HELIX_TEAM_SCHEMA_VERSION,
    exportedAt:
      typeof obj.exportedAt === "string"
        ? obj.exportedAt
        : new Date().toISOString(),
    team: {
      name,
      description,
      maxParallelWorkers,
      maxRetries,
      autoRunPlan,
      autoApproveWorkers,
      workflowMode,
      roles: normalizedExportedRoles,
      workflow: normalizedExportedWorkflow,
    },
  };

  return {
    ok: true,
    errors: [],
    warnings,
    raw,
    resolved: {
      name,
      description,
      maxParallelWorkers,
      maxRetries,
      autoRunPlan,
      autoApproveWorkers,
      workflowMode,
      roles: resolvedRoles,
      workflow: resolvedWorkflow,
      roleMatches,
      nodeMatches,
      workflowValidation,
    },
  };
}
