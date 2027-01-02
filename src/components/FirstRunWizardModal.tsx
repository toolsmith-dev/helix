import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Compass,
  Download,
  FolderOpen,
  KeyRound,
  Layers,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  DetectedAcpAgent,
  Project,
  SessionConfigOption,
} from "../types";
import type { UiMode } from "../settings";
import {
  bulkCreateAgentConnections,
  createAgentConnection,
  detectInstalledAgents,
  listAgentConnections,
  pickDirectory,
  probeAgentConfigOptions,
  setDefaultAgentConnection,
  updateAgentConnection,
} from "../api";
import { isLocalBackend } from "../backend";
import { cn } from "../lib/utils";
import { getCaptainAgentCompatibilityWarning } from "../utils/captainAgentCompatibility";
import AgentAuthModal from "./AgentAuthModal";
import AgentIcon from "./AgentIcon";
import RemotePathPickerModal from "./RemotePathPickerModal";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export interface FirstRunWizardCompletePayload {
  uiMode: UiMode;
  defaultAgentConnectionId: string | null;
  defaultModel: string | null;
  createdProject: Project | null;
  forceWorkspaceCaptain?: boolean;
}

export interface FirstRunWizardModalProps {
  initialUiMode: UiMode;
  existingAgents?: AgentConnection[];
  onAgentsChanged?: () => void;
  onCreateProject?: (payload: {
    name: string;
    workingDir: string;
    defaultAgentConnectionId: string | null;
  }) => Promise<Project>;
  onOpenImportSessions?: () => void;
  onComplete: (payload: FirstRunWizardCompletePayload) => void;
  onSkip: () => void;
}

interface WizardConnectorCard {
  key: string;
  presetId: string;
  label: string;
  command: string;
  args: string[];
  detected: boolean;
  connectedAgent: AgentConnection | null;
  source?: string;
  version?: string | null;
  authHint?: string | null;
  isPreselectedByDefault: boolean;
}

const FALLBACK_CONNECTOR_PRESETS: Array<{
  presetId: string;
  label: string;
  command: string;
  args: string[];
  authHint: string;
}> = [
  {
    presetId: "antigravity",
    label: "Antigravity",
    command: "agy",
    args: ["acp"],
    authHint: "Sign in with Google",
  },
  {
    presetId: "claude-code",
    label: "Claude Code",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
    authHint: "Anthropic login or API key",
  },
  {
    presetId: "codex",
    label: "Codex",
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp"],
    authHint: "OpenAI login or API key",
  },
  {
    presetId: "copilot",
    label: "GitHub Copilot CLI",
    command: "copilot",
    args: ["--acp"],
    authHint: "GitHub Copilot login",
  },
  {
    presetId: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["acp"],
    authHint: "Provider API key",
  },
];

function folderBasename(dirPath: string): string {
  const trimmed = dirPath.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function formatConnectorVersion(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return "";
  const match = trimmed.match(
    /(?:^|[^0-9A-Za-z._])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=$|[^0-9A-Za-z.]|\.(?!\d))/i,
  );
  if (!match?.[1]) return trimmed;
  return `v${match[1].replace(/[.-]+$/, "")}`;
}

function extractCommandFromAgent(agent: AgentConnection): string {
  try {
    const parsed = JSON.parse(agent.config || "{}") as Record<string, unknown>;
    if (typeof parsed.command === "string") return parsed.command;
  } catch {
    // ignore invalid JSON
  }
  return "";
}

function extractModelOption(
  options: SessionConfigOption[],
): SessionConfigOption | null {
  return (
    options.find(
      (opt) =>
        opt.category === "model" || opt.id.toLowerCase() === "model",
    ) ?? null
  );
}

function SimpleModeWireframe({
  selected,
  ariaLabel,
}: {
  selected: boolean;
  ariaLabel: string;
}) {
  return (
    <svg
      viewBox="0 0 280 156"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label={ariaLabel}
      data-testid="wireframe-simple-mode"
      className="w-full h-24 sm:h-auto rounded-lg border border-border/70 bg-background/90"
    >
      {/* Window chrome */}
      <rect x="0" y="0" width="280" height="20" className="fill-muted/70" />
      <circle cx="10" cy="10" r="2.5" className="fill-muted-foreground/40" />
      <circle cx="19" cy="10" r="2.5" className="fill-muted-foreground/40" />
      <circle cx="28" cy="10" r="2.5" className="fill-muted-foreground/40" />
      {/* Segmented pill: Simple active */}
      <rect
        x="212"
        y="5"
        width="58"
        height="10"
        rx="5"
        className="fill-background/80 stroke-border"
        strokeWidth="0.8"
      />
      <rect
        x="213.5"
        y="6.5"
        width="26"
        height="7"
        rx="3.5"
        className={selected ? "fill-primary" : "fill-primary/70"}
      />
      <rect
        x="244"
        y="8.5"
        width="20"
        height="3"
        rx="1.5"
        className="fill-muted-foreground/40"
      />

      {/* Slim SimpleModeBar */}
      <line
        x1="0"
        y1="20"
        x2="280"
        y2="20"
        className="stroke-border/70"
        strokeWidth="1"
      />
      <rect
        x="10"
        y="25"
        width="64"
        height="9"
        rx="4.5"
        className="fill-muted/80"
      />
      <circle
        cx="16"
        cy="29.5"
        r="2.2"
        className={selected ? "fill-primary" : "fill-primary/70"}
      />
      <rect
        x="22"
        y="28"
        width="44"
        height="3"
        rx="1.5"
        className="fill-foreground/50"
      />
      {/* Needs attention badge */}
      <rect
        x="218"
        y="25"
        width="52"
        height="9"
        rx="4.5"
        className="fill-amber-500/15 stroke-amber-500/40"
        strokeWidth="0.7"
      />
      <circle cx="225" cy="29.5" r="2" className="fill-amber-500" />
      <rect
        x="230"
        y="28"
        width="34"
        height="3"
        rx="1.5"
        className="fill-amber-600/60"
      />

      {/* Centered Captain chat column */}
      <rect
        x="48"
        y="44"
        width="184"
        height="16"
        rx="6"
        className="fill-muted/50 stroke-border/50"
        strokeWidth="0.8"
      />
      <rect
        x="56"
        y="49"
        width="92"
        height="3"
        rx="1.5"
        className="fill-foreground/45"
      />
      <rect
        x="56"
        y="54.5"
        width="140"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/35"
      />

      {/* Active Workstreams compact strip */}
      <rect
        x="48"
        y="66"
        width="184"
        height="24"
        rx="6"
        className={
          selected
            ? "fill-primary/8 stroke-primary/35"
            : "fill-muted/40 stroke-border/60"
        }
        strokeWidth="0.9"
      />
      <circle cx="57" cy="78" r="2.5" className="fill-emerald-500" />
      <rect
        x="64"
        y="74"
        width="58"
        height="3"
        rx="1.5"
        className="fill-foreground/55"
      />
      <rect
        x="64"
        y="80"
        width="88"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/40"
      />
      <rect
        x="196"
        y="73"
        width="28"
        height="10"
        rx="4"
        className="fill-background/90 stroke-border/70"
        strokeWidth="0.7"
      />

      {/* Second chat bubble */}
      <rect
        x="48"
        y="96"
        width="136"
        height="14"
        rx="5"
        className="fill-muted/40"
      />
      <rect
        x="56"
        y="101.5"
        width="96"
        height="3"
        rx="1.5"
        className="fill-muted-foreground/40"
      />

      {/* Centered Composer */}
      <rect
        x="44"
        y="122"
        width="192"
        height="22"
        rx="8"
        className="fill-card stroke-border"
        strokeWidth="1"
      />
      <rect
        x="54"
        y="131"
        width="84"
        height="3.5"
        rx="1.75"
        className="fill-muted-foreground/35"
      />
      <rect
        x="216"
        y="127"
        width="14"
        height="12"
        rx="4"
        className={selected ? "fill-primary" : "fill-primary/70"}
      />
    </svg>
  );
}

function AdvancedModeWireframe({
  selected,
  ariaLabel,
}: {
  selected: boolean;
  ariaLabel: string;
}) {
  return (
    <svg
      viewBox="0 0 280 156"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label={ariaLabel}
      data-testid="wireframe-advanced-mode"
      className="w-full h-24 sm:h-auto rounded-lg border border-border/70 bg-background/90"
    >
      {/* Window chrome */}
      <rect x="0" y="0" width="280" height="20" className="fill-muted/70" />
      <circle cx="10" cy="10" r="2.5" className="fill-muted-foreground/40" />
      <circle cx="19" cy="10" r="2.5" className="fill-muted-foreground/40" />
      <circle cx="28" cy="10" r="2.5" className="fill-muted-foreground/40" />
      {/* Segmented pill: Advanced active */}
      <rect
        x="196"
        y="5"
        width="58"
        height="10"
        rx="5"
        className="fill-background/80 stroke-border"
        strokeWidth="0.8"
      />
      <rect
        x="201"
        y="8.5"
        width="18"
        height="3"
        rx="1.5"
        className="fill-muted-foreground/40"
      />
      <rect
        x="224"
        y="6.5"
        width="28.5"
        height="7"
        rx="3.5"
        className={selected ? "fill-primary" : "fill-primary/70"}
      />
      {/* Layout toggle icons */}
      <rect
        x="258"
        y="6"
        width="7"
        height="8"
        rx="1.5"
        className="fill-muted-foreground/30"
      />
      <rect
        x="267"
        y="6"
        width="7"
        height="8"
        rx="1.5"
        className="fill-muted-foreground/30"
      />

      {/* Left Sidebar */}
      <rect x="0" y="20" width="66" height="136" className="fill-muted/35" />
      <line
        x1="66"
        y1="20"
        x2="66"
        y2="156"
        className="stroke-border/70"
        strokeWidth="1"
      />
      {/* Sidebar nav items: Mission Control, Inbox, PRs, Issues */}
      <rect
        x="6"
        y="26"
        width="54"
        height="10"
        rx="3"
        className={selected ? "fill-primary/15" : "fill-muted/70"}
      />
      <rect
        x="12"
        y="29.5"
        width="34"
        height="3"
        rx="1.5"
        className={selected ? "fill-primary/80" : "fill-foreground/45"}
      />
      <rect
        x="12"
        y="41"
        width="26"
        height="2.8"
        rx="1.4"
        className="fill-muted-foreground/40"
      />
      <rect
        x="12"
        y="49"
        width="32"
        height="2.8"
        rx="1.4"
        className="fill-muted-foreground/40"
      />
      <rect
        x="12"
        y="57"
        width="24"
        height="2.8"
        rx="1.4"
        className="fill-muted-foreground/40"
      />
      {/* Project tree */}
      <line
        x1="8"
        y1="67"
        x2="58"
        y2="67"
        className="stroke-border/60"
        strokeWidth="0.8"
      />
      <rect
        x="8"
        y="73"
        width="38"
        height="3"
        rx="1.5"
        className="fill-foreground/45"
      />
      <rect
        x="14"
        y="81"
        width="36"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/35"
      />
      <rect
        x="14"
        y="88"
        width="30"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/35"
      />
      <rect
        x="8"
        y="99"
        width="34"
        height="3"
        rx="1.5"
        className="fill-foreground/45"
      />
      <rect
        x="14"
        y="107"
        width="40"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/35"
      />

      {/* Multi-tab bar */}
      <rect x="66" y="20" width="214" height="16" className="fill-muted/25" />
      <line
        x1="66"
        y1="36"
        x2="280"
        y2="36"
        className="stroke-border/70"
        strokeWidth="1"
      />
      <rect
        x="70"
        y="23"
        width="48"
        height="11"
        rx="3"
        className="fill-card stroke-border/70"
        strokeWidth="0.7"
      />
      <rect
        x="122"
        y="24"
        width="44"
        height="10"
        rx="3"
        className="fill-muted/50"
      />
      <rect
        x="170"
        y="24"
        width="40"
        height="10"
        rx="3"
        className="fill-muted/50"
      />

      {/* Split main workspace: chat + inspector */}
      <rect
        x="74"
        y="44"
        width="120"
        height="22"
        rx="5"
        className="fill-muted/45"
      />
      <rect
        x="80"
        y="50"
        width="68"
        height="3"
        rx="1.5"
        className="fill-foreground/45"
      />
      <rect
        x="80"
        y="56"
        width="96"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/35"
      />
      <rect
        x="74"
        y="72"
        width="120"
        height="34"
        rx="5"
        className="fill-muted/35 stroke-border/50"
        strokeWidth="0.7"
      />
      <rect
        x="80"
        y="79"
        width="82"
        height="3"
        rx="1.5"
        className="fill-foreground/40"
      />
      <rect
        x="80"
        y="86"
        width="102"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/30"
      />
      <rect
        x="80"
        y="92"
        width="74"
        height="2.5"
        rx="1.25"
        className="fill-muted-foreground/30"
      />

      {/* Composer */}
      <rect
        x="74"
        y="114"
        width="120"
        height="18"
        rx="5"
        className="fill-card stroke-border"
        strokeWidth="0.9"
      />

      {/* Right inspector pane */}
      <line
        x1="202"
        y1="36"
        x2="202"
        y2="140"
        className="stroke-border/70"
        strokeWidth="1"
      />
      <rect
        x="208"
        y="44"
        width="64"
        height="18"
        rx="4"
        className="fill-muted/45"
      />
      <rect
        x="208"
        y="68"
        width="64"
        height="26"
        rx="4"
        className="fill-emerald-500/10 stroke-emerald-500/30"
        strokeWidth="0.7"
      />
      <rect
        x="208"
        y="100"
        width="64"
        height="22"
        rx="4"
        className="fill-muted/35"
      />

      {/* Bottom telemetry bar */}
      <rect x="66" y="140" width="214" height="16" className="fill-muted/45" />
      <line
        x1="66"
        y1="140"
        x2="280"
        y2="140"
        className="stroke-border/70"
        strokeWidth="0.8"
      />
      <rect
        x="74"
        y="146"
        width="40"
        height="3.5"
        rx="1.5"
        className="fill-muted-foreground/40"
      />
      <rect
        x="122"
        y="146"
        width="34"
        height="3.5"
        rx="1.5"
        className="fill-muted-foreground/40"
      />
      <rect
        x="230"
        y="146"
        width="40"
        height="3.5"
        rx="1.5"
        className="fill-emerald-500/50"
      />
    </svg>
  );
}

const STEPS = [
  {
    id: 1 as const,
    labelKey: "firstRun.steps.connectAgents" as const,
    compactLabelKey: "firstRun.steps.compact.connectAgents" as const,
  },
  {
    id: 2 as const,
    labelKey: "firstRun.steps.chooseWorkspace" as const,
    compactLabelKey: "firstRun.steps.compact.chooseWorkspace" as const,
  },
  {
    id: 3 as const,
    labelKey: "firstRun.steps.firstProject" as const,
    compactLabelKey: "firstRun.steps.compact.firstProject" as const,
  },
];

export default function FirstRunWizardModal({
  initialUiMode,
  existingAgents,
  onAgentsChanged,
  onCreateProject,
  onOpenImportSessions,
  onComplete,
  onSkip,
}: FirstRunWizardModalProps) {
  const { t } = useTranslation("modals");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const [showBodyScrollCue, setShowBodyScrollCue] = useState(false);

  // Signal when the wizard body has more content below the fold so mobile users
  // know connector cards / trailing controls continue past the viewport edge.
  useEffect(() => {
    const el = bodyScrollRef.current;
    if (!el) return;
    const update = () => {
      setShowBodyScrollCue(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    resizeObserver?.observe(el);
    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(update)
        : null;
    mutationObserver?.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      el.removeEventListener("scroll", update);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [step]);

  // Step 1 state: connectors + default Captain agent & model
  const [configuredAgents, setConfiguredAgents] = useState<AgentConnection[]>(
    () => existingAgents ?? [],
  );
  const [detectedAgents, setDetectedAgents] = useState<DetectedAcpAgent[]>([]);
  const [isScanning, setIsScanning] = useState(true);
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [defaultCaptainKey, setDefaultCaptainKey] = useState<string>("");
  const [modelOption, setModelOption] = useState<SessionConfigOption | null>(
    null,
  );
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [isProbingModel, setIsProbingModel] = useState(false);
  const [authModalAgent, setAuthModalAgent] = useState<AgentConnection | null>(
    null,
  );
  const [connectingKey, setConnectingKey] = useState<string | null>(null);
  const [isSavingStep1, setIsSavingStep1] = useState(false);
  const [step1Error, setStep1Error] = useState<string | null>(null);
  const [resolvedDefaultAgentId, setResolvedDefaultAgentId] = useState<
    string | null
  >(null);

  // Step 2 state: workspace mode
  const [selectedMode, setSelectedMode] = useState<UiMode>(initialUiMode);

  // Step 3 state: optional first project
  const [projectDir, setProjectDir] = useState("");
  const [projectName, setProjectName] = useState("");
  const [showRemoteDirPicker, setShowRemoteDirPicker] = useState(false);
  const [isFinishing, setIsFinishing] = useState(false);
  const [step3Error, setStep3Error] = useState<string | null>(null);

  const scanConnectors = useCallback(async () => {
    setIsScanning(true);
    setStep1Error(null);
    try {
      const [agentsResult, detectedResult] = await Promise.all([
        typeof listAgentConnections === "function"
          ? Promise.resolve(listAgentConnections()).catch(
              () => existingAgents ?? [],
            )
          : Promise.resolve(existingAgents ?? []),
        typeof detectInstalledAgents === "function"
          ? Promise.resolve(detectInstalledAgents()).catch(
              () => [] as DetectedAcpAgent[],
            )
          : Promise.resolve([] as DetectedAcpAgent[]),
      ]);
      const safeAgents = Array.isArray(agentsResult) ? agentsResult : [];
      const safeDetected = Array.isArray(detectedResult) ? detectedResult : [];
      setConfiguredAgents(safeAgents);
      setDetectedAgents(safeDetected);

      setSelectedKeys((prev) => {
        const next: Record<string, boolean> = { ...prev };
        for (const agent of safeAgents) {
          const key = `agent:${agent.id}`;
          if (next[key] === undefined) {
            next[key] = true;
          }
        }
        for (const det of safeDetected) {
          if (det.alreadyConfigured) continue;
          const key = `detected:${det.presetId}`;
          if (next[key] === undefined) {
            next[key] =
              det.source === "binary" ||
              det.source === "app_bundle" ||
              det.source === "npx_companion";
          }
        }
        return next;
      });

      setDefaultCaptainKey((prev) => {
        if (prev) return prev;
        const existingDefault = safeAgents.find((a) => a.is_default);
        if (existingDefault) return `agent:${existingDefault.id}`;
        if (safeAgents.length > 0) return `agent:${safeAgents[0].id}`;
        const firstPreferredDetected =
          safeDetected.find(
            (d) =>
              !d.alreadyConfigured &&
              (d.source === "binary" ||
                d.source === "app_bundle" ||
                d.source === "npx_companion"),
          ) ?? safeDetected.find((d) => !d.alreadyConfigured);
        if (firstPreferredDetected) {
          return `detected:${firstPreferredDetected.presetId}`;
        }
        return "";
      });
    } finally {
      setIsScanning(false);
    }
  }, [existingAgents]);

  useEffect(() => {
    void scanConnectors();
  }, [scanConnectors]);

  const connectorCards = useMemo<WizardConnectorCard[]>(() => {
    const cards: WizardConnectorCard[] = [];
    const matchedLabels = new Set<string>();

    // 1. Already-configured AgentConnections
    for (const agent of configuredAgents) {
      const lowerName = agent.name.trim().toLowerCase();
      matchedLabels.add(lowerName);
      const matchingDetected = detectedAgents.find(
        (d) =>
          d.alreadyConfigured &&
          d.label.trim().toLowerCase() === lowerName,
      );
      cards.push({
        key: `agent:${agent.id}`,
        presetId: matchingDetected?.presetId ?? agent.id,
        label: agent.name,
        command: extractCommandFromAgent(agent),
        args: [],
        detected: true,
        connectedAgent: agent,
        source: matchingDetected?.source,
        version: matchingDetected?.version,
        authHint: matchingDetected?.authHint,
        isPreselectedByDefault: true,
      });
    }

    // 2. Detected ACP connectors not yet configured
    const seenPresetIds = new Set<string>();
    for (const det of detectedAgents) {
      seenPresetIds.add(det.presetId);
      if (det.alreadyConfigured) continue;
      if (matchedLabels.has(det.label.trim().toLowerCase())) continue;
      matchedLabels.add(det.label.trim().toLowerCase());
      cards.push({
        key: `detected:${det.presetId}`,
        presetId: det.presetId,
        label: det.label,
        command: det.command,
        args: det.args,
        detected: true,
        connectedAgent: null,
        source: det.source,
        version: det.version,
        authHint: det.authHint,
        isPreselectedByDefault:
          det.source === "binary" ||
          det.source === "app_bundle" ||
          det.source === "npx_companion",
      });
    }

    // 3. Curated popular presets not detected yet (so user can still add key / login)
    for (const preset of FALLBACK_CONNECTOR_PRESETS) {
      if (seenPresetIds.has(preset.presetId)) continue;
      if (matchedLabels.has(preset.label.trim().toLowerCase())) continue;
      cards.push({
        key: `preset:${preset.presetId}`,
        presetId: preset.presetId,
        label: preset.label,
        command: preset.command,
        args: preset.args,
        detected: false,
        connectedAgent: null,
        authHint: preset.authHint,
        isPreselectedByDefault: false,
      });
    }

    return cards;
  }, [configuredAgents, detectedAgents]);

  // Choices for the Default Captain Agent SearchableConfigSelect
  const captainAgentChoices = useMemo<SelectChoice[]>(() => {
    const enabledCards = connectorCards.filter(
      (c) => c.connectedAgent !== null || Boolean(selectedKeys[c.key]),
    );
    const pool = enabledCards.length > 0 ? enabledCards : connectorCards;
    return pool.map((card) => {
      const warning = getCaptainAgentCompatibilityWarning(
        card.connectedAgent ?? {
          presetId: card.presetId,
          command: card.command,
          args: card.args,
          name: card.label,
        },
      );
      const baseDescription = card.connectedAgent
        ? "Connected"
        : card.detected
          ? "Detected locally"
          : card.authHint ?? "Available via ACP";
      return {
        value: card.key,
        name: card.label,
        description: warning
          ? `${baseDescription} · ${warning.badge}`
          : baseDescription,
      };
    });
  }, [connectorCards, selectedKeys]);

  // Ensure defaultCaptainKey stays valid when cards/toggles change
  useEffect(() => {
    if (captainAgentChoices.length === 0) return;
    if (
      !defaultCaptainKey ||
      !captainAgentChoices.some((c) => c.value === defaultCaptainKey)
    ) {
      setDefaultCaptainKey(captainAgentChoices[0].value);
    }
  }, [captainAgentChoices, defaultCaptainKey]);

  // Probe model options when defaultCaptainKey points to a configured AgentConnection
  const selectedCaptainCard = useMemo(
    () => connectorCards.find((c) => c.key === defaultCaptainKey) ?? null,
    [connectorCards, defaultCaptainKey],
  );

  const selectedCaptainWarning = useMemo(
    () =>
      selectedCaptainCard
        ? getCaptainAgentCompatibilityWarning(
            selectedCaptainCard.connectedAgent ?? {
              presetId: selectedCaptainCard.presetId,
              command: selectedCaptainCard.command,
              args: selectedCaptainCard.args,
              name: selectedCaptainCard.label,
            },
          )
        : null,
    [selectedCaptainCard],
  );

  useEffect(() => {
    let active = true;
    const agent = selectedCaptainCard?.connectedAgent ?? null;
    if (!agent || typeof probeAgentConfigOptions !== "function") {
      setModelOption(null);
      setSelectedModel("");
      setIsProbingModel(false);
      return;
    }

    // Pre-fill from saved default_config_options if present
    let savedDefaultModel = "";
    try {
      const parsed = JSON.parse(
        agent.default_config_options || "{}",
      ) as Record<string, string>;
      if (typeof parsed.model === "string") {
        savedDefaultModel = parsed.model;
      }
    } catch {
      // ignore
    }

    setIsProbingModel(true);
    Promise.resolve(probeAgentConfigOptions(agent.id))
      .then((opts) => {
        if (!active) return;
        const foundModel = extractModelOption(Array.isArray(opts) ? opts : []);
        setModelOption(foundModel);
        if (foundModel) {
          setSelectedModel(
            savedDefaultModel ||
              foundModel.currentValue ||
              foundModel.options[0]?.value ||
              "",
          );
        } else {
          setSelectedModel("");
        }
      })
      .catch(() => {
        if (active) {
          setModelOption(null);
          setSelectedModel("");
        }
      })
      .finally(() => {
        if (active) setIsProbingModel(false);
      });

    return () => {
      active = false;
    };
  }, [selectedCaptainCard?.connectedAgent?.id]);

  // Escape key closes/skips when no sub-modal is open
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (authModalAgent || showRemoteDirPicker) return;
      // Don't hijack Escape when a SearchableConfigSelect popover or ImportSessionsModal is open
      if (
        document.querySelector('[data-searchable-select-popover="true"]') ||
        document.querySelector('[data-import-sessions-modal="true"]')
      ) {
        return;
      }
      e.preventDefault();
      onSkip();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [authModalAgent, showRemoteDirPicker, onSkip]);

  const toggleConnectorCard = (card: WizardConnectorCard) => {
    setSelectedKeys((prev) => {
      const nextVal = !prev[card.key];
      return { ...prev, [card.key]: nextVal };
    });
  };

  const handleOpenAuthForCard = async (card: WizardConnectorCard) => {
    setStep1Error(null);
    if (card.connectedAgent) {
      setAuthModalAgent(card.connectedAgent);
      return;
    }
    setConnectingKey(card.key);
    try {
      const created = await createAgentConnection(
        card.label,
        "stdio",
        JSON.stringify(
          {
            command: card.command,
            args: card.args,
          },
          null,
          2,
        ),
        undefined,
        card.presetId,
      );
      setConfiguredAgents((prev) => [...prev, created]);
      setSelectedKeys((prev) => ({
        ...prev,
        [card.key]: false,
        [`agent:${created.id}`]: true,
      }));
      if (defaultCaptainKey === card.key || !defaultCaptainKey) {
        setDefaultCaptainKey(`agent:${created.id}`);
      }
      onAgentsChanged?.();
      setAuthModalAgent(created);
    } catch (err) {
      setStep1Error(err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingKey(null);
    }
  };

  const persistStep1Selections = async (): Promise<string | null> => {
    setIsSavingStep1(true);
    setStep1Error(null);
    try {
      const toCreate = connectorCards.filter(
        (c) =>
          c.connectedAgent === null &&
          (Boolean(selectedKeys[c.key]) || c.key === defaultCaptainKey),
      );

      let latestAgents = [...configuredAgents];
      const createdByCardKey = new Map<string, AgentConnection>();

      if (toCreate.length > 0 && typeof bulkCreateAgentConnections === "function") {
        const created = await bulkCreateAgentConnections(
          toCreate.map((c) => ({
            name: c.label,
            transport: "stdio",
            command: c.command,
            args: c.args,
            presetId: c.presetId,
          })),
        );
        if (Array.isArray(created)) {
          for (const agent of created) {
            const match = toCreate.find(
              (c) =>
                c.label.trim().toLowerCase() ===
                agent.name.trim().toLowerCase(),
            );
            if (match) {
              createdByCardKey.set(match.key, agent);
            }
          }
          latestAgents = [...latestAgents, ...created];
          setConfiguredAgents(latestAgents);
        }
      }

      // Resolve default Captain agent ID
      let defaultId: string | null = null;
      if (defaultCaptainKey.startsWith("agent:")) {
        defaultId = defaultCaptainKey.slice("agent:".length);
      } else if (createdByCardKey.has(defaultCaptainKey)) {
        defaultId = createdByCardKey.get(defaultCaptainKey)!.id;
        setDefaultCaptainKey(`agent:${defaultId}`);
      } else if (latestAgents.length > 0) {
        defaultId =
          latestAgents.find((a) => a.is_default)?.id ?? latestAgents[0].id;
      }

      if (defaultId && typeof setDefaultAgentConnection === "function") {
        await setDefaultAgentConnection(defaultId);
      }

      if (
        defaultId &&
        selectedModel &&
        modelOption &&
        typeof updateAgentConnection === "function"
      ) {
        const target = latestAgents.find((a) => a.id === defaultId);
        if (target) {
          let existingOpts: Record<string, string> = {};
          try {
            existingOpts = JSON.parse(target.default_config_options || "{}") as Record<
              string,
              string
            >;
          } catch {
            existingOpts = {};
          }
          const nextOpts = {
            ...existingOpts,
            [modelOption.id]: selectedModel,
          };
          const targetKind = target.agent_kind?.trim() || undefined;
          if (targetKind) {
            await updateAgentConnection(
              target.id,
              target.name,
              target.transport,
              target.config,
              JSON.stringify(nextOpts),
              targetKind,
            );
          } else {
            await updateAgentConnection(
              target.id,
              target.name,
              target.transport,
              target.config,
              JSON.stringify(nextOpts),
            );
          }
        }
      }

      setResolvedDefaultAgentId(defaultId);
      onAgentsChanged?.();
      return defaultId;
    } catch (err) {
      setStep1Error(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setIsSavingStep1(false);
    }
  };

  const handleNextFromStep1 = async () => {
    await persistStep1Selections();
    setStep(2);
  };

  const applyPickedDirectory = (picked: string) => {
    setProjectDir(picked);
    if (!projectName.trim()) {
      const base = folderBasename(picked);
      if (base) setProjectName(base);
    }
  };

  const handleBrowseFolder = async () => {
    if (!isLocalBackend()) {
      setShowRemoteDirPicker(true);
      return;
    }
    try {
      const picked = await pickDirectory(projectDir);
      if (picked) {
        applyPickedDirectory(picked);
      }
    } catch {
      // ignore cancelled/unsupported picker
    }
  };

  const handleFinish = async (opts?: { skipProject?: boolean }) => {
    setIsFinishing(true);
    setStep3Error(null);
    try {
      const finalDefaultAgentId =
        resolvedDefaultAgentId ??
        (selectedCaptainCard?.connectedAgent?.id ?? null);

      let createdProject: Project | null = null;
      const trimmedDir = projectDir.trim();
      const effectiveName =
        projectName.trim() || (trimmedDir ? folderBasename(trimmedDir) : "");

      if (!opts?.skipProject && effectiveName && onCreateProject) {
        createdProject = await onCreateProject({
          name: effectiveName,
          workingDir: trimmedDir,
          defaultAgentConnectionId: finalDefaultAgentId,
        });
      }

      onComplete({
        uiMode: selectedMode,
        defaultAgentConnectionId: finalDefaultAgentId,
        defaultModel: selectedModel || null,
        createdProject,
        forceWorkspaceCaptain: Boolean(opts?.skipProject),
      });
    } catch (err) {
      setStep3Error(err instanceof Error ? err.message : String(err));
    } finally {
      setIsFinishing(false);
    }
  };

  const hasProjectInput = Boolean(projectDir.trim() || projectName.trim());

  const modalContent = (
    <div
      data-testid="first-run-wizard-backdrop"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs px-3 sm:px-6 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="first-run-wizard-title"
        data-testid="first-run-wizard-modal"
        className="w-full max-w-2xl max-h-[calc(100dvh-1.5rem)] sm:max-h-[90dvh] rounded-xl border border-border bg-card text-card-foreground shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 pt-4 pb-3 border-b border-border/70 flex items-start justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <div className="h-9 w-9 rounded-lg bg-primary/12 text-primary flex items-center justify-center shrink-0">
              <Compass className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id="first-run-wizard-title"
                className="text-base font-semibold tracking-tight text-foreground"
              >
                {t("firstRun.title")}
              </h2>
              <p className="text-xs text-muted-foreground break-words">
                {t("firstRun.subtitle")}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="wizard-skip-button"
              onClick={onSkip}
              className="h-7 px-2.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {t("firstRun.skipSetup")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("firstRun.closeAria")}
              onClick={onSkip}
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Stepper */}
        <div
          aria-label={t("firstRun.stepsAria")}
          className="px-4 sm:px-5 py-2.5 bg-muted/25 border-b border-border/60 flex items-center gap-1 sm:gap-2 shrink-0"
        >
          {STEPS.map((s, idx) => {
            const isActive = step === s.id;
            const isCompleted = step > s.id;
            return (
              <div
                key={s.id}
                className="flex items-center gap-1 sm:gap-2 flex-1 min-w-0"
              >
                <button
                  type="button"
                  onClick={() => {
                    if (s.id < step) setStep(s.id);
                  }}
                  disabled={s.id > step}
                  className={cn(
                    "flex items-center gap-1.5 sm:gap-2 text-xs font-medium transition-colors min-w-0",
                    isActive
                      ? "text-foreground"
                      : isCompleted
                        ? "text-primary cursor-pointer hover:text-primary/80"
                        : "text-muted-foreground cursor-default",
                  )}
                >
                  <span
                    className={cn(
                      "h-5 w-5 rounded-full text-[11px] font-semibold flex items-center justify-center shrink-0 transition-colors",
                      isActive
                        ? "bg-primary text-primary-foreground"
                        : isCompleted
                          ? "bg-primary/15 text-primary"
                          : "bg-muted text-muted-foreground",
                    )}
                  >
                    {isCompleted ? <Check className="h-3 w-3" /> : s.id}
                  </span>
                  <span className="hidden sm:inline whitespace-nowrap">
                    {t(s.labelKey)}
                  </span>
                  <span className="sm:hidden whitespace-nowrap">
                    {t(s.compactLabelKey)}
                  </span>
                </button>
                {idx < STEPS.length - 1 && (
                  <div
                    className={cn(
                      "h-px flex-1",
                      isCompleted ? "bg-primary/40" : "bg-border/70",
                    )}
                  />
                )}
              </div>
            );
          })}
        </div>

        {/* Body */}
        <div className="relative flex-1 min-h-0 flex flex-col">
          <div
            ref={bodyScrollRef}
            data-testid="wizard-body"
            className="flex-1 min-h-0 overflow-y-auto px-4 pt-3 pb-6 sm:px-5 sm:pt-4 sm:pb-7"
          >
          {step === 1 && (
            <div data-testid="wizard-step-1" className="space-y-3 sm:space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">
                    {t("firstRun.step1.title")}
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {t("firstRun.step1.subtitle")}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isScanning}
                  onClick={() => void scanConnectors()}
                  className="h-7 px-2 text-xs text-muted-foreground shrink-0"
                >
                  <RefreshCw
                    className={cn(
                      "h-3.5 w-3.5 mr-1",
                      isScanning && "animate-spin",
                    )}
                  />
                  {t("firstRun.step1.rescan")}
                </Button>
              </div>

              {step1Error && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {step1Error}
                </div>
              )}

              {isScanning ? (
                <div className="py-8 flex flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-5 w-5 animate-spin text-primary" />
                  <span>{t("firstRun.step1.scanning")}</span>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 sm:gap-2.5">
                  {connectorCards.map((card) => {
                    const isChecked =
                      card.connectedAgent !== null
                        ? selectedKeys[card.key] !== false
                        : Boolean(selectedKeys[card.key]);
                    const isConnecting = connectingKey === card.key;
                    return (
                      <div
                        key={card.key}
                        data-testid={`wizard-connector-card-${card.presetId}`}
                        onClick={() => toggleConnectorCard(card)}
                        role="checkbox"
                        aria-checked={isChecked}
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === " " || e.key === "Enter") {
                            e.preventDefault();
                            toggleConnectorCard(card);
                          }
                        }}
                        className={cn(
                          "group rounded-lg border p-2.5 sm:p-3 transition-all cursor-pointer flex flex-col gap-1.5 sm:gap-2 select-none",
                          isChecked
                            ? "border-primary/60 bg-primary/5 shadow-xs"
                            : "border-border/70 bg-background/60 hover:border-border hover:bg-muted/30",
                        )}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="h-7 w-7 rounded-md bg-muted/70 flex items-center justify-center shrink-0">
                              <AgentIcon
                                agent={card.connectedAgent}
                                presetId={card.presetId}
                                className="h-4 w-4"
                              />
                            </div>
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-foreground truncate">
                                {card.label}
                              </div>
                              <div className="text-[11px] text-muted-foreground truncate">
                                {card.version
                                  ? formatConnectorVersion(card.version)
                                  : card.authHint ?? card.command}
                              </div>
                              {(() => {
                                const kind =
                                  card.connectedAgent?.agent_kind?.trim() ||
                                  (!card.connectedAgent || card.detected
                                    ? card.presetId
                                    : "");
                                return kind ? (
                                  <div
                                    data-testid={`wizard-kind-${card.presetId}`}
                                    className="text-[10px] font-mono text-sky-700 dark:text-sky-300 truncate"
                                  >
                                    {kind}
                                  </div>
                                ) : null;
                              })()}
                            </div>
                          </div>
                          <span
                            className={cn(
                              "h-4 w-4 rounded border flex items-center justify-center shrink-0 mt-0.5 transition-colors",
                              isChecked
                                ? "bg-primary border-primary text-primary-foreground"
                                : "border-muted-foreground/40 bg-background",
                            )}
                          >
                            {isChecked && <Check className="h-3 w-3" />}
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          {card.detected ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 className="h-2.5 w-2.5" />
                              {card.connectedAgent
                                ? t("firstRun.step1.detectedConnected")
                                : t("firstRun.step1.detected")}
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                              {t("firstRun.step1.notDetected")}
                            </span>
                          )}

                          <button
                            type="button"
                            data-testid={`wizard-auth-${card.presetId}`}
                            disabled={isConnecting}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleOpenAuthForCard(card);
                            }}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/80 transition-colors"
                          >
                            {isConnecting ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <KeyRound className="h-3 w-3" />
                            )}
                            {t("firstRun.step1.addKeyOrLogin")}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Default Captain agent & model picker */}
              <div className="rounded-lg border border-border/70 bg-muted/20 p-3 sm:p-3.5 space-y-3">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                  {t("firstRun.step1.defaultCaptainHeading")}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label
                      htmlFor="wizard-default-captain-agent"
                      className="block text-[11px] font-medium text-muted-foreground"
                    >
                      {t("firstRun.step1.defaultCaptainAgent")}
                    </label>
                    <SearchableConfigSelect
                      id="wizard-default-captain-agent"
                      ariaLabel={t("firstRun.step1.defaultCaptainAgent")}
                      optionName={t("firstRun.step1.captainAgentOptionName")}
                      choices={captainAgentChoices}
                      value={defaultCaptainKey}
                      onChange={setDefaultCaptainKey}
                      placeholder={t("firstRun.step1.selectCaptainPlaceholder")}
                      disabled={captainAgentChoices.length === 0}
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="wizard-default-captain-model"
                      className="block text-[11px] font-medium text-muted-foreground"
                    >
                      {t("firstRun.step1.defaultModel")}
                    </label>
                    {isProbingModel ? (
                      <div className="h-9 px-2.5 rounded-md border border-input bg-background/60 flex items-center gap-2 text-xs text-muted-foreground">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{t("firstRun.step1.loadingModels")}</span>
                      </div>
                    ) : modelOption && modelOption.options.length > 0 ? (
                      <SearchableConfigSelect
                        id="wizard-default-captain-model"
                        ariaLabel={t("firstRun.step1.defaultCaptainModelAria")}
                        optionName={modelOption.name || "Model"}
                        optionId={modelOption.id}
                        optionCategory={modelOption.category ?? "model"}
                        choices={modelOption.options}
                        value={selectedModel}
                        onChange={setSelectedModel}
                        placeholder={t("firstRun.step1.agentDefaultModel")}
                      />
                    ) : (
                      <div className="h-9 px-2.5 rounded-md border border-dashed border-border/80 bg-background/40 flex items-center text-[11px] text-muted-foreground">
                        {t("firstRun.step1.usesAgentDefaultModel")}
                      </div>
                    )}
                  </div>
                </div>

                {selectedCaptainWarning && (
                  <div
                    role="status"
                    data-testid="wizard-captain-agent-warning"
                    data-warning-code={selectedCaptainWarning.code}
                    className="rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-semibold text-[11px] flex items-center gap-1.5 flex-wrap">
                        <span>{selectedCaptainWarning.title}</span>
                        <span className="inline-flex items-center rounded-full border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium">
                          {selectedCaptainWarning.badge}
                        </span>
                      </div>
                      <p className="text-[11px] opacity-90 leading-relaxed">
                        {selectedCaptainWarning.message}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {step === 2 && (
            <div data-testid="wizard-step-2" className="space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {t("firstRun.step2.title")}
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {t("firstRun.step2.subtitle")}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                {/* Simple Mode Card */}
                <button
                  type="button"
                  data-testid="wizard-mode-simple"
                  aria-pressed={selectedMode === "simple"}
                  onClick={() => setSelectedMode("simple")}
                  className={cn(
                    "text-left rounded-xl border p-3.5 transition-all flex flex-col gap-3 focus:outline-none focus:ring-2 focus:ring-ring",
                    selectedMode === "simple"
                      ? "border-primary bg-primary/5 ring-1 ring-primary/40 shadow-sm"
                      : "border-border/70 bg-background/60 hover:border-border hover:bg-muted/25",
                  )}
                >
                  <SimpleModeWireframe
                    selected={selectedMode === "simple"}
                    ariaLabel={t("firstRun.step2.simpleModePreviewAria")}
                  />
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {t("firstRun.step2.simpleModeTitle")}
                      </span>
                      <span className="inline-flex items-center rounded-full bg-primary/12 border border-primary/25 px-2 py-0.5 text-[10px] font-medium text-primary">
                        {t("firstRun.step2.simpleModeBadge")}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t("firstRun.step2.simpleModeDescription")}
                    </p>
                  </div>
                </button>

                {/* Advanced Mode Card */}
                <button
                  type="button"
                  data-testid="wizard-mode-advanced"
                  aria-pressed={selectedMode === "advanced"}
                  onClick={() => setSelectedMode("advanced")}
                  className={cn(
                    "text-left rounded-xl border p-3.5 transition-all flex flex-col gap-3 focus:outline-none focus:ring-2 focus:ring-ring",
                    selectedMode === "advanced"
                      ? "border-primary bg-primary/5 ring-1 ring-primary/40 shadow-sm"
                      : "border-border/70 bg-background/60 hover:border-border hover:bg-muted/25",
                  )}
                >
                  <AdvancedModeWireframe
                    selected={selectedMode === "advanced"}
                    ariaLabel={t("firstRun.step2.advancedModePreviewAria")}
                  />
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {t("firstRun.step2.advancedModeTitle")}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                        <Layers className="h-3 w-3" />
                        {t("firstRun.step2.advancedModeBadge")}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t("firstRun.step2.advancedModeDescription")}
                    </p>
                  </div>
                </button>
              </div>

              <p className="text-center text-xs text-muted-foreground">
                {t("firstRun.step2.switchAnytime")}
              </p>
            </div>
          )}

          {step === 3 && (
            <div data-testid="wizard-step-3" className="space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {t("firstRun.step3.title")}{" "}
                  <span className="font-normal text-muted-foreground">
                    {t("firstRun.step3.optional")}
                  </span>
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {t("firstRun.step3.subtitle")}
                </p>
              </div>

              {step3Error && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {step3Error}
                </div>
              )}

              <div className="rounded-lg border border-border/70 bg-muted/20 p-4 space-y-3.5">
                <div className="space-y-1.5">
                  <label
                    htmlFor="wizard-project-dir"
                    className="block text-xs font-medium text-foreground"
                  >
                    {t("firstRun.step3.repositoryFolder")}
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      id="wizard-project-dir"
                      type="text"
                      value={projectDir}
                      onChange={(e) => {
                        const val = e.target.value;
                        setProjectDir(val);
                        if (!projectName.trim()) {
                          const base = folderBasename(val);
                          if (base) setProjectName(base);
                        }
                      }}
                      placeholder={t("firstRun.step3.repositoryFolderPlaceholder")}
                      className="flex-1 h-9 text-xs font-mono"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="wizard-browse-folder"
                      onClick={() => void handleBrowseFolder()}
                      className="h-9 px-3 text-xs shrink-0"
                    >
                      <FolderOpen className="h-3.5 w-3.5 mr-1.5" />
                      {t("firstRun.step3.browse")}
                    </Button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="wizard-project-name"
                    className="block text-xs font-medium text-foreground"
                  >
                    {t("firstRun.step3.projectName")}
                  </label>
                  <Input
                    id="wizard-project-name"
                    type="text"
                    value={projectName}
                    onChange={(e) => setProjectName(e.target.value)}
                    placeholder={t("firstRun.step3.projectNamePlaceholder")}
                    className="h-9 text-xs"
                  />
                </div>
              </div>

              {onOpenImportSessions && (
                <div
                  data-testid="wizard-import-sessions-card"
                  className="rounded-lg border border-border/70 bg-muted/15 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="h-8 w-8 rounded-md bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0 mt-0.5">
                      <Download className="h-4 w-4 text-primary" />
                    </div>
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-foreground">
                        {t("firstRun.step3.importSessionsTitle")}
                      </div>
                      <p className="text-[11px] text-muted-foreground leading-relaxed">
                        {t("firstRun.step3.importSessionsDescription")}
                      </p>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="wizard-import-sessions-button"
                    onClick={onOpenImportSessions}
                    className="h-8 px-3 text-xs shrink-0"
                  >
                    <Download className="h-3.5 w-3.5 mr-1.5" />
                    {t("firstRun.step3.importSessionsButton")}
                  </Button>
                </div>
              )}

              <p
                id="wizard-skip-hint"
                className="text-xs text-muted-foreground"
              >
                {t("firstRun.step3.skipHint")}
              </p>
            </div>
          )}
          </div>
          {showBodyScrollCue && (
            <div
              aria-hidden="true"
              data-testid="wizard-scroll-fade"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-6 helix-scroll-fade-bottom"
            />
          )}
        </div>

        {showBodyScrollCue && (
          <div
            data-testid="wizard-scroll-cue"
            aria-hidden="true"
            className="shrink-0 flex items-center justify-center gap-1 py-0.5 bg-card text-[10px] font-medium text-muted-foreground"
          >
            <ChevronDown className="h-3 w-3 shrink-0" />
            <span>{t("firstRun.scrollMore")}</span>
          </div>
        )}

        {/* Footer */}
        {step === 3 ? (
          <div className="px-5 py-3.5 border-t border-border/70 bg-muted/15 flex flex-wrap sm:flex-nowrap items-center gap-2 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="wizard-back-button"
              disabled={isFinishing}
              onClick={() => setStep(2)}
              className="h-8 px-3 text-xs order-2 sm:order-1"
            >
              <ArrowLeft className="h-3.5 w-3.5 mr-1" />
              {t("firstRun.footer.back")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="wizard-skip-project"
              disabled={isFinishing}
              title={t("firstRun.footer.skipForNowTitle")}
              aria-describedby="wizard-skip-hint"
              onClick={() => void handleFinish({ skipProject: true })}
              className="h-8 px-3 text-xs text-muted-foreground hover:text-foreground order-3 sm:order-2 ml-auto"
            >
              {t("firstRun.footer.skipForNow")}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="wizard-finish-button"
              disabled={isFinishing || (!hasProjectInput && selectedMode === "simple")}
              onClick={() => void handleFinish({ skipProject: false })}
              className="h-8 px-4 text-xs order-1 w-full sm:order-3 sm:w-auto"
            >
              {isFinishing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  {t("firstRun.footer.starting")}
                </>
              ) : hasProjectInput || selectedMode === "simple" ? (
                t("firstRun.footer.addProjectAndStart")
              ) : (
                t("firstRun.footer.launchMissionControl")
              )}
            </Button>
          </div>
        ) : (
          <div
            data-testid="wizard-footer"
            className="px-4 sm:px-5 py-3.5 border-t border-border bg-muted/15 shadow-inner flex items-center justify-between gap-2 shrink-0"
          >
            <div>
              {step > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="wizard-back-button"
                  disabled={isSavingStep1 || isFinishing}
                  onClick={() => setStep(1)}
                  className="h-8 px-3 text-xs"
                >
                  <ArrowLeft className="h-3.5 w-3.5 mr-1" />
                  {t("firstRun.footer.back")}
                </Button>
              )}
            </div>

            <div className="flex items-center gap-2">
              {step === 1 && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="wizard-next-button"
                  disabled={isSavingStep1}
                  onClick={() => void handleNextFromStep1()}
                  className="h-8 px-4 text-xs"
                >
                  {isSavingStep1 ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                      {t("firstRun.footer.saving")}
                    </>
                  ) : (
                    <>
                      {t("firstRun.footer.next")}
                      <ArrowRight className="h-3.5 w-3.5 ml-1" />
                    </>
                  )}
                </Button>
              )}

              {step === 2 && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="wizard-next-button"
                  onClick={() => setStep(3)}
                  className="h-8 px-4 text-xs"
                >
                  {t("firstRun.footer.next")}
                  <ArrowRight className="h-3.5 w-3.5 ml-1" />
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      {authModalAgent && (
        <AgentAuthModal
          agent={authModalAgent}
          onClose={() => setAuthModalAgent(null)}
          onAuthenticated={() => {
            setSelectedKeys((prev) => ({
              ...prev,
              [`agent:${authModalAgent.id}`]: true,
            }));
            onAgentsChanged?.();
          }}
        />
      )}

      {showRemoteDirPicker && (
        <RemotePathPickerModal
          mode="directory"
          initialPath={projectDir}
          title={t("firstRun.step3.selectProjectFolderTitle")}
          onSelect={(picked) => {
            setShowRemoteDirPicker(false);
            applyPickedDirectory(picked);
          }}
          onClose={() => setShowRemoteDirPicker(false)}
        />
      )}
    </div>
  );

  return createPortal(modalContent, document.body);
}
