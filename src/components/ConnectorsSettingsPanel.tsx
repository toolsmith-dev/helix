import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Link2,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  addConnectorAllowedSender,
  createMessagingConnector,
  deleteMessagingConnector,
  listAgentConnections,
  listConnectorAllowedSenders,
  listConnectorEvents,
  listConnectorStatuses,
  listMessagingConnectors,
  listProjects,
  listSecrets,
  onConnectorEventLogged,
  onConnectorStatusChanged,
  onConnectorUpdated,
  probeAgentConfigOptions,
  removeConnectorAllowedSender,
  startConnectorPairing,
  testMessagingConnector,
  updateMessagingConnector,
  upsertSecret,
} from "../api";
import type {
  AgentConnection,
  ConnectorAllowedSender,
  ConnectorEvent,
  ConnectorMode,
  ConnectorPairingCode,
  ConnectorPermissionPolicy,
  ConnectorStatus,
  ConnectorTestResult,
  MessagingConnectorRecord,
  Project,
  SecretSummary,
  SessionConfigOption,
} from "../types";
import { cn } from "../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";
import SecretFieldInput, {
  extractSecretRef,
  sanitizeSecretName,
} from "./SecretFieldInput";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const PLATFORM_CHOICES: SelectChoice[] = [
  {
    value: "telegram",
    name: "Telegram Bot",
    description: "Long-polling Telegram Bot API connector",
  },
];

const MODE_CHOICES: SelectChoice[] = [
  {
    value: "captain",
    name: "Captain",
    description:
      "Workspace-wide when no default project is set, or project-scoped when a default project is selected",
  },
  {
    value: "direct",
    name: "Direct Session",
    description: "Route messages directly to the default project & agent",
  },
  {
    value: "task_queue",
    name: "Task Queue",
    description:
      "Enqueue incoming messages as background tasks in the project queue",
  },
];

const PERMISSION_POLICY_CHOICES: SelectChoice[] = [
  {
    value: "interactive",
    name: "Interactive",
    description:
      "Prompt in both Telegram and Desktop/Web UI; first response wins",
  },
  {
    value: "safe",
    name: "Safe (Read-only Auto)",
    description:
      "Auto-approve read-only tools; prompt for writes and commands",
  },
  {
    value: "allow-all",
    name: "Allow All",
    description: "Automatically approve all tool permission requests",
  },
  {
    value: "deny-all",
    name: "Deny All",
    description: "Automatically deny all tool permission requests",
  },
];

const SENDER_ROLE_CHOICES: SelectChoice[] = [
  {
    value: "user",
    name: "User",
    description: "Can chat, run commands, and answer permission prompts",
  },
  {
    value: "admin",
    name: "Admin",
    description: "Full connector privileges",
  },
];

function parseConnectorConfig(configJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(configJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed config JSON
  }
  return {};
}

export function normalizeConnectorMode(raw: unknown): ConnectorMode | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "captain" || normalized === "dispatcher") {
    return "captain";
  }
  if (
    normalized === "direct" ||
    normalized === "direct_session" ||
    normalized === "direct-session" ||
    normalized === "session"
  ) {
    return "direct";
  }
  if (
    normalized === "task_queue" ||
    normalized === "task-queue" ||
    normalized === "direct_task" ||
    normalized === "direct-task" ||
    normalized === "task"
  ) {
    return "task_queue";
  }
  return null;
}

export function getConnectorMode(configJson: string): ConnectorMode {
  const cfg = parseConnectorConfig(configJson);
  return (
    normalizeConnectorMode(cfg.executionMode) ??
    normalizeConnectorMode(cfg.execution_mode) ??
    normalizeConnectorMode(cfg.mode) ??
    "captain"
  );
}

function formatConnectorModeLabel(mode: ConnectorMode): string {
  switch (mode) {
    case "captain":
      return "Captain";
    case "direct":
      return "Direct";
    case "task_queue":
      return "Task Queue";
  }
}

function getConnectorDefaultConfigOptions(
  configJson: string,
): Record<string, string> {
  const cfg = parseConnectorConfig(configJson);
  const raw =
    cfg.defaultConfigOptions ?? cfg.default_config_options ?? null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

export function withConnectorConfig(
  configJson: string,
  mode: ConnectorMode,
  defaultConfigOptions: Record<string, string>,
): string {
  const cfg = parseConnectorConfig(configJson);
  const normalizedMode = normalizeConnectorMode(mode) ?? "captain";
  const cleanedOptions: Record<string, string> = {};
  for (const [k, v] of Object.entries(defaultConfigOptions)) {
    if (k.trim() && v.trim()) {
      cleanedOptions[k.trim()] = v.trim();
    }
  }
  const next: Record<string, unknown> = {
    ...cfg,
    mode: normalizedMode,
    executionMode: normalizedMode,
  };
  delete next.execution_mode;
  delete next.default_config_options;
  if (Object.keys(cleanedOptions).length > 0) {
    next.defaultConfigOptions = cleanedOptions;
  } else {
    delete next.defaultConfigOptions;
  }
  return JSON.stringify(next);
}

function formatCountdown(expiresAtIso: string, nowMs: number): {
  expired: boolean;
  label: string;
} {
  const target = Date.parse(expiresAtIso);
  if (!Number.isFinite(target)) {
    return { expired: false, label: "" };
  }
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec <= 0) {
    return { expired: true, label: "Expired" };
  }
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return {
    expired: false,
    label: `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`,
  };
}

function formatEventTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function statusPillMeta(status?: ConnectorStatus | null): {
  label: string;
  dotClass: string;
  pillClass: string;
} {
  if (!status || status.state === "stopped") {
    return {
      label: "Disconnected",
      dotClass: "bg-muted-foreground/50",
      pillClass: "border-border bg-muted/60 text-muted-foreground",
    };
  }
  switch (status.state) {
    case "connected":
      return {
        label: status.botUsername
          ? `Connected as @${status.botUsername.replace(/^@/, "")}`
          : "Connected",
        dotClass: "bg-emerald-500",
        pillClass:
          "border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
      };
    case "starting":
      return {
        label: "Connecting…",
        dotClass: "bg-sky-500 animate-pulse",
        pillClass:
          "border-sky-500/35 bg-sky-500/10 text-sky-600 dark:text-sky-400",
      };
    case "reconnecting":
      return {
        label: "Reconnecting…",
        dotClass: "bg-amber-500 animate-pulse",
        pillClass:
          "border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-400",
      };
    case "error":
      return {
        label: "Error",
        dotClass: "bg-destructive",
        pillClass:
          "border-destructive/40 bg-destructive/10 text-destructive",
      };
    default:
      return {
        label: "Disconnected",
        dotClass: "bg-muted-foreground/50",
        pillClass: "border-border bg-muted/60 text-muted-foreground",
      };
  }
}

interface SwitchControlProps {
  id: string;
  ariaLabel: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}

function SwitchControl({
  id,
  ariaLabel,
  checked,
  disabled = false,
  onChange,
}: SwitchControlProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
        checked ? "bg-primary border-primary" : "bg-muted border-border",
      )}
    >
      <span
        className={cn(
          "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
          checked ? "translate-x-4" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

export default function ConnectorsSettingsPanel() {
  const { t } = useTranslation("settings");
  const [connectors, setConnectors] = useState<MessagingConnectorRecord[]>([]);
  const [statusById, setStatusById] = useState<Record<string, ConnectorStatus>>(
    {},
  );
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<AgentConnection[]>([]);
  const [secrets, setSecrets] = useState<SecretSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<
    Record<string, ConnectorTestResult>
  >({});

  // Create / Edit modal state
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editingConnector, setEditingConnector] =
    useState<MessagingConnectorRecord | null>(null);
  const [formPlatform, setFormPlatform] = useState("telegram");
  const [formName, setFormName] = useState("");
  const [formMode, setFormMode] = useState<ConnectorMode>("captain");
  const [formTokenRef, setFormTokenRef] = useState("");
  const [formPendingToken, setFormPendingToken] = useState("");
  const [formDefaultProjectId, setFormDefaultProjectId] = useState("");
  const [formDefaultAgentId, setFormDefaultAgentId] = useState("");
  const [formDefaultConfigOptions, setFormDefaultConfigOptions] = useState<
    Record<string, string>
  >({});
  const [agentConfigOptions, setAgentConfigOptions] = useState<
    SessionConfigOption[]
  >([]);
  const [isProbingAgent, setIsProbingAgent] = useState(false);
  const [formPermissionPolicy, setFormPermissionPolicy] =
    useState<ConnectorPermissionPolicy>("interactive");
  const [formEnabled, setFormEnabled] = useState(true);
  const [formMirrorDesktop, setFormMirrorDesktop] = useState(true);
  const [formForwardAll, setFormForwardAll] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSavingForm, setIsSavingForm] = useState(false);

  // Pair Telegram modal state
  const [pairingConnector, setPairingConnector] =
    useState<MessagingConnectorRecord | null>(null);
  const [pairingCode, setPairingCode] = useState<ConnectorPairingCode | null>(
    null,
  );
  const [pairingLoading, setPairingLoading] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingCopied, setPairingCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Allowed Users modal state
  const [usersConnector, setUsersConnector] =
    useState<MessagingConnectorRecord | null>(null);
  const [allowedSenders, setAllowedSenders] = useState<
    ConnectorAllowedSender[]
  >([]);
  const [loadingSenders, setLoadingSenders] = useState(false);
  const [senderUserId, setSenderUserId] = useState("");
  const [senderUsername, setSenderUsername] = useState("");
  const [senderDisplayName, setSenderDisplayName] = useState("");
  const [senderRole, setSenderRole] = useState<"user" | "admin">("user");
  const [savingSender, setSavingSender] = useState(false);
  const [sendersError, setSendersError] = useState<string | null>(null);

  // Expandable Activity Log state per connector
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({});
  const [eventsByConnector, setEventsByConnector] = useState<
    Record<string, ConnectorEvent[]>
  >({});
  const [loadingEventsByConnector, setLoadingEventsByConnector] = useState<
    Record<string, boolean>
  >({});

  // Delete confirmation state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshConnectors = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const [connectorList, statusList] = await Promise.all([
        listMessagingConnectors(),
        listConnectorStatuses().catch(() => null),
      ]);
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      if (Array.isArray(connectorList)) {
        setConnectors(connectorList);
      }
      if (Array.isArray(statusList)) {
        const nextStatusMap: Record<string, ConnectorStatus> = {};
        for (const st of statusList) {
          nextStatusMap[st.connectorId] = st;
        }
        setStatusById(nextStatusMap);
      }
    } catch {
      // Ignore transient background refresh failures
    }
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [
        connectorList,
        statusList,
        projectList,
        agentList,
        secretList,
      ] = await Promise.all([
        listMessagingConnectors(),
        listConnectorStatuses().catch(() => [] as ConnectorStatus[]),
        listProjects().catch(() => [] as Project[]),
        listAgentConnections().catch(() => [] as AgentConnection[]),
        listSecrets().catch(() => [] as SecretSummary[]),
      ]);
      setConnectors(Array.isArray(connectorList) ? connectorList : []);
      const nextStatusMap: Record<string, ConnectorStatus> = {};
      for (const st of Array.isArray(statusList) ? statusList : []) {
        nextStatusMap[st.connectorId] = st;
      }
      setStatusById(nextStatusMap);
      setProjects(Array.isArray(projectList) ? projectList : []);
      setAgents(Array.isArray(agentList) ? agentList : []);
      setSecrets(Array.isArray(secretList) ? secretList : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshSecrets = useCallback(async () => {
    try {
      const list = await listSecrets();
      setSecrets(Array.isArray(list) ? list : []);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Live status, update & event listeners
  useEffect(() => {
    let unlistenStatus: (() => void) | null = null;
    let unlistenEvent: (() => void) | null = null;
    let unlistenUpdated: (() => void) | null = null;
    let mounted = true;

    void onConnectorStatusChanged((status) => {
      if (!mounted) return;
      setStatusById((prev) => ({ ...prev, [status.connectorId]: status }));
    })
      .then((fn) => {
        if (mounted) unlistenStatus = fn;
        else fn();
      })
      .catch(() => {});

    void onConnectorEventLogged((ev) => {
      if (!mounted) return;
      setEventsByConnector((prev) => {
        const existing = prev[ev.connectorId];
        if (!existing) return prev;
        if (existing.some((item) => item.id === ev.id)) return prev;
        return {
          ...prev,
          [ev.connectorId]: [ev, ...existing].slice(0, 50),
        };
      });
    })
      .then((fn) => {
        if (mounted) unlistenEvent = fn;
        else fn();
      })
      .catch(() => {});

    void onConnectorUpdated(() => {
      if (!mounted) return;
      void refreshConnectors();
    })
      .then((fn) => {
        if (mounted) unlistenUpdated = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      mounted = false;
      unlistenStatus?.();
      unlistenEvent?.();
      unlistenUpdated?.();
    };
  }, [refreshConnectors]);

  // Countdown tick while pairing modal is open
  useEffect(() => {
    if (!pairingConnector || !pairingCode) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [pairingConnector, pairingCode]);

  // Escape closes top-most portaled modal
  useEffect(() => {
    if (!isEditorOpen && !pairingConnector && !usersConnector) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        if (pairingConnector) {
          setPairingConnector(null);
          setPairingCode(null);
          setPairingError(null);
        } else if (usersConnector) {
          setUsersConnector(null);
          setSendersError(null);
        } else if (isEditorOpen) {
          setIsEditorOpen(false);
          setEditingConnector(null);
          setFormError(null);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isEditorOpen, pairingConnector, usersConnector]);

  const projectChoices: SelectChoice[] = useMemo(
    () =>
      projects.map((p) => ({
        value: p.id,
        name: p.name,
        description: p.working_dir || undefined,
      })),
    [projects],
  );

  const agentChoices: SelectChoice[] = useMemo(
    () =>
      agents.map((a) => ({
        value: a.id,
        name: a.name,
        description: a.transport,
      })),
    [agents],
  );

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) map.set(a.id, a.name);
    return map;
  }, [agents]);

  const resolveTokenSecretToRef = (tokenSecretId: string | null): string => {
    if (!tokenSecretId) return "";
    const parsed = extractSecretRef(tokenSecretId);
    if (parsed) return tokenSecretId;
    const lower = tokenSecretId.toLowerCase();
    const match = secrets.find(
      (s) => s.id === tokenSecretId || s.name.toLowerCase() === lower,
    );
    return `{{secret:${match ? match.name : tokenSecretId}}}`;
  };

  const effectiveProbeAgentId = useMemo(() => {
    if (formDefaultAgentId) return formDefaultAgentId;
    const def = agents.find((a) => a.is_default);
    return def ? def.id : "";
  }, [formDefaultAgentId, agents]);

  useEffect(() => {
    if (!isEditorOpen || !effectiveProbeAgentId) {
      setAgentConfigOptions([]);
      setIsProbingAgent(false);
      return;
    }
    let active = true;
    setIsProbingAgent(true);
    probeAgentConfigOptions(effectiveProbeAgentId)
      .then((opts) => {
        if (active) setAgentConfigOptions(Array.isArray(opts) ? opts : []);
      })
      .catch(() => {
        if (active) setAgentConfigOptions([]);
      })
      .finally(() => {
        if (active) setIsProbingAgent(false);
      });
    return () => {
      active = false;
    };
  }, [isEditorOpen, effectiveProbeAgentId]);

  const openAddModal = () => {
    setEditingConnector(null);
    setFormPlatform("telegram");
    setFormName("");
    setFormMode("captain");
    setFormTokenRef("");
    setFormPendingToken("");
    setFormDefaultProjectId("");
    setFormDefaultAgentId("");
    setFormDefaultConfigOptions({});
    setFormPermissionPolicy("interactive");
    setFormEnabled(true);
    setFormMirrorDesktop(true);
    setFormForwardAll(false);
    setFormError(null);
    setIsEditorOpen(true);
  };

  const openEditModal = (connector: MessagingConnectorRecord) => {
    setEditingConnector(connector);
    setFormPlatform(connector.platform || "telegram");
    setFormName(connector.name);
    setFormMode(getConnectorMode(connector.configJson));
    setFormTokenRef(resolveTokenSecretToRef(connector.tokenSecretId));
    setFormPendingToken("");
    setFormDefaultProjectId(connector.defaultProjectId ?? "");
    setFormDefaultAgentId(connector.defaultAgentConnectionId ?? "");
    setFormDefaultConfigOptions(
      getConnectorDefaultConfigOptions(connector.configJson),
    );
    setFormPermissionPolicy(
      (connector.permissionPolicy as ConnectorPermissionPolicy) ||
        "interactive",
    );
    setFormEnabled(connector.enabled);
    setFormMirrorDesktop(connector.mirrorDesktopUpdates);
    setFormForwardAll(connector.forwardAllNotifications);
    setFormError(null);
    setIsEditorOpen(true);
  };

  const closeEditorModal = () => {
    setIsEditorOpen(false);
    setEditingConnector(null);
    setFormError(null);
    setFormPendingToken("");
  };

  const suggestedTokenSecretName = sanitizeSecretName(
    formName.trim() ? `${formPlatform}-${formName.trim()}-token` : `${formPlatform}-bot-token`,
  );

  const handleSaveConnector = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedName = formName.trim();
    if (!trimmedName) {
      setFormError("Connector name is required.");
      return;
    }

    setIsSavingForm(true);
    try {
      let resolvedTokenSecretId: string | null = null;
      const effectiveTokenRef = formTokenRef;

      if (!extractSecretRef(effectiveTokenRef) && formPendingToken.trim()) {
        const savedSecret = await upsertSecret(
          suggestedTokenSecretName,
          formPendingToken.trim(),
        );
        resolvedTokenSecretId = savedSecret.id;
        await refreshSecrets();
      } else {
        const parsedRef = extractSecretRef(effectiveTokenRef);
        if (parsedRef) {
          const refKey = parsedRef.secretName.trim();
          if (refKey) {
            const refLower = refKey.toLowerCase();
            let matched = secrets.find(
              (s) => s.id === refKey || s.name.toLowerCase() === refLower,
            );
            if (!matched) {
              try {
                const latestSecrets = await listSecrets();
                if (Array.isArray(latestSecrets)) {
                  setSecrets(latestSecrets);
                  matched = latestSecrets.find(
                    (s) =>
                      s.id === refKey || s.name.toLowerCase() === refLower,
                  );
                }
              } catch {
                // Fall back to refKey; backend also resolves secret names
              }
            }
            resolvedTokenSecretId = matched ? matched.id : refKey;
          }
        }
      }

      const normalizedDefaultProjectId = formDefaultProjectId.trim() || null;
      const normalizedDefaultAgentId = formDefaultAgentId.trim() || null;

      const configJson = withConnectorConfig(
        editingConnector?.configJson ?? "{}",
        formMode,
        formDefaultConfigOptions,
      );

      if (editingConnector) {
        await updateMessagingConnector(editingConnector.id, {
          name: trimmedName,
          enabled: formEnabled,
          tokenSecretId: resolvedTokenSecretId,
          defaultProjectId: normalizedDefaultProjectId,
          defaultAgentConnectionId: normalizedDefaultAgentId,
          permissionPolicy: formPermissionPolicy,
          mirrorDesktopUpdates: formMirrorDesktop,
          forwardAllNotifications: formForwardAll,
          configJson,
        });
      } else {
        await createMessagingConnector({
          platform: formPlatform,
          name: trimmedName,
          enabled: formEnabled,
          tokenSecretId: resolvedTokenSecretId,
          defaultProjectId: normalizedDefaultProjectId,
          defaultAgentConnectionId: normalizedDefaultAgentId,
          permissionPolicy: formPermissionPolicy,
          mirrorDesktopUpdates: formMirrorDesktop,
          forwardAllNotifications: formForwardAll,
          configJson,
        });
      }

      closeEditorModal();
      await loadAll();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingForm(false);
    }
  };

  const withBusy = async (key: string, fn: () => Promise<void>) => {
    setBusyIds((prev) => ({ ...prev, [key]: true }));
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyIds((prev) => ({ ...prev, [key]: false }));
    }
  };

  const handleQuickPatch = async (
    connector: MessagingConnectorRecord,
    patch: {
      enabled?: boolean;
      mirrorDesktopUpdates?: boolean;
      forwardAllNotifications?: boolean;
    },
  ) => {
    await withBusy(`patch:${connector.id}`, async () => {
      const updated = await updateMessagingConnector(connector.id, patch);
      setConnectors((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
      const statuses = await listConnectorStatuses().catch(() => null);
      if (statuses) {
        const next: Record<string, ConnectorStatus> = {};
        for (const st of statuses) next[st.connectorId] = st;
        setStatusById(next);
      }
    });
  };

  const handleTestConnector = async (connector: MessagingConnectorRecord) => {
    await withBusy(`test:${connector.id}`, async () => {
      const result = await testMessagingConnector(connector.id);
      setTestResults((prev) => ({ ...prev, [connector.id]: result }));
      const statuses = await listConnectorStatuses().catch(() => null);
      if (statuses) {
        const next: Record<string, ConnectorStatus> = {};
        for (const st of statuses) next[st.connectorId] = st;
        setStatusById(next);
      }
    });
  };

  const handleDeleteConnector = async (connectorId: string) => {
    await withBusy(`delete:${connectorId}`, async () => {
      await deleteMessagingConnector(connectorId);
      setConfirmDeleteId(null);
      setConnectors((prev) => prev.filter((c) => c.id !== connectorId));
    });
  };

  const handleStartPairing = async (connector: MessagingConnectorRecord) => {
    setPairingConnector(connector);
    setPairingCode(null);
    setPairingError(null);
    setPairingCopied(false);
    setPairingLoading(true);
    try {
      const code = await startConnectorPairing(connector.id, 600);
      setPairingCode(code);
      setNowMs(Date.now());
    } catch (err) {
      setPairingError(err instanceof Error ? err.message : String(err));
    } finally {
      setPairingLoading(false);
    }
  };

  const copyPairingCommand = async (code: string) => {
    const text = `/pair ${code}`;
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // ignore clipboard errors in restricted environments
    }
    setPairingCopied(true);
    window.setTimeout(() => setPairingCopied(false), 1500);
  };

  const openAllowedUsersModal = async (connector: MessagingConnectorRecord) => {
    setUsersConnector(connector);
    setAllowedSenders([]);
    setSenderUserId("");
    setSenderUsername("");
    setSenderDisplayName("");
    setSenderRole("user");
    setSendersError(null);
    setLoadingSenders(true);
    try {
      const list = await listConnectorAllowedSenders(connector.id);
      setAllowedSenders(Array.isArray(list) ? list : []);
    } catch (err) {
      setSendersError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSenders(false);
    }
  };

  const handleAddAllowedSender = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!usersConnector) return;
    if (!senderUserId.trim()) {
      setSendersError("Platform user ID is required.");
      return;
    }
    setSendersError(null);
    setSavingSender(true);
    try {
      const created = await addConnectorAllowedSender(usersConnector.id, {
        platformUserId: senderUserId.trim(),
        platformUsername: senderUsername.trim() || null,
        displayName: senderDisplayName.trim() || null,
        role: senderRole,
      });
      setAllowedSenders((prev) => {
        const filtered = prev.filter((s) => s.id !== created.id);
        return [created, ...filtered];
      });
      setSenderUserId("");
      setSenderUsername("");
      setSenderDisplayName("");
      setSenderRole("user");
    } catch (err) {
      setSendersError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSender(false);
    }
  };

  const handleRemoveAllowedSender = async (sender: ConnectorAllowedSender) => {
    if (!usersConnector) return;
    setSendersError(null);
    try {
      await removeConnectorAllowedSender(usersConnector.id, sender.id);
      setAllowedSenders((prev) => prev.filter((s) => s.id !== sender.id));
    } catch (err) {
      setSendersError(err instanceof Error ? err.message : String(err));
    }
  };

  const loadConnectorEvents = async (connectorId: string) => {
    setLoadingEventsByConnector((prev) => ({ ...prev, [connectorId]: true }));
    try {
      const list = await listConnectorEvents(connectorId, 50);
      setEventsByConnector((prev) => ({
        ...prev,
        [connectorId]: Array.isArray(list) ? list : [],
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingEventsByConnector((prev) => ({
        ...prev,
        [connectorId]: false,
      }));
    }
  };

  const toggleActivityLog = (connectorId: string) => {
    const nextOpen = !expandedLogs[connectorId];
    setExpandedLogs((prev) => ({ ...prev, [connectorId]: nextOpen }));
    if (nextOpen) {
      void loadConnectorEvents(connectorId);
    }
  };

  const pairingCountdown = pairingCode
    ? formatCountdown(pairingCode.expiresAt, nowMs)
    : null;
  const pairingBotUsername = pairingConnector
    ? statusById[pairingConnector.id]?.botUsername
    : null;

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Send className="h-4 w-4 text-sky-500" />
            <h4 className="text-sm font-medium text-foreground">
              {t("connectors.title")}
            </h4>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("connectors.subtitle")}
          </p>
        </div>
        {connectors.length > 0 && (
          <Button type="button" size="sm" onClick={openAddModal}>
            <Plus className="h-3.5 w-3.5" />
            {t("connectors.addConnector")}
          </Button>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30 flex items-center justify-between gap-2"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </span>
          <button
            type="button"
            aria-label={t("connectors.dismissErrorAria")}
            onClick={() => setError(null)}
            className="p-0.5 rounded hover:bg-destructive/20 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {loading ? (
        <div className="py-8 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("connectors.loading")}
        </div>
      ) : connectors.length === 0 ? (
        <div className="py-8 px-4 text-center space-y-2.5 rounded-lg border border-dashed border-border/70 bg-background/40">
          <p className="text-xs text-muted-foreground max-w-md mx-auto">
            {t("connectors.emptyDescription")}
          </p>
          <Button type="button" size="sm" onClick={openAddModal}>
            <Plus className="h-3.5 w-3.5" />
            {t("connectors.addFirstConnector")}
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          {connectors.map((connector) => {
            const status = statusById[connector.id];
            const pill = statusPillMeta(status);
            const mode = getConnectorMode(connector.configJson);
            const projectName = connector.defaultProjectId
              ? projectNameById.get(connector.defaultProjectId)
              : null;
            const agentName = connector.defaultAgentConnectionId
              ? agentNameById.get(connector.defaultAgentConnectionId)
              : null;
            const testResult = testResults[connector.id];
            const isTesting = Boolean(busyIds[`test:${connector.id}`]);
            const isPatching = Boolean(busyIds[`patch:${connector.id}`]);
            const isDeleting = Boolean(busyIds[`delete:${connector.id}`]);
            const isLogOpen = Boolean(expandedLogs[connector.id]);
            const events = eventsByConnector[connector.id] ?? [];
            const isLoadingEvents = Boolean(
              loadingEventsByConnector[connector.id],
            );

            return (
              <div
                key={connector.id}
                data-testid={`connector-card-${connector.id}`}
                className="rounded-lg border border-border/70 bg-background/60 p-3.5 space-y-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-foreground">
                        {connector.name}
                      </span>
                      <Badge
                        variant="outline"
                        className="text-[10px] uppercase tracking-wide"
                      >
                        {connector.platform}
                      </Badge>
                      <span
                        data-testid={`connector-status-pill-${connector.id}`}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                          pill.pillClass,
                        )}
                        title={status?.lastError ?? pill.label}
                      >
                        <span
                          className={cn("h-1.5 w-1.5 rounded-full", pill.dotClass)}
                        />
                        {pill.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap text-[11px] text-muted-foreground">
                      <span>
                        Mode:{" "}
                        <strong className="font-medium text-foreground/85">
                          {formatConnectorModeLabel(mode)}
                        </strong>
                      </span>
                      <span>·</span>
                      <span>
                        Permissions:{" "}
                        <strong className="font-medium text-foreground/85">
                          {connector.permissionPolicy}
                        </strong>
                      </span>
                      {projectName && (
                        <>
                          <span>·</span>
                          <span>Project: {projectName}</span>
                        </>
                      )}
                      {agentName && (
                        <>
                          <span>·</span>
                          <span>Agent: {agentName}</span>
                        </>
                      )}
                      {(() => {
                        const opts = getConnectorDefaultConfigOptions(
                          connector.configJson,
                        );
                        const modelVal = opts.model;
                        return modelVal ? (
                          <>
                            <span>·</span>
                            <span>Model: {modelVal}</span>
                          </>
                        ) : null;
                      })()}
                    </div>
                    {status?.state === "error" && status.lastError && (
                      <p className="text-[11px] text-destructive">
                        {status.lastError}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <SwitchControl
                      id={`connector-enabled-${connector.id}`}
                      ariaLabel={`Enable ${connector.name}`}
                      checked={connector.enabled}
                      disabled={isPatching}
                      onChange={(next) =>
                        void handleQuickPatch(connector, { enabled: next })
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Edit ${connector.name}`}
                      onClick={() => openEditModal(connector)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Delete ${connector.name}`}
                      onClick={() =>
                        setConfirmDeleteId((prev) =>
                          prev === connector.id ? null : connector.id,
                        )
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>

                {/* Quick Actions Row */}
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => void handleStartPairing(connector)}
                  >
                    <Link2 className="h-3 w-3 mr-1" />
                    Pair Telegram
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => void openAllowedUsersModal(connector)}
                  >
                    <Users className="h-3 w-3 mr-1" />
                    Allowed Users
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2.5 text-xs"
                    disabled={isTesting}
                    onClick={() => void handleTestConnector(connector)}
                  >
                    {isTesting ? (
                      <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                    ) : (
                      <PlugZap className="h-3 w-3 mr-1" />
                    )}
                    Test Connection
                  </Button>
                </div>

                {testResult && (
                  <div
                    className={cn(
                      "rounded-md border px-2.5 py-1.5 text-xs flex items-center gap-1.5",
                      testResult.ok
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "border-destructive/35 bg-destructive/10 text-destructive",
                    )}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>
                      {testResult.botUsername
                        ? `@${testResult.botUsername.replace(/^@/, "")}: `
                        : ""}
                      {testResult.message}
                    </span>
                  </div>
                )}

                {/* Toggles Row */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-border/50">
                  <div className="flex items-center justify-between gap-2 rounded-md bg-muted/30 px-2.5 py-1.5">
                    <div className="min-w-0">
                      <label
                        htmlFor={`mirror-desktop-${connector.id}`}
                        className="text-xs font-medium text-foreground block cursor-pointer"
                      >
                        Mirror desktop updates
                      </label>
                      <p className="text-[11px] text-muted-foreground">
                        Send replies from Desktop/Web back to Telegram
                      </p>
                    </div>
                    <SwitchControl
                      id={`mirror-desktop-${connector.id}`}
                      ariaLabel={`Mirror desktop updates for ${connector.name}`}
                      checked={connector.mirrorDesktopUpdates}
                      disabled={isPatching}
                      onChange={(next) =>
                        void handleQuickPatch(connector, {
                          mirrorDesktopUpdates: next,
                        })
                      }
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-md bg-muted/30 px-2.5 py-1.5">
                    <div className="min-w-0">
                      <label
                        htmlFor={`forward-all-${connector.id}`}
                        className="text-xs font-medium text-foreground block cursor-pointer"
                      >
                        Forward all Helix notifications
                      </label>
                      <p className="text-[11px] text-muted-foreground">
                        Push all workspace alerts, not just linked sessions
                      </p>
                    </div>
                    <SwitchControl
                      id={`forward-all-${connector.id}`}
                      ariaLabel={`Forward all Helix notifications for ${connector.name}`}
                      checked={connector.forwardAllNotifications}
                      disabled={isPatching}
                      onChange={(next) =>
                        void handleQuickPatch(connector, {
                          forwardAllNotifications: next,
                        })
                      }
                    />
                  </div>
                </div>

                {confirmDeleteId === connector.id && (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs">
                    <span className="text-destructive">
                      Delete connector &ldquo;{connector.name}&rdquo; and all
                      its pairings and bindings?
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        disabled={isDeleting}
                        onClick={() => void handleDeleteConnector(connector.id)}
                      >
                        Confirm delete
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}

                {/* Expandable Activity Log */}
                <div className="border-t border-border/50 pt-2">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      aria-expanded={isLogOpen}
                      aria-label={`Activity Log for ${connector.name}`}
                      onClick={() => toggleActivityLog(connector.id)}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      {isLogOpen ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      <Activity className="h-3.5 w-3.5" />
                      <span>Activity Log</span>
                    </button>
                    {isLogOpen && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        disabled={isLoadingEvents}
                        onClick={() => void loadConnectorEvents(connector.id)}
                      >
                        <RefreshCw
                          className={cn(
                            "h-3 w-3 mr-1",
                            isLoadingEvents && "animate-spin",
                          )}
                        />
                        Refresh
                      </Button>
                    )}
                  </div>

                  {isLogOpen && (
                    <div
                      data-testid={`connector-activity-log-${connector.id}`}
                      className="mt-2 rounded-md border border-border/60 bg-muted/20 max-h-48 overflow-y-auto divide-y divide-border/50"
                    >
                      {isLoadingEvents && events.length === 0 ? (
                        <div className="p-3 text-center text-[11px] text-muted-foreground">
                          Loading activity…
                        </div>
                      ) : events.length === 0 ? (
                        <div className="p-3 text-center text-[11px] text-muted-foreground">
                          No connector activity recorded yet.
                        </div>
                      ) : (
                        events.map((ev) => (
                          <div
                            key={ev.id}
                            className="px-2.5 py-1.5 text-[11px] flex items-start justify-between gap-2"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <Badge
                                  variant="outline"
                                  className={cn(
                                    "text-[9.5px] px-1 py-0 uppercase",
                                    ev.level === "error"
                                      ? "border-destructive/40 bg-destructive/10 text-destructive"
                                      : ev.level === "warn"
                                        ? "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                                        : "border-border bg-muted/60 text-muted-foreground",
                                  )}
                                >
                                  {ev.level}
                                </Badge>
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  {ev.eventType}
                                </span>
                              </div>
                              <p className="text-foreground/90 break-words">
                                {ev.summary}
                              </p>
                            </div>
                            <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
                              {formatEventTime(ev.createdAt)}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / Edit Connector Modal */}
      {isEditorOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeEditorModal();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={
                editingConnector ? "Edit connector" : "Add connector"
              }
              className="w-full max-w-lg max-h-[92dvh] sm:max-h-[85dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
            >
              <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-8 w-8 rounded-lg bg-sky-500/10 text-sky-500 flex items-center justify-center shrink-0">
                    <Send className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold leading-tight truncate">
                      {editingConnector ? "Edit Connector" : "Add Connector"}
                    </h2>
                    <p className="text-xs text-muted-foreground truncate">
                      Configure bot credentials, routing mode, and permissions
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close connector modal"
                  onClick={closeEditorModal}
                  className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <form
                onSubmit={handleSaveConnector}
                className="flex flex-col flex-1 min-h-0"
              >
                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Platform
                      </label>
                      <SearchableConfigSelect
                        ariaLabel="Connector platform"
                        optionName="Platform"
                        choices={PLATFORM_CHOICES}
                        value={formPlatform}
                        onChange={setFormPlatform}
                        disabled={Boolean(editingConnector)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Name
                      </label>
                      <Input
                        autoFocus
                        aria-label="Connector Name"
                        className="h-9 text-xs"
                        placeholder="e.g. Personal Telegram Bot"
                        value={formName}
                        onChange={(e) => setFormName(e.target.value)}
                      />
                    </div>
                  </div>

                  <SecretFieldInput
                    label="Bot Token"
                    ariaLabel="Bot Token"
                    value={formTokenRef}
                    secrets={secrets}
                    suggestedName={suggestedTokenSecretName}
                    placeholder="Paste @BotFather token…"
                    pendingValue={formPendingToken}
                    onPendingValueChange={setFormPendingToken}
                    onChange={setFormTokenRef}
                    onSecretCreated={refreshSecrets}
                  />

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Routing Mode
                      </label>
                      <SearchableConfigSelect
                        ariaLabel="Routing mode"
                        optionName="Mode"
                        choices={MODE_CHOICES}
                        value={formMode}
                        onChange={(v) =>
                          setFormMode(normalizeConnectorMode(v) ?? "captain")
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Permission Policy
                      </label>
                      <SearchableConfigSelect
                        ariaLabel="Permission policy"
                        optionName="Permission Policy"
                        choices={PERMISSION_POLICY_CHOICES}
                        value={formPermissionPolicy}
                        onChange={(v) =>
                          setFormPermissionPolicy(
                            v as ConnectorPermissionPolicy,
                          )
                        }
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Default Project
                      </label>
                      <SearchableConfigSelect
                        ariaLabel="Default project"
                        optionName="Project"
                        choices={projectChoices}
                        value={formDefaultProjectId}
                        onChange={setFormDefaultProjectId}
                        emptyOptionLabel="None (standalone)"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Default Agent
                      </label>
                      <SearchableConfigSelect
                        ariaLabel="Default agent"
                        optionName="Agent"
                        choices={agentChoices}
                        value={formDefaultAgentId}
                        onChange={(val) => {
                          setFormDefaultAgentId(val);
                          setFormDefaultConfigOptions({});
                        }}
                        emptyOptionLabel="System default agent"
                      />
                    </div>
                  </div>

                  {effectiveProbeAgentId && isProbingAgent && (
                    <p className="text-[11px] text-muted-foreground">
                      Loading agent model &amp; options…
                    </p>
                  )}

                  {agentConfigOptions.length > 0 && (
                    <div
                      className={`grid grid-cols-1 gap-3 ${
                        agentConfigOptions.length === 3
                          ? "sm:grid-cols-3"
                          : "sm:grid-cols-2"
                      }`}
                    >
                      {agentConfigOptions.map((opt) => (
                        <div key={opt.id} className="space-y-1">
                          <label className="text-xs font-medium text-muted-foreground block">
                            {opt.name}
                          </label>
                          <SearchableConfigSelect
                            ariaLabel={`Default ${opt.name}`}
                            optionName={opt.name}
                            optionId={opt.id}
                            optionCategory={opt.category}
                            choices={opt.options}
                            value={formDefaultConfigOptions[opt.id] ?? ""}
                            emptyOptionLabel="Agent default"
                            variant="form"
                            onChange={(val) => {
                              setFormDefaultConfigOptions((prev) => {
                                const next = { ...prev };
                                if (val) next[opt.id] = val;
                                else delete next[opt.id];
                                return next;
                              });
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="space-y-2.5 pt-2 border-t border-border/60">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <label
                          htmlFor="modal-connector-enabled"
                          className="text-xs font-medium text-foreground block cursor-pointer"
                        >
                          Enabled
                        </label>
                        <p className="text-[11px] text-muted-foreground">
                          Start receiving messages automatically when Helix runs
                        </p>
                      </div>
                      <SwitchControl
                        id="modal-connector-enabled"
                        ariaLabel="Connector enabled"
                        checked={formEnabled}
                        onChange={setFormEnabled}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <label
                          htmlFor="modal-mirror-desktop"
                          className="text-xs font-medium text-foreground block cursor-pointer"
                        >
                          Mirror desktop updates
                        </label>
                        <p className="text-[11px] text-muted-foreground">
                          Forward responses triggered on Desktop/Web back to the
                          linked Telegram chat
                        </p>
                      </div>
                      <SwitchControl
                        id="modal-mirror-desktop"
                        ariaLabel="Mirror desktop updates"
                        checked={formMirrorDesktop}
                        onChange={setFormMirrorDesktop}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <label
                          htmlFor="modal-forward-all"
                          className="text-xs font-medium text-foreground block cursor-pointer"
                        >
                          Forward all Helix notifications
                        </label>
                        <p className="text-[11px] text-muted-foreground">
                          Send all workspace notifications to paired Telegram
                          users, not only Telegram-originated sessions
                        </p>
                      </div>
                      <SwitchControl
                        id="modal-forward-all"
                        ariaLabel="Forward all Helix notifications"
                        checked={formForwardAll}
                        onChange={setFormForwardAll}
                      />
                    </div>
                  </div>

                  {formError && (
                    <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
                      {formError}
                    </div>
                  )}
                </div>

                <div className="px-5 py-3.5 border-t border-border bg-card/40 flex items-center justify-end gap-2 shrink-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={closeEditorModal}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={isSavingForm}>
                    {isSavingForm
                      ? "Saving…"
                      : editingConnector
                        ? "Save Changes"
                        : "Save Connector"}
                  </Button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      {/* Pair Telegram Modal */}
      {pairingConnector &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) {
                setPairingConnector(null);
                setPairingCode(null);
                setPairingError(null);
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`Pair Telegram for ${pairingConnector.name}`}
              className="w-full max-w-md flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
            >
              <div className="px-4 py-3.5 border-b border-border flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Link2 className="h-4 w-4 text-sky-500 shrink-0" />
                  <h2 className="text-sm font-semibold truncate">
                    Pair Telegram — {pairingConnector.name}
                  </h2>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close pairing dialog"
                  className="h-7 w-7"
                  onClick={() => {
                    setPairingConnector(null);
                    setPairingCode(null);
                    setPairingError(null);
                  }}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="p-5 space-y-4">
                {pairingLoading ? (
                  <div className="py-6 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Generating pairing code…
                  </div>
                ) : pairingError ? (
                  <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
                    {pairingError}
                  </div>
                ) : pairingCode ? (
                  <>
                    <p className="text-xs text-muted-foreground">
                      Send the following command to{" "}
                      {pairingBotUsername ? (
                        <strong className="text-foreground">
                          @{pairingBotUsername.replace(/^@/, "")}
                        </strong>
                      ) : (
                        "your Telegram bot"
                      )}{" "}
                      to authorize your Telegram account:
                    </p>

                    <div className="rounded-lg border border-sky-500/35 bg-sky-500/10 p-4 text-center space-y-2">
                      <div
                        data-testid="pairing-code-value"
                        className="font-mono text-2xl font-bold tracking-widest text-foreground"
                      >
                        {pairingCode.code}
                      </div>
                      <div className="text-xs text-muted-foreground font-mono">
                        /pair {pairingCode.code}
                      </div>
                      {pairingCountdown && (
                        <div
                          data-testid="pairing-countdown"
                          className={cn(
                            "text-xs font-medium tabular-nums",
                            pairingCountdown.expired
                              ? "text-destructive"
                              : "text-sky-600 dark:text-sky-400",
                          )}
                        >
                          {pairingCountdown.expired
                            ? "Code expired"
                            : `Expires in ${pairingCountdown.label}`}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => void copyPairingCommand(pairingCode.code)}
                      >
                        {pairingCopied ? (
                          <>
                            <Check className="h-3.5 w-3.5 mr-1 text-emerald-500" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5 mr-1" />
                            Copy /pair command
                          </>
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void handleStartPairing(pairingConnector)}
                      >
                        <RefreshCw className="h-3.5 w-3.5 mr-1" />
                        Generate New Code
                      </Button>
                    </div>
                  </>
                ) : null}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Allowed Users Modal */}
      {usersConnector &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) {
                setUsersConnector(null);
                setSendersError(null);
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`Allowed users for ${usersConnector.name}`}
              className="w-full max-w-lg max-h-[90dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
            >
              <div className="px-4 py-3.5 border-b border-border flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <Shield className="h-4 w-4 text-primary shrink-0" />
                  <h2 className="text-sm font-semibold truncate">
                    Allowed Users — {usersConnector.name}
                  </h2>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close allowed users dialog"
                  className="h-7 w-7"
                  onClick={() => {
                    setUsersConnector(null);
                    setSendersError(null);
                  }}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                {sendersError && (
                  <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
                    {sendersError}
                  </div>
                )}

                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Paired & Allowed Users ({allowedSenders.length})
                  </h3>
                  {loadingSenders ? (
                    <div className="py-4 text-center text-xs text-muted-foreground">
                      Loading allowed users…
                    </div>
                  ) : allowedSenders.length === 0 ? (
                    <p className="text-xs text-muted-foreground py-3">
                      No users paired yet. Use Pair Telegram or add a Telegram
                      user ID manually below.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {allowedSenders.map((sender) => (
                        <div
                          key={sender.id}
                          className="rounded-md border border-border/70 bg-background/60 px-3 py-2 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-medium text-foreground">
                                {sender.displayName ||
                                  (sender.platformUsername
                                    ? `@${sender.platformUsername.replace(/^@/, "")}`
                                    : sender.platformUserId)}
                              </span>
                              {sender.platformUsername && (
                                <span className="text-[11px] text-muted-foreground font-mono">
                                  @{sender.platformUsername.replace(/^@/, "")}
                                </span>
                              )}
                              <Badge variant="secondary" className="text-[10px]">
                                {sender.role}
                              </Badge>
                            </div>
                            <div className="text-[11px] text-muted-foreground font-mono">
                              ID: {sender.platformUserId}
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-xs text-destructive hover:text-destructive hover:bg-destructive/10 shrink-0"
                            aria-label={`Remove ${sender.platformUserId}`}
                            onClick={() => void handleRemoveAllowedSender(sender)}
                          >
                            Remove
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <form
                  onSubmit={handleAddAllowedSender}
                  className="space-y-3 pt-3 border-t border-border/60"
                >
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Add User Manually
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Telegram User ID
                      </label>
                      <Input
                        aria-label="Telegram User ID"
                        className="h-8 text-xs font-mono"
                        placeholder="e.g. 123456789"
                        value={senderUserId}
                        onChange={(e) => setSenderUserId(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Username (optional)
                      </label>
                      <Input
                        aria-label="Telegram Username"
                        className="h-8 text-xs"
                        placeholder="e.g. alice"
                        value={senderUsername}
                        onChange={(e) => setSenderUsername(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Display Name (optional)
                      </label>
                      <Input
                        aria-label="Display Name"
                        className="h-8 text-xs"
                        placeholder="e.g. Alice"
                        value={senderDisplayName}
                        onChange={(e) => setSenderDisplayName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Role
                      </label>
                      <SearchableConfigSelect
                        ariaLabel="Allowed user role"
                        optionName="Role"
                        choices={SENDER_ROLE_CHOICES}
                        value={senderRole}
                        onChange={(v) =>
                          setSenderRole(v === "admin" ? "admin" : "user")
                        }
                      />
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={savingSender || !senderUserId.trim()}
                    >
                      <UserPlus className="h-3.5 w-3.5 mr-1" />
                      {savingSender ? "Adding…" : "Add User"}
                    </Button>
                  </div>
                </form>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
