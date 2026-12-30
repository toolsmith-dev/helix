import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FlaskConical,
  FolderOpen,
  Info,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react";
import type {
  AcpProviderUpdateCheck,
  AcpProviderUpdateProgressEvent,
  AcpProviderUpdateResult,
  AcpProviderUpdateStrategy,
  AgentConnection,
  AgentMemoryOwner,
  AgentMemoryStatus,
  AgentRuntimePrereqs,
  AgentTestResult,
  DetectedAcpAgent,
  InstallNodejsResult,
  SecretSummary,
  SessionConfigOption,
  Transport,
} from "../types";
import AgentAuthModal from "./AgentAuthModal";
import MissingRuntimeCallout from "./MissingRuntimeCallout";
import RemotePathPickerModal from "./RemotePathPickerModal";
import AgentIcon from "./AgentIcon";
import SearchableConfigSelect from "./SearchableConfigSelect";
import {
  bulkCreateAgentConnections,
  checkAcpProviderUpdates,
  checkAgentRuntimePrereqs,
  createAgentConnection,
  deleteAgentConnection,
  detectAgentExecutable,
  detectInstalledAgents,
  getAgentMemoryStatus,
  installNodejsRuntime,
  listAgentConnections,
  listSecrets,
  pickExecutableFile,
  probeAgentConfigOptions,
  setDefaultAgentConnection,
  testAgentConnection,
  updateAcpProvider,
  updateAgentConnection,
  updateAllAcpProviders,
  upsertSecret,
} from "../api";
import { backendListen, getActiveRemoteBackend, isLocalBackend } from "../backend";
import KeyValueSecretsEditor, {
  kvObjectToRows,
  resolveKvRowsToRecord,
  type KvSecretRow,
} from "./KeyValueSecretsEditor";
import SecretFieldInput, {
  extractSecretRef,
  sanitizeSecretName,
} from "./SecretFieldInput";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { detectMissingRuntime, presetUsesNpx } from "../utils/missingRuntime";

interface AgentConnectionPanelProps {
  onClose?: () => void;
  embedded?: boolean;
  onAgentsChanged?: () => void;
}

interface AcpPreset {
  id: string;
  label: string;
  transport: Transport;
  config: Record<string, unknown>;
  requiresLocalBinary?: boolean;
  requiresSshTarget?: boolean;
  requiresGatewayConfig?: boolean;
  requiresDevinCloudConfig?: boolean;
  remoteCommand?: string;
}

const ACP_PRESETS: AcpPreset[] = [
  {
    id: "antigravity",
    label: "Antigravity",
    transport: "stdio",
    config: { command: "agy", args: ["acp"] },
  },
  {
    id: "claude-code",
    label: "Claude Code",
    transport: "stdio",
    config: { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp"] },
  },
  {
    id: "codex",
    label: "Codex",
    transport: "stdio",
    config: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp"] },
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI",
    transport: "stdio",
    config: { command: "copilot", args: ["--acp"] },
  },
  {
    id: "hermes",
    label: "Hermes (Local)",
    transport: "stdio",
    config: { command: "hermes", args: ["acp"] },
  },
  {
    id: "hermes-gateway",
    label: "Hermes (Remote HTTP Gateway)",
    transport: "hermes-gateway",
    config: { url: "" },
    requiresGatewayConfig: true,
  },
  {
    id: "hermes-ssh",
    label: "Hermes (Remote SSH)",
    transport: "stdio",
    config: { command: "ssh", args: ["-T", "", "hermes", "acp"] },
    requiresSshTarget: true,
    remoteCommand: "hermes acp",
  },
  {
    id: "opencode",
    label: "OpenCode",
    transport: "stdio",
    config: { command: "opencode", args: ["acp"] },
  },
  {
    id: "omp",
    label: "Oh My Pi (OMP)",
    transport: "stdio",
    config: { command: "omp", args: ["acp"] },
  },
  {
    id: "jcode",
    label: "Jcode",
    transport: "stdio",
    config: { command: "jcode", args: ["acp"] },
  },
  {
    id: "devin-cloud",
    label: "Devin Cloud",
    transport: "devin-cloud",
    config: { token: "", orgId: "" },
    requiresDevinCloudConfig: true,
  },
  {
    id: "devin-cli",
    label: "Devin CLI",
    transport: "stdio",
    config: { command: "devin", args: ["acp"] },
  },
  {
    id: "devin-desktop",
    label: "Devin Desktop",
    transport: "stdio",
    config: { command: "", args: ["acp"] },
    requiresLocalBinary: true,
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    transport: "stdio",
    config: { command: "npx", args: ["-y", "@google/gemini-cli", "--acp"] },
  },
  {
    id: "deepseek-harness",
    label: "DeepSeek Harness",
    transport: "stdio",
    config: { command: "", args: ["--profile", "acp"] },
    requiresLocalBinary: true,
  },
];

function parseArgs(raw: string): string[] {
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function summarizeConfig(transport: Transport, rawConfig: string): string {
  try {
    const parsed = JSON.parse(rawConfig) as Record<string, unknown>;
    if (transport === "stdio" && typeof parsed.command === "string") {
      const args = Array.isArray(parsed.args)
        ? parsed.args.filter((a): a is string => typeof a === "string").join(" ")
        : "";
      return args ? `${parsed.command} ${args}` : parsed.command;
    }
    if (transport === "devin-cloud") {
      const org = typeof parsed.orgId === "string" && parsed.orgId.trim() ? ` (${parsed.orgId.trim()})` : "";
      const ws = typeof parsed.wsUrl === "string" && parsed.wsUrl.trim() ? parsed.wsUrl.trim() : "wss://api.devin.ai/acp/live";
      return `${ws}${org}`;
    }
    if (typeof parsed.url === "string") {
      return parsed.url;
    }
  } catch {
    // ignore invalid JSON in summary
  }
  return "";
}

function parseAgentMemoryOwnerFromConfig(rawConfig: string): AgentMemoryOwner {
  try {
    const parsed = JSON.parse(rawConfig) as Record<string, unknown>;
    const mem = parsed.memory;
    if (mem && typeof mem === "object" && !Array.isArray(mem)) {
      const owner = (mem as Record<string, unknown>).owner;
      if (typeof owner === "string") {
        const lower = owner.trim().toLowerCase();
        if (lower === "helix" || lower === "agent" || lower === "off" || lower === "auto") {
          return lower;
        }
        if (lower === "none" || lower === "disabled") {
          return "off";
        }
      }
    }
  } catch {
    // ignore invalid JSON
  }
  return "auto";
}

function applyAgentMemoryOwnerToParsed(
  parsed: Record<string, unknown>,
  owner: AgentMemoryOwner,
): void {
  const existing =
    parsed.memory && typeof parsed.memory === "object" && !Array.isArray(parsed.memory)
      ? { ...(parsed.memory as Record<string, unknown>) }
      : {};
  if (owner === "auto") {
    delete existing.owner;
    if (Object.keys(existing).length === 0) {
      delete parsed.memory;
    } else {
      parsed.memory = existing;
    }
  } else {
    parsed.memory = { ...existing, owner };
  }
}

function parseDefaultConfigOptions(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && v.trim()) {
          result[k] = v;
        }
      }
      return result;
    }
  } catch {
    // ignore invalid JSON
  }
  return {};
}

interface CachedAgentTestEntry {
  config: string;
  result: AgentTestResult;
}

function getAgentTestCacheKey(): string {
  const remote = getActiveRemoteBackend();
  return `helix:agent-test-results:${remote?.url ?? "local"}`;
}

function readAgentTestCache(): Record<string, CachedAgentTestEntry> {
  try {
    const raw = window.localStorage.getItem(getAgentTestCacheKey());
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, CachedAgentTestEntry>;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function writeAgentTestCache(cache: Record<string, CachedAgentTestEntry>) {
  try {
    window.localStorage.setItem(getAgentTestCacheKey(), JSON.stringify(cache));
  } catch {
    // ignore storage errors
  }
}

function formatVersionTag(version?: string | null): string {
  if (!version) return "";
  const trimmed = version.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("v") || trimmed.startsWith("V")
    ? `v${trimmed.slice(1)}`
    : `v${trimmed}`;
}

function strategyBadgeLabel(strategy: AcpProviderUpdateStrategy): string {
  switch (strategy) {
    case "npm_global":
      return "npm";
    case "npx_ephemeral":
      return "npx";
    case "self_update_cli":
      return "CLI";
    case "manual_only":
      return "Manual";
  }
}

function providerStageLabel(stage?: string | null): string {
  switch (stage) {
    case "starting":
      return "Starting…";
    case "running":
      return "Updating…";
    case "verifying":
      return "Verifying…";
    case "completed":
      return "Updated";
    case "failed":
      return "Failed";
    default:
      return "Updating…";
  }
}

function providerCheckSortRank(check: AcpProviderUpdateCheck): number {
  if (check.updateAvailable && check.canAutoUpdate) return 0;
  if (check.updateAvailable) return 1;
  if (check.status === "error") return 2;
  if (check.status === "up_to_date") return 3;
  if (check.status === "unknown") return 4;
  return 5;
}

function sortProviderChecks(
  checks: AcpProviderUpdateCheck[],
): AcpProviderUpdateCheck[] {
  return [...checks].sort((a, b) => {
    const diff = providerCheckSortRank(a) - providerCheckSortRank(b);
    if (diff !== 0) return diff;
    return a.label.localeCompare(b.label);
  });
}

function inferPresetIdFromConnection(conn: AgentConnection): string | null {
  if (conn.transport !== "stdio") return null;
  try {
    const parsed = JSON.parse(conn.config) as Record<string, unknown>;
    const command =
      typeof parsed.command === "string" ? parsed.command.toLowerCase() : "";
    const args = Array.isArray(parsed.args)
      ? parsed.args
          .filter((a): a is string => typeof a === "string")
          .join(" ")
          .toLowerCase()
      : "";
    const full = `${command} ${args}`;
    const baseName = command
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.(exe|cmd|bat|ps1)$/i, "") ?? "";

    if (full.includes("claude-agent-acp") || baseName === "claude-agent-acp") {
      return "claude-code";
    }
    if (full.includes("codex-acp") || baseName === "codex-acp") {
      return "codex";
    }
    if (full.includes("gemini-cli") || baseName === "gemini") {
      return "gemini-cli";
    }
    if (baseName === "copilot" || full.includes("@github/copilot")) {
      return "copilot";
    }
    if (baseName === "omp") return "omp";
    if (baseName === "opencode") return "opencode";
    if (baseName === "jcode") return "jcode";
    if (baseName === "hermes") return "hermes";
    if (baseName === "agy" || baseName === "antigravity") return "antigravity";
    if (baseName === "dsh") return "deepseek-harness";
    if (baseName === "devin") {
      if (command.includes("resources") || command.includes("windsurf")) {
        return "devin-desktop";
      }
      return "devin-cli";
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

function matchConnectionToProviderCheck(
  conn: AgentConnection,
  checks: AcpProviderUpdateCheck[],
): AcpProviderUpdateCheck | undefined {
  if (checks.length === 0) return undefined;
  const inferredPresetId = inferPresetIdFromConnection(conn);
  if (inferredPresetId) {
    const byId = checks.find((c) => c.presetId === inferredPresetId);
    if (byId) return byId;
  }
  const lowerName = conn.name.trim().toLowerCase();
  return checks.find((c) => c.label.trim().toLowerCase() === lowerName);
}

export default function AgentConnectionPanel({
  onClose,
  embedded = false,
  onAgentsChanged,
}: AgentConnectionPanelProps) {
  const { t } = useTranslation("settings");
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [presetId, setPresetId] = useState<string>("");
  const [name, setName] = useState("");
  const [agentKind, setAgentKind] = useState("");
  const [transport, setTransport] = useState<Transport>("stdio");
  const [config, setConfig] = useState("");
  const [executablePath, setExecutablePath] = useState("");
  const [argsText, setArgsText] = useState("acp");
  const [sshTarget, setSshTarget] = useState("");
  const [remoteCommand, setRemoteCommand] = useState("hermes acp");
  const [gatewayUrl, setGatewayUrl] = useState("");
  const [gatewayUsername, setGatewayUsername] = useState("");
  const [gatewayPassword, setGatewayPassword] = useState("");
  const [gatewayToken, setGatewayToken] = useState("");
  const [gatewayProfile, setGatewayProfile] = useState("");
  const [gatewayResumeBotChat, setGatewayResumeBotChat] = useState(false);
  const [pendingGatewayPassword, setPendingGatewayPassword] = useState("");
  const [pendingGatewayToken, setPendingGatewayToken] = useState("");
  const [devinToken, setDevinToken] = useState("");
  const [pendingDevinToken, setPendingDevinToken] = useState("");
  const [devinOrgId, setDevinOrgId] = useState("");
  const [devinDefaultRepos, setDevinDefaultRepos] = useState("");
  const [secrets, setSecrets] = useState<SecretSummary[]>([]);
  const [kvRows, setKvRows] = useState<KvSecretRow[]>([]);
  const [memoryOwner, setMemoryOwner] = useState<AgentMemoryOwner>("auto");
  const [agentMemoryStatus, setAgentMemoryStatus] =
    useState<AgentMemoryStatus | null>(null);
  const [detectWarning, setDetectWarning] = useState<string | null>(null);
  const [showCustomBinaryPath, setShowCustomBinaryPath] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<AgentConnection | null>(null);
  const [isFormModalOpen, setIsFormModalOpen] = useState(false);
  const [showAllPresets, setShowAllPresets] = useState(false);
  const [defaultConfigOptions, setDefaultConfigOptions] = useState<
    Record<string, string>
  >({});
  const [probedOptionsByAgent, setProbedOptionsByAgent] = useState<
    Record<string, SessionConfigOption[]>
  >({});
  const [isProbingDefaults, setIsProbingDefaults] = useState(false);
  const [testingAgentId, setTestingAgentId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, AgentTestResult>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [detectedAgents, setDetectedAgents] = useState<DetectedAcpAgent[]>([]);
  const [selectedDetectedIds, setSelectedDetectedIds] = useState<
    Record<string, boolean>
  >({});
  const [isScanningAgents, setIsScanningAgents] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [isAddingDetected, setIsAddingDetected] = useState(false);
  const [showDetectedPanel, setShowDetectedPanel] = useState(false);
  const [hasAutoScanned, setHasAutoScanned] = useState(false);
  const [authenticatingAgent, setAuthenticatingAgent] =
    useState<AgentConnection | null>(null);
  const [providerChecks, setProviderChecks] = useState<AcpProviderUpdateCheck[]>(
    [],
  );
  const [showUpdatesPanel, setShowUpdatesPanel] = useState(false);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [checkUpdatesError, setCheckUpdatesError] = useState<string | null>(
    null,
  );
  const [updatingPresetIds, setUpdatingPresetIds] = useState<
    Record<string, boolean>
  >({});
  const [isUpdatingAll, setIsUpdatingAll] = useState(false);
  const [providerProgress, setProviderProgress] = useState<
    Record<string, AcpProviderUpdateProgressEvent>
  >({});
  const [providerUpdateResults, setProviderUpdateResults] = useState<
    Record<string, AcpProviderUpdateResult>
  >({});
  const [expandedUpdateLogs, setExpandedUpdateLogs] = useState<
    Record<string, boolean>
  >({});
  const [runtimePrereqs, setRuntimePrereqs] =
    useState<AgentRuntimePrereqs | null>(null);
  const [isInstallingNodejs, setIsInstallingNodejs] = useState(false);
  const [nodeInstallResult, setNodeInstallResult] =
    useState<InstallNodejsResult | null>(null);

  useEffect(() => {
    if (typeof backendListen !== "function") return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    backendListen<AcpProviderUpdateProgressEvent>(
      "acp:provider-update-progress",
      (event) => {
        const payload = event.payload;
        if (!payload || !payload.presetId) return;
        setProviderProgress((prev) => ({
          ...prev,
          [payload.presetId]: payload,
        }));
        if (
          payload.stage === "starting" ||
          payload.stage === "running" ||
          payload.stage === "verifying"
        ) {
          setUpdatingPresetIds((prev) =>
            prev[payload.presetId]
              ? prev
              : { ...prev, [payload.presetId]: true },
          );
        } else if (
          payload.stage === "completed" ||
          payload.stage === "failed"
        ) {
          setUpdatingPresetIds((prev) => {
            if (!prev[payload.presetId]) return prev;
            const next = { ...prev };
            delete next[payload.presetId];
            return next;
          });
        }
      },
    )
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // ignore if event stream is unavailable
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const handleCheckProviderUpdates = async (openPanel = true) => {
    setIsCheckingUpdates(true);
    setCheckUpdatesError(null);
    if (openPanel) setShowUpdatesPanel(true);
    try {
      const checks = await checkAcpProviderUpdates();
      setProviderChecks(checks);
    } catch (err) {
      setCheckUpdatesError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsCheckingUpdates(false);
    }
  };

  const applyUpdateResultToChecks = (result: AcpProviderUpdateResult) => {
    if (!result.ok) return;
    setProviderChecks((prev) =>
      prev.map((item) => {
        if (item.presetId !== result.presetId) return item;
        const nextVersion =
          result.newVersion ?? item.latestVersion ?? item.installedVersion;
        return {
          ...item,
          installedVersion: nextVersion ?? item.installedVersion,
          status: "up_to_date",
          updateAvailable: false,
          error: null,
        };
      }),
    );
  };

  const handleUpdateProvider = async (presetId: string) => {
    setShowUpdatesPanel(true);
    setCheckUpdatesError(null);
    setUpdatingPresetIds((prev) => ({ ...prev, [presetId]: true }));
    setProviderUpdateResults((prev) => {
      if (!(presetId in prev)) return prev;
      const next = { ...prev };
      delete next[presetId];
      return next;
    });
    const matched = providerChecks.find((c) => c.presetId === presetId);
    try {
      const result = await updateAcpProvider(presetId);
      setProviderUpdateResults((prev) => ({ ...prev, [presetId]: result }));
      applyUpdateResultToChecks(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setProviderUpdateResults((prev) => ({
        ...prev,
        [presetId]: {
          presetId,
          label: matched?.label ?? presetId,
          ok: false,
          previousVersion: matched?.installedVersion ?? null,
          newVersion: null,
          strategy: matched?.strategy ?? "npm_global",
          stdout: "",
          stderr: "",
          error: message,
          finishedAt: new Date().toISOString(),
        },
      }));
    } finally {
      setUpdatingPresetIds((prev) => {
        if (!prev[presetId]) return prev;
        const next = { ...prev };
        delete next[presetId];
        return next;
      });
    }
  };

  const handleUpdateAllProviders = async () => {
    const targets = providerChecks.filter(
      (c) => c.updateAvailable && c.canAutoUpdate,
    );
    if (targets.length === 0) return;
    const targetIds = targets.map((c) => c.presetId);
    setIsUpdatingAll(true);
    setCheckUpdatesError(null);
    setProviderUpdateResults((prev) => {
      const next = { ...prev };
      for (const id of targetIds) delete next[id];
      return next;
    });
    try {
      const results = await updateAllAcpProviders(targetIds);
      setProviderUpdateResults((prev) => {
        const next = { ...prev };
        for (const r of results) {
          next[r.presetId] = r;
        }
        return next;
      });
      for (const r of results) {
        applyUpdateResultToChecks(r);
      }
    } catch (err) {
      setCheckUpdatesError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsUpdatingAll(false);
      setUpdatingPresetIds({});
    }
  };

  const sortedProviderChecks = sortProviderChecks(providerChecks);
  const autoUpdatableCount = providerChecks.filter(
    (c) => c.updateAvailable && c.canAutoUpdate,
  ).length;
  const totalOutdatedCount = providerChecks.filter(
    (c) => c.updateAvailable,
  ).length;
  const anyProviderUpdating =
    isUpdatingAll || Object.keys(updatingPresetIds).length > 0;

  const scanInstalledAgents = async (openPanel = true) => {
    setIsScanningAgents(true);
    setScanError(null);
    if (openPanel) setShowDetectedPanel(true);
    try {
      const found = await detectInstalledAgents();
      setDetectedAgents(found);
      const initialSelected: Record<string, boolean> = {};
      for (const item of found) {
        if (!item.alreadyConfigured) {
          // Pre-select directly installed binaries/app bundles and companion-CLI npx adapters
          initialSelected[item.presetId] =
            item.source === "binary" ||
            item.source === "app_bundle" ||
            item.source === "npx_companion";
        }
      }
      setSelectedDetectedIds(initialSelected);
    } catch (err) {
      setDetectedAgents([]);
      setScanError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsScanningAgents(false);
    }
  };

  const addSelectedDetectedAgents = async () => {
    const toAdd = detectedAgents.filter(
      (item) => !item.alreadyConfigured && selectedDetectedIds[item.presetId],
    );
    if (toAdd.length === 0) return;
    setIsAddingDetected(true);
    setError(null);
    try {
      await bulkCreateAgentConnections(
        toAdd.map((item) => ({
          name: item.label,
          transport: "stdio",
          command: item.command,
          args: item.args,
          presetId: item.presetId,
        })),
      );
      await load();
      onAgentsChanged?.();
      setShowDetectedPanel(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsAddingDetected(false);
    }
  };

  const refreshRuntimePrereqs = async () => {
    try {
      if (typeof checkAgentRuntimePrereqs !== "function") return null;
      const prereqs = await checkAgentRuntimePrereqs();
      setRuntimePrereqs(prereqs ?? null);
      return prereqs ?? null;
    } catch {
      return null;
    }
  };

  useEffect(() => {
    load();
    void refreshRuntimePrereqs();
  }, []);

  const loadSecrets = async () => {
    try {
      const list = await listSecrets();
      setSecrets(list);
    } catch {
      // ignore if secrets endpoint is unavailable in older mocks
    }
  };

  const load = async () => {
    const [data] = await Promise.all([listAgentConnections(), loadSecrets()]);
    setConnections(data);
    const cache = readAgentTestCache();
    const hydrated: Record<string, AgentTestResult> = {};
    for (const conn of data) {
      const entry = cache[conn.id];
      if (entry && entry.config === conn.config) {
        hydrated[conn.id] = entry.result;
      }
    }
    if (Object.keys(hydrated).length > 0) {
      setTestResults((prev) => ({ ...hydrated, ...prev }));
    }
    if (data.length === 0 && !hasAutoScanned) {
      setHasAutoScanned(true);
      void scanInstalledAgents(true);
    }
  };

  const exampleFor = (t: Transport) => {
    if (t === "stdio") {
      return JSON.stringify({ command: "agy", args: ["acp"] }, null, 2);
    }
    if (t === "devin-cloud") {
      return JSON.stringify({ token: "", orgId: "" }, null, 2);
    }
    return JSON.stringify({ url: "http://localhost:3000/acp" }, null, 2);
  };

  const syncBinaryConfig = (path: string, argsRaw: string) => {
    setConfig(
      JSON.stringify(
        { command: path.trim(), args: parseArgs(argsRaw) },
        null,
        2,
      ),
    );
  };

  const syncSshConfig = (target: string, remoteCmd: string) => {
    const cmdParts = parseArgs(remoteCmd);
    setConfig(
      JSON.stringify(
        {
          command: "ssh",
          args: [
            "-T",
            target.trim(),
            ...(cmdParts.length > 0 ? cmdParts : ["hermes", "acp"]),
          ],
        },
        null,
        2,
      ),
    );
  };

  const syncDevinCloudConfig = (
    token: string,
    orgId: string,
    defaultReposRaw: string,
  ) => {
    const obj: Record<string, unknown> = { token: token.trim() };
    if (orgId.trim()) obj.orgId = orgId.trim();
    const repos = defaultReposRaw
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);
    if (repos.length > 0) obj.defaultRepos = repos;
    setConfig(JSON.stringify(obj, null, 2));
  };

  const syncGatewayConfig = (
    url: string,
    username: string,
    password: string,
    token: string,
    profile = gatewayProfile,
    resumeBotChat = gatewayResumeBotChat,
  ) => {
    const obj: Record<string, unknown> = { url: url.trim() };
    if (username.trim()) obj.username = username.trim();
    if (password) obj.password = password;
    if (token.trim()) obj.token = token.trim();
    if (profile.trim()) obj.profile = profile.trim();
    if (resumeBotChat) obj.resumeBotChat = true;
    setConfig(JSON.stringify(obj, null, 2));
  };

  const handlePresetChange = async (selectedId: string) => {
    setPresetId(selectedId);
    setAgentKind(selectedId === "custom" ? "" : selectedId);
    setError(null);
    setDetectWarning(null);
    setShowCustomBinaryPath(false);

    if (selectedId === "custom") {
      setExecutablePath("");
      setShowAdvanced(true);
      if (!config.trim()) {
        setConfig(exampleFor(transport));
      }
      return;
    }

    const preset = ACP_PRESETS.find((p) => p.id === selectedId);
    if (!preset) return;

    const isDefaultOrPresetName =
      !name.trim() || ACP_PRESETS.some((p) => p.label === name.trim());
    if (isDefaultOrPresetName) {
      setName(preset.label);
    }
    setTransport(preset.transport);
    setShowAdvanced(false);

    if (preset.requiresLocalBinary) {
      const defaultArgs = Array.isArray(preset.config.args)
        ? preset.config.args.join(" ")
        : "acp";
      setArgsText(defaultArgs);
      setExecutablePath("");
      setConfig(JSON.stringify(preset.config, null, 2));
      try {
        const detected = await detectAgentExecutable(preset.id);
        if (detected) {
          setExecutablePath(detected);
          syncBinaryConfig(detected, defaultArgs);
          setDetectWarning(null);
        } else {
          setDetectWarning(
            `Could not find ${preset.label} automatically. Please select the executable file or enter its path.`,
          );
        }
      } catch {
        setDetectWarning(
          `Could not find ${preset.label} automatically. Please select the executable file or enter its path.`,
        );
      }
      return;
    }

    if (preset.requiresSshTarget) {
      const defaultRemoteCmd = preset.remoteCommand ?? "hermes acp";
      setExecutablePath("");
      setSshTarget("");
      setRemoteCommand(defaultRemoteCmd);
      syncSshConfig("", defaultRemoteCmd);
      return;
    }

    if (preset.requiresGatewayConfig) {
      setExecutablePath("");
      setGatewayUrl("");
      setGatewayUsername("");
      setGatewayPassword("");
      setGatewayToken("");
      setGatewayProfile("");
      setGatewayResumeBotChat(false);
      syncGatewayConfig("", "", "", "", "", false);
      return;
    }

    if (preset.requiresDevinCloudConfig) {
      setExecutablePath("");
      setDevinToken("");
      setPendingDevinToken("");
      setDevinOrgId("");
      setDevinDefaultRepos("");
      syncDevinCloudConfig("", "", "");
      return;
    }

    setExecutablePath("");
    setConfig(JSON.stringify(preset.config, null, 2));
    if (preset.transport === "stdio") {
      try {
        const detected = await detectAgentExecutable(preset.id);
        if (detected) {
          const defaultArgs = Array.isArray(preset.config.args)
            ? preset.config.args.filter((a): a is string => typeof a === "string")
            : [];
          const nextConfig = {
            ...preset.config,
            command: detected,
            args: defaultArgs,
          };
          setExecutablePath(detected);
          setConfig(JSON.stringify(nextConfig, null, 2));
          setDetectWarning(null);
        } else if (!presetUsesNpx(preset.config)) {
          const defaultArgs = Array.isArray(preset.config.args)
            ? preset.config.args
                .filter((a): a is string => typeof a === "string")
                .join(" ")
            : "acp";
          setArgsText(defaultArgs);
          setDetectWarning(
            t("agents.presetNotAutoDetected", { label: preset.label }),
          );
        }
      } catch {
        // keep preset default command if auto-resolve fails
      }
    }
  };

  const save = async () => {
    setError(null);
    if (!name.trim()) {
      setError("Agent name is required.");
      return;
    }
    if (selectedPreset?.requiresSshTarget && !sshTarget.trim()) {
      setError("Remote SSH host is required (e.g. user@host).");
      return;
    }
    if (selectedPreset?.requiresGatewayConfig && !gatewayUrl.trim()) {
      setError("Hermes Gateway URL is required (e.g. http://192.168.1.189:9119).");
      return;
    }
    if (!config.trim()) {
      setError("Config JSON is required. Select a preset or expand Advanced JSON config.");
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(config);
    } catch {
      setError("Config must be valid JSON.");
      return;
    }

    if (transport === "stdio") {
      if (typeof parsed.command !== "string" || !parsed.command.trim()) {
        setError('stdio config requires a non-empty "command" string.');
        return;
      }
    } else if (transport === "devin-cloud") {
      const hasToken =
        (typeof parsed.token === "string" && parsed.token.trim().length > 0) ||
        pendingDevinToken.trim().length > 0;
      if (!hasToken) {
        setError("Devin Cloud requires a Personal Access Token (cog_...).");
        return;
      }
    } else if (typeof parsed.url !== "string" || !parsed.url.trim()) {
      setError(`${transport} config requires a non-empty "url" string.`);
      return;
    }

    try {
      let createdAnySecret = false;
      const prefix = sanitizeSecretName(name.trim() || "agent");

      if (transport === "devin-cloud") {
        let nextTok = devinToken;
        if (pendingDevinToken && !extractSecretRef(nextTok)) {
          const tokSecretName = sanitizeSecretName(`${prefix}-devin-token`);
          await upsertSecret(tokSecretName, pendingDevinToken);
          nextTok = `{{secret:${tokSecretName}}}`;
          createdAnySecret = true;
        }
        if (nextTok.trim()) parsed.token = nextTok.trim();
        else delete parsed.token;
        if (devinOrgId.trim()) parsed.orgId = devinOrgId.trim();
        else delete parsed.orgId;
        const repos = devinDefaultRepos
          .split(",")
          .map((r) => r.trim())
          .filter(Boolean);
        if (repos.length > 0) parsed.defaultRepos = repos;
        else delete parsed.defaultRepos;
      } else if (transport === "hermes-gateway") {
        let nextPw = gatewayPassword;
        if (pendingGatewayPassword && !extractSecretRef(nextPw)) {
          const pwSecretName = sanitizeSecretName(`${prefix}-password`);
          await upsertSecret(pwSecretName, pendingGatewayPassword);
          nextPw = `{{secret:${pwSecretName}}}`;
          createdAnySecret = true;
        }
        let nextTok = gatewayToken;
        if (pendingGatewayToken && !extractSecretRef(nextTok)) {
          const tokSecretName = sanitizeSecretName(`${prefix}-token`);
          await upsertSecret(tokSecretName, pendingGatewayToken);
          nextTok = `{{secret:${tokSecretName}}}`;
          createdAnySecret = true;
        }
        if (nextPw) parsed.password = nextPw;
        else delete parsed.password;
        if (nextTok.trim()) parsed.token = nextTok.trim();
        else delete parsed.token;
      } else if (kvRows.length > 0) {
        const kvKey = transport === "stdio" ? "env" : "headers";
        const { record, createdSecret } = await resolveKvRowsToRecord(
          kvRows,
          prefix,
        );
        if (createdSecret) createdAnySecret = true;
        if (Object.keys(record).length > 0) {
          parsed[kvKey] = record;
        } else {
          delete parsed[kvKey];
        }
      }

      applyAgentMemoryOwnerToParsed(parsed, memoryOwner);

      const finalConfig = JSON.stringify(parsed, null, 2);
      const kindForSave = agentKind.trim() || undefined;
      if (editing) {
        if (kindForSave !== undefined) {
          await updateAgentConnection(
            editing.id,
            name.trim(),
            transport,
            finalConfig,
            JSON.stringify(defaultConfigOptions),
            kindForSave,
          );
        } else {
          await updateAgentConnection(
            editing.id,
            name.trim(),
            transport,
            finalConfig,
            JSON.stringify(defaultConfigOptions),
          );
        }
      } else if (kindForSave !== undefined) {
        await createAgentConnection(
          name.trim(),
          transport,
          finalConfig,
          undefined,
          kindForSave,
        );
      } else {
        await createAgentConnection(name.trim(), transport, finalConfig);
      }
      if (createdAnySecret) {
        await loadSecrets();
      }
      reset();
      await load();
      onAgentsChanged?.();
    } catch (err) {
      setError(String(err));
    }
  };

  const reset = () => {
    setPresetId("");
    setShowAllPresets(false);
    setName("");
    setAgentKind("");
    setTransport("stdio");
    setConfig("");
    setExecutablePath("");
    setArgsText("acp");
    setSshTarget("");
    setRemoteCommand("hermes acp");
    setGatewayUrl("");
    setGatewayUsername("");
    setGatewayPassword("");
    setGatewayToken("");
    setGatewayProfile("");
    setGatewayResumeBotChat(false);
    setPendingGatewayPassword("");
    setPendingGatewayToken("");
    setDevinToken("");
    setPendingDevinToken("");
    setDevinOrgId("");
    setDevinDefaultRepos("");
    setKvRows([]);
    setMemoryOwner("auto");
    setAgentMemoryStatus(null);
    setDetectWarning(null);
    setShowCustomBinaryPath(false);
    setShowAdvanced(false);
    setEditing(null);
    setIsFormModalOpen(false);
    setDefaultConfigOptions({});
    setError(null);
  };

  const openAddModal = () => {
    reset();
    setIsFormModalOpen(true);
  };

  const openCustomBinaryModal = (preset?: AcpPreset) => {
    reset();
    const targetPreset = preset ?? null;
    const presetArgs = Array.isArray(targetPreset?.config.args)
      ? targetPreset.config.args.filter(
          (a): a is string => typeof a === "string",
        )
      : ["acp"];
    const defaultArgsStr = presetArgs.join(" ");
    setPresetId(targetPreset ? targetPreset.id : "custom");
    setName(targetPreset ? targetPreset.label : "");
    setAgentKind(targetPreset ? targetPreset.id : "");
    setTransport("stdio");
    setExecutablePath("");
    setArgsText(defaultArgsStr);
    setShowCustomBinaryPath(true);
    setShowAdvanced(false);
    setConfig(JSON.stringify({ command: "", args: presetArgs }, null, 2));
    if (targetPreset) {
      setDetectWarning(
        t("agents.presetNotAutoDetected", { label: targetPreset.label }),
      );
    }
    setIsFormModalOpen(true);
  };

  useEffect(() => {
    if (!isFormModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        reset();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isFormModalOpen]);

  const handleInstallNodejs = async (retestAgentId?: string) => {
    try {
      if (typeof installNodejsRuntime !== "function") return;
    } catch {
      return;
    }
    setIsInstallingNodejs(true);
    setNodeInstallResult(null);
    try {
      const res = await installNodejsRuntime();
      setNodeInstallResult(res);
      await refreshRuntimePrereqs();
      if (res.ok && !res.needsRestart) {
        if (retestAgentId) {
          await runAgentTest(retestAgentId);
        } else if (selectedPreset && presetUsesNpx(selectedPreset.config)) {
          try {
            const detected = await detectAgentExecutable(selectedPreset.id);
            if (detected) {
              const defaultArgs = Array.isArray(selectedPreset.config.args)
                ? selectedPreset.config.args.filter(
                    (a): a is string => typeof a === "string",
                  )
                : [];
              setExecutablePath(detected);
              setConfig(
                JSON.stringify(
                  { ...selectedPreset.config, command: detected, args: defaultArgs },
                  null,
                  2,
                ),
              );
            }
          } catch {
            // keep default npx config
          }
        }
      }
    } catch (err) {
      setNodeInstallResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        installedPath: null,
        needsRestart: false,
      });
    } finally {
      setIsInstallingNodejs(false);
    }
  };

  const runAgentTest = async (id: string) => {
    setTestingAgentId(id);
    const conn = connections.find((c) => c.id === id);
    try {
      const res = await testAgentConnection(id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
      if (conn) {
        const cache = readAgentTestCache();
        cache[id] = { config: conn.config, result: res };
        writeAgentTestCache(cache);
      }
      if (res.configOptions.length > 0) {
        setProbedOptionsByAgent((prev) => ({ ...prev, [id]: res.configOptions }));
      }
    } catch (err) {
      const failed: AgentTestResult = {
        ok: false,
        needsAuth: false,
        message: String(err),
        configOptions: [],
      };
      setTestResults((prev) => ({
        ...prev,
        [id]: failed,
      }));
      if (conn) {
        const cache = readAgentTestCache();
        cache[id] = { config: conn.config, result: failed };
        writeAgentTestCache(cache);
      }
    } finally {
      setTestingAgentId(null);
    }
  };

  const startEditing = async (conn: AgentConnection) => {
    setIsFormModalOpen(true);
    setEditing(conn);
    setName(conn.name);
    setTransport(conn.transport);
    setConfig(conn.config);
    setAgentKind(conn.agent_kind?.trim() ?? "");
    setMemoryOwner(parseAgentMemoryOwnerFromConfig(conn.config));
    setAgentMemoryStatus(null);
    setDefaultConfigOptions(
      parseDefaultConfigOptions(conn.default_config_options),
    );
    if (typeof getAgentMemoryStatus === "function") {
      getAgentMemoryStatus(conn.id)
        .then((status) => setAgentMemoryStatus(status ?? null))
        .catch(() => setAgentMemoryStatus(null));
    }
    setShowAdvanced(false);
    setError(null);
    if (conn.transport === "devin-cloud") {
      setPresetId("devin-cloud");
      try {
        const parsed = JSON.parse(conn.config) as Record<string, unknown>;
        setDevinToken(typeof parsed.token === "string" ? parsed.token : "");
        setDevinOrgId(typeof parsed.orgId === "string" ? parsed.orgId : "");
        setDevinDefaultRepos(
          Array.isArray(parsed.defaultRepos)
            ? parsed.defaultRepos.filter((r): r is string => typeof r === "string").join(", ")
            : "",
        );
      } catch {
        setDevinToken("");
        setDevinOrgId("");
        setDevinDefaultRepos("");
      }
      setPendingDevinToken("");
      setKvRows([]);
    } else if (conn.transport === "hermes-gateway") {
      setPresetId("hermes-gateway");
      try {
        const parsed = JSON.parse(conn.config) as Record<string, unknown>;
        setGatewayUrl(typeof parsed.url === "string" ? parsed.url : "");
        setGatewayUsername(
          typeof parsed.username === "string" ? parsed.username : "",
        );
        setGatewayPassword(
          typeof parsed.password === "string" ? parsed.password : "",
        );
        setGatewayToken(typeof parsed.token === "string" ? parsed.token : "");
        setGatewayProfile(
          typeof parsed.profile === "string" ? parsed.profile : "",
        );
        setGatewayResumeBotChat(Boolean(parsed.resumeBotChat));
      } catch {
        setGatewayUrl("");
        setGatewayUsername("");
        setGatewayPassword("");
        setGatewayToken("");
        setGatewayProfile("");
        setGatewayResumeBotChat(false);
      }
      setPendingGatewayPassword("");
      setPendingGatewayToken("");
      setKvRows([]);
    } else {
      setPresetId("custom");
      try {
        const parsed = JSON.parse(conn.config) as Record<string, unknown>;
        const kvKey = conn.transport === "stdio" ? "env" : "headers";
        setKvRows(kvObjectToRows(parsed[kvKey]));
      } catch {
        setKvRows([]);
      }
    }
    if (!probedOptionsByAgent[conn.id]) {
      setIsProbingDefaults(true);
      try {
        const opts = await probeAgentConfigOptions(conn.id);
        setProbedOptionsByAgent((prev) => ({ ...prev, [conn.id]: opts }));
      } catch {
        // ignore probe failures during edit
      } finally {
        setIsProbingDefaults(false);
      }
    }
  };

  const remove = async (id: string) => {
    await deleteAgentConnection(id);
    if (editing?.id === id) {
      reset();
    }
    await load();
    onAgentsChanged?.();
  };

  const makeDefault = async (id: string) => {
    await setDefaultAgentConnection(id);
    await load();
    onAgentsChanged?.();
  };

  const selectedPreset = ACP_PRESETS.find((p) => p.id === presetId);
  const detectedPresetIds = new Set(detectedAgents.map((item) => item.presetId));
  const undetectedLocalPresets = ACP_PRESETS.filter(
    (preset) =>
      preset.transport === "stdio" &&
      !preset.requiresSshTarget &&
      !presetUsesNpx(preset.config) &&
      !detectedPresetIds.has(preset.id),
  );
  const [showRemoteExePicker, setShowRemoteExePicker] = useState(false);
  const canBrowseLocal = isLocalBackend();
  const configSummary = summarizeConfig(transport, config);

  const formModal = isFormModalOpen
    ? createPortal(
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) reset();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={editing ? "Edit agent connection" : "Add agent connection"}
            className="w-full max-w-xl max-h-[92dvh] sm:max-h-[85dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
          >
            <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                  <Bot className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold leading-tight truncate">
                    {editing ? `Editing: ${editing.name}` : "Add agent connection"}
                  </h2>
                  <p className="text-xs text-muted-foreground truncate">
                    {editing
                      ? "Update connection settings and default options"
                      : "Pick a preset or customize your agent connection"}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close agent form"
                onClick={reset}
                className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
              {!editing && (
                <div className="space-y-1.5">
                  <span className="block text-[11px] font-medium text-muted-foreground">
                    Preset
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(showAllPresets
                      ? [
                          ...ACP_PRESETS.map((preset) => ({
                            id: preset.id,
                            label: preset.label,
                          })),
                          { id: "custom", label: "Custom stdio" },
                        ]
                      : [
                          { id: "antigravity", label: "Antigravity" },
                          { id: "devin-cli", label: "Devin CLI" },
                          { id: "deepseek-harness", label: "DeepSeek Harness" },
                          { id: "claude-code", label: "Claude Code" },
                          { id: "copilot", label: "GitHub Copilot CLI" },
                          { id: "custom", label: "Custom stdio" },
                        ]
                    ).map((chip) => {
                      const active = presetId === chip.id;
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          onClick={() => handlePresetChange(chip.id)}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium transition-colors ${
                            active
                              ? "border-primary/40 bg-primary/15 text-primary"
                              : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground hover:bg-accent/60"
                          }`}
                        >
                          <AgentIcon
                            presetId={chip.id}
                            className="h-3 w-3 shrink-0"
                          />
                          <span>+ {chip.label}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setShowAllPresets((v) => !v)}
                      className="inline-flex items-center px-2 py-0.5 rounded-full border border-dashed border-border text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-border transition-colors cursor-pointer"
                    >
                      {showAllPresets ? "Fewer presets" : "More presets"}
                    </button>
                  </div>
                </div>
              )}
              {error && (
                <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
                  {error}
                </div>
              )}

              {!editing &&
                selectedPreset &&
                presetUsesNpx(selectedPreset.config) &&
                runtimePrereqs &&
                !runtimePrereqs.npxInstalled && (
                  <MissingRuntimeCallout
                    agentName={name.trim() || selectedPreset.label}
                    info={{
                      runtime: "nodejs",
                      command: "npx",
                      runtimeLabel: "Node.js (`npx`)",
                      downloadLabel: "Download Node.js LTS",
                      downloadUrl: "https://nodejs.org/en/download",
                      supportsAutoInstall: true,
                    }}
                    prereqs={runtimePrereqs}
                    isInstalling={isInstallingNodejs}
                    installResult={nodeInstallResult}
                    onInstallNodejs={() => void handleInstallNodejs()}
                  />
                )}

              {editing ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      Preset
                    </label>
                    <SearchableConfigSelect
                      ariaLabel="Agent preset"
                      optionName="Preset"
                      choices={[
                        ...ACP_PRESETS.map((preset) => ({
                          value: preset.id,
                          name: preset.label,
                        })),
                        { value: "custom", name: "Custom (manual config)" },
                      ]}
                      value={presetId}
                      emptyOptionLabel="Select a preset..."
                      variant="compact"
                      triggerClassName="h-8 px-2.5 rounded-md text-xs"
                      onChange={handlePresetChange}
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      Agent name
                    </label>
                    <Input
                      className="h-8 text-xs"
                      placeholder="Agent name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-muted-foreground">
                    Agent name
                  </label>
                  <Input
                    className="h-8 text-xs"
                    placeholder="Agent name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
              )}

              <div className="space-y-1">
                <label className="text-[11px] font-medium text-muted-foreground">
                  Agent kind
                </label>
                <SearchableConfigSelect
                  dataTestId="agent-kind-select"
                  ariaLabel="Agent kind"
                  optionName="Agent kind"
                  choices={ACP_PRESETS.map((preset) => ({
                    value: preset.id,
                    name: preset.label,
                    description: preset.id,
                  }))}
                  value={agentKind}
                  emptyOptionLabel="Auto-detect from config"
                  variant="compact"
                  triggerClassName="h-8 px-2.5 rounded-md text-xs"
                  onChange={(val) => setAgentKind(val)}
                />
                <p className="text-[10.5px] text-muted-foreground">
                  Canonical product kind persisted for portable workflow bindings.
                </p>
              </div>

            {!selectedPreset?.requiresLocalBinary &&
              !showCustomBinaryPath &&
              detectWarning && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 text-xs rounded-md bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                  <div className="flex items-start gap-2 min-w-0">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                    <span className="leading-snug">{detectWarning}</span>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => setShowCustomBinaryPath(true)}
                    className="h-7 px-2.5 text-[11px] shrink-0 self-start sm:self-center"
                  >
                    <FolderOpen className="h-3 w-3" />
                    {t("agents.specifyCustomBinaryPath")}
                  </Button>
                </div>
              )}

            {(selectedPreset?.requiresLocalBinary || showCustomBinaryPath) && (
              <div className="space-y-2.5 pt-1 border-t border-border/60">
                {detectWarning && (
                  <div className="flex items-start gap-2 p-2.5 text-xs rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{detectWarning}</span>
                  </div>
                )}
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    Executable path
                  </label>
                  <div className="flex gap-2">
                    <Input
                      aria-label="Executable path"
                      className="font-mono text-xs flex-1"
                      placeholder="Path to executable..."
                      value={executablePath}
                      onChange={(e) => {
                        const next = e.target.value;
                        setExecutablePath(next);
                        syncBinaryConfig(next, argsText);
                        if (next.trim()) setDetectWarning(null);
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        if (!canBrowseLocal) {
                          setShowRemoteExePicker(true);
                          return;
                        }
                        const picked = await pickExecutableFile();
                        if (picked) {
                          setExecutablePath(picked);
                          syncBinaryConfig(picked, argsText);
                          setDetectWarning(null);
                        }
                      }}
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      Browse...
                    </Button>
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    Arguments
                  </label>
                  <Input
                    aria-label="Arguments"
                    className="font-mono text-xs"
                    placeholder="acp"
                    value={argsText}
                    onChange={(e) => {
                      const next = e.target.value;
                      setArgsText(next);
                      syncBinaryConfig(executablePath, next);
                    }}
                  />
                </div>
              </div>
            )}

            {selectedPreset?.requiresSshTarget && (
              <div className="space-y-2.5 pt-1 border-t border-border/60">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted-foreground">
                      SSH host
                    </label>
                    <Input
                      aria-label="Remote SSH host"
                      className="font-mono text-xs"
                      placeholder="user@host or SSH alias (e.g. my-hermes-box)"
                      value={sshTarget}
                      onChange={(e) => {
                        const next = e.target.value;
                        setSshTarget(next);
                        syncSshConfig(next, remoteCommand);
                      }}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted-foreground">
                      Remote command
                    </label>
                    <Input
                      aria-label="Remote ACP command"
                      className="font-mono text-xs"
                      placeholder="hermes acp"
                      value={remoteCommand}
                      onChange={(e) => {
                        const next = e.target.value;
                        setRemoteCommand(next);
                        syncSshConfig(sshTarget, next);
                      }}
                    />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Connects via <code className="font-mono">ssh -T &lt;host&gt; hermes acp</code> over{" "}
                  <code className="font-mono">stdio</code> so remote Hermes keeps its own workspace, memory, and credentials. If you run{" "}
                  <code className="font-mono">helix-server</code> on that remote machine, use <strong>Hermes (Local)</strong> there instead.
                </p>
              </div>
            )}

            {selectedPreset?.requiresGatewayConfig && (
              <div className="space-y-2.5 pt-1 border-t border-border/60">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    Gateway URL
                  </label>
                  <Input
                    aria-label="Hermes Gateway URL"
                    className="font-mono text-xs"
                    placeholder="http://192.168.1.189:9119"
                    value={gatewayUrl}
                    onChange={(e) => {
                      const next = e.target.value;
                      setGatewayUrl(next);
                      syncGatewayConfig(
                        next,
                        gatewayUsername,
                        gatewayPassword,
                        gatewayToken,
                      );
                    }}
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-muted-foreground">
                      Username
                    </label>
                    <Input
                      aria-label="Hermes Gateway username"
                      className="text-xs"
                      placeholder="Optional (for password login)"
                      value={gatewayUsername}
                      onChange={(e) => {
                        const next = e.target.value;
                        setGatewayUsername(next);
                        syncGatewayConfig(
                          gatewayUrl,
                          next,
                          gatewayPassword,
                          gatewayToken,
                        );
                      }}
                    />
                  </div>
                  <SecretFieldInput
                    label="Password"
                    ariaLabel="Hermes Gateway password"
                    value={gatewayPassword}
                    secrets={secrets}
                    suggestedName={`${name || "hermes"}-password`}
                    placeholder="Optional"
                    pendingValue={pendingGatewayPassword}
                    onPendingValueChange={setPendingGatewayPassword}
                    onChange={(next) => {
                      setGatewayPassword(next);
                      setPendingGatewayPassword("");
                      syncGatewayConfig(
                        gatewayUrl,
                        gatewayUsername,
                        next,
                        gatewayToken,
                      );
                    }}
                    onSecretCreated={loadSecrets}
                  />
                </div>
                <SecretFieldInput
                  label="Session token (optional)"
                  ariaLabel="Hermes Gateway token"
                  value={gatewayToken}
                  secrets={secrets}
                  suggestedName={`${name || "hermes"}-token`}
                  placeholder="Optional (used instead of username/password)"
                  pendingValue={pendingGatewayToken}
                  onPendingValueChange={setPendingGatewayToken}
                  onChange={(next) => {
                    setGatewayToken(next);
                    setPendingGatewayToken("");
                    syncGatewayConfig(
                      gatewayUrl,
                      gatewayUsername,
                      gatewayPassword,
                      next,
                    );
                  }}
                  onSecretCreated={loadSecrets}
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted-foreground">
                      Profile / Bot (optional)
                    </label>
                    <Input
                      aria-label="Hermes Gateway profile"
                      className="font-mono text-xs"
                      placeholder="e.g. default or bot-1"
                      value={gatewayProfile}
                      onChange={(e) => {
                        const next = e.target.value;
                        setGatewayProfile(next);
                        syncGatewayConfig(
                          gatewayUrl,
                          gatewayUsername,
                          gatewayPassword,
                          gatewayToken,
                          next,
                          gatewayResumeBotChat,
                        );
                      }}
                    />
                  </div>
                  <label className="flex items-center gap-2 text-xs text-foreground pb-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      aria-label="Resume Hermes Bot Chat"
                      checked={gatewayResumeBotChat}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setGatewayResumeBotChat(next);
                        syncGatewayConfig(
                          gatewayUrl,
                          gatewayUsername,
                          gatewayPassword,
                          gatewayToken,
                          gatewayProfile,
                          next,
                        );
                      }}
                    />
                    <span>Resume canonical Bot Chat</span>
                  </label>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Connects directly to your Hermes dashboard/gateway (e.g.{" "}
                  <code className="font-mono">http://192.168.1.189:9119</code>) via{" "}
                  <code className="font-mono">/auth/password-login</code> +{" "}
                  <code className="font-mono">/api/ws</code> without requiring SSH.
                </p>
              </div>
            )}

            {selectedPreset?.requiresDevinCloudConfig && (
              <div className="space-y-3 pt-1">
                <SecretFieldInput
                  label="Devin Personal Access Token (cog_...)"
                  ariaLabel="Devin Cloud API token"
                  value={devinToken}
                  secrets={secrets}
                  suggestedName={`${name || "devin-cloud"}-token`}
                  placeholder="cog_..."
                  pendingValue={pendingDevinToken}
                  onPendingValueChange={setPendingDevinToken}
                  onChange={(next) => {
                    setDevinToken(next);
                    setPendingDevinToken("");
                    syncDevinCloudConfig(next, devinOrgId, devinDefaultRepos);
                  }}
                  onSecretCreated={loadSecrets}
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted-foreground">
                      Default Organization ID (optional)
                    </label>
                    <Input
                      aria-label="Devin Cloud Organization ID"
                      className="font-mono text-xs"
                      placeholder="org-..."
                      value={devinOrgId}
                      onChange={(e) => {
                        const next = e.target.value;
                        setDevinOrgId(next);
                        syncDevinCloudConfig(devinToken, next, devinDefaultRepos);
                      }}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted-foreground">
                      Default Repos (comma-separated, optional)
                    </label>
                    <Input
                      aria-label="Devin Cloud Default Repos"
                      className="font-mono text-xs"
                      placeholder="my-org/desktop-app"
                      value={devinDefaultRepos}
                      onChange={(e) => {
                        const next = e.target.value;
                        setDevinDefaultRepos(next);
                        syncDevinCloudConfig(devinToken, devinOrgId, next);
                      }}
                    />
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Streams live sessions over{" "}
                  <code className="font-mono">wss://api.devin.ai/acp/live</code>{" "}
                  (ACP v2) and uses Devin REST v3 for playbooks, VM templates, ACU status, and lifecycle controls. You can override org, repos, playbook, and VM template per project.
                </p>
              </div>
            )}

            {transport !== "hermes-gateway" && transport !== "devin-cloud" && (
              <div className="pt-1 border-t border-border/60">
                <KeyValueSecretsEditor
                  title={
                    transport === "stdio"
                      ? "Environment Variables"
                      : "Auth Headers"
                  }
                  keyPlaceholder={
                    transport === "stdio" ? "API_KEY" : "Authorization"
                  }
                  valuePlaceholder={
                    transport === "stdio" ? "Value" : "Bearer …"
                  }
                  rows={kvRows}
                  secrets={secrets}
                  secretNamePrefix={name || presetId || "acp"}
                  onChange={(nextRows) => {
                    setKvRows(nextRows);
                    try {
                      const parsedCfg = config.trim()
                        ? (JSON.parse(config) as Record<string, unknown>)
                        : {};
                      const kvKey = transport === "stdio" ? "env" : "headers";
                      const rec: Record<string, string> = {};
                      for (const r of nextRows) {
                        if (r.key.trim()) rec[r.key.trim()] = r.value;
                      }
                      if (Object.keys(rec).length > 0) {
                        parsedCfg[kvKey] = rec;
                      } else {
                        delete parsedCfg[kvKey];
                      }
                      setConfig(JSON.stringify(parsedCfg, null, 2));
                    } catch {
                      // ignore if manual JSON is temporarily invalid
                    }
                  }}
                  onSecretCreated={loadSecrets}
                />
              </div>
            )}

            <div className="space-y-1.5 pt-2 border-t border-border/60">
              <label
                htmlFor="agent-memory-owner-select"
                className="text-xs font-medium text-muted-foreground block"
              >
                Memory Handling
              </label>
              <SearchableConfigSelect
                id="agent-memory-owner-select"
                ariaLabel="Memory Handling"
                optionName="Memory Handling"
                choices={[
                  {
                    value: "auto",
                    name: "Auto (defer to agent if native memory detected)",
                  },
                  { value: "helix", name: "Helix managed" },
                  { value: "agent", name: "Agent native (skip Helix memory)" },
                  { value: "off", name: "Disabled" },
                ]}
                value={memoryOwner}
                variant="compact"
                triggerClassName="h-8 px-2.5 rounded-md text-xs"
                onChange={(val) => {
                  const nextOwner = val as AgentMemoryOwner;
                  setMemoryOwner(nextOwner);
                  try {
                    const parsedCfg = config.trim()
                      ? (JSON.parse(config) as Record<string, unknown>)
                      : {};
                    applyAgentMemoryOwnerToParsed(parsedCfg, nextOwner);
                    setConfig(JSON.stringify(parsedCfg, null, 2));
                  } catch {
                    // ignore if manual JSON is temporarily invalid
                  }
                }}
              />
              {agentMemoryStatus && (
                <p className="text-[11px] text-muted-foreground">
                  {agentMemoryStatus.nativeMemoryDetected
                    ? `Native memory detected (${agentMemoryStatus.nativeMemoryReason ?? agentMemoryStatus.agentKind}) — effective owner: ${agentMemoryStatus.effectiveOwner}`
                    : `No native memory detected — effective owner: ${agentMemoryStatus.effectiveOwner}`}
                </p>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                type="button"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
              >
                {showAdvanced ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Advanced JSON config
              </button>
              {configSummary && (
                <code className="text-[11px] font-mono text-muted-foreground truncate max-w-[280px] bg-background px-2 py-0.5 rounded border border-border">
                  {configSummary}
                </code>
              )}
            </div>

            {showAdvanced && (
              <div className="space-y-2.5 pt-1 border-t border-border/60">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-muted-foreground">
                    Transport
                  </label>
                  <SearchableConfigSelect
                    ariaLabel="Transport"
                    optionName="Transport"
                    choices={[
                      { value: "stdio", name: "stdio (subprocess)" },
                      { value: "http", name: "HTTP / SSE" },
                      { value: "websocket", name: "WebSocket" },
                      {
                        value: "hermes-gateway",
                        name: "hermes-gateway (Hermes HTTP/WS)",
                      },
                      {
                        value: "devin-cloud",
                        name: "devin-cloud (Devin Cloud ACP v2 + REST v3)",
                      },
                    ]}
                    value={transport}
                    variant="form"
                    triggerClassName="px-3 text-sm"
                    onChange={(val) => {
                      const t = val as Transport;
                      setTransport(t);
                      if (!editing && !config.trim()) setConfig(exampleFor(t));
                    }}
                  />
                </div>
                <textarea
                  className="w-full h-28 px-3 py-2 rounded-md border border-input bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                  placeholder={exampleFor(transport)}
                  value={config}
                  onChange={(e) => setConfig(e.target.value)}
                />
              </div>
            )}

            {editing && (
              <div className="space-y-2 pt-2 border-t border-border/60">
                <div className="text-xs font-medium text-muted-foreground">
                  Default options (used in Quick Chats &amp; projects without overrides)
                </div>
                {isProbingDefaults ? (
                  <p className="text-xs text-muted-foreground">
                    Loading available options…
                  </p>
                ) : (probedOptionsByAgent[editing.id]?.length ?? 0) > 0 ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {probedOptionsByAgent[editing.id].map((opt) => (
                      <div key={opt.id} className="space-y-1">
                        <label className="text-xs text-muted-foreground">
                          {opt.name}
                        </label>
                        <SearchableConfigSelect
                          ariaLabel={`Agent default ${opt.name}`}
                          optionName={opt.name}
                          optionId={opt.id}
                          optionCategory={opt.category}
                          choices={opt.options}
                          value={defaultConfigOptions[opt.id] ?? ""}
                          emptyOptionLabel="Agent default"
                          variant="compact"
                          triggerClassName="h-8 px-2.5 rounded-md text-xs"
                          onChange={(val) => {
                            setDefaultConfigOptions((prev) => {
                              const next = { ...prev };
                              if (val) {
                                next[opt.id] = val;
                              } else {
                                delete next[opt.id];
                              }
                              return next;
                            });
                          }}
                        />
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Click Test on the saved agent card to load selectable models/options.
                  </p>
                )}
              </div>
            )}

            </div>

            <div className="px-5 py-3.5 border-t border-border bg-card/40 flex items-center justify-end gap-2 shrink-0">
              <Button type="button" variant="ghost" size="sm" onClick={reset}>
                Cancel
              </Button>
              <Button type="button" size="sm" onClick={save}>
                {editing ? (
                  "Update agent"
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5" />
                    Add agent
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>,
        document.body,
      )
    : null;

  const content = (
    <div className={embedded ? "space-y-4" : "p-5 overflow-auto space-y-4"}>
      {embedded && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">{t("agents.title")}</h3>
            <p className="text-xs text-muted-foreground">
              {t("agents.subtitle")}
            </p>
          </div>
          {connections.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isCheckingUpdates || anyProviderUpdating}
                onClick={() => handleCheckProviderUpdates(true)}
              >
                {isCheckingUpdates ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {t("agents.checkForUpdates")}
                {totalOutdatedCount > 0 && (
                  <span className="ml-0.5 inline-flex items-center justify-center rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-300 px-1.5 py-0.2 text-[10px] font-semibold">
                    {totalOutdatedCount}
                  </span>
                )}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isScanningAgents}
                onClick={() => scanInstalledAgents(true)}
              >
                {isScanningAgents ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Search className="h-3.5 w-3.5" />
                )}
                {t("agents.scanInstalled")}
              </Button>
              <Button type="button" size="sm" onClick={openAddModal}>
                <Plus className="h-3.5 w-3.5" />
                {t("agents.addAgent")}
              </Button>
            </div>
          )}
        </div>
      )}

      {runtimePrereqs?.runningAsSystem && (
        <div
          role="alert"
          data-testid="system-account-warning"
          className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-3 text-xs text-amber-900 dark:text-amber-200 space-y-1.5"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-semibold leading-snug">
                {t("agents.systemAccountWarningTitle")}
              </p>
              <p className="text-[11px] leading-relaxed text-amber-900/90 dark:text-amber-200/90">
                {t("agents.systemAccountWarningBody")}
              </p>
              {(runtimePrereqs.osUser || runtimePrereqs.userProfile) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-[11px] text-amber-900/80 dark:text-amber-200/80">
                  {runtimePrereqs.osUser && (
                    <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
                      <span className="font-medium shrink-0">
                        {t("agents.systemAccountUserLabel")}
                      </span>
                      <code className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 break-all">
                        {runtimePrereqs.osUser}
                      </code>
                    </span>
                  )}
                  {runtimePrereqs.userProfile && (
                    <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
                      <span className="font-medium shrink-0">
                        {t("agents.systemAccountProfileLabel")}
                      </span>
                      <code className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 break-all">
                        {runtimePrereqs.userProfile}
                      </code>
                    </span>
                  )}
                </div>
              )}
              <p className="text-[11px] leading-relaxed font-medium text-amber-950 dark:text-amber-100">
                {t("agents.systemAccountWarningRecommendation")}
              </p>
            </div>
          </div>
        </div>
      )}

      {showUpdatesPanel && (
        <section
          aria-label={t("agents.providerUpdates")}
          className="rounded-xl border border-border bg-card/70 p-3.5 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-xs font-semibold flex items-center gap-1.5 text-foreground">
                  <ArrowUpCircle className="h-3.5 w-3.5 text-primary shrink-0" />
                  {t("agents.providerUpdates")}
                </h4>
                {isCheckingUpdates ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    {t("agents.checking")}
                  </span>
                ) : providerChecks.length > 0 ? (
                  totalOutdatedCount > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                      {t("agents.updatesAvailable", {
                        count: totalOutdatedCount,
                      })}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-2.5 w-2.5" />
                      {t("agents.allProvidersUpToDate")}
                    </span>
                  )
                ) : null}
              </div>
              <p className="text-[11px] text-muted-foreground">
                Check installed ACP CLI versions against upstream releases and update in one click.
              </p>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {autoUpdatableCount > 0 && (
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={anyProviderUpdating || isCheckingUpdates}
                  onClick={handleUpdateAllProviders}
                  className="h-7 px-2.5 text-[11px]"
                >
                  {isUpdatingAll ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Download className="h-3 w-3" />
                  )}
                  {isUpdatingAll
                    ? "Updating All…"
                    : `Update All (${autoUpdatableCount})`}
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isCheckingUpdates || anyProviderUpdating}
                onClick={() => handleCheckProviderUpdates(true)}
                className="h-7 px-2 text-[11px]"
              >
                {isCheckingUpdates ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="h-3 w-3" />
                )}
                Recheck
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label="Close provider updates"
                onClick={() => setShowUpdatesPanel(false)}
                className="h-7 w-7"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          {checkUpdatesError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/12 px-3 py-2 text-xs text-destructive"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>Failed to check provider updates: {checkUpdatesError}</span>
            </div>
          )}

          {isCheckingUpdates && providerChecks.length === 0 ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              Checking installed ACP provider versions…
            </div>
          ) : !isCheckingUpdates &&
            !checkUpdatesError &&
            providerChecks.length === 0 ? (
            <p className="text-xs text-muted-foreground py-2">
              No installed ACP providers were detected on this machine.
            </p>
          ) : (
            <div className="space-y-2 max-h-80 overflow-y-auto pr-0.5">
              {sortedProviderChecks.map((check) => {
                const isUpdating = !!updatingPresetIds[check.presetId];
                const progress = providerProgress[check.presetId];
                const result = providerUpdateResults[check.presetId];
                const installedTag = formatVersionTag(check.installedVersion);
                const latestTag = formatVersionTag(check.latestVersion);
                const hasOutputLogs = Boolean(
                  result && (result.stderr.trim() || result.stdout.trim()),
                );
                const isLogExpanded = !!expandedUpdateLogs[check.presetId];

                return (
                  <div
                    key={check.presetId}
                    className={`rounded-lg border px-3 py-2.5 space-y-2 transition-colors ${
                      check.updateAvailable
                        ? "border-amber-500/35 bg-amber-500/[0.04]"
                        : "border-border/70 bg-background/60"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <AgentIcon
                          presetId={check.presetId}
                          className="h-4 w-4 shrink-0"
                        />
                        <span className="text-xs font-medium text-foreground truncate">
                          {check.label}
                        </span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
                          {strategyBadgeLabel(check.strategy)}
                        </span>

                        <div className="flex items-center gap-1 text-[11px] font-mono">
                          <span
                            className="rounded bg-muted/80 px-1.5 py-0.5 text-foreground/90"
                            title={
                              check.installedRawVersion ??
                              check.installedVersion ??
                              "Installed version unknown"
                            }
                          >
                            {installedTag || "unknown"}
                          </span>
                          {check.updateAvailable && latestTag && (
                            <>
                              <ArrowRight className="h-3 w-3 text-muted-foreground shrink-0" />
                              <span className="rounded border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
                                {latestTag}
                              </span>
                            </>
                          )}
                        </div>

                        {check.status === "update_available" && (
                          <span className="inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            Outdated
                          </span>
                        )}
                        {check.status === "up_to_date" && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            <Check className="h-2.5 w-2.5" />
                            Up to date
                          </span>
                        )}
                        {check.status === "manual_only" && (
                          <span className="inline-flex items-center rounded-full border border-border bg-muted/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            Manual update
                          </span>
                        )}
                        {check.status === "error" && (
                          <span className="inline-flex items-center rounded-full border border-destructive/30 bg-destructive/12 px-2 py-0.5 text-[10px] font-medium text-destructive">
                            Check failed
                          </span>
                        )}
                        {check.status === "unknown" && (
                          <span className="inline-flex items-center rounded-full border border-border bg-muted/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            Version unknown
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {isUpdating ? (
                          <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/30 bg-primary/10 px-2 py-1 text-[11px] font-medium text-primary">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            {providerStageLabel(progress?.stage)}
                          </span>
                        ) : check.canAutoUpdate &&
                          (check.updateAvailable ||
                            check.strategy === "npx_ephemeral" ||
                            check.status === "unknown") ? (
                          <Button
                            type="button"
                            size="xs"
                            variant={check.updateAvailable ? "default" : "outline"}
                            aria-label={`Update ${check.label}`}
                            title={
                              check.updateCommandPreview ??
                              `Update ${check.label}`
                            }
                            disabled={anyProviderUpdating || isCheckingUpdates}
                            onClick={() => handleUpdateProvider(check.presetId)}
                            className="h-6 px-2.5 text-[11px]"
                          >
                            <Download className="h-3 w-3" />
                            Update
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {check.updateAvailable &&
                      check.updateCommandPreview &&
                      !isUpdating &&
                      !result && (
                        <code
                          className="block truncate rounded bg-muted/50 px-2 py-1 text-[10px] font-mono text-muted-foreground"
                          title={check.updateCommandPreview}
                        >
                          $ {check.updateCommandPreview}
                        </code>
                      )}

                    {isUpdating && progress && (
                      <div className="rounded-md border border-primary/25 bg-primary/5 px-2.5 py-1.5 space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[11px] text-foreground">
                          <span className="font-medium truncate">
                            {progress.message ?? providerStageLabel(progress.stage)}
                          </span>
                          {progress.targetVersion && (
                            <span className="font-mono text-[10px] text-muted-foreground shrink-0">
                              {formatVersionTag(progress.targetVersion)}
                            </span>
                          )}
                        </div>
                        <div className="h-1 w-full overflow-hidden rounded-full bg-primary/15">
                          <div
                            className={`h-full rounded-full bg-primary transition-all duration-300 ${
                              progress.stage === "starting"
                                ? "w-1/4"
                                : progress.stage === "running"
                                  ? "w-2/3 animate-pulse"
                                  : progress.stage === "verifying"
                                    ? "w-11/12"
                                    : "w-full"
                            }`}
                          />
                        </div>
                        {progress.outputLine && (
                          <code className="block truncate text-[10px] font-mono text-muted-foreground">
                            {progress.outputLine}
                          </code>
                        )}
                      </div>
                    )}

                    {!isUpdating && result && (
                      <div
                        className={`rounded-md border px-2.5 py-1.5 text-[11px] space-y-1.5 ${
                          result.ok
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-destructive/30 bg-destructive/10 text-destructive"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 min-w-0">
                            {result.ok ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                            ) : (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            )}
                            <span className="truncate">
                              {result.ok
                                ? `Updated ${
                                    result.previousVersion && result.newVersion
                                      ? `${formatVersionTag(result.previousVersion)} → ${formatVersionTag(result.newVersion)}`
                                      : result.newVersion
                                        ? `to ${formatVersionTag(result.newVersion)}`
                                        : "successfully"
                                  }`
                                : (result.error ?? "Update failed")}
                            </span>
                          </span>
                          {hasOutputLogs && (
                            <button
                              type="button"
                              aria-label={
                                isLogExpanded
                                  ? `Hide output for ${check.label}`
                                  : `Show output for ${check.label}`
                              }
                              onClick={() =>
                                setExpandedUpdateLogs((prev) => ({
                                  ...prev,
                                  [check.presetId]: !prev[check.presetId],
                                }))
                              }
                              className="text-[10px] underline shrink-0 opacity-80 hover:opacity-100"
                            >
                              {isLogExpanded ? "Hide output" : "Show output"}
                            </button>
                          )}
                        </div>
                        {isLogExpanded && hasOutputLogs && (
                          <pre className="max-h-32 overflow-auto rounded bg-background/80 p-2 text-[10px] font-mono text-foreground border border-border/60 whitespace-pre-wrap break-all">
                            {[result.stderr.trim(), result.stdout.trim()]
                              .filter(Boolean)
                              .join("\n")}
                          </pre>
                        )}
                      </div>
                    )}

                    {!isUpdating && !result && check.error && (
                      <div className="flex items-start gap-1.5 text-[11px] text-destructive">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>{check.error}</span>
                      </div>
                    )}

                    {check.strategy === "manual_only" &&
                      check.manualInstructions && (
                        <div className="flex items-start justify-between gap-2 text-[11px] text-muted-foreground">
                          <span className="flex items-start gap-1.5">
                            <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                            <span>{check.manualInstructions}</span>
                          </span>
                          {check.releaseUrl && (
                            <a
                              href={check.releaseUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-0.5 text-primary hover:underline shrink-0"
                            >
                              Docs
                              <ExternalLink className="h-2.5 w-2.5" />
                            </a>
                          )}
                        </div>
                      )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

          {showDetectedPanel && (
            <div className="rounded-xl border border-primary/30 bg-primary/5 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-semibold flex items-center gap-1.5">
                    <Search className="h-3.5 w-3.5 text-primary" />
                    Detected ACP Agents
                  </h4>
                  <p className="text-[11px] text-muted-foreground">
                    Full executable paths resolved automatically so agents work reliably without PATH issues.
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={isScanningAgents}
                    onClick={() => scanInstalledAgents(true)}
                    className="h-6 px-2 text-[11px]"
                  >
                    {isScanningAgents ? "Scanning…" : "Rescan"}
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Close detected agents"
                    onClick={() => setShowDetectedPanel(false)}
                    className="h-6 w-6"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>

              {isScanningAgents ? (
                <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Scanning installed ACP clients…
                </div>
              ) : scanError ? (
                <div className="rounded-md bg-destructive/15 px-3 py-2 text-xs text-destructive">
                  Failed to scan installed agents: {scanError}
                </div>
              ) : detectedAgents.length === 0 ? (
                <p className="text-xs text-muted-foreground py-1">
                  No installed ACP CLIs were detected automatically. You can add one manually below.
                </p>
              ) : (
                <>
                  <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                    {detectedAgents.map((item) => {
                      const checked = !!selectedDetectedIds[item.presetId];
                      return (
                        <label
                          key={item.presetId}
                          className={`flex items-start gap-2.5 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
                            item.alreadyConfigured
                              ? "border-border/50 bg-background/40 opacity-65 cursor-default"
                              : checked
                                ? "border-primary/40 bg-background/90 cursor-pointer"
                                : "border-border/70 bg-background/60 hover:bg-background/80 cursor-pointer"
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 rounded border-border"
                            disabled={item.alreadyConfigured}
                            checked={item.alreadyConfigured || checked}
                            onChange={(e) =>
                              setSelectedDetectedIds((prev) => ({
                                ...prev,
                                [item.presetId]: e.target.checked,
                              }))
                            }
                          />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <AgentIcon
                                presetId={item.presetId}
                                className="h-3.5 w-3.5 shrink-0"
                              />
                              <span className="font-medium">{item.label}</span>
                              {item.version && (
                                <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-muted text-muted-foreground">
                                  {item.version}
                                </span>
                              )}
                              {item.source === "npx" && (
                                <span className="text-[10px] px-1.5 py-0.2 rounded bg-muted text-muted-foreground">
                                  via npx
                                </span>
                              )}
                              {item.alreadyConfigured && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] text-emerald-600 dark:text-emerald-400 font-medium">
                                  <Check className="h-3 w-3" />
                                  Added
                                </span>
                              )}
                            </div>
                            <code
                              className="block text-[10px] font-mono text-muted-foreground truncate"
                              title={`${item.command} ${item.args.join(" ")}`.trim()}
                            >
                              {item.command} {item.args.join(" ")}
                            </code>
                          </div>
                        </label>
                      );
                    })}
                  </div>

                  {detectedAgents.some((a) => !a.alreadyConfigured) && (
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <button
                        type="button"
                        className="text-[11px] text-muted-foreground hover:text-foreground underline"
                        onClick={() => {
                          const next: Record<string, boolean> = {};
                          for (const item of detectedAgents) {
                            if (!item.alreadyConfigured) {
                              next[item.presetId] = true;
                            }
                          }
                          setSelectedDetectedIds(next);
                        }}
                      >
                        Select all
                      </button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={
                          isAddingDetected ||
                          detectedAgents.filter(
                            (a) =>
                              !a.alreadyConfigured &&
                              selectedDetectedIds[a.presetId],
                          ).length === 0
                        }
                        onClick={addSelectedDetectedAgents}
                      >
                        {isAddingDetected ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Plus className="h-3.5 w-3.5" />
                        )}
                        Add Selected (
                        {
                          detectedAgents.filter(
                            (a) =>
                              !a.alreadyConfigured &&
                              selectedDetectedIds[a.presetId],
                          ).length
                        }
                        )
                      </Button>
                    </div>
                  )}
                </>
              )}

              {!isScanningAgents &&
                !scanError &&
                (detectedAgents.length === 0 ||
                  undetectedLocalPresets.length > 0) && (
                  <div
                    data-testid="custom-binary-hint"
                    className="rounded-lg border border-border/70 bg-background/60 px-3 py-2.5 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[11px] text-muted-foreground leading-snug">
                        {t("agents.customBinaryHint")}
                      </p>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          openCustomBinaryModal(undetectedLocalPresets[0])
                        }
                        className="h-6 px-2 text-[11px] shrink-0"
                      >
                        <FolderOpen className="h-3 w-3" />
                        {t("agents.specifyCustomBinaryPath")}
                      </Button>
                    </div>
                    {undetectedLocalPresets.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[10px] text-muted-foreground">
                          {t("agents.notDetectedPresetsLabel")}
                        </span>
                        {undetectedLocalPresets.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => openCustomBinaryModal(preset)}
                            className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-card/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground hover:border-primary/40 hover:bg-primary/5 transition-colors cursor-pointer"
                          >
                            <AgentIcon
                              presetId={preset.id}
                              className="h-2.5 w-2.5 shrink-0"
                            />
                            <span>{preset.label}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
            </div>
          )}

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Saved agents
              </h3>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                {connections.length}
              </span>
            </div>
            {connections.length === 0 ? (
              <div className="py-8 px-4 text-center space-y-2.5">
                <p className="text-xs text-muted-foreground">
                  No agents configured yet. Connect Antigravity, Claude Code,
                  Devin, or a custom ACP agent to start chatting.
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isCheckingUpdates || anyProviderUpdating}
                    onClick={() => handleCheckProviderUpdates(true)}
                  >
                    {isCheckingUpdates ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    Check for Updates
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isScanningAgents}
                    onClick={() => scanInstalledAgents(true)}
                  >
                    {isScanningAgents ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    Scan Installed Agents
                  </Button>
                  <Button type="button" size="sm" onClick={openAddModal}>
                    <Plus className="h-3.5 w-3.5" />
                    Add your first agent
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {connections.map((conn) => {
                  const summary = summarizeConfig(conn.transport, conn.config);
                  const isExpanded = !!expandedCards[conn.id];
                  const lastTest = testResults[conn.id];
                  const matchedProvider = matchConnectionToProviderCheck(
                    conn,
                    providerChecks,
                  );
                  const matchedUpdating = matchedProvider
                    ? !!updatingPresetIds[matchedProvider.presetId]
                    : false;
                  const missingRuntime =
                    lastTest && !lastTest.ok && !lastTest.needsAuth
                      ? detectMissingRuntime(lastTest.message, conn.config)
                      : null;
                  return (
                    <div
                      key={conn.id}
                      className="group rounded-xl border border-border/70 bg-card/40 hover:border-border transition-colors px-3.5 py-2.5 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0 flex-wrap">
                          <AgentIcon
                            agent={conn}
                            className="h-4 w-4 shrink-0"
                          />
                          <span className="font-medium text-sm truncate">
                            {conn.name}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-muted/80 text-muted-foreground text-[10px] font-mono shrink-0">
                            {conn.transport}
                          </span>
                          {conn.agent_kind?.trim() && (
                            <span
                              data-testid={`agent-kind-badge-${conn.id}`}
                              className="px-1.5 py-0.5 rounded bg-sky-500/10 border border-sky-500/30 text-sky-800 dark:text-sky-200 text-[10px] font-mono shrink-0"
                            >
                              {conn.agent_kind.trim()}
                            </span>
                          )}
                          {matchedProvider?.installedVersion && (
                            <span className="px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground text-[10px] font-mono shrink-0">
                              {formatVersionTag(matchedProvider.installedVersion)}
                            </span>
                          )}
                          {matchedProvider?.updateAvailable &&
                            matchedProvider.latestVersion && (
                              <button
                                type="button"
                                disabled={
                                  !matchedProvider.canAutoUpdate ||
                                  anyProviderUpdating
                                }
                                onClick={() => {
                                  if (matchedProvider.canAutoUpdate) {
                                    void handleUpdateProvider(
                                      matchedProvider.presetId,
                                    );
                                  } else {
                                    setShowUpdatesPanel(true);
                                  }
                                }}
                                title={
                                  matchedProvider.canAutoUpdate
                                    ? `Update ${matchedProvider.label} to ${formatVersionTag(matchedProvider.latestVersion)}`
                                    : (matchedProvider.manualInstructions ??
                                      "Manual update available")
                                }
                                className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 transition-colors disabled:opacity-60 shrink-0"
                              >
                                {matchedUpdating ? (
                                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                ) : (
                                  <ArrowUpCircle className="h-2.5 w-2.5" />
                                )}
                                {matchedUpdating
                                  ? "Updating…"
                                  : `Update ${formatVersionTag(matchedProvider.latestVersion)}`}
                              </button>
                            )}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {conn.is_default ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/15 text-primary border border-primary/30 text-[10px] font-medium">
                              <Star className="h-2.5 w-2.5 fill-current" />
                              Default
                            </span>
                          ) : (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => makeDefault(conn.id)}
                              className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
                            >
                              Set default
                            </Button>
                          )}
                          {conn.transport === "stdio" && (
                            <Button
                              size="xs"
                              variant={
                                lastTest?.needsAuth
                                  ? "default"
                                  : lastTest && !lastTest.ok
                                    ? "outline"
                                    : "ghost"
                              }
                              aria-label={`Sign in ${conn.name}`}
                              title={
                                lastTest?.ok
                                  ? "Already authenticated — click to re-authenticate or update credentials"
                                  : "Sign in or configure credentials"
                              }
                              onClick={() => setAuthenticatingAgent(conn)}
                              className={
                                lastTest?.needsAuth || (lastTest && !lastTest.ok)
                                  ? "h-6 px-2 text-[11px]"
                                  : "h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                              }
                            >
                              <KeyRound className="h-3 w-3" />
                              {lastTest?.ok
                                ? "Re-auth"
                                : lastTest && !lastTest.ok
                                  ? "Sign In"
                                  : "Auth"}
                            </Button>
                          )}
                          <Button
                            size="xs"
                            variant="outline"
                            aria-label={`Test ${conn.name}`}
                            disabled={testingAgentId === conn.id}
                            onClick={() => runAgentTest(conn.id)}
                            className="h-6 px-2 text-[11px]"
                          >
                            <FlaskConical className="h-3 w-3" />
                            {testingAgentId === conn.id ? "Testing…" : "Test"}
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label="Edit"
                            title="Edit agent"
                            onClick={() => startEditing(conn)}
                            className="h-6 w-6 text-muted-foreground hover:text-foreground"
                          >
                            <Pencil className="h-3 w-3" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label="Delete"
                            title="Delete agent"
                            className="h-6 w-6 text-muted-foreground hover:text-destructive"
                            onClick={() => remove(conn.id)}
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 pl-5">
                        <div className="flex items-center gap-2 min-w-0">
                          {summary ? (
                            <code className="text-[11px] font-mono text-muted-foreground truncate">
                              {summary}
                            </code>
                          ) : (
                            <span className="text-[11px] text-muted-foreground">
                              Custom configuration
                            </span>
                          )}
                          <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground/80 shrink-0">
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                lastTest
                                  ? lastTest.ok
                                    ? "bg-emerald-500"
                                    : lastTest.needsAuth || missingRuntime
                                      ? "bg-amber-500"
                                      : "bg-destructive"
                                  : "bg-muted-foreground/50"
                              }`}
                            />
                            <span>
                              {lastTest
                                ? lastTest.ok
                                  ? "Authenticated"
                                  : lastTest.needsAuth
                                    ? "Sign-in required"
                                    : missingRuntime
                                      ? missingRuntime.runtime === "nodejs"
                                        ? "Node.js required"
                                        : "Runtime missing"
                                      : "Connection error"
                                : "Not tested"}
                            </span>
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedCards((prev) => ({
                              ...prev,
                              [conn.id]: !prev[conn.id],
                            }))
                          }
                          className="text-[11px] text-muted-foreground hover:text-foreground shrink-0"
                        >
                          {isExpanded ? "Hide JSON" : "Show JSON"}
                        </button>
                      </div>

                      {lastTest &&
                        (missingRuntime ? (
                          <MissingRuntimeCallout
                            agentName={conn.name}
                            info={missingRuntime}
                            prereqs={runtimePrereqs}
                            isInstalling={isInstallingNodejs}
                            isTesting={testingAgentId === conn.id}
                            installResult={nodeInstallResult}
                            rawError={lastTest.message}
                            onInstallNodejs={() => void handleInstallNodejs(conn.id)}
                            onReTest={() => void runAgentTest(conn.id)}
                          />
                        ) : (
                          <div
                            className={`text-xs px-2.5 py-1.5 rounded-md border ${
                              lastTest.ok
                                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                                : lastTest.needsAuth
                                  ? "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/30"
                                  : "bg-destructive/10 text-destructive border-destructive/30"
                            }`}
                          >
                            {lastTest.message}
                          </div>
                        ))}

                      {isExpanded && (
                        <pre className="text-xs font-mono text-muted-foreground overflow-auto bg-muted/40 p-2.5 rounded-lg border border-border/60">
                          {conn.config}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
  );

  const authModal = authenticatingAgent ? (
    <AgentAuthModal
      agent={authenticatingAgent}
      onClose={() => setAuthenticatingAgent(null)}
      onAuthenticated={() => {
        const id = authenticatingAgent.id;
        void load();
        void runAgentTest(id);
        onAgentsChanged?.();
      }}
    />
  ) : null;

  if (embedded) {
    return (
      <>
        {content}
        {formModal}
        {authModal}
        {showRemoteExePicker && (
          <RemotePathPickerModal
            mode="file"
            initialPath={executablePath}
            title="Select ACP Agent Executable"
            onSelect={(picked) => {
              setExecutablePath(picked);
              syncBinaryConfig(picked, argsText);
              setDetectWarning(null);
              setShowRemoteExePicker(false);
            }}
            onClose={() => setShowRemoteExePicker(false)}
          />
        )}
      </>
    );
  }

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4">
        <div className="w-full max-w-2xl max-h-[92dvh] sm:max-h-[90dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden">
          <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
                <Bot className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-base font-semibold leading-tight">
                  {t("agents.title")}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {t("agents.modalSubtitle")}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
            {connections.length > 0 && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isCheckingUpdates || anyProviderUpdating}
                  onClick={() => handleCheckProviderUpdates(true)}
                >
                  {isCheckingUpdates ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  {t("agents.checkForUpdates")}
                  {totalOutdatedCount > 0 && (
                    <span className="ml-0.5 inline-flex items-center justify-center rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-300 px-1.5 py-0.2 text-[10px] font-semibold">
                      {totalOutdatedCount}
                    </span>
                  )}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isScanningAgents}
                  onClick={() => scanInstalledAgents(true)}
                >
                  {isScanningAgents ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Search className="h-3.5 w-3.5" />
                  )}
                  {t("agents.scanInstalled")}
                </Button>
                <Button type="button" size="sm" onClick={openAddModal}>
                  <Plus className="h-3.5 w-3.5" />
                  {t("agents.addAgent")}
                </Button>
              </>
            )}
              {onClose && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("agents.closeAria")}
                  onClick={onClose}
                  className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
                >
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>
          {content}
        </div>
      </div>
      {formModal}
      {authModal}
      {showRemoteExePicker && (
        <RemotePathPickerModal
          mode="file"
          initialPath={executablePath}
          title="Select ACP Agent Executable"
          onSelect={(picked) => {
            setExecutablePath(picked);
            syncBinaryConfig(picked, argsText);
            setDetectWarning(null);
            setShowRemoteExePicker(false);
          }}
          onClose={() => setShowRemoteExePicker(false)}
        />
      )}
    </>
  );
}
