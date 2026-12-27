import type { AgentConnection, Transport } from "../types";

export type CaptainAgentCompatibilityCode =
  | "remote_mcp_unavailable"
  | "hermes_partial_guardrail";

export interface CaptainAgentCompatibilityWarning {
  code: CaptainAgentCompatibilityCode;
  badge: string;
  title: string;
  message: string;
}

export interface CaptainAgentCandidate {
  transport?: Transport | string | null;
  presetId?: string | null;
  command?: string | null;
  args?: string[] | null;
  config?: string | null;
  name?: string | null;
}

const REMOTE_CAPTAIN_WARNING: CaptainAgentCompatibilityWarning = {
  code: "remote_mcp_unavailable",
  badge: "No local MCP",
  title: "Remote transport cannot reach local Helix MCP",
  message:
    "Remote/cloud transports (Devin Cloud, Hermes Gateway, Hermes SSH) cannot reach localhost helix-app MCP, so Captain orchestration tools (captain_post_message, app_create_session) will be unavailable.",
};

const HERMES_ACP_WARNING: CaptainAgentCompatibilityWarning = {
  code: "hermes_partial_guardrail",
  badge: "Partial guardrail",
  title: "Partial shell guardrail on Hermes ACP",
  message:
    "Hermes ACP executes routine shell commands without sending request_permission, so Captain's shell delegation guardrail is only partially enforced.",
};

function commandBasenameLower(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
}

function parseStdioConfig(rawConfig: string | null | undefined): {
  command: string;
  args: string[];
} {
  if (!rawConfig) return { command: "", args: [] };
  try {
    const parsed = JSON.parse(rawConfig) as Record<string, unknown>;
    const command = typeof parsed.command === "string" ? parsed.command : "";
    const args = Array.isArray(parsed.args)
      ? parsed.args.filter((a): a is string => typeof a === "string")
      : [];
    return { command, args };
  } catch {
    return { command: "", args: [] };
  }
}

/**
 * Returns a non-blocking compatibility warning when a user selects an agent
 * for Captain Mode that either cannot reach localhost `helix-app` MCP
 * (`devin-cloud`, `hermes-gateway`, `hermes-ssh`) or only partially enforces
 * `request_permission` shell guardrails (`hermes acp`).
 */
export function getCaptainAgentCompatibilityWarning(
  candidate: AgentConnection | CaptainAgentCandidate | null | undefined,
): CaptainAgentCompatibilityWarning | null {
  if (!candidate) return null;

  const transport = (candidate.transport ?? "").trim().toLowerCase();
  const presetId =
    "presetId" in candidate ? (candidate.presetId ?? "").trim().toLowerCase() : "";

  const parsed = parseStdioConfig("config" in candidate ? candidate.config : undefined);
  const rawCommand =
    ("command" in candidate && candidate.command ? candidate.command : "") ||
    parsed.command;
  const cmdBase = commandBasenameLower(rawCommand);

  const rawArgs =
    ("args" in candidate && Array.isArray(candidate.args) && candidate.args.length > 0
      ? candidate.args
      : parsed.args) ?? [];
  const lowerArgs = rawArgs.map((a) => a.trim().toLowerCase());

  // 1. Remote/cloud transports that cannot reach localhost `helix-app` MCP.
  if (
    transport === "devin-cloud" ||
    transport === "hermes-gateway" ||
    presetId === "devin-cloud" ||
    presetId === "hermes-gateway" ||
    presetId === "hermes-ssh"
  ) {
    return REMOTE_CAPTAIN_WARNING;
  }

  // `hermes-ssh` is stored as a `stdio` transport invoking `ssh ... hermes acp`.
  if (cmdBase === "ssh") {
    return REMOTE_CAPTAIN_WARNING;
  }

  // 2. Local `hermes acp` (partial shell guardrail).
  if (presetId === "hermes" || cmdBase === "hermes") {
    const isAcpOrDefault =
      lowerArgs.length === 0 || lowerArgs.some((a) => a === "acp" || a === "--acp");
    if (isAcpOrDefault) {
      return HERMES_ACP_WARNING;
    }
  }

  return null;
}
