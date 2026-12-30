import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  Cloud,
  FolderGit2,
  Laptop,
  Loader2,
  Pin,
  Plus,
  RotateCcw,
  Route,
  Server,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentConnection,
  HostResourceSnapshot,
  Project,
  RemoteAgentSummary,
  SessionConfigOption,
  WorkerNode,
  WorkerNodeTelemetryStatus,
} from "../../types";
import {
  getHostResourceSnapshot,
  getWorkerNodesTelemetry,
  probeAgentConfigOptions,
  probeWorkerAgentConfigOptions,
  probeWorkerNode,
} from "../../api";
import {
  applyDraftConfigValues,
  buildDispatchTargetOverride,
  createDefaultDispatchTargetDraft,
  formatDispatchTargetSummary,
  isCloudAcpTransport,
  isDispatchOverrideActive,
  type CaptainDispatchDestination,
  type CaptainDispatchTargetDraft,
  type DispatchTargetTone,
} from "../../utils/captainDispatchTarget";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import UnifiedModelPicker from "../UnifiedModelPicker";

export interface CaptainDispatchResolvedContext {
  remoteAgents: RemoteAgentSummary[];
  configOptions: SessionConfigOption[];
}

export interface CaptainDispatchTargetControlProps {
  draft: CaptainDispatchTargetDraft;
  onDraftChange: (next: CaptainDispatchTargetDraft) => void;
  onResolvedContextChange?: (ctx: CaptainDispatchResolvedContext) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  currentProjectId?: string | null;
  currentProjectName?: string | null;
  isProjectScopedCaptain: boolean;
  agents: AgentConnection[];
  workerNodes: WorkerNode[];
  onManageAgents: () => void;
  teamworkEnabled?: boolean;
  disabled?: boolean;
}

export interface CaptainDispatchTargetChipProps {
  summary: string;
  tone: DispatchTargetTone;
  persistence: CaptainDispatchTargetDraft["persistence"];
  open: boolean;
  disabled?: boolean;
  onOpenEdit: () => void;
  onReset: () => void;
}

export interface CaptainProjectTargetChipProps {
  project: Project;
  persistence: CaptainDispatchTargetDraft["persistence"];
  disabled?: boolean;
  onTogglePersistence: () => void;
  onClear: () => void;
}

export function CaptainProjectTargetChip({
  project,
  persistence,
  disabled = false,
  onTogglePersistence,
  onClear,
}: CaptainProjectTargetChipProps) {
  const { t } = useTranslation("captain");
  const isPinned = persistence === "pinned";
  const scopeShortLabel = isPinned
    ? t("dispatchTarget.scope.pinnedBadge")
    : t("dispatchTarget.scope.nextBadge");
  const scopeFullLabel = isPinned
    ? t("dispatchTarget.scope.pinUntilCleared")
    : t("dispatchTarget.scope.nextMessageOnly");
  const accentColor = project.accent_color?.trim() || null;

  return (
    <div
      role="group"
      data-testid="captain-project-target-chip"
      data-project-target-chip="true"
      data-project-id={project.id}
      data-persistence={persistence}
      aria-label={t("projectTarget.chipAria", {
        name: project.name,
        scope: scopeFullLabel,
      })}
      title={t("projectTarget.chipTooltip", {
        name: project.name,
        scope: scopeFullLabel,
      })}
      className={cn(
        "inline-flex items-center h-6 rounded-lg border border-amber-500/40 bg-amber-500/12 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[11px] font-semibold max-w-full min-w-0 overflow-hidden transition-colors",
        disabled && "opacity-50",
      )}
    >
      <button
        type="button"
        data-testid="captain-project-target-scope-toggle"
        aria-label={t("projectTarget.chipScopeToggleAria", {
          name: project.name,
        })}
        aria-pressed={isPinned}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onTogglePersistence();
        }}
        title={t("projectTarget.chipTooltip", {
          name: project.name,
          scope: scopeFullLabel,
        })}
        className="inline-flex items-center gap-1.5 h-full pl-2 pr-1.5 min-w-0 max-w-full hover:bg-amber-500/15 dark:hover:bg-amber-500/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-500/50"
      >
        <span
          data-testid="captain-project-target-accent-dot"
          aria-hidden="true"
          className="h-2 w-2 rounded-full shrink-0 bg-amber-500"
          style={accentColor ? { backgroundColor: accentColor } : undefined}
        />
        <span className="truncate min-w-0">
          <span className="font-semibold">{project.name}</span>
          <span className="font-normal opacity-80"> · {scopeShortLabel}</span>
        </span>
        {isPinned && (
          <Pin className="h-2.5 w-2.5 shrink-0 opacity-85" aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        data-testid="captain-project-target-clear"
        aria-label={t("projectTarget.chipRemoveAria", { name: project.name })}
        title={t("projectTarget.chipRemoveTitle")}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onClear();
        }}
        className="inline-flex items-center justify-center h-full w-[22px] border-l border-amber-500/25 text-current opacity-80 hover:opacity-100 hover:bg-amber-500/20 transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-500/50"
      >
        <X className="h-2.5 w-2.5" />
      </button>
    </div>
  );
}

export function CaptainDispatchTargetChip({
  summary,
  tone,
  persistence,
  open,
  disabled = false,
  onOpenEdit,
  onReset,
}: CaptainDispatchTargetChipProps) {
  const { t } = useTranslation("captain");
  const scopeLabel =
    persistence === "pinned"
      ? t("dispatchTarget.scope.pinnedBadge")
      : t("dispatchTarget.scope.nextBadge");

  return (
    <div
      data-testid="captain-dispatch-target-active-chip"
      data-dispatch-target-chip="true"
      data-tone={tone}
      data-persistence={persistence}
      className={cn(
        "inline-flex items-center h-6 rounded-lg border border-cyan-500/40 bg-cyan-500/12 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 text-[11px] font-semibold max-w-full min-w-0 overflow-hidden transition-colors",
        disabled && "opacity-50",
      )}
    >
      <button
        type="button"
        data-testid="captain-dispatch-target-chip-edit"
        aria-label={t("dispatchTarget.triggerAriaActive", { summary })}
        aria-expanded={open}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onOpenEdit();
        }}
        title={`${summary} · ${scopeLabel}`}
        className="inline-flex items-center gap-1.5 h-full pl-2 pr-1.5 min-w-0 max-w-full hover:bg-cyan-500/15 dark:hover:bg-cyan-500/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-500/50"
      >
        <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate min-w-0">
          <span className="font-semibold">{summary}</span>
          <span className="font-normal opacity-80"> · {scopeLabel}</span>
        </span>
      </button>
      <button
        type="button"
        data-testid="captain-dispatch-target-clear"
        aria-label={t("dispatchTarget.clearAria")}
        title={t("dispatchTarget.clearTitle")}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onReset();
        }}
        className="inline-flex items-center justify-center h-full w-[22px] border-l border-cyan-500/25 text-current opacity-80 hover:opacity-100 hover:bg-cyan-500/20 transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-500/50"
      >
        <X className="h-2.5 w-2.5" />
      </button>
    </div>
  );
}

function formatPercent(val: number | null | undefined): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "0";
  return String(Math.round(val));
}

export default function CaptainDispatchTargetControl({
  draft,
  onDraftChange,
  onResolvedContextChange,
  open,
  onOpenChange,
  projects,
  currentProjectId = null,
  currentProjectName = null,
  isProjectScopedCaptain,
  agents,
  workerNodes,
  onManageAgents,
  teamworkEnabled = false,
  disabled = false,
}: CaptainDispatchTargetControlProps) {
  const { t } = useTranslation("captain");
  const containerRef = useRef<HTMLDivElement | null>(null);

  const enabledWorkerNodes = useMemo(
    () => workerNodes.filter((n) => n.enabled !== false),
    [workerNodes],
  );
  const localAgents = useMemo(
    () => agents.filter((a) => !isCloudAcpTransport(a.transport)),
    [agents],
  );
  const cloudAgents = useMemo(
    () => agents.filter((a) => isCloudAcpTransport(a.transport)),
    [agents],
  );

  // Live telemetry state (real backend data only)
  const [hostSnapshot, setHostSnapshot] = useState<HostResourceSnapshot | null>(
    null,
  );
  const [isLoadingHostTelemetry, setIsLoadingHostTelemetry] = useState(false);
  const [workerTelemetryById, setWorkerTelemetryById] = useState<
    Record<string, WorkerNodeTelemetryStatus>
  >({});
  const [isLoadingWorkerTelemetry, setIsLoadingWorkerTelemetry] =
    useState(false);

  // Local UI tab browsing state so inspecting empty Remote (0) or Cloud ACP (0) tabs
  // never mutates draft.destination into an invalid active override.
  const [viewedTab, setViewedTab] = useState<CaptainDispatchDestination>(
    draft.destination,
  );
  useEffect(() => {
    if (open) {
      setViewedTab(draft.destination);
    }
  }, [open, draft.destination]);

  // Cached probed remote agents & agent config options (transient errors are NOT permanently cached)
  const [remoteAgentsByNode, setRemoteAgentsByNode] = useState<
    Record<string, RemoteAgentSummary[]>
  >({});
  const [isLoadingRemoteAgents, setIsLoadingRemoteAgents] = useState(false);
  const [configOptionsByKey, setConfigOptionsByKey] = useState<
    Record<string, SessionConfigOption[]>
  >({});
  const [isLoadingConfigOptions, setIsLoadingConfigOptions] = useState(false);
  const failedWorkerProbesRef = useRef<Set<string>>(new Set());
  const failedConfigProbesRef = useRef<Set<string>>(new Set());

  // Reset transient probe failure markers each time the popover opens so failed probes retry cleanly.
  useEffect(() => {
    if (open) {
      failedWorkerProbesRef.current.clear();
      failedConfigProbesRef.current.clear();
    }
  }, [open]);

  const selectedProject = useMemo(() => {
    const pid = isProjectScopedCaptain ? currentProjectId : draft.projectId;
    if (!pid) return null;
    return projects.find((p) => p.id === pid) ?? null;
  }, [isProjectScopedCaptain, currentProjectId, draft.projectId, projects]);

  const targetWorkingDir = selectedProject?.working_dir ?? undefined;

  const selectedRemoteNode = useMemo(
    () =>
      draft.workerNodeId
        ? enabledWorkerNodes.find((n) => n.id === draft.workerNodeId) ?? null
        : null,
    [enabledWorkerNodes, draft.workerNodeId],
  );

  const activeRemoteAgents = useMemo(
    () =>
      draft.destination === "remote" && draft.workerNodeId
        ? remoteAgentsByNode[draft.workerNodeId] ?? []
        : [],
    [draft.destination, draft.workerNodeId, remoteAgentsByNode],
  );

  const activeConfigCacheKey = useMemo(() => {
    if (draft.destination === "auto" || !draft.agentId) return null;
    if (draft.destination === "remote") {
      if (!draft.workerNodeId) return null;
      return `remote:${draft.workerNodeId}:${draft.agentId}`;
    }
    return `local:${draft.agentId}:${targetWorkingDir ?? ""}`;
  }, [draft.destination, draft.workerNodeId, draft.agentId, targetWorkingDir]);

  const rawActiveConfigOptions = useMemo(
    () =>
      activeConfigCacheKey ? configOptionsByKey[activeConfigCacheKey] ?? [] : [],
    [activeConfigCacheKey, configOptionsByKey],
  );

  const effectiveConfigOptions = useMemo(
    () => applyDraftConfigValues(rawActiveConfigOptions, draft.configValues),
    [rawActiveConfigOptions, draft.configValues],
  );

  useEffect(() => {
    onResolvedContextChange?.({
      remoteAgents: activeRemoteAgents,
      configOptions: rawActiveConfigOptions,
    });
  }, [activeRemoteAgents, rawActiveConfigOptions, onResolvedContextChange]);

  // Fetch live local + remote telemetry when popover opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    setIsLoadingHostTelemetry(true);
    Promise.resolve(
      typeof getHostResourceSnapshot === "function"
        ? getHostResourceSnapshot()
        : null,
    )
      .then((snap) => {
        if (!cancelled && snap) {
          setHostSnapshot(snap);
        }
      })
      .catch(() => {
        // Ignore transient telemetry fetch errors; UI falls back gracefully
      })
      .finally(() => {
        if (!cancelled) setIsLoadingHostTelemetry(false);
      });

    if (enabledWorkerNodes.length > 0) {
      setIsLoadingWorkerTelemetry(true);
      Promise.resolve(
        typeof getWorkerNodesTelemetry === "function"
          ? getWorkerNodesTelemetry(true)
          : [],
      )
        .then((statuses) => {
          if (cancelled || !Array.isArray(statuses)) return;
          const nextMap: Record<string, WorkerNodeTelemetryStatus> = {};
          for (const st of statuses) {
            if (st && st.nodeId) {
              nextMap[st.nodeId] = st;
            }
          }
          setWorkerTelemetryById(nextMap);
        })
        .catch(() => {
          // Ignore transient remote telemetry errors
        })
        .finally(() => {
          if (!cancelled) setIsLoadingWorkerTelemetry(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [open, enabledWorkerNodes.length]);

  // Probe remote worker agents when Remote tab + worker node is active
  useEffect(() => {
    if (!open || draft.destination !== "remote" || !draft.workerNodeId) return;
    const nodeId = draft.workerNodeId;
    if (remoteAgentsByNode[nodeId] || failedWorkerProbesRef.current.has(nodeId)) {
      return;
    }
    let cancelled = false;
    setIsLoadingRemoteAgents(true);
    Promise.resolve(
      typeof probeWorkerNode === "function" ? probeWorkerNode(nodeId) : null,
    )
      .then((res) => {
        if (cancelled || !res) return;
        const probedAgents = res.capabilities?.agents ?? [];
        failedWorkerProbesRef.current.delete(nodeId);
        setRemoteAgentsByNode((prev) => ({
          ...prev,
          [nodeId]: probedAgents,
        }));
        if (res.telemetry) {
          setWorkerTelemetryById((prev) => ({
            ...prev,
            [nodeId]: {
              nodeId,
              online: res.online,
              telemetry: res.telemetry,
              activeWorkstreams: res.telemetry?.activeWorkstreams ?? 0,
              queuedWorkstreams: res.telemetry?.queuedWorkstreams ?? 0,
              error: res.error ?? null,
            },
          }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          // Do not cache [] permanently — mark failed only for this open cycle so reopening retries.
          failedWorkerProbesRef.current.add(nodeId);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingRemoteAgents(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, draft.destination, draft.workerNodeId, remoteAgentsByNode]);

  // Probe selected agent's config options (Local / Cloud ACP / Remote)
  useEffect(() => {
    if (!open || !activeConfigCacheKey || !draft.agentId) return;
    if (
      configOptionsByKey[activeConfigCacheKey] ||
      failedConfigProbesRef.current.has(activeConfigCacheKey)
    ) {
      return;
    }
    let cancelled = false;
    setIsLoadingConfigOptions(true);

    const req =
      draft.destination === "remote" && draft.workerNodeId
        ? typeof probeWorkerAgentConfigOptions === "function"
          ? probeWorkerAgentConfigOptions(draft.workerNodeId, draft.agentId)
          : Promise.resolve([])
        : typeof probeAgentConfigOptions === "function"
          ? probeAgentConfigOptions(draft.agentId, targetWorkingDir)
          : Promise.resolve([]);

    Promise.resolve(req)
      .then((opts) => {
        if (cancelled) return;
        failedConfigProbesRef.current.delete(activeConfigCacheKey);
        setConfigOptionsByKey((prev) => ({
          ...prev,
          [activeConfigCacheKey]: Array.isArray(opts) ? opts : [],
        }));
      })
      .catch(() => {
        if (!cancelled) {
          // Do not cache [] permanently — mark failed only for this open cycle so reopening retries.
          failedConfigProbesRef.current.add(activeConfigCacheKey);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingConfigOptions(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    activeConfigCacheKey,
    draft.destination,
    draft.workerNodeId,
    draft.agentId,
    targetWorkingDir,
    configOptionsByKey,
  ]);

  // Click-outside & Escape close handling (preserving SearchableConfigSelect portaled popovers)
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest?.('[data-searchable-select-popover="true"]') ||
        target?.closest?.('[data-dispatch-target-chip="true"]') ||
        target?.closest?.('[data-project-target-chip="true"]')
      ) {
        return;
      }
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector('[data-searchable-select-popover="true"]')) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  const handleReset = useCallback(() => {
    onDraftChange(createDefaultDispatchTargetDraft());
    onOpenChange(false);
  }, [onDraftChange, onOpenChange]);

  const handleSelectDestination = useCallback(
    (nextDest: CaptainDispatchDestination) => {
      if (nextDest === "cloud_acp" && teamworkEnabled) {
        return;
      }
      setViewedTab(nextDest);

      if (nextDest === "auto") {
        onDraftChange({
          ...draft,
          destination: "auto",
          workerNodeId: null,
          agentId: "",
          configValues: {},
        });
        return;
      }
      if (nextDest === "local") {
        const keepAgent = localAgents.some((a) => a.id === draft.agentId)
          ? draft.agentId
          : "";
        onDraftChange({
          ...draft,
          destination: "local",
          workerNodeId: null,
          agentId: keepAgent,
          configValues: keepAgent === draft.agentId ? draft.configValues : {},
        });
        return;
      }
      if (nextDest === "remote") {
        if (enabledWorkerNodes.length === 0) {
          // Browsing empty Remote tab must NOT commit an invalid override.
          return;
        }
        const nextNodeId =
          draft.workerNodeId &&
          enabledWorkerNodes.some((n) => n.id === draft.workerNodeId)
            ? draft.workerNodeId
            : enabledWorkerNodes[0].id;
        const nodeChanged = nextNodeId !== draft.workerNodeId;
        onDraftChange({
          ...draft,
          destination: "remote",
          workerNodeId: nextNodeId,
          agentId:
            draft.destination === "remote" && !nodeChanged ? draft.agentId : "",
          configValues:
            draft.destination === "remote" && !nodeChanged
              ? draft.configValues
              : {},
        });
        return;
      }
      // cloud_acp
      if (cloudAgents.length === 0) {
        // Browsing empty Cloud ACP tab must NOT commit an invalid override or disable Teamwork.
        return;
      }
      const nextCloudAgent = cloudAgents.some((a) => a.id === draft.agentId)
        ? draft.agentId
        : cloudAgents[0].id;
      const agentChanged = nextCloudAgent !== draft.agentId;
      onDraftChange({
        ...draft,
        destination: "cloud_acp",
        workerNodeId: null,
        agentId: nextCloudAgent,
        configValues:
          draft.destination === "cloud_acp" && !agentChanged
            ? draft.configValues
            : {},
      });
    },
    [draft, onDraftChange, localAgents, enabledWorkerNodes, cloudAgents, teamworkEnabled],
  );

  const handleSelectRemoteWorker = useCallback(
    (nodeId: string) => {
      const changed = draft.workerNodeId !== nodeId;
      onDraftChange({
        ...draft,
        destination: "remote",
        workerNodeId: nodeId,
        agentId: changed ? "" : draft.agentId,
        configValues: changed ? {} : draft.configValues,
      });
    },
    [draft, onDraftChange],
  );

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      if (agentId === draft.agentId) return;
      onDraftChange({
        ...draft,
        agentId,
        configValues: {},
      });
    },
    [draft, onDraftChange],
  );

  const handleChangeConfigOption = useCallback(
    (configId: string, value: string) => {
      const nextValues = { ...draft.configValues };
      if (!value) {
        delete nextValues[configId];
      } else {
        nextValues[configId] = value;
      }
      onDraftChange({
        ...draft,
        configValues: nextValues,
      });
    },
    [draft, onDraftChange],
  );

  const handleSelectProject = useCallback(
    (projectId: string) => {
      onDraftChange({
        ...draft,
        projectId: projectId || null,
      });
    },
    [draft, onDraftChange],
  );

  const projectChoices = useMemo<SelectChoice[]>(
    () =>
      projects.map((p) => ({
        value: p.id,
        name: p.name,
        description: p.working_dir || undefined,
      })),
    [projects],
  );

  const activeOverride = useMemo(
    () =>
      buildDispatchTargetOverride(draft, {
        projects,
        agents,
        workerNodes: enabledWorkerNodes,
        remoteAgents: activeRemoteAgents,
        configOptions: rawActiveConfigOptions,
        isProjectScopedCaptain,
      }),
    [
      draft,
      projects,
      agents,
      enabledWorkerNodes,
      activeRemoteAgents,
      rawActiveConfigOptions,
      isProjectScopedCaptain,
    ],
  );

  const isActive = isDispatchOverrideActive(draft) && activeOverride !== null;

  const summaryInfo = useMemo(
    () =>
      activeOverride
        ? formatDispatchTargetSummary(activeOverride, {
            local: t("dispatchTarget.tabs.local"),
            remote: t("dispatchTarget.tabs.remote"),
            cloudAcp: t("dispatchTarget.tabs.cloudAcp"),
          })
        : null,
    [activeOverride, t],
  );

  const scopeBadgeLabel =
    draft.persistence === "pinned"
      ? t("dispatchTarget.scope.pinnedBadge")
      : t("dispatchTarget.scope.nextBadge");

  const resolvedCurrentProjectLabel =
    currentProjectName ??
    (currentProjectId
      ? projects.find((p) => p.id === currentProjectId)?.name ?? null
      : null);

  return (
    <div
      ref={containerRef}
      className="relative inline-flex items-center shrink-0"
      data-testid="captain-dispatch-target-control"
    >
      <button
        type="button"
        data-testid="captain-dispatch-target-trigger"
        data-active={isActive && summaryInfo ? "true" : "false"}
        aria-label={
          isActive && summaryInfo
            ? t("dispatchTarget.triggerAriaActive", {
                summary: summaryInfo.summary,
              })
            : t("dispatchTarget.triggerAriaAuto")
        }
        aria-expanded={open}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        title={
          isActive && summaryInfo
            ? `${summaryInfo.summary} · ${scopeBadgeLabel}`
            : `${t("dispatchTarget.triggerAriaAuto")} — ${t("dispatchTarget.clarityNote")}`
        }
        className={cn(
          "relative h-7 w-7 inline-flex items-center justify-center rounded-lg border transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/50",
          isActive && summaryInfo
            ? "border-cyan-500/40 bg-cyan-500/15 text-cyan-600 dark:text-cyan-300 hover:bg-cyan-500/20"
            : "border-transparent text-muted-foreground hover:text-foreground hover:bg-accent",
          disabled && "opacity-50 cursor-not-allowed",
        )}
      >
        <Server className="h-3.5 w-3.5 shrink-0" />
        {isActive && summaryInfo && (
          <span
            data-testid="captain-dispatch-target-active-dot"
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-cyan-500 dark:bg-cyan-400 ring-[1.5px] ring-card pointer-events-none"
          />
        )}
      </button>

      {open && (
        <>
          <div
            aria-hidden="true"
            data-testid="captain-dispatch-target-backdrop"
            onClick={() => onOpenChange(false)}
            className="fixed inset-0 z-[59] bg-black/50 md:hidden"
          />
          <div
            role="dialog"
            data-testid="captain-dispatch-target-popover"
            aria-label={t("dispatchTarget.dialogAria")}
            className={cn(
              "fixed inset-x-2 bottom-2 z-[60] max-h-[min(88dvh,720px)] rounded-2xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden flex flex-col",
              "md:absolute md:inset-x-auto md:bottom-full md:left-0 md:mb-2 md:z-[60] md:rounded-xl md:w-[min(650px,calc(100vw-2rem))] md:max-h-[min(600px,calc(100dvh-5rem))]",
            )}
          >
            {/* Pinned Header */}
            <div
              data-testid="captain-dispatch-target-header"
              className="px-3 py-2 border-b border-border/75 bg-muted/25 flex flex-col gap-0.5 shrink-0"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground min-w-0">
                  <Route className="h-3.5 w-3.5 text-primary shrink-0" />
                  <span className="truncate">
                    {t("dispatchTarget.title")}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={t("dispatchTarget.actions.close")}
                  onClick={() => onOpenChange(false)}
                  className="md:hidden h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent shrink-0"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <p
                data-testid="captain-dispatch-clarity-note"
                className="text-[11px] text-muted-foreground leading-snug"
              >
                {t("dispatchTarget.clarityNote")}
              </p>
            </div>

            {/* Single Smooth Scrollable Body */}
            <div
              data-testid="captain-dispatch-target-body"
              className="flex-1 min-h-0 overflow-y-auto overscroll-contain flex flex-col"
            >
              {/* Project, Destination Tabs & Worker Telemetry Controls */}
              <div className="px-3 py-2 border-b border-border/75 bg-muted/15 flex flex-col gap-1.5 sm:gap-2 shrink-0">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5 sm:gap-2">
                  {/* Segmented Destination Tabs */}
                  <div
                    role="tablist"
                    aria-label={t("dispatchTarget.title")}
                    className="grid grid-cols-2 sm:flex sm:flex-1 gap-1 p-0.5 sm:p-1 rounded-lg bg-background border border-border min-w-0"
                  >
                    {(
                      [
                        {
                          id: "auto" as const,
                          label: t("dispatchTarget.tabs.auto"),
                          icon: <Sparkles className="h-3.5 w-3.5 shrink-0" />,
                          count: null,
                        },
                        {
                          id: "local" as const,
                          label: t("dispatchTarget.tabs.local"),
                          icon: <Laptop className="h-3.5 w-3.5 shrink-0" />,
                          count: null,
                        },
                        {
                          id: "remote" as const,
                          label: t("dispatchTarget.tabs.remote"),
                          icon: <Server className="h-3.5 w-3.5 shrink-0" />,
                          count: enabledWorkerNodes.length,
                        },
                        {
                          id: "cloud_acp" as const,
                          label: t("dispatchTarget.tabs.cloudAcp"),
                          icon: <Cloud className="h-3.5 w-3.5 shrink-0" />,
                          count: cloudAgents.length,
                        },
                      ] as const
                    ).map((tab) => {
                      const active = viewedTab === tab.id;
                      const tabDisabled =
                        tab.id === "cloud_acp" && teamworkEnabled;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          aria-disabled={tabDisabled}
                          disabled={tabDisabled}
                          data-testid={`captain-dispatch-tab-${tab.id}`}
                          title={
                            tabDisabled
                              ? t("dispatchTarget.teamwork.cloudAcpDisabledHint")
                              : undefined
                          }
                          onClick={() => {
                            if (tabDisabled) return;
                            handleSelectDestination(tab.id);
                          }}
                          className={cn(
                            "sm:flex-auto min-w-0 inline-flex items-center justify-center gap-1.5 px-2 py-1 sm:py-1.5 rounded-md text-[11px] transition-colors",
                            tabDisabled
                              ? "opacity-45 cursor-not-allowed text-muted-foreground"
                              : active
                                ? "bg-accent text-foreground font-semibold shadow-sm"
                                : "text-muted-foreground hover:text-foreground hover:bg-accent/50 font-medium",
                          )}
                        >
                          {tab.icon}
                          <span className="truncate">{tab.label}</span>
                          {tab.count !== null && (
                            <span className="text-[10px] font-mono opacity-75 shrink-0">
                              ({tab.count})
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {((!isProjectScopedCaptain && projects.length > 0) ||
                    (isProjectScopedCaptain && resolvedCurrentProjectLabel)) && (
                    <div className="order-first sm:order-last flex items-center shrink-0">
                      {!isProjectScopedCaptain && projects.length > 0 && (
                        <div className="w-full sm:w-[175px]">
                          <SearchableConfigSelect
                            dataTestId="captain-dispatch-project-select"
                            ariaLabel={t("dispatchTarget.project.aria")}
                            optionName={t("dispatchTarget.project.label")}
                            choices={projectChoices}
                            value={draft.projectId ?? ""}
                            emptyOptionLabel={t("dispatchTarget.project.autoOption")}
                            placeholder={t("dispatchTarget.project.autoOption")}
                            alwaysShowSearch={projects.length > 5}
                            stopPropagation={true}
                            variant="compact"
                            triggerClassName="w-full h-7 text-[11px]"
                            onChange={handleSelectProject}
                          />
                        </div>
                      )}
                      {isProjectScopedCaptain && resolvedCurrentProjectLabel && (
                        <span
                          data-testid="captain-dispatch-fixed-project"
                          title={t("dispatchTarget.project.fixedProjectTitle")}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background/70 px-2 py-1 text-[11px] text-muted-foreground max-w-full sm:max-w-[175px]"
                        >
                          <FolderGit2 className="h-3 w-3 shrink-0" />
                          <span className="truncate">
                            {resolvedCurrentProjectLabel}
                          </span>
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {teamworkEnabled && (
                  <div
                    role="note"
                    data-testid="captain-dispatch-teamwork-cloud-hint"
                    className="px-2.5 py-1.5 rounded-md border border-violet-500/30 bg-violet-500/10 text-[11px] text-violet-700 dark:text-violet-300 leading-snug"
                  >
                    {t("dispatchTarget.teamwork.cloudAcpDisabledHint")}
                  </div>
                )}

                {/* Live Worker Telemetry Strip (Local / Remote / Cloud ACP) */}
                {viewedTab === "local" && (
                  <div
                    data-testid="captain-dispatch-local-telemetry"
                    className="flex items-center justify-between gap-2 flex-wrap px-2.5 py-1 sm:py-1.5 rounded-lg border border-border/80 bg-background text-[11px]"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
                      <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" />
                      <Laptop className="h-3 w-3 shrink-0" />
                      <span>{t("dispatchTarget.local.hostLabel")}</span>
                    </span>
                    <span className="font-mono text-[10.5px] text-muted-foreground flex items-center gap-2 flex-wrap">
                      {isLoadingHostTelemetry && !hostSnapshot ? (
                        <span className="inline-flex items-center gap-1">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {t("dispatchTarget.local.loadingTelemetry")}
                        </span>
                      ) : hostSnapshot ? (
                        <>
                          <span>
                            {t("dispatchTarget.local.slots", {
                              active: hostSnapshot.activeLocalWorkstreams,
                              max: hostSnapshot.maxConcurrentLocalWorkstreams,
                            })}
                          </span>
                          {hostSnapshot.queuedLocalWorkstreams > 0 && (
                            <span className="text-amber-600 dark:text-amber-400">
                              ·{" "}
                              {t("dispatchTarget.local.queued", {
                                count: hostSnapshot.queuedLocalWorkstreams,
                              })}
                            </span>
                          )}
                          <span>
                            ·{" "}
                            {t("dispatchTarget.local.cpuRam", {
                              cpu: formatPercent(hostSnapshot.cpuUsagePercent),
                              ram: formatPercent(hostSnapshot.ramUsedPercent),
                            })}
                          </span>
                        </>
                      ) : (
                        <span>{t("dispatchTarget.local.telemetryUnavailable")}</span>
                      )}
                    </span>
                  </div>
                )}

                {viewedTab === "remote" && enabledWorkerNodes.length > 0 && (
                  <div
                    data-testid="captain-dispatch-remote-workers-list"
                    className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[112px] overflow-y-auto"
                  >
                    {enabledWorkerNodes.map((node) => {
                      const selected = draft.workerNodeId === node.id;
                      const status = workerTelemetryById[node.id];
                      const online = status ? status.online : null;
                      const tel = status?.telemetry ?? null;
                      const activeCount =
                        status?.activeWorkstreams ?? tel?.activeWorkstreams ?? 0;
                      const queuedCount =
                        status?.queuedWorkstreams ?? tel?.queuedWorkstreams ?? 0;
                      const osLabel = [node.os, node.arch]
                        .filter(Boolean)
                        .join("/");

                      return (
                        <button
                          key={node.id}
                          type="button"
                          data-testid={`captain-dispatch-worker-card-${node.id}`}
                          aria-pressed={selected}
                          onClick={() => handleSelectRemoteWorker(node.id)}
                          className={cn(
                            "flex flex-col gap-0.5 px-2.5 py-1.5 rounded-lg border text-left transition-colors min-w-0",
                            selected
                              ? "border-sky-500/60 bg-sky-500/10 ring-1 ring-sky-500/25"
                              : "border-border/80 bg-background hover:border-primary/40 hover:bg-accent/40",
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5 text-[11px] font-semibold">
                            <span className="inline-flex items-center gap-1.5 min-w-0">
                              <span
                                className={cn(
                                  "h-2 w-2 rounded-full shrink-0",
                                  online === true
                                    ? "bg-emerald-500"
                                    : online === false
                                      ? "bg-rose-500"
                                      : "bg-muted-foreground/50",
                                )}
                                title={
                                  online === true
                                    ? t("dispatchTarget.remote.online")
                                    : online === false
                                      ? t("dispatchTarget.remote.offline")
                                      : undefined
                                }
                              />
                              <Server className="h-3 w-3 text-sky-500 shrink-0" />
                              <span className="truncate">{node.name}</span>
                            </span>
                            {osLabel && (
                              <span className="font-mono text-[9.5px] text-muted-foreground shrink-0">
                                {osLabel}
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-[10px] text-muted-foreground truncate">
                            {isLoadingWorkerTelemetry && !status ? (
                              t("dispatchTarget.remote.telemetryUnavailable")
                            ) : tel ? (
                              <>
                                {t("dispatchTarget.remote.activeCount", {
                                  count: activeCount,
                                })}
                                {queuedCount > 0
                                  ? ` · ${t("dispatchTarget.remote.queuedCount", {
                                      count: queuedCount,
                                    })}`
                                  : ""}
                                {" · "}
                                {t("dispatchTarget.remote.cpuRam", {
                                  cpu: formatPercent(tel.cpuUsagePercent),
                                  ram: formatPercent(tel.ramUsedPercent),
                                })}
                              </>
                            ) : status && !status.online ? (
                              <span className="text-rose-500">
                                {t("dispatchTarget.remote.offline")}
                              </span>
                            ) : (
                              t("dispatchTarget.remote.telemetryUnavailable")
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {viewedTab === "cloud_acp" && cloudAgents.length > 0 && (
                  <div
                    data-testid="captain-dispatch-cloud-agents-strip"
                    className="flex items-center gap-1.5 flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-x-visible [scrollbar-width:thin]"
                  >
                    {cloudAgents.map((agent) => {
                      const selected = draft.agentId === agent.id;
                      const isHermes = agent.transport === "hermes-gateway";
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          data-testid={`captain-dispatch-cloud-agent-${agent.id}`}
                          aria-pressed={selected}
                          onClick={() => handleSelectAgent(agent.id)}
                          className={cn(
                            "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-medium transition-colors whitespace-nowrap shrink-0",
                            selected
                              ? isHermes
                                ? "border-violet-500/50 bg-violet-500/15 text-violet-700 dark:text-violet-300"
                                : "border-cyan-500/50 bg-cyan-500/15 text-cyan-700 dark:text-cyan-300"
                              : "border-border bg-background text-muted-foreground hover:text-foreground hover:bg-accent/50",
                          )}
                        >
                          <Cloud className="h-3 w-3 shrink-0" />
                          <span>{agent.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {viewedTab === "auto" ? (
                <div className="px-5 py-6 text-center space-y-1.5">
                  <div className="text-xs font-semibold text-foreground">
                    {t("dispatchTarget.auto.title")}
                  </div>
                  <p className="text-[11.5px] text-muted-foreground max-w-md mx-auto leading-relaxed">
                    {t("dispatchTarget.auto.description")}
                  </p>
                </div>
              ) : viewedTab === "remote" &&
                enabledWorkerNodes.length === 0 ? (
                <div
                  data-testid="captain-dispatch-remote-empty"
                  className="px-5 py-6 text-center space-y-1.5"
                >
                  <Server className="h-5 w-5 mx-auto text-muted-foreground/70" />
                  <div className="text-xs font-semibold text-foreground">
                    {t("dispatchTarget.remote.emptyTitle")}
                  </div>
                  <p className="text-[11.5px] text-muted-foreground max-w-md mx-auto leading-relaxed">
                    {t("dispatchTarget.remote.emptyDescription")}
                  </p>
                </div>
              ) : viewedTab === "cloud_acp" &&
                cloudAgents.length === 0 ? (
                <div
                  data-testid="captain-dispatch-cloud-empty"
                  className="px-5 py-6 text-center space-y-2"
                >
                  <Cloud className="h-5 w-5 mx-auto text-muted-foreground/70" />
                  <div className="text-xs font-semibold text-foreground">
                    {t("dispatchTarget.cloudAcp.emptyTitle")}
                  </div>
                  <p className="text-[11.5px] text-muted-foreground max-w-md mx-auto leading-relaxed">
                    {t("dispatchTarget.cloudAcp.emptyDescription")}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onManageAgents();
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-background hover:bg-accent text-xs font-medium text-foreground transition-colors"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{t("dispatchTarget.cloudAcp.manageAgents")}</span>
                  </button>
                </div>
              ) : (
                <UnifiedModelPicker
                  embedded={true}
                  agents={
                    viewedTab === "cloud_acp"
                      ? cloudAgents
                      : localAgents
                  }
                  selectedAgentId={draft.agentId}
                  isConnectingAgent={isLoadingConfigOptions}
                  configOptions={effectiveConfigOptions}
                  open={true}
                  onOpenChange={(next) => {
                    if (!next) onOpenChange(false);
                  }}
                  onSelectAgent={handleSelectAgent}
                  onChangeConfigOption={handleChangeConfigOption}
                  onManageAgents={() => {
                    onOpenChange(false);
                    onManageAgents();
                  }}
                  workerNodeName={
                    draft.destination === "remote"
                      ? selectedRemoteNode?.name ?? null
                      : null
                  }
                  remoteAgents={
                    draft.destination === "remote"
                      ? activeRemoteAgents
                      : undefined
                  }
                  isLoadingRemoteAgents={
                    draft.destination === "remote" && isLoadingRemoteAgents
                  }
                  hideManageAgents={true}
                  hideEmptyAgentOption={draft.destination === "cloud_acp"}
                  emptyAgentLabel={
                    draft.destination === "remote"
                      ? t("dispatchTarget.remote.workerDefaultLabel")
                      : t("dispatchTarget.local.defaultAgentLabel")
                  }
                  emptyAgentDescription={
                    draft.destination === "remote"
                      ? t("dispatchTarget.remote.workerDefaultDescription", {
                          worker:
                            selectedRemoteNode?.name ??
                            t("dispatchTarget.tabs.remote"),
                        })
                      : draft.destination === "cloud_acp"
                        ? t("dispatchTarget.cloudAcp.selectAgentHint")
                        : t("dispatchTarget.local.defaultAgentDescription")
                  }
                />
              )}
            </div>

            {/* Flyout Footer: Persistence Scope + Reset / Done */}
            <div
              data-testid="captain-dispatch-target-footer"
              className="px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:pb-2 border-t border-border/80 bg-card flex items-center justify-between gap-2 flex-wrap shrink-0"
            >
              <div
                role="group"
                aria-label={t("dispatchTarget.scope.groupAria")}
                className="inline-flex items-center rounded-lg border border-border bg-background p-0.5 gap-0.5"
              >
                <button
                  type="button"
                  data-testid="captain-dispatch-scope-once"
                  aria-pressed={draft.persistence === "once"}
                  onClick={() =>
                    onDraftChange({ ...draft, persistence: "once" })
                  }
                  className={cn(
                    "inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition-colors",
                    draft.persistence === "once"
                      ? "bg-accent text-foreground font-semibold"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Zap className="h-3 w-3 shrink-0" />
                  <span>{t("dispatchTarget.scope.nextMessageOnly")}</span>
                </button>
                <button
                  type="button"
                  data-testid="captain-dispatch-scope-pinned"
                  aria-pressed={draft.persistence === "pinned"}
                  onClick={() =>
                    onDraftChange({ ...draft, persistence: "pinned" })
                  }
                  className={cn(
                    "inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition-colors",
                    draft.persistence === "pinned"
                      ? "bg-accent text-foreground font-semibold"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Pin className="h-3 w-3 shrink-0" />
                  <span>{t("dispatchTarget.scope.pinUntilCleared")}</span>
                </button>
              </div>

              <div className="inline-flex items-center gap-1.5 ml-auto">
                {isActive && (
                  <button
                    type="button"
                    data-testid="captain-dispatch-reset-btn"
                    onClick={handleReset}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                  >
                    <RotateCcw className="h-3 w-3 shrink-0" />
                    <span>{t("dispatchTarget.actions.reset")}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-testid="captain-dispatch-done-btn"
                  onClick={() => onOpenChange(false)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-primary text-primary-foreground hover:bg-primary/90 text-[11px] font-semibold transition-colors"
                >
                  <Check className="h-3 w-3 shrink-0" />
                  <span>{t("dispatchTarget.actions.done")}</span>
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
