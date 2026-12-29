import type {
  AgentConnection,
  Project,
  RemoteAgentSummary,
  SessionConfigOption,
  WorkerNode,
} from "../types";

export type CaptainDispatchDestination = "auto" | "local" | "remote" | "cloud_acp";

export type CaptainDispatchPersistence = "once" | "pinned";

export type DispatchTargetTone = "emerald" | "sky" | "cyan" | "violet" | "amber";

export interface CaptainDispatchTargetOverride {
  destination?: "local" | "remote" | "cloud_acp" | null;
  workerNodeId?: string | null;
  workerNodeName?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  agentTransport?: string | null;
  model?: string | null;
  modelLabel?: string | null;
  thoughtLevel?: string | null;
  thoughtLevelLabel?: string | null;
  mode?: string | null;
  modeLabel?: string | null;
  configOptions?: Record<string, string> | null;
  configOptionLabels?: Record<string, string> | null;
}

export interface CaptainDispatchTargetDraft {
  destination: CaptainDispatchDestination;
  persistence: CaptainDispatchPersistence;
  workerNodeId: string | null;
  projectId: string | null;
  agentId: string;
  configValues: Record<string, string>;
}

export const DEFAULT_CAPTAIN_DISPATCH_TARGET_DRAFT: CaptainDispatchTargetDraft = {
  destination: "auto",
  persistence: "once",
  workerNodeId: null,
  projectId: null,
  agentId: "",
  configValues: {},
};

export function createDefaultDispatchTargetDraft(
  overrides?: Partial<CaptainDispatchTargetDraft>,
): CaptainDispatchTargetDraft {
  return {
    destination: overrides?.destination ?? "auto",
    persistence: overrides?.persistence ?? "once",
    workerNodeId: overrides?.workerNodeId ?? null,
    projectId: overrides?.projectId ?? null,
    agentId: overrides?.agentId ?? "",
    configValues: overrides?.configValues ? { ...overrides.configValues } : {},
  };
}

export function isCloudAcpTransport(transport?: string | null): boolean {
  const t = (transport ?? "").trim().toLowerCase();
  return t === "devin-cloud" || t === "hermes-gateway";
}

export function isDraftDestinationValid(
  draft: CaptainDispatchTargetDraft,
): boolean {
  if (draft.destination === "local") return true;
  if (draft.destination === "remote") {
    return Boolean(draft.workerNodeId?.trim());
  }
  if (draft.destination === "cloud_acp") {
    return Boolean(draft.agentId?.trim());
  }
  return false;
}

export function isDispatchTargetTeamworkCompatible(
  draft: CaptainDispatchTargetDraft,
  agents: AgentConnection[] = [],
  remoteAgents: RemoteAgentSummary[] = [],
): boolean {
  if (draft.destination === "cloud_acp") {
    return !draft.agentId?.trim();
  }
  if (draft.agentId?.trim()) {
    if (draft.destination === "remote") {
      const remoteMatch = remoteAgents.find((a) => a.id === draft.agentId);
      if (remoteMatch && isCloudAcpTransport(remoteMatch.transport)) {
        return false;
      }
    }
    const matched = agents.find((a) => a.id === draft.agentId);
    if (matched && isCloudAcpTransport(matched.transport)) {
      return false;
    }
  }
  return true;
}

export function isDispatchOverrideTeamworkCompatible(
  override: CaptainDispatchTargetOverride | null | undefined,
): boolean {
  if (!override) return true;
  if (
    override.destination?.trim().toLowerCase() === "cloud_acp" &&
    Boolean(override.agentId?.trim() || override.agentName?.trim())
  ) {
    return false;
  }
  if (isCloudAcpTransport(override.agentTransport)) return false;
  return true;
}

export function isDispatchOverrideActive(
  draft: CaptainDispatchTargetDraft,
): boolean {
  return isDraftDestinationValid(draft) || Boolean(draft.projectId?.trim());
}

export function isDispatchModelOption(opt: SessionConfigOption): boolean {
  const cat = (opt.category ?? "").toLowerCase();
  const id = opt.id.toLowerCase();
  const name = opt.name.toLowerCase();
  return (
    cat === "model" ||
    id === "model" ||
    id === "devin_version" ||
    name === "model"
  );
}

export function isDispatchReasoningOption(opt: SessionConfigOption): boolean {
  const cat = (opt.category ?? "").toLowerCase();
  const id = opt.id.toLowerCase();
  const name = opt.name.toLowerCase();
  return (
    cat === "thought_level" ||
    cat === "reasoning" ||
    id === "thought_level" ||
    id === "thinking" ||
    id === "reasoning" ||
    id === "reasoning_effort" ||
    id === "effort" ||
    name.includes("thinking") ||
    name.includes("reasoning")
  );
}

export function isDispatchModeOption(opt: SessionConfigOption): boolean {
  if (isDispatchModelOption(opt) || isDispatchReasoningOption(opt)) {
    return false;
  }
  const cat = (opt.category ?? "").toLowerCase();
  const id = opt.id.toLowerCase();
  const name = opt.name.toLowerCase();
  return (
    cat === "mode" ||
    id === "mode" ||
    id === "approval_mode" ||
    id === "permission_mode" ||
    name.includes("mode") ||
    name.includes("approval") ||
    name.includes("permission")
  );
}

export function applyDraftConfigValues(
  options: SessionConfigOption[],
  values: Record<string, string>,
): SessionConfigOption[] {
  if (options.length === 0) return [];
  return options.map((opt) =>
    Object.prototype.hasOwnProperty.call(values, opt.id)
      ? { ...opt, currentValue: values[opt.id] }
      : opt,
  );
}

export interface BuildDispatchTargetContext {
  projects: Project[];
  agents: AgentConnection[];
  workerNodes: WorkerNode[];
  remoteAgents?: RemoteAgentSummary[];
  configOptions?: SessionConfigOption[];
  isProjectScopedCaptain?: boolean;
}

export function buildDispatchTargetOverride(
  draft: CaptainDispatchTargetDraft,
  ctx: BuildDispatchTargetContext,
): CaptainDispatchTargetOverride | null {
  if (!isDispatchOverrideActive(draft)) return null;

  const out: CaptainDispatchTargetOverride = {};
  const hasValidDest = isDraftDestinationValid(draft);

  if (hasValidDest && draft.destination !== "auto") {
    out.destination = draft.destination;
  }

  if (hasValidDest && draft.destination === "remote" && draft.workerNodeId) {
    const node = ctx.workerNodes.find((n) => n.id === draft.workerNodeId);
    out.workerNodeId = draft.workerNodeId;
    if (node?.name) {
      out.workerNodeName = node.name;
    }
  }

  if (!ctx.isProjectScopedCaptain && draft.projectId) {
    const proj = ctx.projects.find((p) => p.id === draft.projectId);
    out.projectId = draft.projectId;
    if (proj?.name) {
      out.projectName = proj.name;
    }
  }

  if (hasValidDest && draft.destination !== "auto" && draft.agentId) {
    out.agentId = draft.agentId;
    if (draft.destination === "remote") {
      const ra = ctx.remoteAgents?.find((a) => a.id === draft.agentId);
      if (ra) {
        out.agentName = ra.name;
        out.agentTransport = ra.transport;
      }
    } else {
      const agent = ctx.agents.find((a) => a.id === draft.agentId);
      if (agent) {
        out.agentName = agent.name;
        out.agentTransport = agent.transport;
      }
    }
  }

  const effectiveOptions = ctx.configOptions ?? [];
  const extraOptions: Record<string, string> = {};
  const extraOptionLabels: Record<string, string> = {};

  if (hasValidDest && draft.destination !== "auto") {
    for (const [key, rawVal] of Object.entries(draft.configValues)) {
      const val = rawVal.trim();
      if (!val) continue;
      const opt = effectiveOptions.find((o) => o.id === key);
      const choiceLabel =
        opt?.options.find((c) => c.value === val)?.name ?? val;

      if (opt && isDispatchModelOption(opt)) {
        out.model = val;
        out.modelLabel = choiceLabel;
      } else if (opt && isDispatchReasoningOption(opt)) {
        out.thoughtLevel = val;
        out.thoughtLevelLabel = choiceLabel;
      } else if (opt && isDispatchModeOption(opt)) {
        out.mode = val;
        out.modeLabel = choiceLabel;
      } else if (key === "model" || key === "devin_version") {
        out.model = val;
        out.modelLabel = choiceLabel;
      } else if (
        key === "thought_level" ||
        key === "reasoning_effort" ||
        key === "effort" ||
        key === "thinking"
      ) {
        out.thoughtLevel = val;
        out.thoughtLevelLabel = choiceLabel;
      } else if (key === "mode" || key === "approval_mode" || key === "permission_mode") {
        out.mode = val;
        out.modeLabel = choiceLabel;
      } else {
        extraOptions[key] = val;
        extraOptionLabels[key] = choiceLabel;
      }
    }
  }

  if (Object.keys(extraOptions).length > 0) {
    out.configOptions = extraOptions;
    out.configOptionLabels = extraOptionLabels;
  }

  if (!out.destination && !out.projectId) {
    return null;
  }

  return out;
}

export function resolveDispatchTargetTone(
  override: CaptainDispatchTargetOverride,
): DispatchTargetTone {
  if (override.destination === "remote") return "sky";
  if (override.destination === "cloud_acp") {
    const transport = (override.agentTransport ?? "").toLowerCase();
    const agentName = (override.agentName ?? "").toLowerCase();
    if (transport === "hermes-gateway" || agentName.includes("hermes")) {
      return "violet";
    }
    return "cyan";
  }
  if (override.destination === "local") return "emerald";
  return "amber";
}

export function formatDispatchTargetSummary(
  override: CaptainDispatchTargetOverride,
  labels?: { local?: string; remote?: string; cloudAcp?: string },
): {
  summary: string;
  parts: string[];
  tone: DispatchTargetTone;
} {
  const tone = resolveDispatchTargetTone(override);
  const parts: string[] = [];

  if (override.destination === "remote") {
    parts.push(override.workerNodeName?.trim() || labels?.remote || "Remote");
  } else if (override.destination === "cloud_acp") {
    parts.push(override.agentName?.trim() || labels?.cloudAcp || "Cloud ACP");
  } else if (override.destination === "local") {
    parts.push(labels?.local || "Local");
  }

  if (override.modelLabel?.trim() || override.model?.trim()) {
    const modelText = override.modelLabel?.trim() || override.model!.trim();
    const thoughtText =
      override.thoughtLevelLabel?.trim() || override.thoughtLevel?.trim();
    parts.push(thoughtText ? `${modelText} (${thoughtText})` : modelText);
  } else if (
    override.destination !== "cloud_acp" &&
    override.agentName?.trim()
  ) {
    parts.push(override.agentName.trim());
  }

  if (override.projectName?.trim()) {
    parts.push(override.projectName.trim());
  } else if (override.configOptionLabels) {
    const firstHighlight =
      override.configOptionLabels.repos ||
      override.configOptionLabels.playbook_id ||
      Object.values(override.configOptionLabels)[0];
    if (firstHighlight?.trim()) {
      parts.push(firstHighlight.trim());
    }
  }

  return {
    summary: parts.join(" · "),
    parts,
    tone,
  };
}

function sanitizeDispatchPromptStr(raw: string): string {
  // Replace newlines/tabs/control chars with spaces, strip injected wrapper tags, and collapse whitespace.
  const singleLine = raw.replace(/[\u0000-\u001F\u007F]+/g, " ");
  return singleLine
    .replace(/<\/?dispatch_target_override>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Mirrors Rust `build_captain_dispatch_target_block` in `crates/helix-core/src/captain.rs`
 * so queued/offline Captain prompts embed the exact same hidden `<dispatch_target_override>`
 * directive that the backend injects for immediate turns.
 */
export function buildCaptainDispatchTargetBlock(
  overrideCfg: CaptainDispatchTargetOverride | null | undefined,
): string {
  if (!overrideCfg) return "";

  const clean = (v?: string | null): string | null => {
    if (typeof v !== "string") return null;
    const s = sanitizeDispatchPromptStr(v);
    return s.length > 0 ? s : null;
  };

  const dest = clean(overrideCfg.destination)?.toLowerCase() ?? null;
  const workerNodeId = clean(overrideCfg.workerNodeId);
  const workerNodeName = clean(overrideCfg.workerNodeName);
  const projectId = clean(overrideCfg.projectId);
  const projectName = clean(overrideCfg.projectName);
  const agentId = clean(overrideCfg.agentId);
  const agentName = clean(overrideCfg.agentName);
  const agentTransport = clean(overrideCfg.agentTransport);
  const model = clean(overrideCfg.model);
  const thoughtLevel = clean(overrideCfg.thoughtLevel);
  const mode = clean(overrideCfg.mode);

  const cleanedExtra: Record<string, string> = {};
  if (overrideCfg.configOptions) {
    for (const key of Object.keys(overrideCfg.configOptions).sort()) {
      const ck = sanitizeDispatchPromptStr(key);
      const rawV = overrideCfg.configOptions[key];
      const cv = typeof rawV === "string" ? sanitizeDispatchPromptStr(rawV) : "";
      if (ck && cv) {
        cleanedExtra[ck] = cv;
      }
    }
  }
  const hasExtra = Object.keys(cleanedExtra).length > 0;

  if (
    (!dest || dest === "auto") &&
    !workerNodeId &&
    !workerNodeName &&
    !projectId &&
    !projectName &&
    !agentId &&
    !agentName &&
    !model &&
    !thoughtLevel &&
    !mode &&
    !hasExtra
  ) {
    return "";
  }

  const lines: string[] = [
    "<dispatch_target_override>",
    "The user explicitly set a **Workstream Dispatch Target Override** in the Captain composer for this turn. You MUST strictly honor every field below when spawning child sessions via `app_create_session` or Teamwork runs via `app_start_teamwork`:",
  ];

  if (dest === "local") {
    lines.push(
      "- destination: `local` — MUST execute locally on this host; **omit** `workerNodeId` and `workerNodeName`.",
    );
  } else if (dest === "remote") {
    if (workerNodeId && workerNodeName) {
      lines.push(
        `- destination: \`remote\` — MUST pass \`workerNodeId: "${workerNodeId}"\` (remote worker: **${workerNodeName}**).`,
      );
    } else if (workerNodeId) {
      lines.push(
        `- destination: \`remote\` — MUST pass \`workerNodeId: "${workerNodeId}"\`.`,
      );
    } else if (workerNodeName) {
      lines.push(
        `- destination: \`remote\` — MUST pass \`workerNodeName: "${workerNodeName}"\`.`,
      );
    } else {
      lines.push(
        "- destination: `remote` — run on a configured remote worker node.",
      );
    }
  } else if (dest === "cloud_acp") {
    lines.push(
      "- destination: `cloud_acp` — MUST run on the selected Cloud ACP agent below via `app_create_session` (do NOT use `app_start_teamwork`, which is unsupported on Cloud ACP targets); **omit** `workerNodeId` and `workerNodeName`.",
    );
  } else if (workerNodeId) {
    lines.push(
      workerNodeName
        ? `- workerNodeId: \`${workerNodeId}\` (remote worker: **${workerNodeName}**)`
        : `- workerNodeId: \`${workerNodeId}\``,
    );
  } else if (workerNodeName) {
    lines.push(`- workerNodeName: \`${workerNodeName}\``);
  }

  if (projectId && projectName) {
    lines.push(
      `- projectId: \`${projectId}\` (project: **${projectName}**) — MUST pass \`projectId: "${projectId}"\`.`,
    );
  } else if (projectId) {
    lines.push(
      `- projectId: \`${projectId}\` — MUST pass \`projectId: "${projectId}"\`.`,
    );
  } else if (projectName) {
    lines.push(
      `- projectName: \`${projectName}\` — MUST pass \`projectName: "${projectName}"\`.`,
    );
  }

  if (agentId && agentName) {
    const transportSuffix = agentTransport
      ? `, transport: \`${agentTransport}\``
      : "";
    lines.push(
      `- agentId: \`${agentId}\` (agent: **${agentName}**${transportSuffix}) — MUST pass \`agentId: "${agentId}"\`.`,
    );
  } else if (agentId) {
    lines.push(
      `- agentId: \`${agentId}\` — MUST pass \`agentId: "${agentId}"\`.`,
    );
  } else if (agentName) {
    lines.push(
      `- agentName: \`${agentName}\` — MUST pass \`agentName: "${agentName}"\`.`,
    );
  }

  if (model) {
    lines.push(`- model: \`${model}\` — MUST pass \`model: "${model}"\`.`);
  }
  if (thoughtLevel) {
    lines.push(
      `- thoughtLevel: \`${thoughtLevel}\` — MUST pass \`thoughtLevel: "${thoughtLevel}"\`.`,
    );
  }
  if (mode) {
    lines.push(`- mode: \`${mode}\` — MUST pass \`mode: "${mode}"\`.`);
  }
  if (hasExtra) {
    const jsonOpts = JSON.stringify(cleanedExtra);
    lines.push(
      `- configOptions: \`${jsonOpts}\` — MUST pass \`configOptions: ${jsonOpts}\` to \`app_create_session\`.`,
    );
  }

  lines.push("</dispatch_target_override>\n\n");
  return lines.join("\n");
}
