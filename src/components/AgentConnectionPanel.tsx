import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  FolderOpen,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  AgentMemoryOwner,
  AgentMemoryStatus,
  AgentTestResult,
  DetectedAcpAgent,
  SecretSummary,
  SessionConfigOption,
  Transport,
} from "../types";
import AgentAuthModal from "./AgentAuthModal";
import RemotePathPickerModal from "./RemotePathPickerModal";
import AgentIcon from "./AgentIcon";
import SearchableConfigSelect from "./SearchableConfigSelect";
import {
  bulkCreateAgentConnections,
  createAgentConnection,
  deleteAgentConnection,
  detectAgentExecutable,
  detectInstalledAgents,
  getAgentMemoryStatus,
  listAgentConnections,
  listSecrets,
  pickExecutableFile,
  probeAgentConfigOptions,
  setDefaultAgentConnection,
  testAgentConnection,
  updateAgentConnection,
  upsertSecret,
} from "../api";
import { getActiveRemoteBackend, isLocalBackend } from "../backend";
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

export default function AgentConnectionPanel({
  onClose,
  embedded = false,
  onAgentsChanged,
}: AgentConnectionPanelProps) {
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [presetId, setPresetId] = useState<string>("");
  const [name, setName] = useState("");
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
  const [memoryStatus, setMemoryStatus] = useState<AgentMemoryStatus | null>(null);
  const [detectWarning, setDetectWarning] = useState<string | null>(null);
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

  useEffect(() => {
    load();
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
    setError(null);
    setDetectWarning(null);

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
    setMemoryOwner("auto");
    setMemoryStatus(null);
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

      if (memoryOwner !== "auto") {
        parsed.memory = { owner: memoryOwner };
      } else if (parsed.memory && typeof parsed.memory === "object") {
        const memObj = { ...(parsed.memory as Record<string, unknown>) };
        delete memObj.owner;
        if (Object.keys(memObj).length === 0) {
          delete parsed.memory;
        } else {
          parsed.memory = memObj;
        }
      }

      const finalConfig = JSON.stringify(parsed, null, 2);
      if (editing) {
        await updateAgentConnection(
          editing.id,
          name.trim(),
          transport,
          finalConfig,
          JSON.stringify(defaultConfigOptions),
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
    setMemoryOwner("auto");
    setMemoryStatus(null);
    setGatewayResumeBotChat(false);
    setPendingGatewayPassword("");
    setPendingGatewayToken("");
    setDevinToken("");
    setPendingDevinToken("");
    setDevinOrgId("");
    setDevinDefaultRepos("");
    setKvRows([]);
    setDetectWarning(null);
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
    setDefaultConfigOptions(
      parseDefaultConfigOptions(conn.default_config_options),
    );
    setShowAdvanced(false);
    setError(null);
    setMemoryOwner("auto");
    setMemoryStatus(null);
    try {
      const parsedMem = JSON.parse(conn.config) as { memory?: { owner?: string } };
      const rawOwner = parsedMem?.memory?.owner;
      if (
        rawOwner === "auto" ||
        rawOwner === "helix" ||
        rawOwner === "agent" ||
        rawOwner === "off"
      ) {
        setMemoryOwner(rawOwner);
      }
    } catch {
      // ignore invalid JSON
    }
    getAgentMemoryStatus(conn.id)
      .then(setMemoryStatus)
      .catch(() => setMemoryStatus(null));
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
    setMemoryOwner("auto");
    setMemoryStatus(null);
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

            {selectedPreset?.requiresLocalBinary && (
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

            <div className="space-y-1.5 pt-1 border-t border-border/60">
              <label
                htmlFor="agent-memory-owner-select"
                className="block text-xs font-medium text-muted-foreground"
              >
                Memory Handling
              </label>
              <SearchableConfigSelect
                id="agent-memory-owner-select"
                ariaLabel="Agent memory handling"
                optionName="Memory handling"
                choices={[
                  { value: "auto", name: "Auto (detect agent's own Hindsight)" },
                  { value: "helix", name: "Helix manages memory" },
                  { value: "agent", name: "Agent manages its own memory" },
                  { value: "off", name: "Off (no Helix memory)" },
                ]}
                value={memoryOwner}
                variant="compact"
                triggerClassName="h-8 px-2.5 rounded-md text-xs"
                onChange={(val) => setMemoryOwner(val as AgentMemoryOwner)}
              />
              {memoryStatus && (
                <p className="text-[11px] text-muted-foreground">
                  {memoryStatus.detectedNative
                    ? `Detected: ${memoryStatus.detectedNative} (effective: ${memoryStatus.effective})`
                    : `Effective: ${memoryStatus.effective} (no native Hindsight detected)`}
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
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">ACP Agents</h3>
            <p className="text-xs text-muted-foreground">
              Configure local or remote ACP agent connections.
            </p>
          </div>
          {connections.length > 0 && (
            <div className="flex items-center gap-1.5">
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
                Scan Installed
              </Button>
              <Button type="button" size="sm" onClick={openAddModal}>
                <Plus className="h-3.5 w-3.5" />
                Add Agent
              </Button>
            </div>
          )}
        </div>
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
                <div className="flex items-center justify-center gap-2">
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
                  return (
                    <div
                      key={conn.id}
                      className="group rounded-xl border border-border/70 bg-card/40 hover:border-border transition-colors px-3.5 py-2.5 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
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
                                    : lastTest.needsAuth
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

                      {lastTest && (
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
                      )}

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
                <h2 className="text-base font-semibold leading-tight">ACP Agents</h2>
                <p className="text-xs text-muted-foreground">
                  Configure local or remote ACP agent connections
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
                  disabled={isScanningAgents}
                  onClick={() => scanInstalledAgents(true)}
                >
                  {isScanningAgents ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Search className="h-3.5 w-3.5" />
                  )}
                  Scan Installed
                </Button>
                <Button type="button" size="sm" onClick={openAddModal}>
                  <Plus className="h-3.5 w-3.5" />
                  Add Agent
                </Button>
              </>
            )}
              {onClose && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Close ACP Agents"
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
