import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Container,
  Cpu,
  Download,
  FolderGit2,
  HardDrive,
  Loader2,
  MemoryStick,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  checkFleetUpdates,
  createWorkerNode,
  deleteProjectNodeMapping,
  deleteWorkerNode,
  getCoordinatorAdvertiseUrl,
  getWorkerNodesTelemetry,
  listProjectNodeMappings,
  listProjects,
  listWorkerNodes,
  probeWorkerNode,
  runFleetUpdate,
  setCoordinatorAdvertiseUrl,
  setWorkerNodePropagateSkills,
  syncSettingsToWorkerNode,
  updateWorkerNode,
  upsertProjectNodeMapping,
} from "../api";
import type {
  ContainerProfileConfig,
  ContainerRuntimeKind,
  FleetNodeStage,
  FleetNodeUpdateOutcome,
  FleetNodeUpdateStatus,
  FleetUpdateProgressEvent,
  FleetUpdateRunResult,
  FleetUpdateTargetScope,
  Project,
  ProjectNodeMapping,
  SshWorkerConfig,
  WorkerNode,
  WorkerNodeKind,
  WorkerNodeProbeResult,
  WorkerNodeTelemetryStatus,
  WorkerSettingsSyncOptions,
  WorkerSettingsSyncResult,
} from "../types";
import {
  backendListen,
  getDeviceId,
  isValidServerUrl,
  listRemoteBackends,
  validateServerUrl,
  type RemoteBackend,
} from "../backend";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";

const WORKER_NODE_KIND_CHOICES: SelectChoice[] = [
  {
    value: "remote_helix",
    name: "Remote Helix Server (Windows / macOS / Linux)",
  },
  {
    value: "ssh_remote",
    name: "SSH Remote Tunnel (Auto-Tunnel)",
  },
  {
    value: "container_profile",
    name: "Ephemeral Container Profile (Docker / Podman)",
  },
];

const CONTAINER_RUNTIME_CHOICES: SelectChoice[] = [
  { value: "docker", name: "Docker" },
  { value: "podman", name: "Podman" },
];

const SYNC_STRATEGY_CHOICES: SelectChoice[] = [
  { value: "git_remote", name: "Git Remote Branch" },
  { value: "git_bundle", name: "Coordinator Git Bundle" },
  { value: "none", name: "None (Shared FS)" },
];

const FLEET_SCOPE_CHOICES: SelectChoice[] = [
  {
    value: "all",
    name: "Helix Server + ACP Providers",
    description: "Upgrade helix-server first, then update installed ACP CLIs",
  },
  {
    value: "server_only",
    name: "Helix Server Only",
    description: "Upgrade remote helix-server binaries and verify restart",
  },
  {
    value: "providers_only",
    name: "ACP Providers Only",
    description: "Update installed ACP agent CLIs without restarting servers",
  },
];

const FLEET_CONCURRENCY_CHOICES: SelectChoice[] = [
  { value: "1", name: "1 node at a time (Sequential)" },
  { value: "2", name: "2 nodes in parallel" },
  { value: "3", name: "3 nodes in parallel (Default)" },
  { value: "5", name: "5 nodes in parallel" },
  { value: "8", name: "8 nodes in parallel (Max)" },
];

const FLEET_STAGE_META: Record<
  FleetNodeStage,
  {
    label: string;
    active: boolean;
    tone: "muted" | "primary" | "amber" | "emerald" | "destructive";
    defaultPercent: number;
  }
> = {
  queued: { label: "Queued", active: true, tone: "muted", defaultPercent: 5 },
  connecting: {
    label: "Connecting",
    active: true,
    tone: "primary",
    defaultPercent: 15,
  },
  checking: {
    label: "Checking versions",
    active: true,
    tone: "primary",
    defaultPercent: 25,
  },
  updating_server: {
    label: "Updating helix-server",
    active: true,
    tone: "primary",
    defaultPercent: 50,
  },
  restarting: {
    label: "Restarting server",
    active: true,
    tone: "amber",
    defaultPercent: 65,
  },
  verifying_server: {
    label: "Verifying restart",
    active: true,
    tone: "primary",
    defaultPercent: 78,
  },
  updating_providers: {
    label: "Updating ACP providers",
    active: true,
    tone: "primary",
    defaultPercent: 88,
  },
  completed: {
    label: "Updated",
    active: false,
    tone: "emerald",
    defaultPercent: 100,
  },
  up_to_date: {
    label: "Up to date",
    active: false,
    tone: "emerald",
    defaultPercent: 100,
  },
  skipped: {
    label: "Skipped",
    active: false,
    tone: "muted",
    defaultPercent: 100,
  },
  failed: {
    label: "Failed",
    active: false,
    tone: "destructive",
    defaultPercent: 100,
  },
};

function getFleetStageMeta(stage: string) {
  return (
    FLEET_STAGE_META[stage as FleetNodeStage] ?? {
      label: stage,
      active: false,
      tone: "muted" as const,
      defaultPercent: 0,
    }
  );
}

function isFleetUpdatableNode(node: WorkerNode): boolean {
  return node.kind === "remote_helix" || node.kind === "ssh_remote";
}

function summarizeNodeUpdateStatus(status?: FleetNodeUpdateStatus | null) {
  const serverOutdated = Boolean(
    status?.serverUpdate?.updateAvailable &&
      status?.serverUpdate?.selfUpdateSupported,
  );
  const autoUpdatableProviders = (status?.providers ?? []).filter(
    (p) => p.updateAvailable && p.canAutoUpdate,
  );
  const manualOutdatedProviders = (status?.providers ?? []).filter(
    (p) => p.updateAvailable && !p.canAutoUpdate,
  );
  return {
    serverOutdated,
    autoUpdatableProviders,
    manualOutdatedProviders,
    hasAutoUpdates: serverOutdated || autoUpdatableProviders.length > 0,
  };
}

function formatOsBadge(node: WorkerNode): string | null {
  if (!node.os) return null;
  return node.arch ? `${node.os} / ${node.arch}` : node.os;
}

function formatVersionBadge(version?: string | null): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

function parseContainerProfileConfig(
  configJson?: string | null,
): ContainerProfileConfig {
  if (!configJson) {
    return { runtime: "docker", image: "", port: 7878 };
  }
  try {
    const parsed = JSON.parse(configJson) as Partial<ContainerProfileConfig>;
    return {
      runtime: parsed.runtime === "podman" ? "podman" : "docker",
      image: typeof parsed.image === "string" ? parsed.image : "",
      env:
        parsed.env && typeof parsed.env === "object"
          ? (parsed.env as Record<string, string>)
          : undefined,
      volumes: Array.isArray(parsed.volumes)
        ? parsed.volumes.filter((v): v is string => typeof v === "string")
        : undefined,
      network: typeof parsed.network === "string" ? parsed.network : undefined,
      port:
        typeof parsed.port === "number" && parsed.port > 0 ? parsed.port : 7878,
      extraArgs: Array.isArray(parsed.extraArgs)
        ? parsed.extraArgs.filter((v): v is string => typeof v === "string")
        : undefined,
      workingDir:
        typeof parsed.workingDir === "string" ? parsed.workingDir : undefined,
    };
  } catch {
    return { runtime: "docker", image: "", port: 7878 };
  }
}

function parseSshWorkerConfig(configJson?: string | null): SshWorkerConfig {
  if (!configJson) {
    return {
      destination: "",
      remotePort: 7878,
      autoStartServer: true,
    };
  }
  try {
    const parsed = JSON.parse(configJson) as Partial<SshWorkerConfig>;
    return {
      destination:
        typeof parsed.destination === "string" ? parsed.destination : "",
      port:
        typeof parsed.port === "number" && parsed.port > 0
          ? parsed.port
          : undefined,
      identityFile:
        typeof parsed.identityFile === "string"
          ? parsed.identityFile
          : undefined,
      remoteBinary:
        typeof parsed.remoteBinary === "string"
          ? parsed.remoteBinary
          : undefined,
      remotePort:
        typeof parsed.remotePort === "number" && parsed.remotePort > 0
          ? parsed.remotePort
          : 7878,
      remoteDbPath:
        typeof parsed.remoteDbPath === "string"
          ? parsed.remoteDbPath
          : undefined,
      workingDir:
        typeof parsed.workingDir === "string" ? parsed.workingDir : undefined,
      sshOptions: Array.isArray(parsed.sshOptions)
        ? parsed.sshOptions.filter((v): v is string => typeof v === "string")
        : undefined,
      autoStartServer:
        typeof parsed.autoStartServer === "boolean"
          ? parsed.autoStartServer
          : true,
    };
  } catch {
    return {
      destination: "",
      remotePort: 7878,
      autoStartServer: true,
    };
  }
}

function formatEnvLines(env?: Record<string, string>): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function parseEnvLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1);
    if (key) out[key] = val;
  }
  return out;
}

function parseMultilineList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default function WorkerNodesPanel() {
  const { t } = useTranslation("settings");
  const [nodes, setNodes] = useState<WorkerNode[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [mappingsByNode, setMappingsByNode] = useState<
    Record<string, ProjectNodeMapping[]>
  >({});
  const [probeResults, setProbeResults] = useState<
    Record<string, WorkerNodeProbeResult>
  >({});
  const [telemetryByNode, setTelemetryByNode] = useState<
    Record<string, WorkerNodeTelemetryStatus>
  >({});
  const [probingId, setProbingId] = useState<string | null>(null);
  const [togglingSkillsId, setTogglingSkillsId] = useState<string | null>(null);
  const [syncResults, setSyncResults] = useState<
    Record<string, WorkerSettingsSyncResult & { error?: string | null }>
  >({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [coordinatorUrl, setCoordinatorUrl] = useState("");
  const [savedCoordinatorUrl, setSavedCoordinatorUrl] = useState<string | null>(
    null,
  );
  const [isSavingCoordinatorUrl, setIsSavingCoordinatorUrl] = useState(false);
  const [coordinatorUrlSavedNotice, setCoordinatorUrlSavedNotice] =
    useState(false);

  // Add / Edit Node modal state
  const [isNodeModalOpen, setIsNodeModalOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<WorkerNode | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<WorkerNodeKind>("remote_helix");
  const [url, setUrl] = useState("");
  const [authMode, setAuthMode] = useState<"pairing" | "token">("pairing");
  const [pairingCode, setPairingCode] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [importedDeviceId, setImportedDeviceId] = useState<string | null>(null);
  const [pairedBackends, setPairedBackends] = useState<RemoteBackend[]>([]);
  const [containerRuntime, setContainerRuntime] =
    useState<ContainerRuntimeKind>("docker");
  const [containerImage, setContainerImage] = useState("");
  const [containerNetwork, setContainerNetwork] = useState("");
  const [containerPort, setContainerPort] = useState("7878");
  const [containerEnvInput, setContainerEnvInput] = useState("");
  const [containerVolumesInput, setContainerVolumesInput] = useState("");
  const [containerExtraArgsInput, setContainerExtraArgsInput] = useState("");
  const [sshDestination, setSshDestination] = useState("");
  const [sshPort, setSshPort] = useState("");
  const [sshIdentityFile, setSshIdentityFile] = useState("");
  const [sshRemoteBinary, setSshRemoteBinary] = useState("");
  const [sshRemotePort, setSshRemotePort] = useState("7878");
  const [sshWorkingDir, setSshWorkingDir] = useState("");
  const [sshAutoStartServer, setSshAutoStartServer] = useState(true);
  const [labelsInput, setLabelsInput] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [propagateSkills, setPropagateSkills] = useState(false);
  const [maxConcurrentInput, setMaxConcurrentInput] = useState("");
  const [maxRamPercentInput, setMaxRamPercentInput] = useState("");
  const [maxCpuPercentInput, setMaxCpuPercentInput] = useState("");
  const [minFreeDiskGbInput, setMinFreeDiskGbInput] = useState("");
  const [syncSettingsAfterAdd, setSyncSettingsAfterAdd] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Sync Settings modal state
  const [syncNode, setSyncNode] = useState<WorkerNode | null>(null);
  const [syncOptions, setSyncOptions] = useState<
    Required<WorkerSettingsSyncOptions>
  >({
    includeUiSettings: true,
    includeAppearance: true,
    includeCustomThemes: true,
    includeFeatureFlags: true,
    includeDefaultAgentPreferences: true,
  });
  const [isSyncingSettings, setIsSyncingSettings] = useState(false);
  const [syncModalError, setSyncModalError] = useState<string | null>(null);
  const [syncModalResult, setSyncModalResult] =
    useState<WorkerSettingsSyncResult | null>(null);

  // Project Mappings modal state
  const [mappingNode, setMappingNode] = useState<WorkerNode | null>(null);
  const [mapProjectId, setMapProjectId] = useState("");
  const [mapWorkingDir, setMapWorkingDir] = useState("");
  const [mapSyncStrategy, setMapSyncStrategy] = useState<
    "git_remote" | "git_bundle" | "none"
  >("git_remote");
  const [isSavingMapping, setIsSavingMapping] = useState(false);

  // Fleet-Wide Worker Updater state
  const [isFleetModalOpen, setIsFleetModalOpen] = useState(false);
  const [fleetFocusedNodeId, setFleetFocusedNodeId] = useState<string | null>(
    null,
  );
  const [fleetStatuses, setFleetStatuses] = useState<
    Record<string, FleetNodeUpdateStatus>
  >({});
  const [isCheckingFleet, setIsCheckingFleet] = useState(false);
  const [fleetCheckError, setFleetCheckError] = useState<string | null>(null);
  const [fleetSelectedNodeIds, setFleetSelectedNodeIds] = useState<
    Record<string, boolean>
  >({});
  const [fleetScope, setFleetScope] = useState<FleetUpdateTargetScope>("all");
  const [fleetMaxConcurrency, setFleetMaxConcurrency] = useState<string>("3");
  const [fleetSelectedPresetIds, setFleetSelectedPresetIds] = useState<
    Record<string, boolean>
  >({});
  const [isRunningFleetUpdate, setIsRunningFleetUpdate] = useState(false);
  const [retryingNodeId, setRetryingNodeId] = useState<string | null>(null);
  const [fleetProgressByNode, setFleetProgressByNode] = useState<
    Record<string, FleetUpdateProgressEvent>
  >({});
  const [fleetOutcomesByNode, setFleetOutcomesByNode] = useState<
    Record<string, FleetNodeUpdateOutcome>
  >({});
  const [fleetRunResult, setFleetRunResult] =
    useState<FleetUpdateRunResult | null>(null);
  const [fleetRunError, setFleetRunError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [nodeList, projectList, mappingList, advUrl] = await Promise.all([
        listWorkerNodes(),
        listProjects().catch(() => [] as Project[]),
        listProjectNodeMappings().catch(() => [] as ProjectNodeMapping[]),
        Promise.resolve(getCoordinatorAdvertiseUrl?.()).catch(() => null),
      ]);
      setNodes(nodeList);
      setProjects(projectList);
      setCoordinatorUrl(advUrl ?? "");
      setSavedCoordinatorUrl(advUrl ?? null);
      const grouped: Record<string, ProjectNodeMapping[]> = {};
      for (const m of mappingList) {
        if (!grouped[m.nodeId]) grouped[m.nodeId] = [];
        grouped[m.nodeId].push(m);
      }
      setMappingsByNode(grouped);
    } catch (err) {
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshTelemetry = useCallback(async (forceRefresh = true) => {
    try {
      if (typeof getWorkerNodesTelemetry !== "function") return;
      const statuses = await getWorkerNodesTelemetry(forceRefresh);
      if (!Array.isArray(statuses)) return;
      const next: Record<string, WorkerNodeTelemetryStatus> = {};
      for (const s of statuses) {
        if (s?.nodeId) {
          next[s.nodeId] = s;
        }
      }
      setTelemetryByNode(next);
    } catch {
      // Telemetry polling is best-effort and never blocks panel rendering.
    }
  }, []);

  useEffect(() => {
    void refreshTelemetry(true);
    const timer = window.setInterval(() => {
      void refreshTelemetry(true);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [refreshTelemetry]);

  useEffect(() => {
    if (typeof backendListen !== "function") return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    backendListen<FleetUpdateProgressEvent>(
      "fleet:update-progress",
      (event) => {
        const payload = event.payload;
        if (!payload || !payload.nodeId) return;
        setFleetProgressByNode((prev) => ({
          ...prev,
          [payload.nodeId]: payload,
        }));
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

  const closeNodeModal = useCallback(() => {
    setIsNodeModalOpen(false);
    setEditingNode(null);
    setName("");
    setKind("remote_helix");
    setUrl("");
    setAuthMode("pairing");
    setPairingCode("");
    setAuthToken("");
    setImportedDeviceId(null);
    setPairedBackends(
      listRemoteBackends().filter((b) => isValidServerUrl(b.url)),
    );
    setContainerRuntime("docker");
    setContainerImage("");
    setContainerNetwork("");
    setContainerPort("7878");
    setContainerEnvInput("");
    setContainerVolumesInput("");
    setContainerExtraArgsInput("");
    setSshDestination("");
    setSshPort("");
    setSshIdentityFile("");
    setSshRemoteBinary("");
    setSshRemotePort("7878");
    setSshWorkingDir("");
    setSshAutoStartServer(true);
    setLabelsInput("");
    setEnabled(true);
    setPropagateSkills(false);
    setMaxConcurrentInput("");
    setMaxRamPercentInput("");
    setMaxCpuPercentInput("");
    setMinFreeDiskGbInput("");
    setSyncSettingsAfterAdd(false);
    setError(null);
  }, []);

  const openAddModal = () => {
    closeNodeModal();
    setIsNodeModalOpen(true);
  };

  const openEditModal = (node: WorkerNode) => {
    setEditingNode(node);
    setName(node.name);
    const resolvedKind: WorkerNodeKind =
      node.kind === "container_profile"
        ? "container_profile"
        : node.kind === "ssh_remote"
          ? "ssh_remote"
          : "remote_helix";
    setKind(resolvedKind);
    setUrl(node.url);
    setAuthMode("pairing");
    setPairingCode("");
    setAuthToken("");
    setImportedDeviceId(null);
    setPairedBackends(
      listRemoteBackends().filter((b) => isValidServerUrl(b.url)),
    );
    if (resolvedKind === "container_profile") {
      const cfg = parseContainerProfileConfig(node.configJson);
      setContainerRuntime(cfg.runtime);
      setContainerImage(cfg.image);
      setContainerNetwork(cfg.network ?? "");
      setContainerPort(String(cfg.port ?? 7878));
      setContainerEnvInput(formatEnvLines(cfg.env));
      setContainerVolumesInput((cfg.volumes ?? []).join("\n"));
      setContainerExtraArgsInput((cfg.extraArgs ?? []).join(" "));
      setSshDestination("");
      setSshPort("");
      setSshIdentityFile("");
      setSshRemoteBinary("");
      setSshRemotePort("7878");
      setSshWorkingDir("");
      setSshAutoStartServer(true);
    } else if (resolvedKind === "ssh_remote") {
      const cfg = parseSshWorkerConfig(node.configJson);
      setSshDestination(cfg.destination);
      setSshPort(cfg.port ? String(cfg.port) : "");
      setSshIdentityFile(cfg.identityFile ?? "");
      setSshRemoteBinary(cfg.remoteBinary ?? "");
      setSshRemotePort(String(cfg.remotePort ?? 7878));
      setSshWorkingDir(cfg.workingDir ?? "");
      setSshAutoStartServer(cfg.autoStartServer ?? true);
      setContainerRuntime("docker");
      setContainerImage("");
      setContainerNetwork("");
      setContainerPort("7878");
      setContainerEnvInput("");
      setContainerVolumesInput("");
      setContainerExtraArgsInput("");
    } else {
      setContainerRuntime("docker");
      setContainerImage("");
      setContainerNetwork("");
      setContainerPort("7878");
      setContainerEnvInput("");
      setContainerVolumesInput("");
      setContainerExtraArgsInput("");
      setSshDestination("");
      setSshPort("");
      setSshIdentityFile("");
      setSshRemoteBinary("");
      setSshRemotePort("7878");
      setSshWorkingDir("");
      setSshAutoStartServer(true);
    }
    setLabelsInput(node.labels.join(", "));
    setEnabled(node.enabled);
    setPropagateSkills(Boolean(node.propagateSkills));
    setMaxConcurrentInput(
      node.maxConcurrentWorkstreams != null
        ? String(node.maxConcurrentWorkstreams)
        : "",
    );
    setMaxRamPercentInput(
      node.resourceGuardMaxRamPercent != null
        ? String(node.resourceGuardMaxRamPercent)
        : "",
    );
    setMaxCpuPercentInput(
      node.resourceGuardMaxCpuPercent != null
        ? String(node.resourceGuardMaxCpuPercent)
        : "",
    );
    setMinFreeDiskGbInput(
      node.resourceGuardMinFreeDiskGb != null
        ? String(node.resourceGuardMinFreeDiskGb)
        : "",
    );
    setSyncSettingsAfterAdd(false);
    setError(null);
    setIsNodeModalOpen(true);
  };

  const openSyncModal = (node: WorkerNode) => {
    setSyncNode(node);
    setSyncOptions({
      includeUiSettings: true,
      includeAppearance: true,
      includeCustomThemes: true,
      includeFeatureFlags: true,
      includeDefaultAgentPreferences: true,
    });
    setSyncModalError(null);
    setSyncModalResult(null);
  };

  const closeSyncModal = useCallback(() => {
    setSyncNode(null);
    setSyncModalError(null);
    setSyncModalResult(null);
  }, []);

  const openMappingsModal = (node: WorkerNode) => {
    setMappingNode(node);
    setMapProjectId(projects[0]?.id ?? "");
    setMapWorkingDir("");
    setMapSyncStrategy("git_remote");
    setError(null);
  };

  const closeFleetModal = useCallback(() => {
    setIsFleetModalOpen(false);
    setFleetFocusedNodeId(null);
    setFleetRunError(null);
  }, []);

  useEffect(() => {
    if (!isNodeModalOpen && !mappingNode && !syncNode && !isFleetModalOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (document.querySelector('[data-searchable-select-popover="true"]')) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (isFleetModalOpen) closeFleetModal();
        else if (syncNode) closeSyncModal();
        else if (mappingNode) setMappingNode(null);
        else closeNodeModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isNodeModalOpen,
    mappingNode,
    syncNode,
    isFleetModalOpen,
    closeNodeModal,
    closeSyncModal,
    closeFleetModal,
  ]);

  const handleSaveNode = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Worker node name is required.");
      return;
    }
    if (kind === "remote_helix") {
      if (!url.trim()) {
        setError("Server URL is required for Remote Helix nodes.");
        return;
      }
      const urlCheck = validateServerUrl(url);
      if (!urlCheck.ok) {
        setError(urlCheck.error);
        return;
      }
    }
    if (kind === "container_profile" && !containerImage.trim()) {
      setError("Container image is required for container profiles.");
      return;
    }
    if (kind === "ssh_remote" && !sshDestination.trim()) {
      setError("SSH destination is required for SSH remote worker nodes.");
      return;
    }
    setIsSaving(true);
    setError(null);
    try {
      const labels = labelsInput
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      let configJson: string | undefined;
      if (kind === "container_profile") {
        const parsedPort = Number.parseInt(containerPort.trim(), 10);
        const env = parseEnvLines(containerEnvInput);
        const volumes = parseMultilineList(containerVolumesInput);
        const extraArgs = containerExtraArgsInput
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        const profileConfig: ContainerProfileConfig = {
          runtime: containerRuntime,
          image: containerImage.trim(),
          port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 7878,
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(volumes.length > 0 ? { volumes } : {}),
          ...(containerNetwork.trim()
            ? { network: containerNetwork.trim() }
            : {}),
          ...(extraArgs.length > 0 ? { extraArgs } : {}),
        };
        configJson = JSON.stringify(profileConfig);
      } else if (kind === "ssh_remote") {
        const parsedSshPort = sshPort.trim()
          ? Number.parseInt(sshPort.trim(), 10)
          : undefined;
        const parsedRemotePort = Number.parseInt(sshRemotePort.trim(), 10);
        const sshConfig: SshWorkerConfig = {
          destination: sshDestination.trim(),
          ...(parsedSshPort && Number.isFinite(parsedSshPort) && parsedSshPort > 0
            ? { port: parsedSshPort }
            : {}),
          ...(sshIdentityFile.trim()
            ? { identityFile: sshIdentityFile.trim() }
            : {}),
          ...(sshRemoteBinary.trim()
            ? { remoteBinary: sshRemoteBinary.trim() }
            : {}),
          remotePort:
            Number.isFinite(parsedRemotePort) && parsedRemotePort > 0
              ? parsedRemotePort
              : 7878,
          ...(sshWorkingDir.trim()
            ? { workingDir: sshWorkingDir.trim() }
            : {}),
          autoStartServer: sshAutoStartServer,
        };
        configJson = JSON.stringify(sshConfig);
      }

      const parseOptionalPositiveInt = (raw: string): number | null => {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        const parsed = Number.parseInt(trimmed, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      };
      const parseOptionalNonNegInt = (raw: string): number | null => {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        const parsed = Number.parseInt(trimmed, 10);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
      };

      const input = {
        name: trimmedName,
        kind,
        url: kind === "remote_helix" ? url.trim() : "",
        pairingCode:
          kind === "remote_helix" &&
          authMode === "pairing" &&
          pairingCode.trim()
            ? pairingCode.trim()
            : null,
        authToken:
          ((kind === "remote_helix" && authMode === "token") ||
            kind === "ssh_remote") &&
          authToken.trim()
            ? authToken.trim()
            : null,
        ...(kind === "remote_helix" && authMode === "token" && importedDeviceId
          ? { deviceId: importedDeviceId }
          : {}),
        labels,
        ...(configJson !== undefined ? { configJson } : {}),
        enabled,
        propagateSkills,
        maxConcurrentWorkstreams: parseOptionalPositiveInt(maxConcurrentInput),
        resourceGuardMaxRamPercent: parseOptionalNonNegInt(maxRamPercentInput),
        resourceGuardMaxCpuPercent: parseOptionalNonNegInt(maxCpuPercentInput),
        resourceGuardMinFreeDiskGb: parseOptionalNonNegInt(minFreeDiskGbInput),
      };
      if (editingNode) {
        await updateWorkerNode(editingNode.id, input);
      } else {
        const created = await createWorkerNode(input);
        if (
          syncSettingsAfterAdd &&
          kind !== "container_profile" &&
          created?.id &&
          typeof syncSettingsToWorkerNode === "function"
        ) {
          try {
            const syncRes = await syncSettingsToWorkerNode(created.id);
            setSyncResults((prev) => ({ ...prev, [created.id]: syncRes }));
          } catch (syncErr) {
            setSyncResults((prev) => ({
              ...prev,
              [created.id]: {
                ok: false,
                nodeId: created.id,
                nodeName: created.name,
                appliedDomains: [],
                warnings: [],
                syncedAt: new Date().toISOString(),
                error: String(syncErr),
              },
            }));
          }
        }
      }
      closeNodeModal();
      await load();
    } catch (err) {
      setError(String(err));
    } finally {
      setIsSaving(false);
    }
  };

  const handleProbe = async (node: WorkerNode) => {
    setProbingId(node.id);
    setError(null);
    try {
      const result = await probeWorkerNode(node.id);
      setProbeResults((prev) => ({ ...prev, [node.id]: result }));
      const probedTelemetry = result.telemetry ?? result.capabilities?.telemetry;
      if (probedTelemetry) {
        setTelemetryByNode((prev) => ({
          ...prev,
          [node.id]: {
            nodeId: node.id,
            online: result.online,
            telemetry: probedTelemetry,
            activeWorkstreams: Math.max(
              prev[node.id]?.activeWorkstreams ?? 0,
              probedTelemetry.activeWorkstreams ?? 0,
            ),
            queuedWorkstreams:
              prev[node.id]?.queuedWorkstreams ??
              probedTelemetry.queuedWorkstreams ??
              0,
            effectiveMaxConcurrent:
              prev[node.id]?.effectiveMaxConcurrent ??
              node.maxConcurrentWorkstreams ??
              3,
            effectiveMaxRamPercent:
              prev[node.id]?.effectiveMaxRamPercent ??
              node.resourceGuardMaxRamPercent ??
              85,
            effectiveMaxCpuPercent:
              prev[node.id]?.effectiveMaxCpuPercent ??
              node.resourceGuardMaxCpuPercent ??
              90,
            effectiveMinFreeDiskGb:
              prev[node.id]?.effectiveMinFreeDiskGb ??
              node.resourceGuardMinFreeDiskGb ??
              10,
            error: null,
          },
        }));
      }
      await load();
    } catch (err) {
      setError(String(err));
    } finally {
      setProbingId(null);
    }
  };

  const handleTogglePropagateSkills = async (node: WorkerNode) => {
    setTogglingSkillsId(node.id);
    setError(null);
    try {
      const updated = await setWorkerNodePropagateSkills(
        node.id,
        !node.propagateSkills,
      );
      setNodes((prev) =>
        prev.map((n) => (n.id === updated.id ? updated : n)),
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setTogglingSkillsId(null);
    }
  };

  const handlePushSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!syncNode) return;
    setIsSyncingSettings(true);
    setSyncModalError(null);
    setSyncModalResult(null);
    try {
      const result = await syncSettingsToWorkerNode(syncNode.id, syncOptions);
      setSyncModalResult(result);
      setSyncResults((prev) => ({ ...prev, [syncNode.id]: result }));
    } catch (err) {
      const msg = String(err);
      setSyncModalError(msg);
      setSyncResults((prev) => ({
        ...prev,
        [syncNode.id]: {
          ok: false,
          nodeId: syncNode.id,
          nodeName: syncNode.name,
          appliedDomains: [],
          warnings: [],
          syncedAt: new Date().toISOString(),
          error: msg,
        },
      }));
    } finally {
      setIsSyncingSettings(false);
    }
  };

  const handleDeleteNode = async (id: string) => {
    setError(null);
    try {
      await deleteWorkerNode(id);
      setConfirmDeleteId(null);
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const handleSaveCoordinatorUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingCoordinatorUrl(true);
    setCoordinatorUrlSavedNotice(false);
    setError(null);
    try {
      const trimmed = coordinatorUrl.trim();
      if (trimmed) {
        const urlCheck = validateServerUrl(trimmed);
        if (!urlCheck.ok) {
          setError(urlCheck.error);
          setIsSavingCoordinatorUrl(false);
          return;
        }
      }
      const updated = await setCoordinatorAdvertiseUrl(trimmed || null);
      setCoordinatorUrl(updated ?? "");
      setSavedCoordinatorUrl(updated ?? null);
      setCoordinatorUrlSavedNotice(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setIsSavingCoordinatorUrl(false);
    }
  };

  const handleSaveMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mappingNode || !mapProjectId || !mapWorkingDir.trim()) {
      setError("Select a project and enter its remote working directory.");
      return;
    }
    setIsSavingMapping(true);
    setError(null);
    try {
      await upsertProjectNodeMapping({
        projectId: mapProjectId,
        nodeId: mappingNode.id,
        remoteWorkingDir: mapWorkingDir.trim(),
        syncStrategy: mapSyncStrategy,
      });
      setMapWorkingDir("");
      await load();
    } catch (err) {
      setError(String(err));
    } finally {
      setIsSavingMapping(false);
    }
  };

  const handleDeleteMapping = async (mappingId: string) => {
    try {
      await deleteProjectNodeMapping(mappingId);
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const updatableNodes = nodes.filter(isFleetUpdatableNode);

  const handleCheckFleetUpdates = useCallback(
    async (targetNodeIds?: string[] | null) => {
      setIsCheckingFleet(true);
      setFleetCheckError(null);
      try {
        const results = await checkFleetUpdates(targetNodeIds ?? null);
        setFleetStatuses((prev) => {
          const next = { ...prev };
          for (const st of results) {
            next[st.nodeId] = st;
          }
          return next;
        });

        // Discover any new provider preset IDs and default them to selected
        const discoveredPresets = new Set<string>();
        for (const st of results) {
          for (const p of st.providers) {
            discoveredPresets.add(p.presetId);
          }
        }
        if (discoveredPresets.size > 0) {
          setFleetSelectedPresetIds((prev) => {
            const next = { ...prev };
            for (const presetId of discoveredPresets) {
              if (!(presetId in next)) {
                next[presetId] = true;
              }
            }
            return next;
          });
        }

        // Update node selections based on eligibility & available updates
        const eligibleResults = results.filter((st) => st.eligible);
        if (targetNodeIds && targetNodeIds.length > 0) {
          const nextSelection: Record<string, boolean> = {};
          for (const st of eligibleResults) {
            nextSelection[st.nodeId] = true;
          }
          setFleetSelectedNodeIds(nextSelection);
        } else {
          const withUpdates = eligibleResults.filter(
            (st) => summarizeNodeUpdateStatus(st).hasAutoUpdates,
          );
          const toSelect =
            withUpdates.length > 0 ? withUpdates : eligibleResults;
          const nextSelection: Record<string, boolean> = {};
          for (const st of toSelect) {
            nextSelection[st.nodeId] = true;
          }
          setFleetSelectedNodeIds(nextSelection);
        }
      } catch (err) {
        setFleetCheckError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsCheckingFleet(false);
      }
    },
    [],
  );

  const openFleetModal = (focusNode?: WorkerNode) => {
    setFleetRunError(null);
    if (focusNode) {
      setFleetFocusedNodeId(focusNode.id);
      setFleetSelectedNodeIds({ [focusNode.id]: true });
      setIsFleetModalOpen(true);
      if (!fleetStatuses[focusNode.id]) {
        void handleCheckFleetUpdates([focusNode.id]);
      }
    } else {
      setFleetFocusedNodeId(null);
      setIsFleetModalOpen(true);
      const checkedUpdatableCount = updatableNodes.filter(
        (n) => Boolean(fleetStatuses[n.id]),
      ).length;
      if (checkedUpdatableCount === 0 && updatableNodes.length > 0) {
        void handleCheckFleetUpdates(null);
      } else {
        const hasAnySelected = updatableNodes.some(
          (n) =>
            fleetSelectedNodeIds[n.id] &&
            (fleetStatuses[n.id]?.eligible ?? n.enabled),
        );
        if (!hasAnySelected) {
          const nextSelection: Record<string, boolean> = {};
          for (const n of updatableNodes) {
            const st = fleetStatuses[n.id];
            if (st ? st.eligible : n.enabled) {
              nextSelection[n.id] = true;
            }
          }
          setFleetSelectedNodeIds(nextSelection);
        }
      }
    }
  };

  const applyOutcomesToStatuses = useCallback(
    (outcomes: FleetNodeUpdateOutcome[]) => {
      setFleetStatuses((prev) => {
        const next = { ...prev };
        for (const outcome of outcomes) {
          const existing = next[outcome.nodeId];
          if (!existing) continue;
          let serverUpdate = existing.serverUpdate;
          if (outcome.serverUpdated && serverUpdate) {
            serverUpdate = {
              ...serverUpdate,
              currentVersion:
                outcome.newServerVersion ??
                serverUpdate.latestVersion ??
                serverUpdate.currentVersion,
              updateAvailable: false,
              error: null,
            };
          }
          let providers = existing.providers;
          if (outcome.providerResults.length > 0) {
            const byPreset = new Map(
              outcome.providerResults.map((r) => [r.presetId, r]),
            );
            providers = existing.providers.map((p) => {
              const res = byPreset.get(p.presetId);
              if (!res || !res.ok) return p;
              return {
                ...p,
                installedVersion:
                  res.newVersion ?? p.latestVersion ?? p.installedVersion,
                status: "up_to_date",
                updateAvailable: false,
                error: null,
              };
            });
          }
          next[outcome.nodeId] = {
            ...existing,
            serverUpdate,
            providers,
          };
        }
        return next;
      });
    },
    [],
  );

  // Collect all unique discovered ACP providers across currently displayed nodes
  const discoveredProviderCatalog = (() => {
    const map = new Map<string, { presetId: string; label: string }>();
    for (const node of updatableNodes) {
      const st = fleetStatuses[node.id];
      if (!st) continue;
      for (const p of st.providers) {
        if (!map.has(p.presetId)) {
          map.set(p.presetId, { presetId: p.presetId, label: p.label });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.label.localeCompare(b.label),
    );
  })();

  const handleRunFleetUpdate = async (overrideNodeIds?: string[]) => {
    const targetNodeIds =
      overrideNodeIds && overrideNodeIds.length > 0
        ? overrideNodeIds
        : updatableNodes
            .filter((n) => {
              if (fleetFocusedNodeId && n.id !== fleetFocusedNodeId) {
                return false;
              }
              const st = fleetStatuses[n.id];
              const eligible = st ? st.eligible : n.enabled;
              return eligible && Boolean(fleetSelectedNodeIds[n.id]);
            })
            .map((n) => n.id);

    if (targetNodeIds.length === 0) return;

    let presetIds: string[] | null = null;
    if (
      fleetScope !== "server_only" &&
      discoveredProviderCatalog.length > 0
    ) {
      const selectedPresets = discoveredProviderCatalog
        .filter((p) => fleetSelectedPresetIds[p.presetId] !== false)
        .map((p) => p.presetId);
      if (
        selectedPresets.length > 0 &&
        selectedPresets.length < discoveredProviderCatalog.length
      ) {
        presetIds = selectedPresets;
      }
    }

    const parsedConcurrency = Number.parseInt(fleetMaxConcurrency, 10);
    const maxConcurrency =
      Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1
        ? parsedConcurrency
        : 3;

    setIsRunningFleetUpdate(true);
    setRetryingNodeId(
      overrideNodeIds && overrideNodeIds.length === 1
        ? overrideNodeIds[0]
        : null,
    );
    setFleetRunError(null);
    setFleetProgressByNode((prev) => {
      const next = { ...prev };
      for (const id of targetNodeIds) {
        const node = nodes.find((n) => n.id === id);
        next[id] = {
          runId: "",
          nodeId: id,
          nodeName: node?.name ?? id,
          stage: "queued",
          percent: 5,
          message: "Queued for update…",
        };
      }
      return next;
    });
    setFleetOutcomesByNode((prev) => {
      const next = { ...prev };
      for (const id of targetNodeIds) {
        delete next[id];
      }
      return next;
    });

    try {
      const result = await runFleetUpdate({
        nodeIds: targetNodeIds,
        scope: fleetScope,
        presetIds,
        maxConcurrency,
      });
      setFleetRunResult(result);
      setFleetOutcomesByNode((prev) => {
        const next = { ...prev };
        for (const outcome of result.nodes) {
          next[outcome.nodeId] = outcome;
        }
        return next;
      });
      setFleetProgressByNode((prev) => {
        const next = { ...prev };
        for (const outcome of result.nodes) {
          next[outcome.nodeId] = {
            runId: result.runId,
            nodeId: outcome.nodeId,
            nodeName: outcome.nodeName,
            stage: outcome.stage,
            percent: 100,
            message:
              outcome.error ??
              outcome.skipReason ??
              (outcome.stage === "up_to_date"
                ? "Already up to date"
                : outcome.stage === "completed"
                  ? "Update complete"
                  : null),
            error: outcome.error ?? null,
          };
        }
        return next;
      });
      applyOutcomesToStatuses(result.nodes);
      await load();
    } catch (err) {
      setFleetRunError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRunningFleetUpdate(false);
      setRetryingNodeId(null);
    }
  };

  const fleetOutdatedNodeCount = updatableNodes.filter((n) =>
    summarizeNodeUpdateStatus(fleetStatuses[n.id]).hasAutoUpdates,
  ).length;

  const modalNodes = fleetFocusedNodeId
    ? nodes.filter((n) => n.id === fleetFocusedNodeId)
    : updatableNodes;

  const eligibleModalNodes = modalNodes.filter((n) => {
    const st = fleetStatuses[n.id];
    if (st) return st.eligible;
    if (!n.enabled) return false;
    if (n.kind === "remote_helix" && !n.hasToken) return false;
    return isFleetUpdatableNode(n);
  });

  const selectedModalNodeIds = eligibleModalNodes
    .filter((n) => Boolean(fleetSelectedNodeIds[n.id]))
    .map((n) => n.id);

  const failedModalNodeIds = modalNodes
    .filter((n) => fleetOutcomesByNode[n.id]?.stage === "failed")
    .map((n) => n.id);

  const allEligibleSelected =
    eligibleModalNodes.length > 0 &&
    selectedModalNodeIds.length === eligibleModalNodes.length;

  const focusedNode = fleetFocusedNodeId
    ? nodes.find((n) => n.id === fleetFocusedNodeId) ?? null
    : null;

  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            {t("workerNodes.title")}
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Connect peer <span className="font-mono">helix-server</span>{" "}
            machines (Windows, macOS, Linux) so Teamwork can dispatch parallel
            cross-platform verification and build tasks.
          </p>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          {updatableNodes.length > 0 && (
            <>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isCheckingFleet || isRunningFleetUpdate}
                onClick={() => void handleCheckFleetUpdates(null)}
                title="Check helix-server and ACP provider updates across remote worker nodes"
              >
                {isCheckingFleet ? (
                  <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5 mr-1" />
                )}
                {isCheckingFleet
                  ? t("workerNodes.checking")
                  : t("workerNodes.checkFleetUpdates")}
                {fleetOutdatedNodeCount > 0 && !isCheckingFleet && (
                  <span className="ml-1.5 inline-flex items-center justify-center rounded-full bg-amber-500/20 text-amber-600 dark:text-amber-400 px-1.5 py-0 text-[10px] font-semibold">
                    {fleetOutdatedNodeCount}
                  </span>
                )}
              </Button>
              <Button
                type="button"
                size="xs"
                variant={fleetOutdatedNodeCount > 0 ? "default" : "secondary"}
                onClick={() => openFleetModal()}
                title="Coordinate updates of helix-server and ACP providers across worker nodes"
              >
                <ArrowUpCircle className="w-3.5 h-3.5 mr-1" />
                {t("workerNodes.updateFleet")}
              </Button>
            </>
          )}
          <Button type="button" size="xs" onClick={openAddModal}>
            <Plus className="w-3.5 h-3.5 mr-1" />
            {t("workerNodes.addNode")}
          </Button>
        </div>
      </div>

      {fleetCheckError && !isFleetModalOpen && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span className="break-all">
              Fleet update check failed: {fleetCheckError}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setFleetCheckError(null)}
            className="text-destructive/80 hover:text-destructive shrink-0"
            aria-label="Dismiss fleet check error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && !isNodeModalOpen && !mappingNode && !syncNode && (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      <form
        onSubmit={handleSaveCoordinatorUrl}
        className="rounded-lg border border-border bg-card/40 p-3 space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <label
              htmlFor="coordinator-advertise-url"
              className="text-xs font-medium text-foreground"
            >
              Coordinator Advertise URL
            </label>
            <p className="text-[11px] text-muted-foreground">
              Reachable HTTP(S) URL of this machine&apos;s{" "}
              <span className="font-mono">helix-server</span> so remote worker
              nodes can reach Teamwork MCP and Git Bundle endpoints.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Input
            id="coordinator-advertise-url"
            aria-label="Coordinator Advertise URL"
            type="text"
            value={coordinatorUrl}
            onChange={(e) => {
              setCoordinatorUrl(e.target.value);
              setCoordinatorUrlSavedNotice(false);
            }}
            placeholder="http://192.168.1.50:7420"
            className="h-7 text-xs font-mono flex-1"
          />
          <Button
            type="submit"
            size="xs"
            variant="outline"
            disabled={
              isSavingCoordinatorUrl ||
              coordinatorUrl.trim() === (savedCoordinatorUrl ?? "")
            }
          >
            {isSavingCoordinatorUrl ? "Saving…" : "Save"}
          </Button>
          {coordinatorUrlSavedNotice && (
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-500">
              <Check className="w-3 h-3" />
              Saved
            </span>
          )}
        </div>
      </form>

      {nodes.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center space-y-2">
          <Server className="w-6 h-6 mx-auto text-muted-foreground/70" />
          <p className="text-xs font-medium text-foreground">
            No worker nodes configured
          </p>
          <p className="text-[11px] text-muted-foreground max-w-sm mx-auto">
            Add a peer machine running{" "}
            <span className="font-mono">helix-server</span> using its URL and
            pairing code to run Teamwork tasks across multiple operating
            systems.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {nodes.map((node) => {
            const probe = probeResults[node.id];
            const syncRes = syncResults[node.id];
            const fleetStatus = fleetStatuses[node.id];
            const fleetProgress = fleetProgressByNode[node.id];
            const fleetOutcome = fleetOutcomesByNode[node.id];
            const fleetSummary = summarizeNodeUpdateStatus(fleetStatus);
            const osLabel = formatOsBadge(node);
            const versionLabel = formatVersionBadge(
              fleetStatus?.serverUpdate?.currentVersion ??
                probe?.capabilities?.version ??
                node.version,
            );
            const nodeMappings = mappingsByNode[node.id] ?? [];
            const isContainer = node.kind === "container_profile";
            const isSsh = node.kind === "ssh_remote";
            const canFleetUpdate = isFleetUpdatableNode(node);
            const containerCfg = isContainer
              ? parseContainerProfileConfig(node.configJson)
              : null;
            const sshCfg = isSsh
              ? parseSshWorkerConfig(node.configJson)
              : null;
            return (
              <div
                key={node.id}
                className="rounded-lg border border-border bg-card/50 p-3 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {isContainer ? (
                        <Container className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                      ) : isSsh ? (
                        <Terminal className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                      ) : (
                        <Server className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                      )}
                      <span className="text-xs font-semibold text-foreground truncate">
                        {node.name}
                      </span>
                      {osLabel && (
                        <Badge variant="secondary" className="text-[10px]">
                          {osLabel}
                        </Badge>
                      )}
                      {versionLabel && (
                        <Badge
                          variant="secondary"
                          className="text-[10px] font-mono"
                          title={`Helix Server ${versionLabel}`}
                        >
                          {versionLabel}
                        </Badge>
                      )}
                      {isContainer ? (
                        <Badge variant="outline" className="text-[10px]">
                          {containerCfg?.runtime ?? "docker"}
                        </Badge>
                      ) : isSsh ? (
                        <Badge variant="outline" className="text-[10px]">
                          SSH Tunnel
                        </Badge>
                      ) : (
                        <Badge
                          variant={node.hasToken ? "outline" : "destructive"}
                          className="text-[10px]"
                        >
                          {node.hasToken ? "Paired" : "No token"}
                        </Badge>
                      )}
                      {node.propagateSkills && (
                        <Badge
                          variant="secondary"
                          className="text-[10px]"
                          title="Enabled coordinator skills are materialized on this worker during dispatch"
                        >
                          Skills sync
                        </Badge>
                      )}
                      {!node.enabled && (
                        <Badge variant="outline" className="text-[10px]">
                          Disabled
                        </Badge>
                      )}
                      {fleetStatus && fleetSummary.serverOutdated && (
                        <Badge
                          variant="outline"
                          className="text-[10px] font-mono border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                          title={`helix-server update available: ${formatVersionBadge(fleetStatus.serverUpdate?.latestVersion) ?? "latest"}`}
                        >
                          Server{" "}
                          {formatVersionBadge(
                            fleetStatus.serverUpdate?.latestVersion,
                          )}{" "}
                          available
                        </Badge>
                      )}
                      {fleetStatus &&
                        fleetSummary.autoUpdatableProviders.length > 0 && (
                          <Badge
                            variant="outline"
                            className="text-[10px] border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                            title={fleetSummary.autoUpdatableProviders
                              .map((p) => p.label)
                              .join(", ")}
                          >
                            {fleetSummary.autoUpdatableProviders.length}{" "}
                            provider
                            {fleetSummary.autoUpdatableProviders.length === 1
                              ? ""
                              : "s"}{" "}
                            outdated
                          </Badge>
                        )}
                      {fleetStatus &&
                        fleetStatus.eligible &&
                        fleetStatus.online &&
                        !fleetStatus.error &&
                        !fleetSummary.hasAutoUpdates && (
                          <Badge
                            variant="outline"
                            className="text-[10px] border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                          >
                            Up to date
                          </Badge>
                        )}
                    </div>
                    {isContainer && containerCfg?.image ? (
                      <p className="text-[11px] font-mono text-muted-foreground truncate">
                        {containerCfg.image}
                        {containerCfg.network
                          ? ` • net:${containerCfg.network}`
                          : ""}
                      </p>
                    ) : isSsh && sshCfg?.destination ? (
                      <p className="text-[11px] font-mono text-muted-foreground truncate">
                        ssh://{sshCfg.destination}
                        {sshCfg.port ? `:${sshCfg.port}` : ""}
                        {` → 127.0.0.1:${sshCfg.remotePort ?? 7878}`}
                      </p>
                    ) : (
                      node.url && (
                        <p className="text-[11px] font-mono text-muted-foreground truncate">
                          {node.url}
                        </p>
                      )
                    )}
                    {(node.labels.length > 0 || nodeMappings.length > 0) && (
                      <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                        {node.labels.map((lbl) => (
                          <span
                            key={lbl}
                            className="px-1.5 py-0.5 rounded bg-muted text-[10px] text-muted-foreground font-mono"
                          >
                            {lbl}
                          </span>
                        ))}
                        {nodeMappings.length > 0 && (
                          <span className="text-[10px] text-muted-foreground">
                            • {nodeMappings.length} project{" "}
                            {nodeMappings.length === 1 ? "mapping" : "mappings"}
                          </span>
                        )}
                      </div>
                    )}
                    {!isContainer &&
                      (() => {
                        const status = telemetryByNode[node.id];
                        const tel =
                          status?.telemetry ??
                          probe?.telemetry ??
                          probe?.capabilities?.telemetry ??
                          null;
                        const hasCustomGuards =
                          node.maxConcurrentWorkstreams != null ||
                          node.resourceGuardMaxRamPercent != null ||
                          node.resourceGuardMaxCpuPercent != null ||
                          node.resourceGuardMinFreeDiskGb != null;
                        if (!tel && !status && !hasCustomGuards) return null;
                        const effMaxCap =
                          status?.effectiveMaxConcurrent ??
                          node.maxConcurrentWorkstreams ??
                          3;
                        const effMaxRam =
                          status?.effectiveMaxRamPercent ??
                          node.resourceGuardMaxRamPercent ??
                          85;
                        const effMaxCpu =
                          status?.effectiveMaxCpuPercent ??
                          node.resourceGuardMaxCpuPercent ??
                          90;
                        const effMinDisk =
                          status?.effectiveMinFreeDiskGb ??
                          node.resourceGuardMinFreeDiskGb ??
                          10;
                        const activeWs =
                          status?.activeWorkstreams ??
                          tel?.activeWorkstreams ??
                          0;
                        const queuedWs =
                          status?.queuedWorkstreams ??
                          tel?.queuedWorkstreams ??
                          0;
                        const cpuHigh =
                          tel != null &&
                          effMaxCpu > 0 &&
                          tel.cpuUsagePercent >= effMaxCpu;
                        const ramHigh =
                          tel != null &&
                          effMaxRam > 0 &&
                          tel.ramUsedPercent >= effMaxRam;
                        const diskLow =
                          tel != null &&
                          tel.diskFreeGb != null &&
                          effMinDisk > 0 &&
                          tel.diskFreeGb < effMinDisk;
                        const ramUsedGb =
                          tel != null
                            ? tel.ramUsedGb > 0 || tel.ramUsedBytes === 0
                              ? tel.ramUsedGb
                              : tel.ramUsedBytes / (1024 * 1024 * 1024)
                            : 0;
                        const ramTotalGb =
                          tel != null
                            ? tel.ramTotalGb > 0 || tel.ramTotalBytes === 0
                              ? tel.ramTotalGb
                              : tel.ramTotalBytes / (1024 * 1024 * 1024)
                            : 0;
                        return (
                          <div
                            data-testid={`worker-telemetry-pills-${node.id}`}
                            className="flex items-center gap-1.5 flex-wrap pt-1"
                          >
                            {tel && (
                              <>
                                <span
                                  data-testid={`worker-telemetry-cpu-${node.id}`}
                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium tabular-nums ${
                                    cpuHigh
                                      ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                                      : "border-border/70 bg-muted/50 text-muted-foreground"
                                  }`}
                                  title={`CPU usage ${Math.round(tel.cpuUsagePercent)}% (guard: ${effMaxCpu > 0 ? `${effMaxCpu}%` : "off"})`}
                                >
                                  <Cpu className="w-2.5 h-2.5 shrink-0" />
                                  CPU {Math.round(tel.cpuUsagePercent)}%
                                </span>
                                <span
                                  data-testid={`worker-telemetry-ram-${node.id}`}
                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium tabular-nums ${
                                    ramHigh
                                      ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                                      : "border-border/70 bg-muted/50 text-muted-foreground"
                                  }`}
                                  title={`RAM ${ramUsedGb.toFixed(1)}/${ramTotalGb.toFixed(1)} GB (${Math.round(tel.ramUsedPercent)}%, guard: ${effMaxRam > 0 ? `${effMaxRam}%` : "off"})`}
                                >
                                  <MemoryStick className="w-2.5 h-2.5 shrink-0" />
                                  RAM {ramUsedGb.toFixed(1)}/
                                  {ramTotalGb.toFixed(1)} GB (
                                  {Math.round(tel.ramUsedPercent)}%)
                                </span>
                                {tel.diskFreeGb != null && (
                                  <span
                                    data-testid={`worker-telemetry-disk-${node.id}`}
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium tabular-nums ${
                                      diskLow
                                        ? "border-destructive/40 bg-destructive/10 text-destructive"
                                        : "border-border/70 bg-muted/50 text-muted-foreground"
                                    }`}
                                    title={`Disk ${tel.diskMount ?? "/"}: ${tel.diskFreeGb.toFixed(1)} GB free (guard: ${effMinDisk > 0 ? `${effMinDisk} GB` : "off"})`}
                                  >
                                    <HardDrive className="w-2.5 h-2.5 shrink-0" />
                                    {tel.diskFreeGb.toFixed(1)} GB free
                                  </span>
                                )}
                              </>
                            )}
                            {(tel || status) && (
                              <span
                                data-testid={`worker-telemetry-workstreams-${node.id}`}
                                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium tabular-nums ${
                                  queuedWs > 0
                                    ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                                    : activeWs > 0
                                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                                      : "border-border/70 bg-muted/50 text-muted-foreground"
                                }`}
                              >
                                {activeWs}/{effMaxCap} active
                                {queuedWs > 0 ? ` · ${queuedWs} queued` : ""}
                              </span>
                            )}
                            {hasCustomGuards && (
                              <span
                                data-testid={`worker-custom-guards-badge-${node.id}`}
                                className="inline-flex items-center px-1.5 py-0.5 rounded-md border border-primary/30 bg-primary/10 text-primary text-[10px] font-medium"
                                title="Custom per-node resource guard overrides configured"
                              >
                                Custom guards
                              </span>
                            )}
                          </div>
                        );
                      })()}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => openEditModal(node)}
                      aria-label={`Edit ${node.name}`}
                    >
                      <Pencil className="w-3 h-3" />
                    </Button>
                    {confirmDeleteId === node.id ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        onClick={() => void handleDeleteNode(node.id)}
                      >
                        Confirm
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => setConfirmDeleteId(node.id)}
                        aria-label={`Delete ${node.name}`}
                      >
                        <Trash2 className="w-3 h-3 text-destructive" />
                      </Button>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap pt-2 border-t border-border/50">
                  {!isContainer && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={probingId === node.id}
                      onClick={() => void handleProbe(node)}
                      title="Test connection & discover capabilities"
                    >
                      <Activity className="w-3 h-3 mr-1" />
                      {probingId === node.id ? "Testing…" : "Test"}
                    </Button>
                  )}
                  {canFleetUpdate && (
                    <Button
                      type="button"
                      size="xs"
                      variant={
                        fleetSummary.hasAutoUpdates ? "secondary" : "outline"
                      }
                      disabled={!node.enabled}
                      onClick={() => openFleetModal(node)}
                      aria-label={`Update ${node.name}`}
                      title="Update helix-server and ACP providers on this worker node"
                    >
                      <Download className="w-3 h-3 mr-1" />
                      Update
                    </Button>
                  )}
                  {!isContainer && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => openSyncModal(node)}
                      aria-label={`Sync settings to ${node.name}`}
                      title="Push coordinator settings & defaults to this worker"
                    >
                      <RefreshCw className="w-3 h-3 mr-1" />
                      Sync Settings
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant={node.propagateSkills ? "secondary" : "outline"}
                    disabled={togglingSkillsId === node.id}
                    onClick={() => void handleTogglePropagateSkills(node)}
                    aria-label={`Propagate skills to ${node.name}`}
                    aria-pressed={Boolean(node.propagateSkills)}
                    title="Toggle propagating enabled coordinator skills during remote dispatch"
                  >
                    <Sparkles className="w-3 h-3 mr-1" />
                    {node.propagateSkills ? "Skills: On" : "Skills: Off"}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => openMappingsModal(node)}
                    title="Configure remote project paths"
                  >
                    <FolderGit2 className="w-3 h-3 mr-1" />
                    Paths
                  </Button>
                </div>

                {probe && (
                  <div
                    className={`rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-2 ${
                      probe.online
                        ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20"
                        : "bg-destructive/10 text-destructive border border-destructive/20"
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      {probe.online ? (
                        <Check className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span className="truncate">
                        {probe.online
                          ? `Online${
                              probe.capabilities
                                ? ` • ${probe.capabilities.agents.length} agent(s) • git ${
                                    probe.capabilities.gitAvailable
                                      ? "ready"
                                      : "missing"
                                  }`
                                : ""
                            }`
                          : probe.error || "Unreachable"}
                      </span>
                    </span>
                  </div>
                )}
                {syncRes && (
                  <div
                    className={`rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-2 ${
                      syncRes.ok
                        ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20"
                        : "bg-destructive/10 text-destructive border border-destructive/20"
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      {syncRes.ok ? (
                        <Check className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span className="truncate">
                        {syncRes.ok
                          ? `Settings synced${
                              syncRes.appliedDomains.length > 0
                                ? ` (${syncRes.appliedDomains.join(", ")})`
                                : ""
                            }${
                              syncRes.warnings.length > 0
                                ? ` • ${syncRes.warnings.length} warning(s)`
                                : ""
                            }`
                          : syncRes.error || "Settings sync failed"}
                      </span>
                    </span>
                  </div>
                )}
                {(fleetProgress || fleetOutcome) &&
                  (() => {
                    const activeStage =
                      fleetOutcome?.stage ?? fleetProgress?.stage ?? "queued";
                    const meta = getFleetStageMeta(activeStage);
                    const isFailed = activeStage === "failed";
                    const isDone =
                      activeStage === "completed" ||
                      activeStage === "up_to_date";
                    const stripMessage =
                      fleetOutcome?.error ??
                      fleetProgress?.message ??
                      fleetOutcome?.skipReason ??
                      meta.label;
                    return (
                      <div
                        role={isFailed ? "alert" : "status"}
                        className={`rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-2 border ${
                          isFailed
                            ? "bg-destructive/10 text-destructive border-destructive/25"
                            : isDone
                              ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25"
                              : "bg-primary/5 text-foreground border-primary/20"
                        }`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          {meta.active ? (
                            <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-primary" />
                          ) : isFailed ? (
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <Check className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span className="font-medium shrink-0">
                            {meta.label}
                          </span>
                          {stripMessage && stripMessage !== meta.label && (
                            <span className="truncate opacity-85">
                              • {stripMessage}
                            </span>
                          )}
                        </span>
                        {isFailed && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={isRunningFleetUpdate}
                            onClick={() => void handleRunFleetUpdate([node.id])}
                            aria-label={`Retry update for ${node.name}`}
                            className="h-6 px-2 text-[10px] shrink-0"
                          >
                            <RotateCcw className="w-3 h-3 mr-1" />
                            {retryingNodeId === node.id ? "Retrying…" : "Retry"}
                          </Button>
                        )}
                      </div>
                    );
                  })()}
              </div>
            );
          })}
        </div>
      )}

      {isNodeModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label={editingNode ? "Edit Worker Node" : "Add Worker Node"}
          >
            <div className="w-full max-w-md max-h-[85vh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3 border-b border-border shrink-0">
                <h4 className="text-sm font-semibold">
                  {editingNode ? "Edit Worker Node" : "Add Worker Node"}
                </h4>
                <button
                  type="button"
                  onClick={closeNodeModal}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <form
                onSubmit={handleSaveNode}
                className="p-4 space-y-3 overflow-y-auto"
              >
                {error && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                    {error}
                  </div>
                )}

                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="wn-name">
                    Name
                  </label>
                  <Input
                    id="wn-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Mac Mini, Ubuntu Runner"
                    autoFocus
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="wn-kind">
                    Node Type
                  </label>
                  <SearchableConfigSelect
                    id="wn-kind"
                    ariaLabel="Node Type"
                    optionName="Node Type"
                    choices={WORKER_NODE_KIND_CHOICES}
                    value={kind}
                    variant="form"
                    onChange={(val) => setKind(val as WorkerNodeKind)}
                  />
                </div>

                {kind === "ssh_remote" && (
                  <>
                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-ssh-destination"
                      >
                        SSH Destination
                      </label>
                      <Input
                        id="wn-ssh-destination"
                        value={sshDestination}
                        onChange={(e) => setSshDestination(e.target.value)}
                        placeholder="user@host or ~/.ssh/config alias"
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label
                          className="text-xs font-medium"
                          htmlFor="wn-ssh-port"
                        >
                          SSH Port (optional)
                        </label>
                        <Input
                          id="wn-ssh-port"
                          type="number"
                          min={1}
                          max={65535}
                          value={sshPort}
                          onChange={(e) => setSshPort(e.target.value)}
                          placeholder="22"
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          className="text-xs font-medium"
                          htmlFor="wn-ssh-remote-port"
                        >
                          Remote Server Port
                        </label>
                        <Input
                          id="wn-ssh-remote-port"
                          type="number"
                          min={1}
                          max={65535}
                          value={sshRemotePort}
                          onChange={(e) => setSshRemotePort(e.target.value)}
                          placeholder="7878"
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-ssh-identity-file"
                      >
                        Identity File (optional)
                      </label>
                      <Input
                        id="wn-ssh-identity-file"
                        value={sshIdentityFile}
                        onChange={(e) => setSshIdentityFile(e.target.value)}
                        placeholder="~/.ssh/id_ed25519"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-ssh-remote-binary"
                      >
                        Remote Binary Path (optional)
                      </label>
                      <Input
                        id="wn-ssh-remote-binary"
                        value={sshRemoteBinary}
                        onChange={(e) => setSshRemoteBinary(e.target.value)}
                        placeholder="helix-server"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-ssh-working-dir"
                      >
                        Default Remote Working Dir (optional)
                      </label>
                      <Input
                        id="wn-ssh-working-dir"
                        value={sshWorkingDir}
                        onChange={(e) => setSshWorkingDir(e.target.value)}
                        placeholder="/home/user/workspace"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-ssh-auth-token"
                      >
                        Auth Token (optional)
                      </label>
                      <Input
                        id="wn-ssh-auth-token"
                        type="password"
                        value={authToken}
                        onChange={(e) => setAuthToken(e.target.value)}
                        placeholder="Leave blank to auto-seed ephemeral token"
                      />
                    </div>

                    <label className="flex items-center gap-2 text-xs">
                      <input
                        id="wn-ssh-auto-start"
                        type="checkbox"
                        checked={sshAutoStartServer}
                        onChange={(e) =>
                          setSshAutoStartServer(e.target.checked)
                        }
                      />
                      Auto-start remote helix-server if not running
                    </label>
                  </>
                )}

                {kind === "container_profile" && (
                  <>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label
                          className="text-xs font-medium"
                          htmlFor="wn-container-runtime"
                        >
                          Container Runtime
                        </label>
                        <SearchableConfigSelect
                          id="wn-container-runtime"
                          ariaLabel="Container Runtime"
                          optionName="Container Runtime"
                          choices={CONTAINER_RUNTIME_CHOICES}
                          value={containerRuntime}
                          variant="form"
                          onChange={(val) =>
                            setContainerRuntime(val as ContainerRuntimeKind)
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          className="text-xs font-medium"
                          htmlFor="wn-container-port"
                        >
                          Container Port
                        </label>
                        <Input
                          id="wn-container-port"
                          type="number"
                          min={1}
                          max={65535}
                          value={containerPort}
                          onChange={(e) => setContainerPort(e.target.value)}
                          placeholder="7878"
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-container-image"
                      >
                        Container Image
                      </label>
                      <Input
                        id="wn-container-image"
                        value={containerImage}
                        onChange={(e) => setContainerImage(e.target.value)}
                        placeholder="helix-worker:latest"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-container-network"
                      >
                        Network (optional)
                      </label>
                      <Input
                        id="wn-container-network"
                        value={containerNetwork}
                        onChange={(e) => setContainerNetwork(e.target.value)}
                        placeholder="e.g. bridge, host, or custom network"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-container-env"
                      >
                        Environment Variables (KEY=VALUE, one per line)
                      </label>
                      <textarea
                        id="wn-container-env"
                        rows={2}
                        value={containerEnvInput}
                        onChange={(e) => setContainerEnvInput(e.target.value)}
                        placeholder={"RUST_LOG=info\nANTHROPIC_API_KEY=..."}
                        className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs font-mono"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-container-volumes"
                      >
                        Volumes (one per line)
                      </label>
                      <textarea
                        id="wn-container-volumes"
                        rows={2}
                        value={containerVolumesInput}
                        onChange={(e) =>
                          setContainerVolumesInput(e.target.value)
                        }
                        placeholder="/host/cache:/root/.cargo"
                        className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs font-mono"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="wn-container-extra-args"
                      >
                        Extra Args (optional)
                      </label>
                      <Input
                        id="wn-container-extra-args"
                        value={containerExtraArgsInput}
                        onChange={(e) =>
                          setContainerExtraArgsInput(e.target.value)
                        }
                        placeholder="e.g. --cpus=4 --memory=8g"
                      />
                    </div>
                  </>
                )}

                {kind === "remote_helix" && (
                  <>
                    {!editingNode && pairedBackends.length > 0 && (
                      <div className="rounded-lg border border-border/70 bg-muted/30 p-2.5 space-y-1.5">
                        <p className="text-[11px] font-medium text-foreground">
                          Import from Paired Backends
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          Already paired this server under Backends &amp; Paired
                          Devices? Click to prefill URL &amp; credentials:
                        </p>
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {pairedBackends.map((b) => (
                            <button
                              key={b.id}
                              type="button"
                              onClick={() => {
                                if (!name.trim()) setName(b.name);
                                setUrl(b.url);
                                setAuthMode("token");
                                setAuthToken(b.token);
                                setImportedDeviceId(getDeviceId());
                              }}
                              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-border bg-background hover:bg-accent text-[11px] font-medium text-foreground cursor-pointer transition-colors"
                            >
                              <Server className="h-3 w-3 text-primary" />
                              <span>{b.name}</span>
                              <span className="text-[10px] text-muted-foreground font-mono">
                                {b.url}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="space-y-1">
                      <label className="text-xs font-medium" htmlFor="wn-url">
                        Server URL
                      </label>
                      <Input
                        id="wn-url"
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        placeholder="http://100.x.y.z:7420"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-medium">
                          Authentication
                          {editingNode?.hasToken && (
                            <span className="text-[11px] font-normal text-muted-foreground ml-1.5">
                              (leave blank to keep existing token)
                            </span>
                          )}
                        </label>
                        <div className="flex items-center gap-1 text-[11px]">
                          <button
                            type="button"
                            onClick={() => setAuthMode("pairing")}
                            className={`px-2 py-0.5 rounded ${
                              authMode === "pairing"
                                ? "bg-primary/15 text-primary font-medium"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            Pairing Code
                          </button>
                          <button
                            type="button"
                            onClick={() => setAuthMode("token")}
                            className={`px-2 py-0.5 rounded ${
                              authMode === "token"
                                ? "bg-primary/15 text-primary font-medium"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            Bearer Token
                          </button>
                        </div>
                      </div>
                      {authMode === "pairing" ? (
                        <Input
                          value={pairingCode}
                          onChange={(e) => setPairingCode(e.target.value)}
                          placeholder="6-digit pairing code from peer helix-server"
                        />
                      ) : (
                        <Input
                          type="password"
                          value={authToken}
                          onChange={(e) => setAuthToken(e.target.value)}
                          placeholder="Existing paired device token"
                        />
                      )}
                    </div>
                  </>
                )}

                <div className="space-y-1">
                  <label className="text-xs font-medium" htmlFor="wn-labels">
                    Labels (comma-separated)
                  </label>
                  <Input
                    id="wn-labels"
                    value={labelsInput}
                    onChange={(e) => setLabelsInput(e.target.value)}
                    placeholder="e.g. macos, arm64, xcode"
                  />
                </div>

                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                  />
                  Enabled for Teamwork dispatch
                </label>

                {kind !== "container_profile" && (
                  <div className="rounded-lg border border-border/70 bg-muted/25 p-2.5 space-y-2">
                    <div>
                      <span className="text-xs font-medium text-foreground">
                        Resource Guards (Optional)
                      </span>
                      <span className="block text-[11px] text-muted-foreground">
                        Leave blank to inherit global defaults. Set 0 on RAM/CPU/Disk to disable a guard on this worker.
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label
                          htmlFor="wn-max-concurrent"
                          className="text-[11px] font-medium text-muted-foreground"
                        >
                          Max Concurrent
                        </label>
                        <Input
                          id="wn-max-concurrent"
                          type="number"
                          min={1}
                          max={64}
                          placeholder="Global default"
                          value={maxConcurrentInput}
                          onChange={(e) => setMaxConcurrentInput(e.target.value)}
                          className="mt-0.5 h-8 text-xs"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="wn-max-ram"
                          className="text-[11px] font-medium text-muted-foreground"
                        >
                          Max RAM %
                        </label>
                        <Input
                          id="wn-max-ram"
                          type="number"
                          min={0}
                          max={100}
                          placeholder="Global default"
                          value={maxRamPercentInput}
                          onChange={(e) => setMaxRamPercentInput(e.target.value)}
                          className="mt-0.5 h-8 text-xs"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="wn-max-cpu"
                          className="text-[11px] font-medium text-muted-foreground"
                        >
                          Max CPU %
                        </label>
                        <Input
                          id="wn-max-cpu"
                          type="number"
                          min={0}
                          max={100}
                          placeholder="Global default"
                          value={maxCpuPercentInput}
                          onChange={(e) => setMaxCpuPercentInput(e.target.value)}
                          className="mt-0.5 h-8 text-xs"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="wn-min-disk"
                          className="text-[11px] font-medium text-muted-foreground"
                        >
                          Min Free Disk (GB)
                        </label>
                        <Input
                          id="wn-min-disk"
                          type="number"
                          min={0}
                          max={10000}
                          placeholder="Global default"
                          value={minFreeDiskGbInput}
                          onChange={(e) => setMinFreeDiskGbInput(e.target.value)}
                          className="mt-0.5 h-8 text-xs"
                        />
                      </div>
                    </div>
                  </div>
                )}

                <label className="flex items-start gap-2 text-xs">
                  <input
                    id="wn-propagate-skills"
                    type="checkbox"
                    className="mt-0.5"
                    checked={propagateSkills}
                    onChange={(e) => setPropagateSkills(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium text-foreground">
                      Propagate local agent skills
                    </span>
                    <span className="block text-[11px] text-muted-foreground">
                      Temporarily materialize enabled coordinator skills under{" "}
                      <span className="font-mono">.agents/skills/</span> during
                      remote dispatch.
                    </span>
                  </span>
                </label>

                {!editingNode && kind !== "container_profile" && (
                  <label className="flex items-start gap-2 text-xs">
                    <input
                      id="wn-sync-after-add"
                      type="checkbox"
                      className="mt-0.5"
                      checked={syncSettingsAfterAdd}
                      onChange={(e) =>
                        setSyncSettingsAfterAdd(e.target.checked)
                      }
                    />
                    <span>
                      <span className="font-medium text-foreground">
                        Push coordinator settings &amp; defaults after adding
                      </span>
                      <span className="block text-[11px] text-muted-foreground">
                        Sync UI settings, themes, and portable agent defaults
                        (secrets &amp; local paths excluded).
                      </span>
                    </span>
                  </label>
                )}

                <div className="flex justify-end gap-2 pt-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={closeNodeModal}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="xs" disabled={isSaving}>
                    {isSaving
                      ? "Saving…"
                      : editingNode
                        ? "Save Changes"
                        : "Add Worker Node"}
                  </Button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      {mappingNode &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label={`Project Paths for ${mappingNode.name}`}
          >
            <div className="w-full max-w-lg rounded-xl border border-border bg-background shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                <div>
                  <h4 className="text-sm font-semibold">
                    Project Paths — {mappingNode.name}
                  </h4>
                  <p className="text-[11px] text-muted-foreground">
                    Map local projects to their repository checkout path on this
                    node.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setMappingNode(null)}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="p-4 space-y-4">
                {error && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                    {error}
                  </div>
                )}

                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {(mappingsByNode[mappingNode.id] ?? []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No project paths mapped for this node yet.
                    </p>
                  ) : (
                    (mappingsByNode[mappingNode.id] ?? []).map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-medium truncate">
                            {projectNameById.get(m.projectId) ?? m.projectId}
                          </div>
                          <div className="text-[11px] font-mono text-muted-foreground truncate">
                            {m.remoteWorkingDir}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Badge variant="outline" className="text-[10px]">
                            {m.syncStrategy}
                          </Badge>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => void handleDeleteMapping(m.id)}
                            aria-label="Remove mapping"
                          >
                            <Trash2 className="w-3 h-3 text-destructive" />
                          </Button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <form
                  onSubmit={handleSaveMapping}
                  className="border-t border-border pt-3 space-y-2.5"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium"
                        htmlFor="pm-project"
                      >
                        Project
                      </label>
                      <SearchableConfigSelect
                        id="pm-project"
                        ariaLabel="Project"
                        optionName="Project"
                        choices={projects.map((p) => ({
                          value: p.id,
                          name: p.name,
                        }))}
                        value={mapProjectId}
                        placeholder="No projects available"
                        disabled={projects.length === 0}
                        variant="form"
                        onChange={setMapProjectId}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium" htmlFor="pm-sync">
                        Sync Strategy
                      </label>
                      <SearchableConfigSelect
                        id="pm-sync"
                        ariaLabel="Sync Strategy"
                        optionName="Sync Strategy"
                        choices={SYNC_STRATEGY_CHOICES}
                        value={mapSyncStrategy}
                        variant="form"
                        onChange={(val) =>
                          setMapSyncStrategy(
                            val as "git_remote" | "git_bundle" | "none",
                          )
                        }
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium" htmlFor="pm-dir">
                      Remote Repository Path
                    </label>
                    <Input
                      id="pm-dir"
                      value={mapWorkingDir}
                      onChange={(e) => setMapWorkingDir(e.target.value)}
                      placeholder="/Users/you/dev/my-repo or C:\dev\my-repo"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setMappingNode(null)}
                    >
                      Close
                    </Button>
                    <Button
                      type="submit"
                      size="xs"
                      disabled={isSavingMapping || projects.length === 0}
                    >
                      {isSavingMapping ? "Saving…" : "Save Mapping"}
                    </Button>
                  </div>
                </form>
              </div>
            </div>
          </div>,
          document.body,
        )}
      {syncNode &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label={`Sync Settings to ${syncNode.name}`}
          >
            <div className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                <div>
                  <h4 className="text-sm font-semibold">
                    Sync Settings — {syncNode.name}
                  </h4>
                  <p className="text-[11px] text-muted-foreground">
                    Push coordinator settings &amp; portable defaults to this
                    worker node.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={closeSyncModal}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <form onSubmit={handlePushSettings} className="p-4 space-y-3">
                {syncModalError && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                    {syncModalError}
                  </div>
                )}

                {syncModalResult && (
                  <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs text-emerald-600 dark:text-emerald-400 space-y-1">
                    <div className="flex items-center gap-1.5 font-medium">
                      <Check className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        Synced{" "}
                        {syncModalResult.appliedDomains.length > 0
                          ? syncModalResult.appliedDomains.join(", ")
                          : "settings"}{" "}
                        to {syncNode.name}
                      </span>
                    </div>
                    {syncModalResult.warnings.length > 0 && (
                      <ul className="list-disc pl-4 text-[11px] text-amber-600 dark:text-amber-400 space-y-0.5">
                        {syncModalResult.warnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="space-y-2">
                  <p className="text-xs font-medium text-foreground">
                    Select settings to push
                  </p>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={syncOptions.includeUiSettings}
                      onChange={(e) =>
                        setSyncOptions((prev) => ({
                          ...prev,
                          includeUiSettings: e.target.checked,
                        }))
                      }
                    />
                    UI Settings (chat display, alerts, worktree defaults)
                  </label>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={syncOptions.includeAppearance}
                      onChange={(e) =>
                        setSyncOptions((prev) => ({
                          ...prev,
                          includeAppearance: e.target.checked,
                        }))
                      }
                    />
                    Appearance (color mode, presets, accent, font size)
                  </label>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={syncOptions.includeCustomThemes}
                      onChange={(e) =>
                        setSyncOptions((prev) => ({
                          ...prev,
                          includeCustomThemes: e.target.checked,
                        }))
                      }
                    />
                    Custom Themes
                  </label>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={syncOptions.includeFeatureFlags}
                      onChange={(e) =>
                        setSyncOptions((prev) => ({
                          ...prev,
                          includeFeatureFlags: e.target.checked,
                        }))
                      }
                    />
                    Feature Flags (skills catalog injection)
                  </label>
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={syncOptions.includeDefaultAgentPreferences}
                      onChange={(e) =>
                        setSyncOptions((prev) => ({
                          ...prev,
                          includeDefaultAgentPreferences: e.target.checked,
                        }))
                      }
                    />
                    Default Agent Preferences (portable model/mode options)
                  </label>
                </div>

                <p className="text-[11px] text-muted-foreground rounded-md border border-border/70 bg-muted/30 px-2.5 py-2">
                  Secrets, auth tokens, paired devices, and local filesystem
                  paths are automatically excluded.
                </p>

                <div className="flex justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={closeSyncModal}
                  >
                    Close
                  </Button>
                  <Button
                    type="submit"
                    size="xs"
                    disabled={
                      isSyncingSettings ||
                      (!syncOptions.includeUiSettings &&
                        !syncOptions.includeAppearance &&
                        !syncOptions.includeCustomThemes &&
                        !syncOptions.includeFeatureFlags &&
                        !syncOptions.includeDefaultAgentPreferences)
                    }
                  >
                    {isSyncingSettings ? "Syncing…" : "Push Settings"}
                  </Button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      {isFleetModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label={
              focusedNode
                ? `Update Worker — ${focusedNode.name}`
                : "Fleet Worker Updater"
            }
          >
            <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden">
              <div className="flex items-start justify-between gap-3 px-4 py-3 border-b border-border shrink-0">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <ArrowUpCircle className="w-4 h-4 text-primary shrink-0" />
                    <h4 className="text-sm font-semibold text-foreground truncate">
                      {focusedNode
                        ? `Update Worker — ${focusedNode.name}`
                        : "Fleet Worker Updater"}
                    </h4>
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Coordinate updates of{" "}
                    <span className="font-mono">helix-server</span> and
                    installed ACP providers across connected remote worker
                    nodes.
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={isCheckingFleet || isRunningFleetUpdate}
                    onClick={() =>
                      void handleCheckFleetUpdates(
                        fleetFocusedNodeId ? [fleetFocusedNodeId] : null,
                      )
                    }
                  >
                    {isCheckingFleet ? (
                      <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3 h-3 mr-1" />
                    )}
                    {isCheckingFleet ? "Checking…" : "Recheck"}
                  </Button>
                  <button
                    type="button"
                    onClick={closeFleetModal}
                    className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors"
                    aria-label="Close"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div className="p-4 space-y-4 overflow-y-auto flex-1">
                {(fleetCheckError || fleetRunError) && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span className="break-words">
                      {fleetRunError ?? fleetCheckError}
                    </span>
                  </div>
                )}

                <div className="rounded-lg border border-border bg-card/40 p-3 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium text-foreground"
                        htmlFor="fleet-update-scope"
                      >
                        Update Target
                      </label>
                      <SearchableConfigSelect
                        id="fleet-update-scope"
                        ariaLabel="Update Target"
                        optionName="Update Target"
                        choices={FLEET_SCOPE_CHOICES}
                        value={fleetScope}
                        variant="form"
                        disabled={isRunningFleetUpdate}
                        onChange={(val) =>
                          setFleetScope(val as FleetUpdateTargetScope)
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        className="text-xs font-medium text-foreground"
                        htmlFor="fleet-update-concurrency"
                      >
                        Parallelism
                      </label>
                      <SearchableConfigSelect
                        id="fleet-update-concurrency"
                        ariaLabel="Parallelism"
                        optionName="Parallelism"
                        choices={FLEET_CONCURRENCY_CHOICES}
                        value={fleetMaxConcurrency}
                        variant="form"
                        disabled={isRunningFleetUpdate}
                        onChange={setFleetMaxConcurrency}
                      />
                    </div>
                  </div>

                  {fleetScope !== "server_only" &&
                    discoveredProviderCatalog.length > 0 && (
                      <div className="space-y-1.5 pt-1 border-t border-border/60">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-muted-foreground">
                            ACP Provider Filter
                          </span>
                          <button
                            type="button"
                            disabled={isRunningFleetUpdate}
                            onClick={() => {
                              const allSelected =
                                discoveredProviderCatalog.every(
                                  (p) =>
                                    fleetSelectedPresetIds[p.presetId] !==
                                    false,
                                );
                              const next: Record<string, boolean> = {};
                              for (const p of discoveredProviderCatalog) {
                                next[p.presetId] = !allSelected;
                              }
                              setFleetSelectedPresetIds(next);
                            }}
                            className="text-[11px] text-primary hover:underline disabled:opacity-50"
                          >
                            {discoveredProviderCatalog.every(
                              (p) =>
                                fleetSelectedPresetIds[p.presetId] !== false,
                            )
                              ? "Deselect all"
                              : "Select all"}
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {discoveredProviderCatalog.map((provider) => {
                            const checked =
                              fleetSelectedPresetIds[provider.presetId] !==
                              false;
                            return (
                              <button
                                key={provider.presetId}
                                type="button"
                                disabled={isRunningFleetUpdate}
                                aria-pressed={checked}
                                onClick={() =>
                                  setFleetSelectedPresetIds((prev) => ({
                                    ...prev,
                                    [provider.presetId]: !checked,
                                  }))
                                }
                                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] border transition-colors ${
                                  checked
                                    ? "border-primary/40 bg-primary/15 text-primary font-medium"
                                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                                } disabled:opacity-50`}
                              >
                                {checked && <Check className="w-3 h-3" />}
                                {provider.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                </div>

                {fleetRunResult && (
                  <div
                    role="status"
                    className="rounded-lg border border-border bg-muted/30 px-3 py-2.5 flex items-center justify-between gap-3 flex-wrap"
                  >
                    <div className="flex items-center gap-2 flex-wrap text-xs">
                      <span className="font-medium text-foreground">
                        Last Run:
                      </span>
                      {fleetRunResult.succeededNodes > 0 && (
                        <Badge
                          variant="outline"
                          className="text-[10px] border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        >
                          {fleetRunResult.succeededNodes} updated
                        </Badge>
                      )}
                      {fleetRunResult.upToDateNodes > 0 && (
                        <Badge variant="secondary" className="text-[10px]">
                          {fleetRunResult.upToDateNodes} up to date
                        </Badge>
                      )}
                      {fleetRunResult.skippedNodes > 0 && (
                        <Badge variant="outline" className="text-[10px]">
                          {fleetRunResult.skippedNodes} skipped
                        </Badge>
                      )}
                      {fleetRunResult.failedNodes > 0 && (
                        <Badge variant="destructive" className="text-[10px]">
                          {fleetRunResult.failedNodes} failed
                        </Badge>
                      )}
                    </div>
                    {failedModalNodeIds.length > 0 && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isRunningFleetUpdate}
                        onClick={() =>
                          void handleRunFleetUpdate(failedModalNodeIds)
                        }
                      >
                        <RotateCcw className="w-3 h-3 mr-1" />
                        Retry Failed ({failedModalNodeIds.length})
                      </Button>
                    )}
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      Target Worker Nodes ({modalNodes.length})
                    </span>
                    {!fleetFocusedNodeId && eligibleModalNodes.length > 1 && (
                      <button
                        type="button"
                        disabled={isRunningFleetUpdate}
                        onClick={() => {
                          const next: Record<string, boolean> = {};
                          for (const n of eligibleModalNodes) {
                            next[n.id] = !allEligibleSelected;
                          }
                          setFleetSelectedNodeIds(next);
                        }}
                        className="text-[11px] text-primary hover:underline disabled:opacity-50"
                      >
                        {allEligibleSelected
                          ? "Deselect all eligible"
                          : "Select all eligible"}
                      </button>
                    )}
                  </div>

                  {modalNodes.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
                      No remote_helix or ssh_remote worker nodes configured.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {modalNodes.map((node) => {
                        const status = fleetStatuses[node.id];
                        const progress = fleetProgressByNode[node.id];
                        const outcome = fleetOutcomesByNode[node.id];
                        const summary = summarizeNodeUpdateStatus(status);
                        const eligible = status
                          ? status.eligible
                          : node.enabled &&
                            (node.kind !== "remote_helix" || node.hasToken);
                        const skipReason =
                          status?.skipReason ??
                          (!node.enabled
                            ? "Worker node is disabled."
                            : node.kind === "remote_helix" && !node.hasToken
                              ? "Worker node is not paired (missing auth token)."
                              : null);
                        const isChecked =
                          eligible && Boolean(fleetSelectedNodeIds[node.id]);
                        const activeStage =
                          outcome?.stage ?? progress?.stage ?? null;
                        const stageMeta = activeStage
                          ? getFleetStageMeta(activeStage)
                          : null;
                        const progressPercent =
                          typeof progress?.percent === "number"
                            ? Math.max(0, Math.min(100, progress.percent))
                            : (stageMeta?.defaultPercent ?? 0);
                        const isFailed = activeStage === "failed";
                        const isCompleted =
                          activeStage === "completed" ||
                          activeStage === "up_to_date";

                        return (
                          <div
                            key={node.id}
                            className={`rounded-lg border p-3 space-y-2 transition-colors ${
                              !eligible
                                ? "border-border/60 bg-muted/20 opacity-75"
                                : isFailed
                                  ? "border-destructive/40 bg-destructive/5"
                                  : isCompleted
                                    ? "border-emerald-500/30 bg-emerald-500/5"
                                    : "border-border bg-card/50"
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <label className="flex items-start gap-2.5 min-w-0 cursor-pointer">
                                <input
                                  type="checkbox"
                                  className="mt-0.5"
                                  aria-label={`Select ${node.name} for update`}
                                  checked={isChecked}
                                  disabled={!eligible || isRunningFleetUpdate}
                                  onChange={(e) =>
                                    setFleetSelectedNodeIds((prev) => ({
                                      ...prev,
                                      [node.id]: e.target.checked,
                                    }))
                                  }
                                />
                                <div className="min-w-0 space-y-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {node.kind === "ssh_remote" ? (
                                      <Terminal className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                                    ) : (
                                      <Server className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                                    )}
                                    <span className="text-xs font-semibold text-foreground truncate">
                                      {node.name}
                                    </span>
                                    <Badge
                                      variant="outline"
                                      className="text-[10px]"
                                    >
                                      {node.kind === "ssh_remote"
                                        ? "SSH Tunnel"
                                        : "Remote Helix"}
                                    </Badge>
                                    {formatOsBadge(node) && (
                                      <Badge
                                        variant="secondary"
                                        className="text-[10px]"
                                      >
                                        {formatOsBadge(node)}
                                      </Badge>
                                    )}
                                    {status && (
                                      <Badge
                                        variant={
                                          !eligible
                                            ? "outline"
                                            : status.online
                                              ? "secondary"
                                              : "destructive"
                                        }
                                        className={`text-[10px] ${
                                          eligible && status.online
                                            ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
                                            : ""
                                        }`}
                                      >
                                        {!eligible
                                          ? "Ineligible"
                                          : status.online
                                            ? "Online"
                                            : "Offline"}
                                      </Badge>
                                    )}
                                  </div>

                                  {skipReason && !eligible && (
                                    <p className="text-[11px] text-muted-foreground">
                                      {skipReason}
                                    </p>
                                  )}

                                  {status?.error && (
                                    <p className="text-[11px] text-destructive break-words">
                                      {status.error}
                                    </p>
                                  )}

                                  {status && eligible && (
                                    <div className="space-y-1 pt-0.5">
                                      {status.serverUpdate && (
                                        <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                                          <span className="text-muted-foreground font-medium">
                                            helix-server:
                                          </span>
                                          <span className="font-mono text-foreground">
                                            {formatVersionBadge(
                                              status.serverUpdate
                                                .currentVersion,
                                            ) ?? "unknown"}
                                          </span>
                                          {status.serverUpdate
                                            .updateAvailable &&
                                            status.serverUpdate
                                              .latestVersion && (
                                              <>
                                                <span className="text-muted-foreground">
                                                  →
                                                </span>
                                                <span className="font-mono font-medium text-amber-600 dark:text-amber-400">
                                                  {formatVersionBadge(
                                                    status.serverUpdate
                                                      .latestVersion,
                                                  )}
                                                </span>
                                              </>
                                            )}
                                          {summary.serverOutdated ? (
                                            <Badge
                                              variant="outline"
                                              className="text-[10px] border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                                            >
                                              Update available
                                            </Badge>
                                          ) : status.serverUpdate
                                              .updateAvailable &&
                                            !status.serverUpdate
                                              .selfUpdateSupported ? (
                                            <Badge
                                              variant="outline"
                                              className="text-[10px]"
                                            >
                                              Self-update unsupported
                                            </Badge>
                                          ) : status.serverUpdate.error ? (
                                            <span className="text-destructive">
                                              ({status.serverUpdate.error})
                                            </span>
                                          ) : (
                                            <span className="text-emerald-600 dark:text-emerald-400">
                                              Up to date
                                            </span>
                                          )}
                                        </div>
                                      )}

                                      {status.providers.length > 0 && (
                                        <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                                          <span className="text-muted-foreground font-medium">
                                            ACP providers:
                                          </span>
                                          {status.providers.map((p) => {
                                            const outdated =
                                              p.updateAvailable &&
                                              p.canAutoUpdate;
                                            return (
                                              <span
                                                key={p.presetId}
                                                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] border ${
                                                  outdated
                                                    ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                                                    : "border-border bg-muted/50 text-muted-foreground"
                                                }`}
                                                title={
                                                  p.manualInstructions ??
                                                  p.error ??
                                                  `${p.label} (${p.status})`
                                                }
                                              >
                                                <span className="font-medium">
                                                  {p.label}
                                                </span>
                                                {p.installedVersion && (
                                                  <span className="font-mono">
                                                    {formatVersionBadge(
                                                      p.installedVersion,
                                                    )}
                                                  </span>
                                                )}
                                                {outdated &&
                                                  p.latestVersion && (
                                                    <span className="font-mono font-semibold">
                                                      →{" "}
                                                      {formatVersionBadge(
                                                        p.latestVersion,
                                                      )}
                                                    </span>
                                                  )}
                                                {p.strategy ===
                                                  "manual_only" && (
                                                  <span className="opacity-75">
                                                    (manual)
                                                  </span>
                                                )}
                                              </span>
                                            );
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {!status && isCheckingFleet && (
                                    <p className="text-[11px] text-muted-foreground inline-flex items-center gap-1.5">
                                      <Loader2 className="w-3 h-3 animate-spin" />
                                      Checking remote server &amp; ACP
                                      providers…
                                    </p>
                                  )}
                                </div>
                              </label>

                              {isFailed && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  disabled={isRunningFleetUpdate}
                                  onClick={() =>
                                    void handleRunFleetUpdate([node.id])
                                  }
                                  aria-label={`Retry ${node.name}`}
                                  className="shrink-0"
                                >
                                  <RotateCcw className="w-3 h-3 mr-1" />
                                  {retryingNodeId === node.id
                                    ? "Retrying…"
                                    : "Retry"}
                                </Button>
                              )}
                            </div>

                            {stageMeta && (
                              <div className="space-y-1.5 pt-1 border-t border-border/60">
                                <div className="flex items-center justify-between gap-2 text-[11px]">
                                  <span className="flex items-center gap-1.5 min-w-0">
                                    {stageMeta.active ? (
                                      <Loader2 className="w-3 h-3 animate-spin text-primary shrink-0" />
                                    ) : isFailed ? (
                                      <AlertTriangle className="w-3 h-3 text-destructive shrink-0" />
                                    ) : (
                                      <Check className="w-3 h-3 text-emerald-500 shrink-0" />
                                    )}
                                    <span
                                      className={`font-medium shrink-0 ${
                                        isFailed
                                          ? "text-destructive"
                                          : isCompleted
                                            ? "text-emerald-600 dark:text-emerald-400"
                                            : "text-foreground"
                                      }`}
                                    >
                                      {stageMeta.label}
                                    </span>
                                    {progress?.currentProvider && (
                                      <Badge
                                        variant="secondary"
                                        className="text-[10px] font-mono"
                                      >
                                        {progress.currentProvider}
                                      </Badge>
                                    )}
                                    {progress?.message &&
                                      (!outcome?.error ||
                                        progress.message !== outcome.error) && (
                                        <span className="text-muted-foreground truncate">
                                          {progress.message}
                                        </span>
                                      )}
                                  </span>
                                  <span className="font-mono text-[10px] text-muted-foreground shrink-0">
                                    {progressPercent}%
                                  </span>
                                </div>

                                <div
                                  className="h-1.5 w-full rounded-full bg-muted overflow-hidden"
                                  role="progressbar"
                                  aria-valuenow={progressPercent}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  aria-label={`${node.name} update progress`}
                                >
                                  <div
                                    className={`h-full rounded-full transition-all duration-300 ${
                                      isFailed
                                        ? "bg-destructive"
                                        : isCompleted
                                          ? "bg-emerald-500"
                                          : stageMeta.tone === "amber"
                                            ? "bg-amber-500"
                                            : "bg-primary"
                                    }`}
                                    style={{ width: `${progressPercent}%` }}
                                  />
                                </div>

                                {outcome && (
                                  <div className="space-y-1 text-[11px]">
                                    {outcome.serverUpdated && (
                                      <p className="text-emerald-600 dark:text-emerald-400">
                                        helix-server upgraded:{" "}
                                        <span className="font-mono">
                                          {formatVersionBadge(
                                            outcome.previousServerVersion,
                                          ) ?? "previous"}{" "}
                                          →{" "}
                                          {formatVersionBadge(
                                            outcome.newServerVersion,
                                          ) ?? "latest"}
                                        </span>
                                      </p>
                                    )}
                                    {outcome.providerResults.length > 0 && (
                                      <div className="flex flex-wrap gap-1.5">
                                        {outcome.providerResults.map((pr) => (
                                          <span
                                            key={pr.presetId}
                                            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] border ${
                                              pr.ok
                                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                                                : "border-destructive/40 bg-destructive/10 text-destructive"
                                            }`}
                                          >
                                            {pr.ok ? (
                                              <Check className="w-2.5 h-2.5" />
                                            ) : (
                                              <AlertTriangle className="w-2.5 h-2.5" />
                                            )}
                                            <span>{pr.label}</span>
                                            {pr.ok && pr.newVersion && (
                                              <span className="font-mono">
                                                {formatVersionBadge(
                                                  pr.newVersion,
                                                )}
                                              </span>
                                            )}
                                            {!pr.ok && pr.error && (
                                              <span className="truncate max-w-[180px]">
                                                : {pr.error}
                                              </span>
                                            )}
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                    {outcome.error && (
                                      <p
                                        role="alert"
                                        className="text-destructive break-words"
                                      >
                                        {outcome.error}
                                      </p>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-border bg-card/30 shrink-0">
                <span className="text-[11px] text-muted-foreground">
                  {selectedModalNodeIds.length} of {eligibleModalNodes.length}{" "}
                  eligible node{eligibleModalNodes.length === 1 ? "" : "s"}{" "}
                  selected
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={closeFleetModal}
                  >
                    Close
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={
                      isRunningFleetUpdate ||
                      isCheckingFleet ||
                      selectedModalNodeIds.length === 0
                    }
                    onClick={() => void handleRunFleetUpdate()}
                  >
                    {isRunningFleetUpdate ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" />
                        Updating Fleet…
                      </>
                    ) : focusedNode ? (
                      <>
                        <ArrowUpCircle className="w-3.5 h-3.5 mr-1" />
                        Update {focusedNode.name}
                      </>
                    ) : (
                      <>
                        <ArrowUpCircle className="w-3.5 h-3.5 mr-1" />
                        Start Fleet Update ({selectedModalNodeIds.length})
                      </>
                    )}
                  </Button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
