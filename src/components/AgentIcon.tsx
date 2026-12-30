import { Bot } from "lucide-react";
import type { AgentConnection } from "../types";
import { cn } from "../lib/utils";
import antigravityIcon from "../assets/agent-icons/antigravity.svg";
import claudeIcon from "../assets/agent-icons/claude.svg";
import copilotIcon from "../assets/agent-icons/copilot.svg";
import deepseekIcon from "../assets/agent-icons/deepseek.svg";
import devinIcon from "../assets/agent-icons/devin.svg";
import geminiIcon from "../assets/agent-icons/gemini.svg";
import hermesIcon from "../assets/agent-icons/hermes.svg";
import openaiIcon from "../assets/agent-icons/openai.svg";
import opencodeIcon from "../assets/agent-icons/opencode.svg";

export type AgentBrand =
  | "antigravity"
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "copilot"
  | "deepseek"
  | "devin"
  | "opencode"
  | "hermes"
  | "generic";

const BRAND_ASSETS: Record<
  Exclude<AgentBrand, "generic">,
  { src: string; monochrome: boolean }
> = {
  antigravity: { src: antigravityIcon, monochrome: false },
  "claude-code": { src: claudeIcon, monochrome: false },
  codex: { src: openaiIcon, monochrome: true },
  "gemini-cli": { src: geminiIcon, monochrome: false },
  copilot: { src: copilotIcon, monochrome: true },
  deepseek: { src: deepseekIcon, monochrome: false },
  devin: { src: devinIcon, monochrome: false },
  opencode: { src: opencodeIcon, monochrome: true },
  hermes: { src: hermesIcon, monochrome: true },
};

export function resolveAgentBrand(
  agent?: Pick<AgentConnection, "name" | "transport" | "config"> | null,
  presetId?: string | null,
): AgentBrand {
  if (presetId) {
    const pid = presetId.toLowerCase();
    if (pid === "antigravity") return "antigravity";
    if (pid === "claude-code") return "claude-code";
    if (pid === "codex") return "codex";
    if (pid === "gemini-cli") return "gemini-cli";
    if (pid === "copilot") return "copilot";
    if (pid === "deepseek-harness") return "deepseek";
    if (pid === "devin-cli" || pid === "devin-desktop" || pid === "devin-cloud") return "devin";
    if (pid === "opencode") return "opencode";
    if (pid.startsWith("hermes")) return "hermes";
    if (pid === "omp" || pid === "jcode") return "generic";
  }

  if (!agent) return "generic";
  if (agent.transport === "hermes-gateway") return "hermes";
  if (agent.transport === "devin-cloud") return "devin";

  const haystack = `${agent.name} ${agent.config ?? ""}`.toLowerCase();
  if (haystack.includes("antigravity") || /\bagy\b/.test(haystack)) {
    return "antigravity";
  }
  if (haystack.includes("claude")) return "claude-code";
  if (haystack.includes("codex")) return "codex";
  if (haystack.includes("copilot")) return "copilot";
  if (haystack.includes("hermes")) return "hermes";
  if (haystack.includes("opencode")) return "opencode";
  if (haystack.includes("devin")) return "devin";
  if (haystack.includes("gemini")) return "gemini-cli";
  if (haystack.includes("deepseek") || /\bdsh\b/.test(haystack)) {
    return "deepseek";
  }
  return "generic";
}

interface AgentIconProps {
  agent?: Pick<AgentConnection, "name" | "transport" | "config"> | null;
  presetId?: string | null;
  className?: string;
}

export default function AgentIcon({
  agent,
  presetId,
  className,
}: AgentIconProps) {
  const brand = resolveAgentBrand(agent, presetId);
  if (brand === "generic") {
    return (
      <Bot
        aria-hidden="true"
        data-agent-brand="generic"
        className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground", className)}
      />
    );
  }

  const asset = BRAND_ASSETS[brand];
  return (
    <img
      src={asset.src}
      alt=""
      aria-hidden="true"
      data-agent-brand={brand}
      className={cn(
        "h-3.5 w-3.5 shrink-0 object-contain",
        asset.monochrome && "dark:invert",
        className,
      )}
    />
  );
}
