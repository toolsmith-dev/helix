import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AlertTriangle,
  Bot,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Filter,
  FlaskConical,
  GitBranch,
  History,
  Info,
  KeyRound,
  ListTodo,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  Trash2,
  Users,
  Webhook,
  X,
  XCircle,
} from "lucide-react";
import {
  createAutomation,
  deleteAutomation,
  getEmbeddedServerStatus,
  listAgentConnections,
  listAutomationRuns,
  listAutomations,
  listProjects,
  listTeamPresets,
  listWebhookDeliveries,
  listWorkerNodes,
  onWebhookDeliveryReceived,
  previewCronSchedule,
  probeAgentConfigOptions,
  rotateAutomationWebhookSecret,
  testAutomationWebhook,
  toggleAutomationEnabled,
  triggerAutomationNow,
  updateAutomation,
} from "../api";
import { backendListen, getActiveRemoteBackend } from "../backend";
import type {
  AgentConnection,
  Automation,
  AutomationExecutionMode,
  AutomationRun,
  AutomationTriggerType,
  ConfigOptionChoice,
  CronPreviewResult,
  Project,
  SessionConfigOption,
  TeamPreset,
  TestWebhookResult,
  WebhookDelivery,
  WebhookFieldRule,
  WebhookProvider,
  WorkerNode,
} from "../types";
import { resolveConfigOptionForCommand } from "../utils/slashCommands";
import { parseTaskConfigOptions } from "../utils/teamworkConfig";
import SearchableConfigSelect from "./SearchableConfigSelect";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { cn } from "../lib/utils";
import {
  buildWebhookEndpointUrl,
  deliveryStatusBadgeClass,
  EVENT_TEMPLATE_VARIABLES,
  formatCsvList,
  formatDeliveryStatusLabel,
  formatProviderLabel,
  formatTriggerLabel,
  isWebhookTrigger,
  normalizeTriggerType,
  normalizeWebhookProvider,
  parseWebhookEventFilter,
  RULE_OPERATOR_OPTIONS,
  SCHEDULE_TEMPLATE_VARIABLES,
  serializeWebhookEventFilter,
  signatureHeaderHint,
  WEBHOOK_FILTER_PRESETS,
  WEBHOOK_PROVIDER_OPTIONS,
  WEBHOOK_SAMPLE_PAYLOADS,
} from "./webhookAutomationPresets";

type CronBuilderMode = "interval" | "hourly" | "daily" | "weekly" | "monthly" | "custom";
type HistoryModalTab = "runs" | "deliveries";
type TriggerFilterTab = "all" | "schedule" | "webhook";

const COMMON_TIMEZONES = [
  "UTC",
  "Local",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Africa/Johannesburg",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
];

const WEEKDAYS = [
  { value: 0, label: "Sun" },
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
];

function buildCronFromVisual(
  mode: CronBuilderMode,
  intervalMinutes: number,
  minute: number,
  hour: number,
  weekdays: number[],
  dayOfMonth: number,
  customCron: string,
): string {
  const m = Math.max(0, Math.min(59, minute));
  const h = Math.max(0, Math.min(23, hour));
  const dom = Math.max(1, Math.min(31, dayOfMonth));
  switch (mode) {
    case "interval":
      return `*/${Math.max(1, Math.min(59, intervalMinutes))} * * * *`;
    case "hourly":
      return `${m} * * * *`;
    case "daily":
      return `${m} ${h} * * *`;
    case "weekly": {
      const sorted = Array.from(new Set(weekdays)).sort((a, b) => a - b);
      const dow = sorted.length > 0 ? sorted.join(",") : "1";
      return `${m} ${h} * * ${dow}`;
    }
    case "monthly":
      return `${m} ${h} ${dom} * *`;
    case "custom":
      return customCron;
  }
}

function detectBuilderState(expr: string): {
  mode: CronBuilderMode;
  intervalMinutes: number;
  minute: number;
  hour: number;
  weekdays: number[];
  dayOfMonth: number;
} {
  const parts = (expr || "").trim().split(/\s+/);
  if (parts.length !== 5) {
    return {
      mode: "custom",
      intervalMinutes: 15,
      minute: 0,
      hour: 9,
      weekdays: [1, 2, 3, 4, 5],
      dayOfMonth: 1,
    };
  }
  const [minP, hrP, domP, monP, dowP] = parts;
  if (
    minP.startsWith("*/") &&
    hrP === "*" &&
    domP === "*" &&
    monP === "*" &&
    dowP === "*"
  ) {
    const step = Number.parseInt(minP.slice(2), 10);
    if (!Number.isNaN(step) && step >= 1 && step <= 59) {
      return {
        mode: "interval",
        intervalMinutes: step,
        minute: 0,
        hour: 9,
        weekdays: [1, 2, 3, 4, 5],
        dayOfMonth: 1,
      };
    }
  }
  const minVal = Number.parseInt(minP, 10);
  const hrVal = Number.parseInt(hrP, 10);
  if (
    !Number.isNaN(minVal) &&
    hrP === "*" &&
    domP === "*" &&
    monP === "*" &&
    dowP === "*"
  ) {
    return {
      mode: "hourly",
      intervalMinutes: 15,
      minute: minVal,
      hour: 9,
      weekdays: [1, 2, 3, 4, 5],
      dayOfMonth: 1,
    };
  }
  if (!Number.isNaN(minVal) && !Number.isNaN(hrVal) && monP === "*") {
    if (domP === "*" && dowP === "*") {
      return {
        mode: "daily",
        intervalMinutes: 15,
        minute: minVal,
        hour: hrVal,
        weekdays: [1, 2, 3, 4, 5],
        dayOfMonth: 1,
      };
    }
    if (domP === "*" && /^[0-6](,[0-6])*$/.test(dowP)) {
      return {
        mode: "weekly",
        intervalMinutes: 15,
        minute: minVal,
        hour: hrVal,
        weekdays: dowP.split(",").map((d) => Number.parseInt(d, 10)),
        dayOfMonth: 1,
      };
    }
    if (dowP === "*" && /^\d+$/.test(domP)) {
      return {
        mode: "monthly",
        intervalMinutes: 15,
        minute: minVal,
        hour: hrVal,
        weekdays: [1, 2, 3, 4, 5],
        dayOfMonth: Number.parseInt(domP, 10),
      };
    }
  }
  return {
    mode: "custom",
    intervalMinutes: 15,
    minute: 0,
    hour: 9,
    weekdays: [1, 2, 3, 4, 5],
    dayOfMonth: 1,
  };
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDateTimeSeconds(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function shortSessionId(sessionId?: string | null): string {
  const value = String(sessionId ?? "").trim();
  if (!value) return "";
  if (value.length <= 12) return value;
  // Keep the distinguishing tail only; strip leading separators so the chip
  // never renders with a stray leading "_" or "-".
  const tail = value.slice(-8).replace(/^[_\-.]+/, "");
  return tail || value.slice(-8);
}

const HISTORY_RUN_LIMIT = 50;

interface AutomationRunSummary {
  runs: AutomationRun[];
  count: number;
  truncated: boolean;
}

function summarizeRuns(runs: AutomationRun[]): AutomationRunSummary {
  return {
    runs: runs.slice(0, HISTORY_RUN_LIMIT),
    count: runs.length,
    truncated: runs.length >= HISTORY_RUN_LIMIT,
  };
}

function mergeRunIntoSummary(
  existing: AutomationRunSummary | undefined,
  run: AutomationRun,
): AutomationRunSummary {
  const previous = existing?.runs ?? [];
  const alreadyTracked = previous.some((r) => r.id === run.id);
  const runs = [run, ...previous.filter((r) => r.id !== run.id)]
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    .slice(0, HISTORY_RUN_LIMIT);
  return {
    runs,
    count: existing ? existing.count + (alreadyTracked ? 0 : 1) : runs.length,
    truncated: existing?.truncated ?? false,
  };
}

function statusBadgeClass(status?: string | null): string {
  switch (status) {
    case "completed":
      return "border-success/35 bg-success/10 text-success";
    case "running":
      return "border-info/35 bg-info/10 text-info";
    case "failed":
      return "border-destructive/40 bg-destructive/10 text-destructive";
    case "cancelled":
      return "border-muted-foreground/30 bg-muted text-muted-foreground";
    default:
      return "border-border bg-muted/40 text-muted-foreground";
  }
}

function normalizeExecutionMode(raw?: string | null): AutomationExecutionMode {
  if (raw === "teamwork" || raw === "enqueue_task") return raw;
  return "prompt";
}

const MODEL_CONFIG_OPTION_KEYS = ["model"] as const;
const THINKING_CONFIG_OPTION_KEYS = [
  "thought_level",
  "thoughtLevel",
  "thinking",
  "thinking_level",
  "thinkingLevel",
  "effort",
  "effort_level",
  "effortLevel",
  "reasoning_effort",
  "reasoningEffort",
  "thought",
] as const;

const FALLBACK_THINKING_LEVELS: ConfigOptionChoice[] = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];

function updateModelThinkingConfigOption(
  configOptions: Record<string, string>,
  field: "model" | "thinking",
  key: string,
  value: string,
): Record<string, string> {
  const next = { ...configOptions };
  const aliasKeys =
    field === "model" ? MODEL_CONFIG_OPTION_KEYS : THINKING_CONFIG_OPTION_KEYS;
  delete next[key];
  for (const alias of aliasKeys) delete next[alias];
  const trimmed = value.trim();
  if (trimmed) next[key] = trimmed;
  return next;
}

function buildAutomationConfigOptionsJson(params: {
  configOptions: Record<string, string>;
  executionMode: AutomationExecutionMode;
  queuedTaskMode: "prompt" | "teamwork";
  targetNodeId: string;
  existingConfigOptionsJson?: string | null;
}): string {
  const {
    configOptions,
    executionMode,
    queuedTaskMode,
    targetNodeId,
    existingConfigOptionsJson,
  } = params;
  const isEnqueueTask = executionMode === "enqueue_task";
  const isRemoteTarget = Boolean(targetNodeId);
  const existingRaw = existingConfigOptionsJson?.trim() || "";
  const existingQueuedMode = parseTaskConfigOptions(existingRaw).queuedTaskExecutionMode;
  if (isEnqueueTask && queuedTaskMode === "teamwork") {
    if (isRemoteTarget && existingRaw && existingQueuedMode === "teamwork") {
      return existingRaw;
    }
    return JSON.stringify({
      ...configOptions,
      queuedTaskExecutionMode: "teamwork",
    });
  }
  if (isEnqueueTask) {
    if (isRemoteTarget && existingRaw && existingQueuedMode !== "teamwork") {
      return existingRaw;
    }
    const next = { ...configOptions };
    delete next.queuedTaskExecutionMode;
    return JSON.stringify(next);
  }
  if (isRemoteTarget && existingRaw) {
    return existingRaw;
  }
  return JSON.stringify(configOptions);
}

function parseQueuedTaskMode(auto: Automation): "prompt" | "teamwork" {
  if (auto.teamPresetId) return "teamwork";
  return parseTaskConfigOptions(auto.configOptionsJson).queuedTaskExecutionMode ===
    "teamwork"
    ? "teamwork"
    : "prompt";
}

export type AutomationsLoadState = "idle" | "loading" | "ready" | "error";

interface AutomationsPanelProps {
  projectId?: string | null;
  onOpenSession?: (sessionId: string) => void;
  onLoadStateChange?: (state: AutomationsLoadState) => void;
}

export default function AutomationsPanel({
  projectId = null,
  onOpenSession,
  onLoadStateChange,
}: AutomationsPanelProps) {
  const { t } = useTranslation("settings");
  const [automations, setAutomations] = useState<Automation[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [agents, setAgents] = useState<AgentConnection[]>([]);
  const [presets, setPresets] = useState<TeamPreset[]>([]);
  const [workerNodes, setWorkerNodes] = useState<WorkerNode[]>([]);
  const [webhookBaseUrl, setWebhookBaseUrl] = useState<string | null>(null);
  const [triggerFilter, setTriggerFilter] = useState<TriggerFilterTab>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [runningIds, setRunningIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [runSummaries, setRunSummaries] = useState<Record<string, AutomationRunSummary>>({});
  const [runNotice, setRunNotice] = useState<{
    automationId: string;
    automationName: string;
    run: AutomationRun;
  } | null>(null);
  const [invalidField, setInvalidField] = useState<
    "name" | "prompt" | "project" | "cron" | null
  >(null);

  // Create / Edit modal state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingAutomation, setEditingAutomation] = useState<Automation | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>("schedule");
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projectId ?? "");
  const [workingDir, setWorkingDir] = useState("");
  const [executionMode, setExecutionMode] = useState<AutomationExecutionMode>("prompt");
  const [queuedTaskMode, setQueuedTaskMode] = useState<"prompt" | "teamwork">("prompt");
  const [agentConnectionId, setAgentConnectionId] = useState("");
  const [teamPresetId, setTeamPresetId] = useState("");
  const [targetNodeId, setTargetNodeId] = useState("");
  const [configOptions, setConfigOptions] = useState<Record<string, string>>({});
  const [probedByAgent, setProbedByAgent] = useState<Record<string, SessionConfigOption[]>>({});
  const [probingAgents, setProbingAgents] = useState<Record<string, boolean>>({});
  const inFlightConfigProbesRef = useRef<Set<string>>(new Set());
  const [useWorktree, setUseWorktree] = useState(false);
  const [permissionPolicy, setPermissionPolicy] = useState("allow-all");
  const [promptTemplate, setPromptTemplate] = useState("");
  const [timezone, setTimezone] = useState("UTC");
  const [enabled, setEnabled] = useState(true);
  const [notifyOnCompletion, setNotifyOnCompletion] = useState(true);
  const [notifyOnFailure, setNotifyOnFailure] = useState(true);

  // Visual Cron Builder state
  const [builderMode, setBuilderMode] = useState<CronBuilderMode>("daily");
  const [intervalMinutes, setIntervalMinutes] = useState(15);
  const [cronMinute, setCronMinute] = useState(0);
  const [cronHour, setCronHour] = useState(9);
  const [cronWeekdays, setCronWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [cronDom, setCronDom] = useState(1);
  const [customCron, setCustomCron] = useState("0 9 * * *");
  const [cronPreview, setCronPreview] = useState<CronPreviewResult | null>(null);

  // Webhook trigger configuration state
  const [webhookProvider, setWebhookProvider] = useState<WebhookProvider>("generic");
  const [webhookSecretInput, setWebhookSecretInput] = useState("");
  const [showWebhookSecretInput, setShowWebhookSecretInput] = useState(false);
  const [rotatedSecretOnce, setRotatedSecretOnce] = useState<string | null>(null);
  const [rotatingSecret, setRotatingSecret] = useState(false);
  const [rateLimitPerMinute, setRateLimitPerMinute] = useState(30);
  const [filterEventTypesCsv, setFilterEventTypesCsv] = useState("");
  const [filterActionsCsv, setFilterActionsCsv] = useState("");
  const [filterBranchesCsv, setFilterBranchesCsv] = useState("");
  const [filterLabelsCsv, setFilterLabelsCsv] = useState("");
  const [filterRules, setFilterRules] = useState<WebhookFieldRule[]>([]);

  // Test Webhook dry-run preview state
  const [showTestWebhook, setShowTestWebhook] = useState(false);
  const [testEventType, setTestEventType] = useState("");
  const [testPayloadJson, setTestPayloadJson] = useState(
    WEBHOOK_SAMPLE_PAYLOADS.generic.payload,
  );
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [testResult, setTestResult] = useState<TestWebhookResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  // Report load status to the parent settings dialog so its footer doesn't claim
  // "All changes saved" while automations are still loading or failed to load.
  useEffect(() => {
    if (!onLoadStateChange) return;
    if (loading) onLoadStateChange("loading");
    else if (error) onLoadStateChange("error");
    else onLoadStateChange("ready");
  }, [loading, error, onLoadStateChange]);

  useEffect(() => {
    return () => {
      onLoadStateChange?.("idle");
    };
  }, [onLoadStateChange]);

  // Run History & Delivery Logs modal state
  const [historyAutomation, setHistoryAutomation] = useState<Automation | null>(null);
  const [historyTab, setHistoryTab] = useState<HistoryModalTab>("runs");
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [loadingDeliveries, setLoadingDeliveries] = useState(false);
  const [expandedDeliveryId, setExpandedDeliveryId] = useState<string | null>(null);

  const effectiveCron = useMemo(
    () =>
      buildCronFromVisual(
        builderMode,
        intervalMinutes,
        cronMinute,
        cronHour,
        cronWeekdays,
        cronDom,
        customCron,
      ),
    [builderMode, intervalMinutes, cronMinute, cronHour, cronWeekdays, cronDom, customCron],
  );

  const currentEventFilterJson = useMemo(
    () =>
      serializeWebhookEventFilter(
        filterEventTypesCsv,
        filterActionsCsv,
        filterBranchesCsv,
        filterLabelsCsv,
        filterRules,
      ),
    [
      filterEventTypesCsv,
      filterActionsCsv,
      filterBranchesCsv,
      filterLabelsCsv,
      filterRules,
    ],
  );

  const copyText = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // ignore clipboard errors in restricted environments
    }
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1600);
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [autos, projs, conns, teamPresets, nodes] = await Promise.all([
        listAutomations(projectId ?? null),
        listProjects().catch(() => [] as Project[]),
        listAgentConnections().catch(() => [] as AgentConnection[]),
        listTeamPresets(projectId ?? null).catch(() => [] as TeamPreset[]),
        listWorkerNodes().catch(() => [] as WorkerNode[]),
      ]);
      setAutomations(autos);
      setProjects(projs);
      setAgents(conns);
      setPresets(teamPresets);
      setWorkerNodes(nodes);
      setRunNotice((prev) =>
        prev && !autos.some((a) => a.id === prev.automationId) ? null : prev,
      );
      if (autos.length > 0) {
        const summaries = await Promise.all(
          autos.map(async (auto) => {
            try {
              const list = await listAutomationRuns(auto.id, HISTORY_RUN_LIMIT);
              return [auto.id, summarizeRuns(list)] as const;
            } catch {
              return [auto.id, null] as const;
            }
          }),
        );
        setRunSummaries(
          Object.fromEntries(
            summaries.filter(
              (entry): entry is readonly [string, AutomationRunSummary] => entry[1] !== null,
            ),
          ),
        );
      } else {
        setRunSummaries({});
      }

      // Resolve server origin for copyable webhook URLs
      const remote = typeof getActiveRemoteBackend === "function" ? getActiveRemoteBackend() : null;
      if (remote?.url) {
        setWebhookBaseUrl(remote.url.replace(/\/+$/, ""));
      } else if (typeof getEmbeddedServerStatus === "function") {
        getEmbeddedServerStatus()
          .then((st) => {
            if (st?.running && (st.lanUrl || st.localUrl)) {
              setWebhookBaseUrl((st.lanUrl || st.localUrl).replace(/\/+$/, ""));
            } else {
              setWebhookBaseUrl(null);
            }
          })
          .catch(() => setWebhookBaseUrl(null));
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    let unlistenRun: (() => void) | null = null;
    let unlistenDelivery: (() => void) | null = null;

    backendListen("automation-run-updated", () => {
      void loadAll();
      if (historyAutomation) {
        void listAutomationRuns(historyAutomation.id, 50)
          .then(setRuns)
          .catch(() => {});
      }
    })
      .then((fn) => {
        unlistenRun = fn;
      })
      .catch(() => {});

    if (typeof onWebhookDeliveryReceived === "function") {
      onWebhookDeliveryReceived((delivery) => {
        void loadAll();
        if (historyAutomation && delivery.automationId === historyAutomation.id) {
          setDeliveries((prev) => {
            const withoutDup = prev.filter((d) => d.id !== delivery.id);
            return [delivery, ...withoutDup].slice(0, 50);
          });
        }
      })
        .then((fn) => {
          unlistenDelivery = fn;
        })
        .catch(() => {});
    }

    return () => {
      if (unlistenRun) unlistenRun();
      if (unlistenDelivery) unlistenDelivery();
    };
  }, [loadAll, historyAutomation]);

  useEffect(() => {
    if (!isModalOpen || triggerType !== "schedule") return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      previewCronSchedule(effectiveCron, timezone, 3)
        .then((res) => {
          if (!cancelled) setCronPreview(res);
        })
        .catch(() => {
          if (!cancelled) setCronPreview(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isModalOpen, triggerType, effectiveCron, timezone]);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
    setEditingId(null);
    setEditingAutomation(null);
    setRotatedSecretOnce(null);
    setWebhookSecretInput("");
    setShowWebhookSecretInput(false);
    setTestResult(null);
    setTestError(null);
    setModalError(null);
    setInvalidField(null);
  }, []);

  useEffect(() => {
    if (!isModalOpen && !historyAutomation) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        if (historyAutomation) {
          setHistoryAutomation(null);
        } else {
          closeModal();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isModalOpen, historyAutomation, closeModal]);

  const openCreateModal = (initialTrigger: AutomationTriggerType = "schedule") => {
    setEditingId(null);
    setEditingAutomation(null);
    setName("");
    setDescription("");
    setTriggerType(initialTrigger);
    setSelectedProjectId(projectId ?? "");
    setWorkingDir("");
    setExecutionMode("prompt");
    setQueuedTaskMode("prompt");
    setAgentConnectionId("");
    setTeamPresetId("");
    setTargetNodeId("");
    setConfigOptions({});
    setUseWorktree(false);
    setPermissionPolicy("allow-all");
    setPromptTemplate("");
    setTimezone("UTC");
    setEnabled(true);
    setNotifyOnCompletion(true);
    setNotifyOnFailure(true);
    setBuilderMode("daily");
    setIntervalMinutes(15);
    setCronMinute(0);
    setCronHour(9);
    setCronWeekdays([1, 2, 3, 4, 5]);
    setCronDom(1);
    setCustomCron("0 9 * * *");
    const defaultProvider: WebhookProvider =
      initialTrigger === "source_control_event" ? "github" : "generic";
    setWebhookProvider(defaultProvider);
    setWebhookSecretInput("");
    setShowWebhookSecretInput(false);
    setRotatedSecretOnce(null);
    setRateLimitPerMinute(30);
    setFilterEventTypesCsv("");
    setFilterActionsCsv("");
    setFilterBranchesCsv("");
    setFilterLabelsCsv("");
    setFilterRules([]);
    setShowTestWebhook(false);
    setTestEventType(WEBHOOK_SAMPLE_PAYLOADS[defaultProvider].eventType);
    setTestPayloadJson(WEBHOOK_SAMPLE_PAYLOADS[defaultProvider].payload);
    setTestResult(null);
    setTestError(null);
    setModalError(null);
    setInvalidField(null);
    setIsModalOpen(true);
  };

  const openEditModal = (auto: Automation) => {
    const tType = normalizeTriggerType(auto.triggerType);
    const provider = normalizeWebhookProvider(auto.webhookProvider);
    const parsedFilter = parseWebhookEventFilter(auto.eventFilterJson);

    setEditingId(auto.id);
    setEditingAutomation(auto);
    setName(auto.name);
    setDescription(auto.description || "");
    setTriggerType(tType);
    setSelectedProjectId(auto.projectId || "");
    setWorkingDir(auto.workingDir || "");
    setExecutionMode(normalizeExecutionMode(auto.executionMode));
    setQueuedTaskMode(parseQueuedTaskMode(auto));
    setAgentConnectionId(auto.agentConnectionId || "");
    setTeamPresetId(auto.teamPresetId || "");
    setTargetNodeId(auto.targetNodeId || "");
    setConfigOptions(parseTaskConfigOptions(auto.configOptionsJson));
    setUseWorktree(auto.useWorktree);
    setPermissionPolicy(auto.permissionPolicy || "allow-all");
    setPromptTemplate(auto.promptTemplate);
    setTimezone(auto.timezone || "UTC");
    setEnabled(auto.enabled);
    setNotifyOnCompletion(auto.notifyOnCompletion);
    setNotifyOnFailure(auto.notifyOnFailure);
    const detected = detectBuilderState(auto.cronExpression);
    setBuilderMode(detected.mode);
    setIntervalMinutes(detected.intervalMinutes);
    setCronMinute(detected.minute);
    setCronHour(detected.hour);
    setCronWeekdays(detected.weekdays);
    setCronDom(detected.dayOfMonth);
    setCustomCron(auto.cronExpression || "0 9 * * *");
    setWebhookProvider(provider);
    setWebhookSecretInput("");
    setShowWebhookSecretInput(false);
    setRotatedSecretOnce(null);
    setRateLimitPerMinute(auto.rateLimitPerMinute ?? 30);
    setFilterEventTypesCsv(formatCsvList(parsedFilter.eventTypes));
    setFilterActionsCsv(formatCsvList(parsedFilter.actions));
    setFilterBranchesCsv(formatCsvList(parsedFilter.branches));
    setFilterLabelsCsv(formatCsvList(parsedFilter.labels));
    setFilterRules(parsedFilter.rules ?? []);
    setShowTestWebhook(false);
    setTestEventType(
      parsedFilter.eventTypes?.[0] || WEBHOOK_SAMPLE_PAYLOADS[provider].eventType,
    );
    setTestPayloadJson(WEBHOOK_SAMPLE_PAYLOADS[provider].payload);
    setTestResult(null);
    setTestError(null);
    setModalError(null);
    setInvalidField(null);
    setIsModalOpen(true);
  };

  const handleApplyFilterPreset = (presetId: string) => {
    const preset = WEBHOOK_FILTER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setWebhookProvider(preset.provider);
    setFilterEventTypesCsv(formatCsvList(preset.filter.eventTypes));
    setFilterActionsCsv(formatCsvList(preset.filter.actions));
    setFilterBranchesCsv(formatCsvList(preset.filter.branches));
    setFilterLabelsCsv(formatCsvList(preset.filter.labels));
    setFilterRules(preset.filter.rules ?? []);
    setTestEventType(preset.eventType);
    setTestPayloadJson(preset.samplePayload);
    setTestResult(null);
    setTestError(null);
  };

  const handleClearFilters = () => {
    setFilterEventTypesCsv("");
    setFilterActionsCsv("");
    setFilterBranchesCsv("");
    setFilterLabelsCsv("");
    setFilterRules([]);
  };

  const handleRotateSecret = async () => {
    if (!editingId) return;
    setRotatingSecret(true);
    setModalError(null);
    try {
      const custom = webhookSecretInput.trim() || null;
      const res = await rotateAutomationWebhookSecret(editingId, custom);
      setRotatedSecretOnce(res.secret);
      setEditingAutomation(res.automation);
      setWebhookSecretInput("");
      setAutomations((prev) =>
        prev.map((a) => (a.id === res.automation.id ? res.automation : a)),
      );
    } catch (err) {
      setModalError(String(err));
    } finally {
      setRotatingSecret(false);
    }
  };

  const handleRunTestWebhook = async () => {
    setTestingWebhook(true);
    setTestError(null);
    try {
      const res = await testAutomationWebhook({
        automationId: editingId ?? null,
        provider: webhookProvider,
        eventType: testEventType.trim() || null,
        payloadJson: testPayloadJson,
        eventFilterJson: currentEventFilterJson,
        promptTemplate: promptTemplate.trim() || null,
        automationName: name.trim() || "Draft Automation",
        projectId: selectedProjectId || null,
        timezone,
      });
      setTestResult(res);
    } catch (err) {
      setTestError(String(err));
      setTestResult(null);
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleSave = async () => {
    if (!name.trim()) {
      setModalError(t("automations.nameRequired"));
      setInvalidField("name");
      return;
    }
    if (!promptTemplate.trim()) {
      setModalError(t("automations.promptRequired"));
      setInvalidField("prompt");
      return;
    }
    if (executionMode === "enqueue_task" && !selectedProjectId) {
      setModalError(t("automations.projectRequired"));
      setInvalidField("project");
      return;
    }
    if (triggerType === "schedule" && cronPreview && !cronPreview.valid) {
      setModalError(cronPreview.error || t("automations.cronInvalid"));
      setInvalidField("cron");
      return;
    }

    setInvalidField(null);
    setSaving(true);
    setModalError(null);
    try {
      const isWebhook = isWebhookTrigger(triggerType);
      const clampedRateLimit = Math.max(
        1,
        Math.min(1000, Number.isFinite(rateLimitPerMinute) ? rateLimitPerMinute : 30),
      );
      const useTeamworkForSave =
        executionMode === "teamwork" ||
        (executionMode === "enqueue_task" && queuedTaskMode === "teamwork");
      const configOptionsJson = buildAutomationConfigOptionsJson({
        configOptions,
        executionMode,
        queuedTaskMode,
        targetNodeId,
        existingConfigOptionsJson: editingAutomation?.configOptionsJson,
      });
      const payload = {
        name: name.trim(),
        description: description.trim(),
        projectId: selectedProjectId || null,
        workingDir: workingDir.trim() || null,
        executionMode,
        agentConnectionId: useTeamworkForSave ? null : agentConnectionId || null,
        teamPresetId: useTeamworkForSave ? teamPresetId || null : null,
        configOptionsJson,
        promptTemplate: promptTemplate.trim(),
        cronExpression: isWebhook ? "" : effectiveCron.trim(),
        timezone,
        enabled,
        targetNodeId: targetNodeId || null,
        useWorktree,
        permissionPolicy,
        notifyOnCompletion,
        notifyOnFailure,
        triggerType,
        ...(isWebhook
          ? {
              webhookProvider,
              eventFilterJson: currentEventFilterJson,
              rateLimitPerMinute: clampedRateLimit,
              ...(webhookSecretInput.trim()
                ? { webhookSecret: webhookSecretInput.trim() }
                : {}),
            }
          : {}),
      };
      if (editingId) {
        await updateAutomation(editingId, payload);
      } else {
        await createAutomation(payload);
      }
      closeModal();
      await loadAll();
    } catch (err) {
      setModalError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (auto: Automation) => {
    try {
      const updated = await toggleAutomationEnabled(auto.id, !auto.enabled);
      setAutomations((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    } catch (err) {
      setError(String(err));
    }
  };

  const handleRunNow = async (auto: Automation) => {
    const currentSummary = runSummaries[auto.id];
    const latest = currentSummary?.runs[0];
    if (
      runningIds[auto.id] ||
      auto.lastStatus === "running" ||
      latest?.status === "running"
    ) {
      return;
    }
    setRunningIds((prev) => ({ ...prev, [auto.id]: true }));
    setRunNotice(null);
    setError(null);
    try {
      const run = await triggerAutomationNow(auto.id);
      setRunNotice({ automationId: auto.id, automationName: auto.name, run });
      setRunSummaries((prev) => ({
        ...prev,
        [auto.id]: mergeRunIntoSummary(prev[auto.id], run),
      }));
      await loadAll();
    } catch (err) {
      setError(String(err));
    } finally {
      setRunningIds((prev) => ({ ...prev, [auto.id]: false }));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteAutomation(id);
      setConfirmDeleteId(null);
      setRunNotice((prev) => (prev?.automationId === id ? null : prev));
      await loadAll();
    } catch (err) {
      setError(String(err));
    }
  };

  const loadHistoryData = useCallback(async (auto: Automation) => {
    setLoadingRuns(true);
    const webhookEnabled = isWebhookTrigger(auto.triggerType);
    if (webhookEnabled) {
      setLoadingDeliveries(true);
    } else {
      setDeliveries([]);
    }
    try {
      const [runsList, deliveriesList] = await Promise.all([
        listAutomationRuns(auto.id, 50),
        webhookEnabled && typeof listWebhookDeliveries === "function"
          ? listWebhookDeliveries(auto.id, 50).catch(() => [] as WebhookDelivery[])
          : Promise.resolve([] as WebhookDelivery[]),
      ]);
      setRuns(runsList);
      setDeliveries(deliveriesList);
      setRunSummaries((prev) => ({
        ...prev,
        [auto.id]: summarizeRuns(runsList),
      }));
    } catch (err) {
      setError(String(err));
      setRuns([]);
      setDeliveries([]);
    } finally {
      setLoadingRuns(false);
      setLoadingDeliveries(false);
    }
  }, []);

  const openHistoryModal = async (
    auto: Automation,
    initialTab: HistoryModalTab = "runs",
  ) => {
    setHistoryAutomation(auto);
    setHistoryTab(initialTab);
    setExpandedDeliveryId(null);
    await loadHistoryData(auto);
  };

  const projectMap = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );
  const agentMap = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  );
  const presetMap = useMemo(
    () => new Map(presets.map((p) => [p.id, p])),
    [presets],
  );
  const nodeMap = useMemo(
    () => new Map(workerNodes.map((n) => [n.id, n])),
    [workerNodes],
  );

  const filteredAutomations = useMemo(() => {
    if (triggerFilter === "all") return automations;
    if (triggerFilter === "schedule") {
      return automations.filter((a) => !isWebhookTrigger(a.triggerType));
    }
    return automations.filter((a) => isWebhookTrigger(a.triggerType));
  }, [automations, triggerFilter]);

  const scheduleCount = useMemo(
    () => automations.filter((a) => !isWebhookTrigger(a.triggerType)).length,
    [automations],
  );
  const webhookCount = useMemo(
    () => automations.filter((a) => isWebhookTrigger(a.triggerType)).length,
    [automations],
  );

  const hourOptions = useMemo(
    () =>
      Array.from({ length: 24 }, (_, h) => ({
        value: String(h),
        name: `${String(h).padStart(2, "0")}:00`,
      })),
    [],
  );

  const minuteOptions = useMemo(
    () =>
      Array.from({ length: 12 }, (_, idx) => {
        const m = idx * 5;
        return { value: String(m), name: `:${String(m).padStart(2, "0")}` };
      }),
    [],
  );

  const intervalOptions = [
    { value: "5", name: "Every 5 minutes" },
    { value: "10", name: "Every 10 minutes" },
    { value: "15", name: "Every 15 minutes" },
    { value: "30", name: "Every 30 minutes" },
  ];

  const domOptions = useMemo(
    () =>
      Array.from({ length: 28 }, (_, i) => ({
        value: String(i + 1),
        name: `Day ${i + 1}`,
      })),
    [],
  );

  const timezoneOptions = useMemo(() => {
    const list = COMMON_TIMEZONES.includes(timezone)
      ? COMMON_TIMEZONES
      : [timezone, ...COMMON_TIMEZONES];
    return list.map((tz) => ({ value: tz, name: tz }));
  }, [timezone]);

  const projectOptions = useMemo(
    () => [
      { value: "", name: "Workspace / Global (no project)" },
      ...projects.map((p) => ({
        value: p.id,
        name: p.name,
        description: p.working_dir || undefined,
      })),
    ],
    [projects],
  );

  const agentOptions = useMemo(
    () => [
      { value: "", name: "Default Agent" },
      ...agents.map((a) => ({ value: a.id, name: a.name })),
    ],
    [agents],
  );

  const presetOptions = useMemo(
    () => [
      { value: "", name: "Auto-select Teamwork roles" },
      ...presets.map((p) => ({
        value: p.id,
        name: p.name,
        description: p.description || undefined,
      })),
    ],
    [presets],
  );

  const workerOptions = useMemo(
    () => [
      { value: "", name: "Local machine" },
      ...workerNodes
        .filter((n) => n.enabled)
        .map((n) => ({
          value: n.id,
          name: n.name,
          description: `${n.kind} · ${n.url || "local"}`,
        })),
    ],
    [workerNodes],
  );

  const permissionOptions = [
    { value: "allow-all", name: "Allow All (unattended)" },
    { value: "read-only", name: "Read-Only" },
    { value: "deny-all", name: "Deny All tools" },
  ];

  const executionModeOptions = [
    {
      value: "prompt",
      name: "Single Agent Prompt",
      description: "Start a headless ACP session with the rendered prompt",
    },
    {
      value: "teamwork",
      name: "Teamwork Mission Preset",
      description: "Launch a multi-agent Teamwork run",
    },
    {
      value: "enqueue_task",
      name: "Enqueue Task (Mission Control Queue)",
      description: "Add a queued task to the project's Task Queue",
    },
  ];

  const modalTitle = editingId
    ? "Edit Automation"
    : triggerType === "webhook"
      ? "New Webhook Automation"
      : triggerType === "source_control_event"
        ? "New Source Control Automation"
        : "New Scheduled Automation";

  const defaultAgentId = useMemo(
    () => agents.find((a) => a.is_default)?.id ?? agents[0]?.id ?? "",
    [agents],
  );
  const effectiveProbeAgentId = agentConnectionId || defaultAgentId;

  useEffect(() => {
    if (!isModalOpen || !effectiveProbeAgentId) return;
    if (
      probedByAgent[effectiveProbeAgentId] ||
      inFlightConfigProbesRef.current.has(effectiveProbeAgentId)
    ) {
      return;
    }
    if (typeof probeAgentConfigOptions !== "function") return;
    let cancelled = false;
    inFlightConfigProbesRef.current.add(effectiveProbeAgentId);
    setProbingAgents((prev) => ({ ...prev, [effectiveProbeAgentId]: true }));
    Promise.resolve(probeAgentConfigOptions(effectiveProbeAgentId))
      .then((opts) => {
        if (!cancelled && Array.isArray(opts)) {
          setProbedByAgent((prev) => ({ ...prev, [effectiveProbeAgentId]: opts }));
        }
      })
      .catch(() => {
        // ignore probe errors; model/thinking pickers fall back to raw values
      })
      .finally(() => {
        inFlightConfigProbesRef.current.delete(effectiveProbeAgentId);
        if (!cancelled) {
          setProbingAgents((prev) => ({ ...prev, [effectiveProbeAgentId]: false }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isModalOpen, effectiveProbeAgentId, probedByAgent]);

  const probedConfigOptions = effectiveProbeAgentId
    ? probedByAgent[effectiveProbeAgentId] ?? []
    : [];
  const modelConfigOption = resolveConfigOptionForCommand("model", probedConfigOptions);
  const thoughtConfigOption = resolveConfigOptionForCommand("effort", probedConfigOptions);
  const modelConfigKey = modelConfigOption?.id ?? "model";
  const thoughtConfigKey = thoughtConfigOption?.id ?? "thought_level";
  const isProbingConfig = Boolean(
    effectiveProbeAgentId && probingAgents[effectiveProbeAgentId],
  );
  const modelConfigValue = configOptions[modelConfigKey] ?? configOptions.model ?? "";
  const thoughtConfigValue =
    configOptions[thoughtConfigKey] ??
    configOptions.thought_level ??
    configOptions.thinking ??
    configOptions.effort ??
    configOptions.reasoning_effort ??
    "";
  const modelConfigChoices = modelConfigOption?.options ?? [];
  const thinkingConfigChoices =
    thoughtConfigOption && thoughtConfigOption.options.length > 0
      ? thoughtConfigOption.options
      : FALLBACK_THINKING_LEVELS;
  const modelDefaultName =
    modelConfigOption?.options.find((o) => o.value === modelConfigOption.currentValue)?.name ??
    modelConfigOption?.currentValue ??
    null;
  const thinkingDefaultName =
    thoughtConfigOption?.options.find(
      (o) => o.value === thoughtConfigOption.currentValue,
    )?.name ??
    thoughtConfigOption?.currentValue ??
    null;
  const modelEmptyOptionLabel = modelDefaultName
    ? `Inherit (${modelDefaultName})`
    : "Inherit (agent default)";
  const thinkingEmptyOptionLabel = thinkingDefaultName
    ? `Inherit (${thinkingDefaultName})`
    : "Inherit (agent default)";
  const showModelThinkingSelectors =
    !targetNodeId &&
    (executionMode === "prompt" ||
      (executionMode === "enqueue_task" && queuedTaskMode === "prompt"));

  const isWebhookForm = isWebhookTrigger(triggerType);
  const editingWebhookUrl =
    editingAutomation?.webhookTriggerId
      ? buildWebhookEndpointUrl(editingAutomation.webhookTriggerId, webhookBaseUrl)
      : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-primary" />
            {t("automations.title")}
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Trigger prompts, Teamwork missions, or queued tasks on a cron schedule, inbound webhook,
            or source control event via the desktop app or{" "}
            <code className="text-[11px]">helix-server</code>.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadAll()}
            disabled={loading}
          >
            <RefreshCw className={cn("h-3.5 w-3.5 mr-1.5", loading && "animate-spin")} />
            {t("automations.refresh")}
          </Button>
          <Button type="button" size="sm" onClick={() => openCreateModal("schedule")}>
            <Plus className="h-3.5 w-3.5 mr-1.5" />
            {t("automations.addAutomation")}
          </Button>
        </div>
      </div>

      {automations.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              {
                id: "all",
                label: t("automations.filterAll", { count: automations.length }),
              },
              {
                id: "schedule",
                label: t("automations.filterScheduled", { count: scheduleCount }),
              },
              {
                id: "webhook",
                label: t("automations.filterWebhooks", { count: webhookCount }),
              },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setTriggerFilter(tab.id)}
              className={cn(
                "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                triggerFilter === tab.id
                  ? "border-primary bg-primary/15 text-primary"
                  : "border-border bg-background text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {runNotice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-success flex flex-wrap items-center gap-2"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span className="flex-1 min-w-0 break-words">
            {runNotice.run.sessionId
              ? t("automations.sessionStarted", { name: runNotice.automationName })
              : t("automations.runStarted", { name: runNotice.automationName })}
          </span>
          {runNotice.run.sessionId && onOpenSession && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 border-success/50 bg-background text-success hover:bg-success/15 hover:text-success"
              onClick={() => {
                const sessionId = runNotice.run.sessionId;
                setRunNotice(null);
                if (sessionId) onOpenSession(sessionId);
              }}
            >
              <ExternalLink className="h-3 w-3 mr-1" />
              {t("automations.openSession")}
            </Button>
          )}
          <button
            type="button"
            aria-label={t("automations.dismiss")}
            title={t("automations.dismiss")}
            onClick={() => setRunNotice(null)}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-success hover:bg-success/15"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive flex flex-wrap items-center gap-2"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="flex-1 min-w-0 break-words">{error}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 border-destructive/50 bg-background text-destructive hover:bg-destructive/10 hover:text-destructive"
            disabled={loading}
            onClick={() => void loadAll()}
          >
            {loading ? (
              <Loader2 className="h-3 w-3 animate-spin mr-1" />
            ) : (
              <RefreshCw className="h-3 w-3 mr-1" />
            )}
            {t("automations.retry")}
          </Button>
        </div>
      )}

      {loading && automations.length === 0 ? (
        <div className="rounded-lg border border-border bg-card/50 p-6 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("automations.loading")}
        </div>
      ) : error && automations.length === 0 ? null : automations.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/40 p-8 text-center space-y-2">
          <CalendarClock className="h-8 w-8 text-muted-foreground/60 mx-auto" />
          <p className="text-sm font-medium text-foreground">
            {t("automations.emptyTitle")}
          </p>
          <p className="text-xs text-muted-foreground max-w-md mx-auto">
            {t("automations.emptyDescription")}
          </p>
          <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
            <Button type="button" size="sm" onClick={() => openCreateModal("schedule")}>
              <Plus className="h-3.5 w-3.5 mr-1.5" />
              {t("automations.createFirst")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openCreateModal("webhook")}
            >
              <Webhook className="h-3.5 w-3.5 mr-1.5" />
              {t("automations.newWebhookTrigger")}
            </Button>
          </div>
        </div>
      ) : filteredAutomations.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/40 p-6 text-center text-xs text-muted-foreground">
          {t("automations.noMatches")}
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredAutomations.map((auto) => {
            const proj = auto.projectId ? projectMap.get(auto.projectId) : null;
            const agent = auto.agentConnectionId
              ? agentMap.get(auto.agentConnectionId)
              : null;
            const preset = auto.teamPresetId ? presetMap.get(auto.teamPresetId) : null;
            const node = auto.targetNodeId ? nodeMap.get(auto.targetNodeId) : null;
            const isTriggering = Boolean(runningIds[auto.id]);
            const isWebhook = isWebhookTrigger(auto.triggerType);
            const endpointUrl = auto.webhookTriggerId
              ? buildWebhookEndpointUrl(auto.webhookTriggerId, webhookBaseUrl)
              : null;
            const isProjectPaused =
              proj && proj.lifecycle_status && proj.lifecycle_status !== "active";
            const summary = runSummaries[auto.id];
            const latestRun = summary?.runs[0] ?? null;
            const runningRun = latestRun?.status === "running" ? latestRun : null;
            const isRunActive = auto.lastStatus === "running" || Boolean(runningRun);
            const activeSessionId = runningRun?.sessionId ?? null;
            const recentSessionId = !isRunActive ? latestRun?.sessionId ?? null : null;
            const historyCount = summary?.truncated ? "50+" : summary?.count;
            const historyLabel =
              historyCount === undefined
                ? t("automations.history")
                : t("automations.historyCount", { count: historyCount });

            return (
              <div
                key={auto.id}
                className={cn(
                  "rounded-lg border border-border bg-card p-3.5 transition-colors",
                  !auto.enabled && "border-border/70 bg-card/30",
                )}
              >
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={auto.enabled}
                        aria-label={`Toggle ${auto.name}`}
                        onClick={() => void handleToggleEnabled(auto)}
                        className={cn(
                          "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                          auto.enabled
                            ? "border-primary bg-primary"
                            : "border-border bg-muted",
                        )}
                      >
                        <span
                          className={cn(
                            "pointer-events-none block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                            auto.enabled ? "translate-x-4" : "translate-x-0.5",
                          )}
                        />
                      </button>
                      <span
                        className={cn(
                          "text-sm font-medium truncate",
                          auto.enabled ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {auto.name}
                      </span>
                      {isWebhook ? (
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 py-0 border-primary/35 bg-primary/10 text-primary"
                        >
                          {auto.triggerType === "source_control_event" ? (
                            <GitBranch className="h-3 w-3 mr-1" />
                          ) : (
                            <Webhook className="h-3 w-3 mr-1" />
                          )}
                          {formatTriggerLabel(auto.triggerType)} ·{" "}
                          {formatProviderLabel(auto.webhookProvider)}
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="text-[10px] font-mono px-1.5 py-0"
                        >
                          <Clock className="h-3 w-3 mr-1" />
                          {auto.cronExpression} ({auto.timezone})
                        </Badge>
                      )}
                      {(isRunActive || auto.lastStatus) && (
                        <Badge
                          variant="outline"
                          className={cn(
                            "text-[10px] capitalize px-1.5 py-0",
                            statusBadgeClass(isRunActive ? "running" : auto.lastStatus),
                          )}
                        >
                          {isRunActive ? "running" : auto.lastStatus}
                        </Badge>
                      )}
                      {isProjectPaused && (
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 py-0 border-amber-500/40 bg-amber-500/10 text-amber-500"
                        >
                          Project {proj.lifecycle_status}
                        </Badge>
                      )}
                      {isRunActive && activeSessionId && onOpenSession && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-6 px-2 text-[11px] border-primary/50 bg-primary/10 text-primary hover:bg-primary/20 hover:text-primary"
                          title={t("automations.runInProgressTooltip")}
                          onClick={() => {
                            setRunNotice(null);
                            onOpenSession(activeSessionId);
                          }}
                        >
                          <ExternalLink className="h-3 w-3 mr-1" />
                          {t("automations.openRunningSession")}
                        </Button>
                      )}
                      {!isRunActive && recentSessionId && onOpenSession && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          title={t("automations.viewSessionTooltip")}
                          onClick={() => onOpenSession(recentSessionId)}
                        >
                          <ExternalLink className="h-3 w-3 mr-1" />
                          {t("automations.viewSession")}
                        </Button>
                      )}
                    </div>

                    {auto.description && (
                      <p className="text-xs text-muted-foreground">{auto.description}</p>
                    )}

                    {isWebhook && endpointUrl && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <code className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-foreground truncate max-w-md">
                          POST {endpointUrl}
                        </code>
                        <button
                          type="button"
                          onClick={() => void copyText(`url-${auto.id}`, endpointUrl)}
                          aria-label={`Copy webhook URL for ${auto.name}`}
                          className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground transition-colors"
                        >
                          {copiedKey === `url-${auto.id}` ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-500" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              Copy URL
                            </>
                          )}
                        </button>
                        {auto.hasWebhookSecret && (
                          <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                            <KeyRound className="h-3 w-3 text-emerald-500" />
                            Secret {auto.webhookSecretPreview || "configured"}
                          </span>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {proj && (
                        <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
                          Project: {proj.name}
                        </span>
                      )}
                      {auto.executionMode === "teamwork" ? (
                        <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
                          <Users className="h-3 w-3" />
                          Teamwork{preset ? `: ${preset.name}` : ""}
                        </span>
                      ) : auto.executionMode === "enqueue_task" ? (
                        <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
                          <ListTodo className="h-3 w-3" />
                          Enqueue Task
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
                          <Bot className="h-3 w-3" />
                          {agent ? agent.name : "Default Agent"}
                        </span>
                      )}
                      {node && (
                        <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
                          <Server className="h-3 w-3" />
                          Worker: {node.name}
                        </span>
                      )}
                      {!isWebhook && (
                        <span>
                          Next: {auto.enabled ? formatDateTime(auto.nextRunAt) : "Paused"}
                        </span>
                      )}
                      {isWebhook && (
                        <span>Rate limit: {auto.rateLimitPerMinute ?? 30}/min</span>
                      )}
                      {auto.lastRunAt && <span>Last: {formatDateTime(auto.lastRunAt)}</span>}
                    </div>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {!auto.enabled && (
                    <span
                      className="inline-flex items-center gap-1 text-[10px] text-muted-foreground"
                      title={t("automations.runNowPausedTooltip")}
                    >
                      <Info className="h-3 w-3 shrink-0" />
                      {t("automations.pausedManualAllowed")}
                    </span>
                  )}
                  <div className="ml-auto flex flex-wrap items-center gap-1.5">
                    <span
                      className="inline-flex"
                      title={
                        isRunActive
                          ? t("automations.runInProgressTooltip")
                          : auto.enabled
                            ? t("automations.runNowTooltip")
                            : t("automations.runNowPausedTooltip")
                      }
                    >
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="px-2"
                        disabled={isTriggering || isRunActive}
                        onClick={() => void handleRunNow(auto)}
                        title={
                          isRunActive
                            ? t("automations.runInProgressTooltip")
                            : auto.enabled
                              ? t("automations.runNowTooltip")
                              : t("automations.runNowPausedTooltip")
                        }
                      >
                        {isTriggering ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                        ) : (
                          <Play className="h-3.5 w-3.5 mr-1" />
                        )}
                        {isTriggering ? t("automations.starting") : t("automations.runNow")}
                      </Button>
                    </span>
                    {isWebhook && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="px-2"
                        onClick={() => void openHistoryModal(auto, "deliveries")}
                        title="View webhook delivery logs"
                      >
                        <Activity className="h-3.5 w-3.5 mr-1" />
                        Deliveries
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="px-2"
                      onClick={() => void openHistoryModal(auto, "runs")}
                      title="View run history"
                    >
                      <History className="h-3.5 w-3.5 mr-1" />
                      {historyLabel}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => openEditModal(auto)}
                      aria-label={`Edit ${auto.name}`}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {confirmDeleteId === auto.id ? (
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          onClick={() => void handleDelete(auto.id)}
                        >
                          Delete
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:text-destructive"
                        onClick={() => setConfirmDeleteId(auto.id)}
                        aria-label={`Delete ${auto.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / Edit Automation Modal (portaled at z-[60], below z-[100] SearchableConfigSelect) */}
      {isModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeModal();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={modalTitle}
              className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden"
            >
              <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                <div>
                  <h4 className="text-sm font-semibold text-foreground">{modalTitle}</h4>
                  <p className="text-xs text-muted-foreground">
                    Configure trigger, filters, target action, and prompt template.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={closeModal}
                  aria-label="Close modal"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-3.5 space-y-3">
                {modalError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {modalError}
                  </div>
                )}

                {/* Trigger Type Selector */}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">Trigger Type</label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {(
                      [
                        {
                          id: "schedule",
                          label: "Schedule (Cron)",
                          desc: "Run on a recurring timer",
                          icon: Clock,
                        },
                        {
                          id: "webhook",
                          label: "Inbound Webhook",
                          desc: "Trigger from any signed HTTP POST",
                          icon: Webhook,
                        },
                        {
                          id: "source_control_event",
                          label: "Source Control Event",
                          desc: "GitHub, GitLab, or Azure DevOps",
                          icon: GitBranch,
                        },
                      ] as const
                    ).map((opt) => {
                      const Icon = opt.icon;
                      const active = triggerType === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setTriggerType(opt.id);
                            if (
                              opt.id === "source_control_event" &&
                              webhookProvider === "generic"
                            ) {
                              setWebhookProvider("github");
                              setTestEventType(WEBHOOK_SAMPLE_PAYLOADS.github.eventType);
                              setTestPayloadJson(WEBHOOK_SAMPLE_PAYLOADS.github.payload);
                            }
                          }}
                          className={cn(
                            "rounded-lg border p-2.5 text-left transition-colors",
                            active
                              ? "border-primary bg-primary/10 text-foreground"
                              : "border-border bg-card/40 text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <div className="flex items-center gap-1.5 text-xs font-medium">
                            <Icon className={cn("h-3.5 w-3.5", active && "text-primary")} />
                            {opt.label}
                          </div>
                          <p className="text-[11px] text-muted-foreground mt-0.5">{opt.desc}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">Name *</label>
                    <Input
                      value={name}
                      aria-invalid={invalidField === "name" || undefined}
                      className={cn(
                        "h-8 text-xs",
                        invalidField === "name" &&
                          "border-destructive focus-visible:ring-destructive",
                      )}
                      onChange={(e) => {
                        setName(e.target.value);
                        if (invalidField === "name") {
                          setInvalidField(null);
                          setModalError(null);
                        }
                      }}
                      placeholder={
                        isWebhookForm
                          ? "e.g. Auto-Review Opened PRs"
                          : "e.g. Nightly Test Suite Audit"
                      }
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <label className="text-xs font-medium text-foreground">Description</label>
                    <Input
                      value={description}
                      title={description || undefined}
                      className="h-8 text-xs"
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="Optional summary"
                    />
                  </div>
                </div>

                {/* Trigger-Specific Section: Cron Builder OR Webhook Config */}
                {!isWebhookForm ? (
                  <div className="rounded-lg border border-border bg-card/50 p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-semibold text-foreground">
                        Schedule Builder
                      </label>
                      <span className="text-[11px] font-mono text-muted-foreground">
                        {effectiveCron}
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {(
                        [
                          { id: "interval", label: "Every N min" },
                          { id: "hourly", label: "Hourly" },
                          { id: "daily", label: "Daily" },
                          { id: "weekly", label: "Weekly" },
                          { id: "monthly", label: "Monthly" },
                          { id: "custom", label: "Custom Cron" },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setBuilderMode(m.id);
                            if (m.id === "custom") {
                              setCustomCron(effectiveCron);
                            }
                          }}
                          className={cn(
                            "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                            builderMode === m.id
                              ? "border-primary bg-primary/15 text-primary"
                              : "border-border bg-background text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {builderMode === "interval" && (
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">Interval</label>
                          <SearchableConfigSelect
                            value={String(intervalMinutes)}
                            choices={intervalOptions}
                            optionName="Interval"
                            triggerClassName="h-8 text-xs"
                            onChange={(v) => setIntervalMinutes(Number.parseInt(v, 10) || 15)}
                            ariaLabel="Interval minutes"
                          />
                        </div>
                      )}

                      {(builderMode === "daily" ||
                        builderMode === "weekly" ||
                        builderMode === "monthly") && (
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">Hour</label>
                          <SearchableConfigSelect
                            value={String(cronHour)}
                            choices={hourOptions}
                            optionName="Hour"
                            triggerClassName="h-8 text-xs"
                            onChange={(v) => setCronHour(Number.parseInt(v, 10) || 0)}
                            ariaLabel="Schedule hour"
                          />
                        </div>
                      )}

                      {(builderMode === "hourly" ||
                        builderMode === "daily" ||
                        builderMode === "weekly" ||
                        builderMode === "monthly") && (
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">Minute</label>
                          <SearchableConfigSelect
                            value={String(cronMinute)}
                            choices={minuteOptions}
                            optionName="Minute"
                            triggerClassName="h-8 text-xs"
                            onChange={(v) => setCronMinute(Number.parseInt(v, 10) || 0)}
                            ariaLabel="Schedule minute"
                          />
                        </div>
                      )}

                      {builderMode === "monthly" && (
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            Day of Month
                          </label>
                          <SearchableConfigSelect
                            value={String(cronDom)}
                            choices={domOptions}
                            optionName="Day of Month"
                            triggerClassName="h-8 text-xs"
                            onChange={(v) => setCronDom(Number.parseInt(v, 10) || 1)}
                            ariaLabel="Day of month"
                          />
                        </div>
                      )}

                      {builderMode === "custom" && (
                        <div className="sm:col-span-2 space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            5-Field Cron Expression (min hour dom mon dow)
                          </label>
                          <Input
                            value={customCron}
                            aria-invalid={invalidField === "cron" || undefined}
                            onChange={(e) => {
                              setCustomCron(e.target.value);
                              if (invalidField === "cron") {
                                setInvalidField(null);
                                setModalError(null);
                              }
                            }}
                            placeholder="0 9 * * 1-5"
                            className={cn(
                              "h-8 font-mono text-xs",
                              invalidField === "cron" &&
                                "border-destructive focus-visible:ring-destructive",
                            )}
                          />
                        </div>
                      )}

                      <div className="space-y-1">
                        <label className="text-[11px] text-muted-foreground">Timezone</label>
                        <SearchableConfigSelect
                          value={timezone}
                          choices={timezoneOptions}
                          optionName="Timezone"
                          triggerClassName="h-8 text-xs"
                          onChange={setTimezone}
                          ariaLabel="Timezone"
                        />
                      </div>
                    </div>

                    {builderMode === "weekly" && (
                      <div className="space-y-1">
                        <label className="text-[11px] text-muted-foreground">Days of Week</label>
                        <div className="flex flex-wrap gap-1.5">
                          {WEEKDAYS.map((day) => {
                            const active = cronWeekdays.includes(day.value);
                            return (
                              <button
                                key={day.value}
                                type="button"
                                onClick={() =>
                                  setCronWeekdays((prev) =>
                                    prev.includes(day.value)
                                      ? prev.length > 1
                                        ? prev.filter((d) => d !== day.value)
                                        : prev
                                      : [...prev, day.value],
                                  )
                                }
                                className={cn(
                                  "rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                                  active
                                    ? "border-primary bg-primary text-primary-foreground"
                                    : "border-border bg-background text-muted-foreground hover:text-foreground",
                                )}
                              >
                                {day.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {cronPreview && (
                      <div
                        className={cn(
                          "rounded-md px-2.5 py-2 text-[11px]",
                          cronPreview.valid
                            ? "bg-muted/50 text-muted-foreground"
                            : "bg-destructive/10 text-destructive",
                        )}
                      >
                        {cronPreview.valid ? (
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="font-medium text-foreground">
                              {cronPreview.description} ({timezone})
                            </span>
                            <span className="flex flex-wrap gap-1.5">
                              {cronPreview.nextRuns.map((iso) => (
                                <span
                                  key={iso}
                                  className="rounded bg-background px-1.5 py-0.5 border border-border"
                                >
                                  {formatDateTime(iso)}
                                </span>
                              ))}
                            </span>
                          </div>
                        ) : (
                          <span>{cronPreview.error || "Invalid cron expression"}</span>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {/* Webhook Endpoint & Signing Secret */}
                    <div className="rounded-lg border border-border bg-card/50 p-3 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                          <Webhook className="h-3.5 w-3.5 text-primary" />
                          Webhook Endpoint & Signing Secret
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {signatureHeaderHint(webhookProvider)}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div className="sm:col-span-2 space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            Webhook Provider
                          </label>
                          <SearchableConfigSelect
                            value={webhookProvider}
                            choices={WEBHOOK_PROVIDER_OPTIONS}
                            optionName="Webhook Provider"
                            triggerClassName="h-8 text-xs"
                            onChange={(v) => {
                              const next = normalizeWebhookProvider(v);
                              setWebhookProvider(next);
                              setTestEventType(WEBHOOK_SAMPLE_PAYLOADS[next].eventType);
                              setTestPayloadJson(WEBHOOK_SAMPLE_PAYLOADS[next].payload);
                            }}
                            ariaLabel="Webhook provider"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            Rate Limit (req/min)
                          </label>
                          <Input
                            type="number"
                            min={1}
                            max={1000}
                            aria-label="Rate limit per minute"
                            value={rateLimitPerMinute}
                            onChange={(e) =>
                              setRateLimitPerMinute(
                                Number.parseInt(e.target.value, 10) || 30,
                              )
                            }
                            className="h-8 text-xs font-mono"
                          />
                        </div>
                      </div>

                      {/* Copyable Webhook URL */}
                      <div className="space-y-1">
                        <label className="text-[11px] text-muted-foreground">
                          Inbound Webhook URL
                        </label>
                        {editingWebhookUrl ? (
                          <div className="flex items-center gap-2">
                            <Input
                              readOnly
                              aria-label="Webhook endpoint URL"
                              value={editingWebhookUrl}
                              className="h-8 text-xs font-mono bg-muted/40"
                            />
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 shrink-0"
                              onClick={() => void copyText("modal-url", editingWebhookUrl)}
                            >
                              {copiedKey === "modal-url" ? (
                                <>
                                  <Check className="h-3.5 w-3.5 mr-1 text-emerald-500" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3.5 w-3.5 mr-1" />
                                  Copy URL
                                </>
                              )}
                            </Button>
                          </div>
                        ) : (
                          <div className="rounded-md border border-dashed border-border bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground">
                            Endpoint URL (
                            <code className="font-mono text-foreground">
                              POST /api/webhooks/whk_…
                            </code>
                            ) and an encrypted HMAC-SHA256 signing secret will be generated
                            automatically when you save.
                          </div>
                        )}
                      </div>

                      {/* Signing Secret Management */}
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="text-[11px] text-muted-foreground flex items-center gap-1.5">
                            <KeyRound className="h-3 w-3 text-emerald-500" />
                            Signing Secret
                            {editingAutomation?.hasWebhookSecret && (
                              <Badge variant="secondary" className="text-[10px] font-mono">
                                {editingAutomation.webhookSecretPreview || "Configured"}
                              </Badge>
                            )}
                          </label>
                          {editingId && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs"
                              disabled={rotatingSecret}
                              onClick={() => void handleRotateSecret()}
                            >
                              {rotatingSecret ? (
                                <Loader2 className="h-3 w-3 animate-spin mr-1" />
                              ) : (
                                <RotateCw className="h-3 w-3 mr-1" />
                              )}
                              Rotate Secret
                            </Button>
                          )}
                        </div>

                        {rotatedSecretOnce && (
                          <div className="rounded-md border border-success/40 bg-success/10 p-2.5 space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-medium text-success">
                                {t("automations.rotateSecretGenerated")}
                              </span>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="h-6 text-[11px] border-success/50 bg-background text-success hover:bg-success/15 hover:text-success"
                                onClick={() => void copyText("rotated-secret", rotatedSecretOnce)}
                              >
                                {copiedKey === "rotated-secret" ? (
                                  <>
                                    <Check className="h-3 w-3 mr-1 text-success" />
                                    Copied
                                  </>
                                ) : (
                                  <>
                                    <Copy className="h-3 w-3 mr-1" />
                                    Copy Secret
                                  </>
                                )}
                              </Button>
                            </div>
                            <code className="block break-all rounded bg-background/80 px-2 py-1 text-[11px] font-mono text-foreground border border-border">
                              {rotatedSecretOnce}
                            </code>
                            <p className="text-[10px] leading-snug text-muted-foreground">
                              {t("automations.rotateSecretNote")}
                            </p>
                          </div>
                        )}

                        <div className="relative">
                          <Input
                            type={showWebhookSecretInput ? "text" : "password"}
                            aria-label="Custom webhook signing secret"
                            className="h-8 text-xs font-mono pr-8"
                            placeholder={
                              editingId
                                ? "Optional: enter custom secret before clicking Rotate Secret or Save"
                                : "Optional: leave blank to auto-generate whsec_… secret"
                            }
                            value={webhookSecretInput}
                            onChange={(e) => setWebhookSecretInput(e.target.value)}
                          />
                          <button
                            type="button"
                            aria-label={
                              showWebhookSecretInput ? "Hide webhook secret" : "Show webhook secret"
                            }
                            onClick={() => setShowWebhookSecretInput((s) => !s)}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                          >
                            {showWebhookSecretInput ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Event & Payload Filter Rules */}
                    <div className="rounded-lg border border-border bg-card/50 p-3 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                          <Filter className="h-3.5 w-3.5 text-primary" />
                          Event & Payload Filters
                        </span>
                        <button
                          type="button"
                          onClick={handleClearFilters}
                          className="text-[11px] text-muted-foreground hover:text-foreground"
                        >
                          Clear Filters
                        </button>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {WEBHOOK_FILTER_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => handleApplyFilterPreset(preset.id)}
                            className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary/50 hover:text-foreground transition-colors"
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            Event Types (comma-separated)
                          </label>
                          <Input
                            aria-label="Filter event types"
                            value={filterEventTypesCsv}
                            onChange={(e) => setFilterEventTypesCsv(e.target.value)}
                            placeholder="e.g. pull_request, issues"
                            className="h-8 text-xs font-mono"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            Actions (comma-separated)
                          </label>
                          <Input
                            aria-label="Filter actions"
                            value={filterActionsCsv}
                            onChange={(e) => setFilterActionsCsv(e.target.value)}
                            placeholder="e.g. opened, labeled"
                            className="h-8 text-xs font-mono"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            Branches (comma-separated)
                          </label>
                          <Input
                            aria-label="Filter branches"
                            value={filterBranchesCsv}
                            onChange={(e) => setFilterBranchesCsv(e.target.value)}
                            placeholder="e.g. main, release/*"
                            className="h-8 text-xs font-mono"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] text-muted-foreground">
                            Labels (comma-separated)
                          </label>
                          <Input
                            aria-label="Filter labels"
                            value={filterLabelsCsv}
                            onChange={(e) => setFilterLabelsCsv(e.target.value)}
                            placeholder="e.g. bug, auto-triage"
                            className="h-8 text-xs font-mono"
                          />
                        </div>
                      </div>

                      {/* Custom JSON Path Rules */}
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-medium text-muted-foreground">
                            Payload JSON Field Rules ({filterRules.length})
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[11px]"
                            onClick={() =>
                              setFilterRules((prev) => [
                                ...prev,
                                { path: "", operator: "equals", value: "" },
                              ])
                            }
                          >
                            <Plus className="h-3 w-3 mr-1" />
                            Add Rule
                          </Button>
                        </div>

                        {filterRules.map((rule, idx) => (
                          <div
                            key={idx}
                            className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center"
                          >
                            <div className="sm:col-span-4">
                              <Input
                                aria-label={`Rule ${idx + 1} path`}
                                placeholder="e.g. pull_request.draft"
                                value={rule.path}
                                onChange={(e) =>
                                  setFilterRules((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, path: e.target.value } : r,
                                    ),
                                  )
                                }
                                className="h-8 text-xs font-mono"
                              />
                            </div>
                            <div className="sm:col-span-3">
                              <SearchableConfigSelect
                                value={rule.operator}
                                choices={RULE_OPERATOR_OPTIONS}
                                optionName="Operator"
                                triggerClassName="h-8 text-xs"
                                onChange={(op) =>
                                  setFilterRules((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, operator: op } : r,
                                    ),
                                  )
                                }
                                ariaLabel={`Rule ${idx + 1} operator`}
                              />
                            </div>
                            <div className="sm:col-span-4">
                              <Input
                                aria-label={`Rule ${idx + 1} value`}
                                placeholder={
                                  rule.operator === "exists" ? "(not required)" : "expected value"
                                }
                                disabled={rule.operator === "exists"}
                                value={rule.value ?? ""}
                                onChange={(e) =>
                                  setFilterRules((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, value: e.target.value } : r,
                                    ),
                                  )
                                }
                                className="h-8 text-xs font-mono"
                              />
                            </div>
                            <div className="sm:col-span-1 flex justify-end">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-muted-foreground hover:text-destructive"
                                aria-label={`Remove rule ${idx + 1}`}
                                onClick={() =>
                                  setFilterRules((prev) => prev.filter((_, i) => i !== idx))
                                }
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Test Webhook Dry-Run Preview */}
                    <div className="rounded-lg border border-border bg-card/50 p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setShowTestWebhook((s) => !s)}
                          className="flex items-center gap-1.5 text-xs font-semibold text-foreground"
                        >
                          {showTestWebhook ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          <FlaskConical className="h-3.5 w-3.5 text-primary" />
                          Test Webhook (Dry-Run Preview)
                        </button>
                        {showTestWebhook && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            disabled={testingWebhook}
                            onClick={() => void handleRunTestWebhook()}
                          >
                            {testingWebhook ? (
                              <Loader2 className="h-3 w-3 animate-spin mr-1" />
                            ) : (
                              <Play className="h-3 w-3 mr-1" />
                            )}
                            Run Test Webhook
                          </Button>
                        )}
                      </div>

                      {showTestWebhook && (
                        <div className="space-y-2.5 pt-1">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <div className="space-y-1">
                              <label className="text-[11px] text-muted-foreground">
                                Simulated Event Type Header
                              </label>
                              <Input
                                aria-label="Test webhook event type"
                                value={testEventType}
                                onChange={(e) => setTestEventType(e.target.value)}
                                placeholder="e.g. pull_request"
                                className="h-8 text-xs font-mono"
                              />
                            </div>
                            <div className="flex items-end">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-8 text-xs"
                                onClick={() => {
                                  const sample = WEBHOOK_SAMPLE_PAYLOADS[webhookProvider];
                                  setTestEventType(sample.eventType);
                                  setTestPayloadJson(sample.payload);
                                }}
                              >
                                Load {formatProviderLabel(webhookProvider)} Sample Payload
                              </Button>
                            </div>
                          </div>

                          <div className="space-y-1">
                            <label className="text-[11px] text-muted-foreground">
                              Sample JSON Payload
                            </label>
                            <Textarea
                              rows={4}
                              aria-label="Test webhook payload JSON"
                              value={testPayloadJson}
                              onChange={(e) => setTestPayloadJson(e.target.value)}
                              className="font-mono text-[11px]"
                            />
                          </div>

                          {testError && (
                            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                              {testError}
                            </div>
                          )}

                          {testResult && (
                            <div className="rounded-md border border-border bg-background p-3 space-y-2 text-xs">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge
                                  variant="outline"
                                  className={cn(
                                    "text-[10px]",
                                    testResult.validPayload
                                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-500"
                                      : "border-destructive/40 bg-destructive/10 text-destructive",
                                  )}
                                >
                                  {testResult.validPayload ? "Valid JSON" : "Invalid Payload"}
                                </Badge>
                                <Badge
                                  variant="outline"
                                  className={cn(
                                    "text-[10px]",
                                    testResult.matchedFilter
                                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-500"
                                      : "border-amber-500/40 bg-amber-500/10 text-amber-500",
                                  )}
                                >
                                  {testResult.matchedFilter ? "Filter Matched" : "Filtered Out"}
                                </Badge>
                                {testResult.detectedEventType && (
                                  <span className="text-[11px] font-mono text-muted-foreground">
                                    Event: {testResult.detectedEventType}
                                  </span>
                                )}
                              </div>

                              {testResult.error && (
                                <p className="text-destructive text-[11px]">{testResult.error}</p>
                              )}
                              {testResult.filterReason && (
                                <p className="text-amber-500 text-[11px]">
                                  Filter note: {testResult.filterReason}
                                </p>
                              )}
                              {testResult.wouldSkipPausedProject && (
                                <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-500 flex items-center gap-1.5">
                                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                                  Target project is {testResult.projectLifecycleStatus || "paused"} —
                                  live deliveries will be logged as{" "}
                                  <code className="font-mono">skipped_project_paused</code>.
                                </div>
                              )}

                              {testResult.renderedPrompt && (
                                <div className="space-y-1">
                                  <span className="text-[11px] font-medium text-muted-foreground">
                                    Rendered Prompt Preview
                                  </span>
                                  <pre className="rounded bg-muted/60 p-2 text-[11px] whitespace-pre-wrap font-mono text-foreground">
                                    {testResult.renderedPrompt}
                                  </pre>
                                </div>
                              )}

                              {testResult.missingVariables.length > 0 && (
                                <p className="text-[11px] text-amber-500">
                                  Missing template variables:{" "}
                                  {testResult.missingVariables.join(", ")}
                                </p>
                              )}

                              {Object.keys(testResult.extractedVariables).length > 0 && (
                                <div className="flex flex-wrap gap-1 pt-0.5">
                                  {Object.entries(testResult.extractedVariables)
                                    .slice(0, 8)
                                    .map(([k, v]) => (
                                      <span
                                        key={k}
                                        className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground"
                                      >
                                        {k}={v}
                                      </span>
                                    ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Target, execution, and delivery options */}
                <div className="rounded-lg border border-border bg-card/50 p-3 space-y-2.5">
                  <span className="text-xs font-semibold text-foreground">
                    Target &amp; Delivery
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-start">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Project {executionMode === "enqueue_task" ? "*" : ""}
                      </label>
                      <SearchableConfigSelect
                        value={selectedProjectId}
                        choices={projectOptions}
                        optionName="Project"
                        triggerClassName={cn(
                          "h-8 text-xs",
                          invalidField === "project" &&
                            "border-destructive focus:ring-destructive",
                        )}
                        onChange={(v) => {
                          setSelectedProjectId(v);
                          if (invalidField === "project") {
                            setInvalidField(null);
                            setModalError(null);
                          }
                        }}
                        ariaLabel="Target project"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Target Action
                      </label>
                      <SearchableConfigSelect
                        value={executionMode}
                        choices={executionModeOptions}
                        optionName="Target Action"
                        triggerClassName="h-8 text-xs"
                        onChange={(v) => setExecutionMode(normalizeExecutionMode(v))}
                        ariaLabel="Target action"
                      />
                    </div>
                    <div className="space-y-1">
                      {executionMode === "enqueue_task" ? (
                        <>
                          <label className="text-xs font-medium text-foreground">
                            Queued Task Type
                          </label>
                          <SearchableConfigSelect
                            value={queuedTaskMode}
                            choices={[
                              { value: "prompt", name: "Single Agent Prompt" },
                              { value: "teamwork", name: "Teamwork Mission Preset" },
                            ]}
                            optionName="Queued Task Type"
                            triggerClassName="h-8 text-xs"
                            onChange={(v) =>
                              setQueuedTaskMode(v === "teamwork" ? "teamwork" : "prompt")
                            }
                            ariaLabel="Queued task type"
                          />
                        </>
                      ) : executionMode === "teamwork" ? (
                        <>
                          <label className="text-xs font-medium text-foreground">
                            Teamwork Preset
                          </label>
                          <SearchableConfigSelect
                            value={teamPresetId}
                            choices={presetOptions}
                            optionName="Teamwork Preset"
                            triggerClassName="h-8 text-xs"
                            onChange={setTeamPresetId}
                            ariaLabel="Teamwork preset"
                          />
                        </>
                      ) : (
                        <>
                          <label className="text-xs font-medium text-foreground">Agent</label>
                          <SearchableConfigSelect
                            value={agentConnectionId}
                            choices={agentOptions}
                            optionName="Agent"
                            triggerClassName="h-8 text-xs"
                            onChange={setAgentConnectionId}
                            ariaLabel="Agent"
                          />
                        </>
                      )}
                    </div>

                    {showModelThinkingSelectors && (
                      <>
                        <div className="space-y-1">
                          <label className="text-xs font-medium text-foreground">Model</label>
                          <SearchableConfigSelect
                            ariaLabel="Model"
                            optionName={modelConfigOption?.name || "Model"}
                            optionId={modelConfigOption?.id}
                            optionCategory={modelConfigOption?.category ?? "model"}
                            choices={modelConfigChoices}
                            value={modelConfigValue}
                            triggerClassName="h-8 text-xs"
                            emptyOptionLabel={
                              isProbingConfig && modelConfigChoices.length === 0
                                ? "Loading models…"
                                : modelEmptyOptionLabel
                            }
                            alwaysShowSearch
                            onChange={(v) =>
                              setConfigOptions((prev) =>
                                updateModelThinkingConfigOption(
                                  prev,
                                  "model",
                                  modelConfigKey,
                                  v,
                                ),
                              )
                            }
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-xs font-medium text-foreground">
                            Thinking Level
                          </label>
                          <SearchableConfigSelect
                            ariaLabel="Thinking level"
                            optionName="Thinking Level"
                            triggerClassName="h-8 text-xs"
                            choices={thinkingConfigChoices}
                            value={thoughtConfigValue}
                            emptyOptionLabel={thinkingEmptyOptionLabel}
                            onChange={(v) =>
                              setConfigOptions((prev) =>
                                updateModelThinkingConfigOption(
                                  prev,
                                  "thinking",
                                  thoughtConfigKey,
                                  v,
                                ),
                              )
                            }
                          />
                        </div>
                      </>
                    )}

                    {executionMode === "enqueue_task" && (
                      <div className="space-y-1">
                        {queuedTaskMode === "teamwork" ? (
                          <>
                            <label className="text-xs font-medium text-foreground">
                              Teamwork Preset
                            </label>
                            <SearchableConfigSelect
                              value={teamPresetId}
                              choices={presetOptions}
                              optionName="Teamwork Preset"
                              triggerClassName="h-8 text-xs"
                              onChange={setTeamPresetId}
                              ariaLabel="Queued task teamwork preset"
                            />
                          </>
                        ) : (
                          <>
                            <label className="text-xs font-medium text-foreground">
                              Agent
                            </label>
                            <SearchableConfigSelect
                              value={agentConnectionId}
                              choices={agentOptions}
                              optionName="Agent"
                              triggerClassName="h-8 text-xs"
                              onChange={setAgentConnectionId}
                              ariaLabel="Queued task agent"
                            />
                          </>
                        )}
                      </div>
                    )}

                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Working Directory Override
                      </label>
                      <Input
                        value={workingDir}
                        onChange={(e) => setWorkingDir(e.target.value)}
                        placeholder="Optional (defaults to project directory)"
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Remote Worker Target
                      </label>
                      <SearchableConfigSelect
                        value={targetNodeId}
                        choices={workerOptions}
                        optionName="Remote Worker"
                        triggerClassName="h-8 text-xs"
                        onChange={setTargetNodeId}
                        ariaLabel="Remote worker target"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Permission Policy
                      </label>
                      <SearchableConfigSelect
                        value={permissionPolicy}
                        choices={permissionOptions}
                        optionName="Permission Policy"
                        triggerClassName="h-8 text-xs"
                        onChange={setPermissionPolicy}
                        ariaLabel="Permission policy"
                      />
                    </div>
                    <div className="space-y-1 text-xs text-foreground">
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={useWorktree}
                          onChange={(e) => setUseWorktree(e.target.checked)}
                        />
                        Run in isolated git worktree
                      </label>
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={notifyOnCompletion}
                          onChange={(e) => setNotifyOnCompletion(e.target.checked)}
                        />
                        Notify on completion
                      </label>
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={notifyOnFailure}
                          onChange={(e) => setNotifyOnFailure(e.target.checked)}
                        />
                        Notify on failure
                      </label>
                    </div>
                  </div>

                  {executionMode === "enqueue_task" && (
                    <p className="text-[11px] text-muted-foreground rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                      Enqueued tasks are added to the selected project&apos;s Mission Control Task
                      Queue and respect its concurrency, auto-run, and lifecycle pause settings.
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-foreground">
                      Prompt Template *
                    </label>
                    <div className="flex flex-wrap gap-1">
                      {SCHEDULE_TEMPLATE_VARIABLES.map((v) => (
                        <button
                          key={v.token}
                          type="button"
                          onClick={() =>
                            setPromptTemplate((prev) =>
                              prev ? `${prev} ${v.token}` : v.token,
                            )
                          }
                          className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground hover:text-foreground"
                          title={v.label}
                        >
                          {v.token}
                        </button>
                      ))}
                    </div>
                  </div>
                  {isWebhookForm && (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[10px] text-muted-foreground mr-1">Event vars:</span>
                      {EVENT_TEMPLATE_VARIABLES.map((v) => (
                        <button
                          key={v.token}
                          type="button"
                          onClick={() =>
                            setPromptTemplate((prev) =>
                              prev ? `${prev} ${v.token}` : v.token,
                            )
                          }
                          className="rounded border border-primary/30 bg-primary/5 px-1.5 py-0.5 text-[10px] font-mono text-primary hover:bg-primary/15"
                          title={v.label}
                        >
                          {v.token}
                        </button>
                      ))}
                    </div>
                  )}
                  <Textarea
                    rows={3}
                    value={promptTemplate}
                    aria-invalid={invalidField === "prompt" || undefined}
                    className={cn(
                      invalidField === "prompt" &&
                        "border-destructive focus-visible:ring-destructive",
                    )}
                    onChange={(e) => {
                      setPromptTemplate(e.target.value);
                      if (invalidField === "prompt") {
                        setInvalidField(null);
                        setModalError(null);
                      }
                    }}
                    placeholder={
                      isWebhookForm
                        ? "Review {{event.type}} #{{event.number}} ({{event.title}}) on {{event.branch}}: {{event.url}}"
                        : "Run tests for {{project}} on {{date}}, summarize any failures, and propose fixes."
                    }
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
                <Button type="button" variant="outline" size="sm" onClick={closeModal}>
                  Cancel
                </Button>
                <Button type="button" size="sm" onClick={() => void handleSave()} disabled={saving}>
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
                  {editingId ? "Save Changes" : "Create Automation"}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Run History & Delivery Logs Modal (portaled at z-[60]) */}
      {historyAutomation &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setHistoryAutomation(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`History for ${historyAutomation.name}`}
              className="w-full max-w-3xl max-h-[84vh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden"
            >
              <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                <div className="min-w-0">
                  <h4 className="text-sm font-semibold text-foreground truncate">
                    {historyTab === "deliveries" ? "Webhook Deliveries" : "Run History"} —{" "}
                    {historyAutomation.name}
                  </h4>
                  <p className="text-xs text-muted-foreground font-mono truncate">
                    {isWebhookTrigger(historyAutomation.triggerType)
                      ? `${formatTriggerLabel(historyAutomation.triggerType)} · ${formatProviderLabel(historyAutomation.webhookProvider)}${historyAutomation.webhookTriggerId ? ` · /api/webhooks/${historyAutomation.webhookTriggerId}` : ""}`
                      : `${historyAutomation.cronExpression} (${historyAutomation.timezone})`}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={() => void loadHistoryData(historyAutomation)}
                    aria-label="Refresh history"
                  >
                    <RefreshCw
                      className={cn(
                        "h-3.5 w-3.5",
                        (loadingRuns || loadingDeliveries) && "animate-spin",
                      )}
                    />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={() => setHistoryAutomation(null)}
                    aria-label="Close history modal"
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              </div>

              {isWebhookTrigger(historyAutomation.triggerType) && (
                <div className="flex items-center gap-1 border-b border-border px-5 py-2 bg-card/40">
                  <button
                    type="button"
                    onClick={() => setHistoryTab("deliveries")}
                    className={cn(
                      "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                      historyTab === "deliveries"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Deliveries ({deliveries.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setHistoryTab("runs")}
                    className={cn(
                      "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                      historyTab === "runs"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Runs ({runs.length})
                  </button>
                </div>
              )}

              <div className="flex-1 overflow-y-auto p-5 space-y-2.5">
                {historyTab === "deliveries" &&
                isWebhookTrigger(historyAutomation.triggerType) ? (
                  loadingDeliveries ? (
                    <div className="py-8 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Loading webhook deliveries…
                    </div>
                  ) : deliveries.length === 0 ? (
                    <div className="py-8 text-center text-xs text-muted-foreground">
                      No webhook deliveries received yet. Send a signed POST request to the
                      endpoint URL or use Test Webhook in the Edit modal.
                    </div>
                  ) : (
                    deliveries.map((del) => {
                      const isExpanded = expandedDeliveryId === del.id;
                      return (
                        <div
                          key={del.id}
                          className="rounded-lg border border-border bg-card p-3 space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedDeliveryId(isExpanded ? null : del.id)
                                }
                                aria-label={`Toggle delivery details ${del.id}`}
                                className="inline-flex items-center text-muted-foreground hover:text-foreground"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                )}
                              </button>
                              <Badge
                                variant="outline"
                                className={cn(
                                  "text-[10px] px-1.5 py-0",
                                  deliveryStatusBadgeClass(del.status),
                                )}
                              >
                                {formatDeliveryStatusLabel(del.status)}
                              </Badge>
                              <Badge variant="outline" className="text-[10px] font-mono px-1.5 py-0">
                                HTTP {del.httpStatus}
                              </Badge>
                              {del.eventType && (
                                <Badge variant="secondary" className="text-[10px] font-mono px-1.5 py-0">
                                  {del.eventType}
                                </Badge>
                              )}
                              <span className="text-[11px] text-muted-foreground">
                                {formatDateTime(del.receivedAt)}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              {del.queuedTaskId && (
                                <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                                  <ListTodo className="h-3 w-3 mr-1" />
                                  Queued Task
                                </Badge>
                              )}
                              {del.sessionId && onOpenSession && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="h-7 text-xs"
                                  onClick={() => {
                                    setHistoryAutomation(null);
                                    onOpenSession(del.sessionId!);
                                  }}
                                >
                                  <ExternalLink className="h-3 w-3 mr-1" />
                                  Open Session
                                </Button>
                              )}
                            </div>
                          </div>

                          {del.reason && (
                            <p
                              className={cn(
                                "text-xs whitespace-pre-wrap",
                                del.status === "skipped_project_paused" ||
                                  del.status === "skipped_disabled"
                                  ? "text-amber-500"
                                  : del.status.startsWith("rejected") || del.status === "failed"
                                    ? "text-destructive"
                                    : "text-muted-foreground",
                              )}
                            >
                              {del.reason}
                            </p>
                          )}

                          {isExpanded && (
                            <div className="space-y-2 border-t border-border pt-2 text-[11px]">
                              {del.deliveryId && (
                                <div className="text-muted-foreground">
                                  Delivery ID:{" "}
                                  <code className="font-mono text-foreground">
                                    {del.deliveryId}
                                  </code>
                                </div>
                              )}
                              {del.resolvedPrompt && (
                                <div className="space-y-1">
                                  <div className="font-medium text-muted-foreground">
                                    Resolved Prompt
                                  </div>
                                  <pre className="rounded bg-muted/60 p-2 font-mono whitespace-pre-wrap text-foreground">
                                    {del.resolvedPrompt}
                                  </pre>
                                </div>
                              )}
                              {del.payloadPreview && (
                                <div className="space-y-1">
                                  <div className="font-medium text-muted-foreground">
                                    Payload Preview
                                  </div>
                                  <pre className="rounded bg-muted/60 p-2 font-mono whitespace-pre-wrap max-h-40 overflow-y-auto text-foreground">
                                    {del.payloadPreview}
                                  </pre>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )
                ) : loadingRuns ? (
                  <div className="py-8 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Loading run history…
                  </div>
                ) : runs.length === 0 ? (
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    No runs recorded yet. Click &ldquo;Run Now&rdquo; to trigger an immediate run.
                  </div>
                ) : (
                  runs.map((run) => (
                    <div
                      key={run.id}
                      className="rounded-lg border border-border bg-card p-3 space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          {run.status === "completed" ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                          ) : run.status === "failed" ? (
                            <XCircle className="h-3.5 w-3.5 text-destructive" />
                          ) : (
                            <Loader2 className="h-3.5 w-3.5 text-info animate-spin" />
                          )}
                          <Badge
                            variant="outline"
                            className={cn(
                              "text-[10px] capitalize px-1.5 py-0",
                              statusBadgeClass(run.status),
                            )}
                          >
                            {run.status}
                          </Badge>
                          <Badge variant="outline" className="text-[10px] capitalize px-1.5 py-0">
                            {run.trigger}
                          </Badge>
                          <span
                            className="text-[11px] text-muted-foreground tabular-nums"
                            title={run.startedAt}
                          >
                            {formatDateTimeSeconds(run.startedAt)}
                          </span>
                          {run.sessionId && (
                            <span
                              className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                              title={run.sessionId}
                            >
                              {t("automations.sessionLabel", {
                                id: shortSessionId(run.sessionId),
                              })}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {run.queuedTaskId && (
                            <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                              <ListTodo className="h-3 w-3 mr-1" />
                              Queued Task
                            </Badge>
                          )}
                          {run.sessionId && onOpenSession && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs"
                              onClick={() => {
                                setHistoryAutomation(null);
                                onOpenSession(run.sessionId!);
                              }}
                            >
                              <ExternalLink className="h-3 w-3 mr-1" />
                              Open Session
                            </Button>
                          )}
                        </div>
                      </div>
                      {run.outputSummary && (
                        <p className="text-xs text-foreground whitespace-pre-wrap">
                          {run.outputSummary}
                        </p>
                      )}
                      {run.error && (
                        <p className="text-xs text-destructive whitespace-pre-wrap">{run.error}</p>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
