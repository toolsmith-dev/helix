import type { AgentConnection, TeamworkTask, WorkerNode } from "../types";

export interface ParsedTeamRoleConfig {
  role: string;
  label?: string;
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
  configOptions?: Record<string, string>;
  instructions?: string;
  enabled?: boolean;
  targetNodeId?: string | null;
}

export interface ParsedTeamworkRunConfig {
  roles: ParsedTeamRoleConfig[];
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  autoMergeWorktrees: boolean;
  autoRoles?: boolean;
  bindingPolicy?: "strict" | "fallback" | string;
}

export function parseTeamworkRunConfig(
  configJson?: string | null,
): ParsedTeamworkRunConfig {
  const defaults: ParsedTeamworkRunConfig = {
    roles: [],
    maxParallelWorkers: 3,
    maxRetries: 10,
    autoRunPlan: false,
    autoApproveWorkers: true,
    autoMergeWorktrees: true,
    autoRoles: false,
  };
  if (!configJson) return defaults;
  try {
    const parsed = JSON.parse(configJson) as Partial<ParsedTeamworkRunConfig>;
    return {
      roles: Array.isArray(parsed.roles) ? parsed.roles : [],
      maxParallelWorkers:
        typeof parsed.maxParallelWorkers === "number"
          ? parsed.maxParallelWorkers
          : 3,
      maxRetries:
        typeof parsed.maxRetries === "number" ? parsed.maxRetries : 10,
      autoRunPlan: Boolean(parsed.autoRunPlan),
      autoApproveWorkers:
        typeof parsed.autoApproveWorkers === "boolean"
          ? parsed.autoApproveWorkers
          : true,
      autoMergeWorktrees:
        typeof parsed.autoMergeWorktrees === "boolean"
          ? parsed.autoMergeWorktrees
          : true,
      autoRoles: Boolean(parsed.autoRoles),
      ...(typeof parsed.bindingPolicy === "string" &&
      parsed.bindingPolicy.trim().toLowerCase() === "fallback"
        ? { bindingPolicy: "fallback" as const }
        : {}),
    };
  } catch {
    return defaults;
  }
}

export function parseTaskConfigOptions(
  configOptionsJson?: string | null,
): Record<string, string> {
  if (!configOptionsJson) return {};
  try {
    const parsed = JSON.parse(configOptionsJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.trim()) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export interface ResolvedTaskExecutionMeta {
  agentId: string | null;
  agentName: string;
  model: string | null;
  thinking: string | null;
  configOptions: Record<string, string>;
}

export function resolveTaskExecutionMeta(
  task: TeamworkTask,
  runConfigJson: string | null | undefined,
  agents: AgentConnection[],
): ResolvedTaskExecutionMeta {
  const runCfg = parseTeamworkRunConfig(runConfigJson);
  const roleCfg = runCfg.roles.find((r) => r.role === task.assigned_role);

  const agentId =
    task.agent_connection_id ||
    roleCfg?.agentConnectionId ||
    agents.find((a) => a.is_default)?.id ||
    null;

  const agent = agentId ? agents.find((a) => a.id === agentId) : undefined;
  const agentName = agent?.name ?? (agentId ? "Custom Agent" : "Project / Session Default");

  const mergedOpts: Record<string, string> = {
    ...(roleCfg?.configOptions ?? {}),
    ...parseTaskConfigOptions(task.config_options_json),
  };

  if (!mergedOpts.model && agent?.default_config_options) {
    try {
      const def = JSON.parse(agent.default_config_options) as Record<
        string,
        string
      >;
      if (def.model && !mergedOpts.model) mergedOpts.model = def.model;
      if (def.thinking && !mergedOpts.thinking) mergedOpts.thinking = def.thinking;
    } catch {
      // ignore invalid default_config_options JSON
    }
  }

  return {
    agentId,
    agentName,
    model: mergedOpts.model ?? null,
    thinking: mergedOpts.thinking ?? mergedOpts.reasoning_effort ?? null,
    configOptions: mergedOpts,
  };
}

export function formatRetryDisplay(
  retryCount: number,
  maxRetries: number,
): string {
  return maxRetries < 0 ? `${retryCount}/∞` : `${retryCount}/${maxRetries}`;
}

export function formatWorkerOsLabel(os?: string | null): string | null {
  if (!os) return null;
  const clean = os.trim().toLowerCase();
  if (!clean) return null;
  switch (clean) {
    case "macos":
    case "darwin":
      return "macOS";
    case "windows":
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return os.trim();
  }
}

export interface ResolvedTaskExecutionTarget {
  targetNodeId: string | null;
  nodeName: string | null;
  osLabel: string | null;
  isRemote: boolean;
}

export function resolveTaskExecutionTarget(
  task: TeamworkTask,
  runConfigJson: string | null | undefined,
  workerNodes: WorkerNode[] = [],
): ResolvedTaskExecutionTarget {
  const runCfg = parseTeamworkRunConfig(runConfigJson);
  const roleCfg = runCfg.roles.find((r) => r.role === task.assigned_role);
  const targetNodeId =
    (task.target_node_id && task.target_node_id.trim()) ||
    (roleCfg?.targetNodeId && roleCfg.targetNodeId.trim()) ||
    null;
  const node = targetNodeId
    ? workerNodes.find((n) => n.id === targetNodeId)
    : undefined;
  const osLabel = formatWorkerOsLabel(task.resolved_os ?? node?.os ?? null);
  return {
    targetNodeId,
    nodeName: node?.name ?? null,
    osLabel,
    isRemote: Boolean(targetNodeId),
  };
}
