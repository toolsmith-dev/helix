import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  BellRing,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleDot,
  Clock,
  Columns3,
  FileDiff,
  FolderKanban,
  FolderPlus,
  GitBranch,
  GitMerge,
  GitPullRequest,
  HelpCircle,
  LayoutGrid,
  List,
  ListTodo,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Pause,
  PauseCircle,
  Pin,
  PinOff,
  Play,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  Table2,
  Users,
  X,
  XCircle,
} from "lucide-react";
import {
  approveQueuedTask,
  cancelQueuedTask,
  cancelQueuedWorkstream,
  createQueuedTask,
  dismissCaptainWorkstream,
  forceStartQueuedWorkstream,
  getGlobalTaskQueueState,
  getProjectActivityRollup,
  getQueuedTaskDiff,
  listActionNeededItems,
  listAllQueuedTasks,
  listDismissedInboxActionItems,
  listAllWorkstreams,
  onGlobalTaskQueueStateUpdated,
  onInboxUpdated,
  onProjectActivityUpdated,
  pauseAllTaskQueues,
  processTaskQueueNow,
  restoreCaptainWorkstream,
  resumeAllTaskQueues,
  setCaptainWorkstreamStatus,
  retryQueuedTask,
  updateProjectTaskQueueConfig,
} from "../api";
import { backendListen } from "../backend";
import { stripMarkdown } from "../utils/stripMarkdown";
import type {
  ActionNeededItem,
  AgentConnection,
  AgentNotificationActionPayload,
  CaptainWorkstreamSummary,
  CrossProjectQueuedTask,
  PendingPermissionActionPayload,
  Project,
  ProjectActivitySessionRef,
  ProjectActivitySummary,
  ProjectHealthState,
  ProjectLifecycleStatus,
  TaskDiffDetail,
  TaskNeedsReviewActionPayload,
  TeamworkBlockedActionPayload,
} from "../types";
import { cn } from "../lib/utils";
import ActionNeededCard, {
  buildActionNeededFallbackFromActivity,
  deriveProjectHealthState,
  dismissActionItemAndSync,
  loadDismissedActionItemIds,
  pruneDismissedActionItemIds,
  reconcileProjectActivitySummary,
  subscribeDismissedActionItemIds,
  syncDismissedActionItemIds,
  type OpenSessionTargetOptions,
} from "./ActionNeededCard";
import { formatRelativeTime, projectMonogram } from "./ProjectSidebar";
import MissionControlKanbanBoard from "./MissionControlKanbanBoard";
import SearchableConfigSelect from "./SearchableConfigSelect";
import {
  TaskQueueHelpBanner,
  TaskQueueHelpButton,
  useTaskQueueHelpState,
} from "./TaskQueueHelpGuide";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { OverlayScrollArea } from "./OverlayScrollArea";

export type MissionControlTab = "projects" | "task_queue";
export type MissionControlViewMode = "cards" | "table";
export type MissionControlLayoutMode = "list" | "board";

export interface MissionControlViewProps {
  projects: Project[];
  projectActivityById?: Record<string, ProjectActivitySummary>;
  initialActionNeededItems?: ActionNeededItem[] | null;
  initialTab?: MissionControlTab;
  initialTaskStatusFilter?: "active" | "needs_review" | "running" | "queued" | "all";
  initialTaskProjectFilter?: string;
  navigationNonce?: number;
  onActivityRollupChange?: (summaries: ProjectActivitySummary[]) => void;
  onActionNeededChange?: (items: ActionNeededItem[]) => void;
  agentConnections?: AgentConnection[];
  activeBackendLabel?: string;
  isCreatingSession?: boolean;
  onOpenProject: (projectId: string) => void;
  onOpenSession: (
    sessionId: string,
    projectId?: string | null,
    options?: OpenSessionTargetOptions,
  ) => void;
  onCreateSession: (projectId: string) => void;
  onCreateStandaloneSession?: () => void;
  onStartTeamworkSession?: () => void;
  onOpenCreateProject?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenAgents?: () => void;
  onOpenBackends?: () => void;
  onOpenInbox?: () => void;
  onOpenPullRequests?: () => void;
  onOpenProjectIssues?: (projectId: string) => void;
  onTogglePinProject?: (project: Project) => Promise<void> | void;
  onSetProjectLifecycle?: (
    project: Project,
    status: ProjectLifecycleStatus,
  ) => Promise<void> | void;
}

const VIEW_MODE_STORAGE_KEY = "helix_mc_view_mode";
const LAYOUT_MODE_STORAGE_KEY = "helix_mc_layout_mode";

function safeListAllWorkstreams(opts?: {
  projectId?: string | null;
  includeDismissed?: boolean;
}): Promise<CaptainWorkstreamSummary[]> {
  try {
    if (typeof listAllWorkstreams === "function") {
      return listAllWorkstreams(opts);
    }
  } catch {
    // Graceful fallback when tests partially mock ../api without listAllWorkstreams
  }
  return Promise.resolve([]);
}

function safeListDismissedInboxActionItems(): Promise<string[] | null> {
  try {
    if (typeof listDismissedInboxActionItems === "function") {
      return Promise.resolve(listDismissedInboxActionItems())
        .then((res) => (Array.isArray(res) ? res : null))
        .catch(() => null);
    }
  } catch {
    // Graceful fallback when tests partially mock ../api without listDismissedInboxActionItems
  }
  return Promise.resolve(null);
}

function buildFallbackSummary(project: Project): ProjectActivitySummary {
  const lifecycle = project.lifecycle_status ?? "active";
  const healthState: ProjectHealthState =
    lifecycle === "archived"
      ? "archived"
      : lifecycle === "paused"
        ? "paused"
        : "idle";
  return {
    projectId: project.id,
    lifecycleStatus: lifecycle,
    pinned: Boolean(project.pinned),
    groupName: project.group_name ?? null,
    sortOrder: project.sort_order ?? 0,
    accentColor: project.accent_color ?? null,
    runningSessionsCount: 0,
    runningTasksCount: 0,
    queuedTasksCount: 0,
    needsReviewTasksCount: 0,
    pendingPermissionsCount: 0,
    needsAttentionCount: 0,
    readyWorkstreamsCount: 0,
    readyWorkstreams: [],
    lastActivityAt: project.updated_at,
    autoStart: true,
    maxConcurrency: 1,
    healthState,
    activeSessions: [],
    runningTasks: [],
    needsReviewTasks: [],
    pendingPermissions: [],
  };
}

function deriveQuickTaskTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0] ?? "";
  if (firstLine.length <= 72) return firstLine;
  return `${firstLine.slice(0, 69).trimEnd()}…`;
}

interface GroupedActiveSession {
  session: ProjectActivitySessionRef;
  children: ProjectActivitySessionRef[];
}

function groupActiveSessions(
  sessions: ProjectActivitySessionRef[],
): GroupedActiveSession[] {
  const byId = new Map<string, ProjectActivitySessionRef>();
  for (const s of sessions) {
    byId.set(s.sessionId, s);
  }
  const childrenByParentId = new Map<string, ProjectActivitySessionRef[]>();
  const topLevel: ProjectActivitySessionRef[] = [];

  for (const s of sessions) {
    const parentId = s.parentSessionId ?? null;
    if (parentId && byId.has(parentId)) {
      const list = childrenByParentId.get(parentId) ?? [];
      list.push(s);
      childrenByParentId.set(parentId, list);
    } else {
      topLevel.push(s);
    }
  }

  return topLevel.map((session) => ({
    session,
    children: childrenByParentId.get(session.sessionId) ?? [],
  }));
}

function formatTeamworkRunStatus(status?: string | null): string {
  switch (status) {
    case "planning":
      return "Planning";
    case "synthesizing":
      return "Synthesizing";
    case "running":
      return "Running";
    default:
      return "Running";
  }
}

function formatTeamworkRole(role?: string | null): string | null {
  if (!role) return null;
  return role.replace(/_/g, " ");
}

export default function MissionControlView({
  projects,
  projectActivityById: externalActivityById,
  initialActionNeededItems = null,
  initialTab = "projects",
  initialTaskStatusFilter = "active",
  initialTaskProjectFilter = "__all__",
  navigationNonce,
  onActivityRollupChange,
  onActionNeededChange,
  agentConnections = [],
  activeBackendLabel = "Local",
  isCreatingSession = false,
  onOpenProject,
  onOpenSession,
  onCreateSession,
  onCreateStandaloneSession,
  onStartTeamworkSession,
  onOpenCreateProject,
  onOpenCommandPalette,
  onOpenAgents,
  onOpenBackends,
  onOpenInbox,
  onOpenPullRequests,
  onOpenProjectIssues,
  onTogglePinProject,
  onSetProjectLifecycle,
}: MissionControlViewProps) {
  const { t } = useTranslation(["missionControl", "teamwork"]);
  const [activeTab, setActiveTab] = useState<MissionControlTab>(initialTab);
  const [layoutMode, setLayoutMode] = useState<MissionControlLayoutMode>(() => {
    if (initialTab === "task_queue") return "list";
    if (typeof window === "undefined") return "board";
    return localStorage.getItem(LAYOUT_MODE_STORAGE_KEY) === "list"
      ? "list"
      : "board";
  });
  const [viewMode, setViewMode] = useState<MissionControlViewMode>(() => {
    if (typeof window === "undefined") return "cards";
    return localStorage.getItem(VIEW_MODE_STORAGE_KEY) === "table"
      ? "table"
      : "cards";
  });
  const [groupFilter, setGroupFilter] = useState<string>("__all__");
  const [searchQuery, setSearchQuery] = useState("");
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [needsYouExpanded, setNeedsYouExpanded] = useState(false);
  useEffect(() => {
    setNeedsYouExpanded(false);
  }, [layoutMode, activeTab]);
  const [localActivityById, setLocalActivityById] = useState<
    Record<string, ProjectActivitySummary>
  >({});
  const [actionNeededFromApi, setActionNeededFromApi] = useState<
    ActionNeededItem[] | null
  >(null);
  const [allTasks, setAllTasks] = useState<CrossProjectQueuedTask[]>([]);
  const [workstreams, setWorkstreams] = useState<CaptainWorkstreamSummary[]>(
    [],
  );
  const [globalPaused, setGlobalPaused] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [quickPrompts, setQuickPrompts] = useState<Record<string, string>>({});
  const [taskStatusFilter, setTaskStatusFilter] = useState<
    "active" | "needs_review" | "running" | "queued" | "all"
  >(initialTaskStatusFilter);
  const [taskProjectFilter, setTaskProjectFilter] = useState<string>(
    initialTaskProjectFilter,
  );
  const [expandedDiffTaskId, setExpandedDiffTaskId] = useState<string | null>(
    null,
  );
  const [openOverflowProjectId, setOpenOverflowProjectId] = useState<
    string | null
  >(null);
  const [expandedQuickEnqueueProjectId, setExpandedQuickEnqueueProjectId] =
    useState<string | null>(null);
  const [dismissedActionIds, setDismissedActionIds] = useState<Set<string>>(
    () => loadDismissedActionItemIds(),
  );
  const queueHelp = useTaskQueueHelpState(false);

  useEffect(() => {
    if (!openOverflowProjectId) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-mc-card-overflow="true"]')) return;
      setOpenOverflowProjectId(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [openOverflowProjectId]);

  const handleDismissActionItem = useCallback((item: ActionNeededItem) => {
    const next = dismissActionItemAndSync(item.id);
    setDismissedActionIds(next);
  }, []);
  const [diffByTaskId, setDiffByTaskId] = useState<
    Record<string, TaskDiffDetail>
  >({});
  const [loadingDiffTaskId, setLoadingDiffTaskId] = useState<string | null>(
    null,
  );
  const [pausedArchivedExpanded, setPausedArchivedExpanded] = useState(true);
  const onActivityRollupChangeRef = useRef(onActivityRollupChange);
  onActivityRollupChangeRef.current = onActivityRollupChange;
  const onActionNeededChangeRef = useRef(onActionNeededChange);
  onActionNeededChangeRef.current = onActionNeededChange;
  const loadSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => subscribeDismissedActionItemIds(setDismissedActionIds), []);

  useEffect(() => {
    if (navigationNonce === undefined) return;
    setActiveTab(initialTab);
    if (initialTab === "task_queue") {
      setLayoutMode("list");
    }
    setTaskStatusFilter(initialTaskStatusFilter);
    setTaskProjectFilter(initialTaskProjectFilter);
  }, [
    navigationNonce,
    initialTab,
    initialTaskStatusFilter,
    initialTaskProjectFilter,
  ]);

  useEffect(() => {
    if (
      taskProjectFilter !== "__all__" &&
      !projects.some((p) => p.id === taskProjectFilter)
    ) {
      setTaskProjectFilter("__all__");
    }
  }, [projects, taskProjectFilter]);

  useEffect(() => {
    if (
      groupFilter !== "__all__" &&
      groupFilter !== "__ungrouped__" &&
      !projects.some((p) => (p.group_name?.trim() ?? "") === groupFilter)
    ) {
      setGroupFilter("__all__");
    }
  }, [projects, groupFilter]);

  useEffect(() => {
    if (!externalActivityById) return;
    setLocalActivityById((prev) => ({
      ...prev,
      ...externalActivityById,
    }));
  }, [externalActivityById]);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode);
    } catch {
      // ignore storage errors
    }
  }, [viewMode]);

  useEffect(() => {
    try {
      localStorage.setItem(LAYOUT_MODE_STORAGE_KEY, layoutMode);
    } catch {
      // ignore storage errors
    }
  }, [layoutMode]);

  const activityById = useMemo(() => {
    const validIds = new Set(projects.map((p) => p.id));
    const merged: Record<string, ProjectActivitySummary> = {};
    for (const [pid, summary] of Object.entries({
      ...(externalActivityById ?? {}),
      ...localActivityById,
    })) {
      if (validIds.has(pid)) {
        merged[pid] = summary;
      }
    }
    return merged;
  }, [projects, externalActivityById, localActivityById]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [
        rollupRes,
        tasksRes,
        globalRes,
        actionRes,
        workstreamsRes,
        dismissedRes,
      ] = await Promise.allSettled([
          typeof getProjectActivityRollup === "function"
            ? getProjectActivityRollup()
            : Promise.resolve([] as ProjectActivitySummary[]),
          typeof listAllQueuedTasks === "function"
            ? listAllQueuedTasks()
            : Promise.resolve([] as CrossProjectQueuedTask[]),
          typeof getGlobalTaskQueueState === "function"
            ? getGlobalTaskQueueState()
            : Promise.resolve({ globalPaused: false }),
          typeof listActionNeededItems === "function"
            ? listActionNeededItems()
            : Promise.resolve(null),
          safeListAllWorkstreams({ includeDismissed: true }),
          safeListDismissedInboxActionItems(),
        ]);
      if (!isMountedRef.current || seq !== loadSeqRef.current) return;

      const errors: string[] = [];

      if (rollupRes.status === "fulfilled") {
        if (Array.isArray(rollupRes.value)) {
          const nextMap: Record<string, ProjectActivitySummary> = {};
          for (const item of rollupRes.value) {
            nextMap[item.projectId] = item;
          }
          setLocalActivityById(nextMap);
          onActivityRollupChangeRef.current?.(rollupRes.value);
        }
      } else {
        errors.push(
          rollupRes.reason instanceof Error
            ? rollupRes.reason.message
            : String(rollupRes.reason),
        );
      }

      if (tasksRes.status === "fulfilled") {
        if (Array.isArray(tasksRes.value)) {
          setAllTasks(tasksRes.value);
        }
      } else {
        errors.push(
          tasksRes.reason instanceof Error
            ? tasksRes.reason.message
            : String(tasksRes.reason),
        );
      }

      if (globalRes.status === "fulfilled") {
        if (
          globalRes.value &&
          typeof globalRes.value.globalPaused === "boolean"
        ) {
          setGlobalPaused(globalRes.value.globalPaused);
        }
      } else {
        errors.push(
          globalRes.reason instanceof Error
            ? globalRes.reason.message
            : String(globalRes.reason),
        );
      }

      const syncedDismissedFromBackend =
        dismissedRes.status === "fulfilled" &&
        Array.isArray(dismissedRes.value);
      if (syncedDismissedFromBackend) {
        syncDismissedActionItemIds(dismissedRes.value as string[]);
      }

      if (actionRes.status === "fulfilled") {
        if (Array.isArray(actionRes.value)) {
          setActionNeededFromApi(actionRes.value);
          if (!syncedDismissedFromBackend) {
            pruneDismissedActionItemIds(
              actionRes.value.map((item) => item.id),
            );
          }
          onActionNeededChangeRef.current?.(actionRes.value);
        }
      } else {
        errors.push(
          actionRes.reason instanceof Error
            ? actionRes.reason.message
            : String(actionRes.reason),
        );
      }

      if (workstreamsRes.status === "fulfilled") {
        if (Array.isArray(workstreamsRes.value)) {
          setWorkstreams(workstreamsRes.value);
        }
      } else {
        errors.push(
          workstreamsRes.reason instanceof Error
            ? workstreamsRes.reason.message
            : String(workstreamsRes.reason),
        );
      }

      if (errors.length > 0) {
        setError(errors[0]);
      }
    } catch (err) {
      if (!isMountedRef.current || seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isMountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData, projects.length]);

  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];
    const inFlightPromptSessions = new Set<string>();
    let actionRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let actionRefreshDueAt = 0;
    let pendingIncludeRollup = false;
    let pendingIncludeTasks = false;
    let actionRefreshSeq = 0;

    const scheduleActionAndRollupRefresh = (
      includeRollup: boolean,
      includeTasks = false,
      delayMs = 25,
    ) => {
      if (!active) return;
      if (includeRollup) pendingIncludeRollup = true;
      if (includeTasks) pendingIncludeTasks = true;
      const desiredDueAt = Date.now() + delayMs;
      if (actionRefreshTimer !== null) {
        if (delayMs <= 25 && desiredDueAt >= actionRefreshDueAt) {
          return;
        }
        clearTimeout(actionRefreshTimer);
      }
      actionRefreshDueAt = desiredDueAt;
      actionRefreshTimer = setTimeout(() => {
        actionRefreshTimer = null;
        actionRefreshDueAt = 0;
        const shouldRollup = pendingIncludeRollup;
        const shouldTasks = pendingIncludeTasks;
        pendingIncludeRollup = false;
        pendingIncludeTasks = false;
        if (!active) return;
        const seq = ++actionRefreshSeq;
        if (typeof listActionNeededItems === "function") {
          void Promise.all([
            listActionNeededItems(),
            safeListDismissedInboxActionItems(),
          ])
            .then(([items, dismissedIds]) => {
              if (!active || seq !== actionRefreshSeq) return;
              const syncedFromBackend = Array.isArray(dismissedIds);
              if (syncedFromBackend) {
                syncDismissedActionItemIds(dismissedIds);
              }
              if (Array.isArray(items)) {
                setActionNeededFromApi(items);
                if (!syncedFromBackend) {
                  pruneDismissedActionItemIds(items.map((item) => item.id));
                }
                onActionNeededChangeRef.current?.(items);
              }
            })
            .catch(() => {});
        }
        if (shouldRollup && typeof getProjectActivityRollup === "function") {
          void getProjectActivityRollup()
            .then((rollup) => {
              if (!active || seq !== actionRefreshSeq) return;
              if (Array.isArray(rollup)) {
                const nextMap: Record<string, ProjectActivitySummary> = {};
                for (const item of rollup) {
                  nextMap[item.projectId] = item;
                }
                setLocalActivityById(nextMap);
                onActivityRollupChangeRef.current?.(rollup);
              }
            })
            .catch(() => {});
        }
        if (shouldTasks && typeof listAllQueuedTasks === "function") {
          void listAllQueuedTasks()
            .then((tasks) => {
              if (!active || seq !== actionRefreshSeq) return;
              if (Array.isArray(tasks)) setAllTasks(tasks);
            })
            .catch(() => {});
        }
        void safeListAllWorkstreams({ includeDismissed: true })
          .then((items) => {
            if (!active || seq !== actionRefreshSeq) return;
            if (Array.isArray(items)) setWorkstreams(items);
          })
          .catch(() => {});
      }, delayMs);
    };

    const registerBackendListener = <T = unknown,>(
      eventName: string,
      handler: (event: { payload: T }) => void,
    ) => {
      if (typeof backendListen !== "function") return;
      void backendListen<T>(eventName, (event) => {
        if (!active) return;
        handler(event);
      })
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    };

    if (typeof onProjectActivityUpdated === "function") {
      void onProjectActivityUpdated((summary) => {
        if (!active || !summary?.projectId) return;
        setLocalActivityById((prev) => ({
          ...prev,
          [summary.projectId]: summary,
        }));
        scheduleActionAndRollupRefresh(false);
      })
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    }

    if (typeof onGlobalTaskQueueStateUpdated === "function") {
      void onGlobalTaskQueueStateUpdated((state) => {
        if (!active || !state) return;
        setGlobalPaused(Boolean(state.globalPaused));
      })
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    }

    if (typeof onInboxUpdated === "function") {
      void onInboxUpdated(() => {
        scheduleActionAndRollupRefresh(true, true);
      })
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    }

    registerBackendListener("task-queue-updated", () => {
      scheduleActionAndRollupRefresh(true, true);
    });

    registerBackendListener("workflow-gate-awaiting", () => {
      scheduleActionAndRollupRefresh(true, true);
    });

    registerBackendListener("workflow-gate-resolved", () => {
      scheduleActionAndRollupRefresh(true, true);
    });

    registerBackendListener("workstream-queue-updated", () => {
      scheduleActionAndRollupRefresh(false);
    });

    const LIVE_LIFECYCLE_DEBOUNCE_MS = 200;

    registerBackendListener("captain-child-event", () => {
      scheduleActionAndRollupRefresh(true, false, LIVE_LIFECYCLE_DEBOUNCE_MS);
    });

    registerBackendListener("session-updated", () => {
      scheduleActionAndRollupRefresh(true, false, LIVE_LIFECYCLE_DEBOUNCE_MS);
    });

    registerBackendListener<{
      session_id?: string;
      type?: string;
      subagent?: { status?: string };
    }>("prompt-update", (event) => {
      const payload = event?.payload;
      const sessionId = payload?.session_id;
      if (!sessionId) return;
      const subagentStatus = (payload.subagent?.status ?? "").toLowerCase();
      const isTerminalSubagentUpdate =
        payload.type === "subagentUpdate" &&
        subagentStatus !== "" &&
        subagentStatus !== "running" &&
        subagentStatus !== "pending" &&
        subagentStatus !== "in_progress";
      const startsOrStreams =
        payload.type === "delta" ||
        payload.type === "thoughtDelta" ||
        payload.type === "toolCall" ||
        payload.type === "plan" ||
        (payload.type === "subagentUpdate" && subagentStatus === "running");
      const ends =
        payload.type === "stop" ||
        payload.type === "error" ||
        (isTerminalSubagentUpdate && !inFlightPromptSessions.has(sessionId));

      if (startsOrStreams) {
        if (!inFlightPromptSessions.has(sessionId)) {
          inFlightPromptSessions.add(sessionId);
          scheduleActionAndRollupRefresh(
            true,
            false,
            LIVE_LIFECYCLE_DEBOUNCE_MS,
          );
        }
      } else if (ends) {
        inFlightPromptSessions.delete(sessionId);
        scheduleActionAndRollupRefresh(true, false, LIVE_LIFECYCLE_DEBOUNCE_MS);
      }
    });

    registerBackendListener("teamwork:run_updated", () => {
      scheduleActionAndRollupRefresh(true, false, LIVE_LIFECYCLE_DEBOUNCE_MS);
    });

    registerBackendListener("teamwork:task_updated", () => {
      scheduleActionAndRollupRefresh(false, false, LIVE_LIFECYCLE_DEBOUNCE_MS);
    });

    registerBackendListener("acp-permission-request", () => {
      scheduleActionAndRollupRefresh(true, false, LIVE_LIFECYCLE_DEBOUNCE_MS);
    });

    registerBackendListener("captain-message", () => {
      scheduleActionAndRollupRefresh(false, false, LIVE_LIFECYCLE_DEBOUNCE_MS);
    });

    registerBackendListener("ws-reconnected", () => {
      inFlightPromptSessions.clear();
      void loadData();
    });

    return () => {
      active = false;
      inFlightPromptSessions.clear();
      if (actionRefreshTimer !== null) {
        clearTimeout(actionRefreshTimer);
        actionRefreshTimer = null;
      }
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }, [loadData]);

  // Shared Action Needed items for the top Needs You strip (same backbone as UnifiedInboxView)
  const rawActionNeededItems = useMemo<ActionNeededItem[]>(() => {
    return actionNeededFromApi !== null
      ? actionNeededFromApi
      : initialActionNeededItems !== null
        ? initialActionNeededItems
        : buildActionNeededFallbackFromActivity(projects, activityById);
  }, [actionNeededFromApi, initialActionNeededItems, projects, activityById]);

  const needsYouItems = useMemo<ActionNeededItem[]>(() => {
    return rawActionNeededItems.filter(
      (item) => !dismissedActionIds.has(item.id),
    );
  }, [rawActionNeededItems, dismissedActionIds]);

  const needsYouItemsByProjectId = useMemo(() => {
    const map: Record<string, ActionNeededItem[]> = {};
    for (const item of needsYouItems) {
      if (!item.projectId) continue;
      if (!map[item.projectId]) map[item.projectId] = [];
      map[item.projectId].push(item);
    }
    return map;
  }, [needsYouItems]);

  const enrichedProjects = useMemo(() => {
    return projects.map((project) => {
      const baseSummary =
        activityById[project.id] ?? buildFallbackSummary(project);
      const effectiveLifecycle =
        project.lifecycle_status ?? baseSummary.lifecycleStatus;
      const isInactiveLifecycle =
        effectiveLifecycle === "archived" || effectiveLifecycle === "paused";
      const rawSummary: ProjectActivitySummary = {
        ...baseSummary,
        lifecycleStatus: effectiveLifecycle,
        pinned: project.pinned ?? baseSummary.pinned,
        groupName: project.group_name ?? baseSummary.groupName,
        accentColor: project.accent_color ?? baseSummary.accentColor,
        healthState: isInactiveLifecycle
          ? effectiveLifecycle
          : deriveProjectHealthState(
              effectiveLifecycle,
              baseSummary.needsAttentionCount,
              baseSummary.runningSessionsCount,
              baseSummary.runningTasksCount,
              baseSummary.queuedTasksCount,
              baseSummary.autoStart,
              globalPaused,
            ),
      };
      const summary = reconcileProjectActivitySummary(
        rawSummary,
        rawActionNeededItems,
        dismissedActionIds,
        globalPaused,
      );
      return { project, summary };
    });
  }, [
    projects,
    activityById,
    rawActionNeededItems,
    dismissedActionIds,
    globalPaused,
  ]);

  const groupChoices = useMemo(() => {
    const groups = new Set<string>();
    let hasUngrouped = false;
    for (const p of projects) {
      const g = p.group_name?.trim();
      if (g) groups.add(g);
      else hasUngrouped = true;
    }
    const choices = [{ value: "__all__", name: "All Groups" }];
    for (const g of Array.from(groups).sort((a, b) => a.localeCompare(b))) {
      choices.push({ value: g, name: g });
    }
    if (groups.size > 0 && hasUngrouped) {
      choices.push({ value: "__ungrouped__", name: "Ungrouped" });
    }
    return choices;
  }, [projects]);

  const taskProjectChoices = useMemo(() => {
    const choices = [{ value: "__all__", name: "All Projects" }];
    for (const p of projects) {
      choices.push({ value: p.id, name: p.name });
    }
    return choices;
  }, [projects]);

  const filteredProjectSections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = enrichedProjects.filter(({ project, summary }) => {
      if (groupFilter !== "__all__") {
        const g = project.group_name?.trim() ?? "";
        if (groupFilter === "__ungrouped__" && g.length > 0) return false;
        if (groupFilter !== "__ungrouped__" && g !== groupFilter) return false;
      }
      if (q) {
        const haystack = [
          project.name,
          project.description,
          project.group_name ?? "",
          ...summary.activeSessions.map((s) =>
            [s.title, s.teamworkTaskKey ?? "", s.teamworkRole ?? ""].join(" "),
          ),
          ...summary.runningTasks.map((t) => t.title),
          ...(summary.readyWorkstreams ?? []).map((ws) =>
            [ws.title, ws.worktreeBranch ?? ""].join(" "),
          ),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    const needsAttention: typeof filtered = [];
    const busy: typeof filtered = [];
    const idle: typeof filtered = [];
    const pausedOrArchived: typeof filtered = [];

    for (const item of filtered) {
      const hs = item.summary.healthState;
      if (hs === "needs_you") {
        needsAttention.push(item);
      } else if (hs === "busy") {
        busy.push(item);
      } else if (hs === "paused" || hs === "archived") {
        pausedOrArchived.push(item);
      } else {
        idle.push(item);
      }
    }

    const byRecency = (
      a: (typeof filtered)[number],
      b: (typeof filtered)[number],
    ) => {
      if (Boolean(a.project.pinned) !== Boolean(b.project.pinned)) {
        return a.project.pinned ? -1 : 1;
      }
      const ta = Date.parse(a.summary.lastActivityAt);
      const tb = Date.parse(b.summary.lastActivityAt);
      const safeA = Number.isFinite(ta) ? ta : 0;
      const safeB = Number.isFinite(tb) ? tb : 0;
      if (safeB !== safeA) return safeB - safeA;
      return a.project.name.localeCompare(b.project.name);
    };

    needsAttention.sort(byRecency);
    busy.sort(byRecency);
    idle.sort(byRecency);
    pausedOrArchived.sort(byRecency);

    return {
      needsAttention,
      busy,
      idle,
      pausedOrArchived,
      totalFiltered: filtered.length,
    };
  }, [enrichedProjects, groupFilter, searchQuery]);

  const activeTasksCount = useMemo(
    () =>
      allTasks.filter(
        (t) =>
          t.status === "queued" ||
          t.status === "running" ||
          t.status === "needs_review",
      ).length,
    [allTasks],
  );

  const filteredTasks = useMemo(() => {
    return allTasks.filter((t) => {
      if (taskProjectFilter !== "__all__" && t.projectId !== taskProjectFilter) {
        return false;
      }
      if (taskStatusFilter === "active") {
        return (
          t.status === "needs_review" ||
          t.status === "running" ||
          t.status === "queued"
        );
      }
      if (taskStatusFilter === "all") return true;
      return t.status === taskStatusFilter;
    });
  }, [allTasks, taskProjectFilter, taskStatusFilter]);

  const setItemBusy = (key: string, value: boolean) => {
    setBusyIds((prev) => ({ ...prev, [key]: value }));
  };

  const handleApproveTask = async (taskId: string, mergeWorktree = false) => {
    const key = `task:${taskId}`;
    setItemBusy(key, true);
    try {
      await approveQueuedTask(taskId, mergeWorktree);
      if (expandedDiffTaskId === taskId) {
        setExpandedDiffTaskId(null);
      }
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    const key = `task:${taskId}`;
    setItemBusy(key, true);
    try {
      await cancelQueuedTask(taskId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleRetryTask = async (taskId: string) => {
    const key = `task:${taskId}`;
    setItemBusy(key, true);
    try {
      await retryQueuedTask(taskId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleForceStartQueuedWorkstream = async (sessionId: string) => {
    const key = `queued-ws:${sessionId}`;
    setItemBusy(key, true);
    try {
      await forceStartQueuedWorkstream(sessionId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleCancelQueuedWorkstream = async (sessionId: string) => {
    const key = `queued-ws:${sessionId}`;
    setItemBusy(key, true);
    try {
      await cancelQueuedWorkstream(sessionId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleToggleDiff = async (taskId: string) => {
    if (expandedDiffTaskId === taskId) {
      setExpandedDiffTaskId(null);
      return;
    }
    setExpandedDiffTaskId(taskId);
    if (!diffByTaskId[taskId]) {
      setLoadingDiffTaskId(taskId);
      try {
        const diff = await getQueuedTaskDiff(taskId);
        setDiffByTaskId((prev) => ({ ...prev, [taskId]: diff }));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingDiffTaskId(null);
      }
    }
  };

  const handleToggleAutoRun = async (
    projectId: string,
    currentAutoStart: boolean,
  ) => {
    const key = `autorun:${projectId}`;
    setItemBusy(key, true);
    try {
      await updateProjectTaskQueueConfig(projectId, {
        autoStart: !currentAutoStart,
      });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleStartQueue = async (projectId: string) => {
    const key = `startqueue:${projectId}`;
    setItemBusy(key, true);
    try {
      await processTaskQueueNow(projectId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleQuickEnqueue = async (projectId: string) => {
    const promptText = (quickPrompts[projectId] ?? "").trim();
    if (!promptText) return;
    const key = `enqueue:${projectId}`;
    setItemBusy(key, true);
    try {
      await createQueuedTask({
        projectId,
        title: deriveQuickTaskTitle(promptText),
        prompt: promptText,
      });
      setQuickPrompts((prev) => ({ ...prev, [projectId]: "" }));
      setExpandedQuickEnqueueProjectId((prev) =>
        prev === projectId ? null : prev,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleToggleGlobalPause = async () => {
    setItemBusy("global-pause", true);
    try {
      const next = globalPaused
        ? await resumeAllTaskQueues()
        : await pauseAllTaskQueues();
      setGlobalPaused(Boolean(next.globalPaused));
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy("global-pause", false);
    }
  };

  const handleDismissWorkstream = async (sessionId: string) => {
    const key = `ws:${sessionId}`;
    setItemBusy(key, true);
    try {
      await dismissCaptainWorkstream(sessionId);
      const dismissedAt = new Date().toISOString();
      setWorkstreams((prev) =>
        prev.map((ws) =>
          ws.sessionId === sessionId ? { ...ws, dismissedAt } : ws,
        ),
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleRestoreWorkstream = async (sessionId: string) => {
    const key = `ws:${sessionId}`;
    setItemBusy(key, true);
    try {
      await restoreCaptainWorkstream(sessionId);
      setWorkstreams((prev) =>
        prev.map((ws) =>
          ws.sessionId === sessionId ? { ...ws, dismissedAt: null } : ws,
        ),
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleMarkWorkstreamMerged = async (sessionId: string) => {
    const key = `ws:${sessionId}`;
    setItemBusy(key, true);
    setWorkstreams((prev) =>
      prev.map((ws) =>
        ws.sessionId === sessionId
          ? { ...ws, workstreamStatus: "merged", state: "merged" }
          : ws,
      ),
    );
    try {
      await setCaptainWorkstreamStatus(sessionId, "merged");
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const handleReopenWorkstream = async (sessionId: string) => {
    const key = `ws:${sessionId}`;
    setItemBusy(key, true);
    setWorkstreams((prev) =>
      prev.map((ws) =>
        ws.sessionId === sessionId
          ? { ...ws, workstreamStatus: null, state: "ready" }
          : ws,
      ),
    );
    try {
      await setCaptainWorkstreamStatus(sessionId, null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setItemBusy(key, false);
    }
  };

  const defaultAgent = useMemo(
    () =>
      agentConnections.find((a) => a.is_default) ?? agentConnections[0] ?? null,
    [agentConnections],
  );

  const renderProjectCard = ({
    project,
    summary,
  }: {
    project: Project;
    summary: ProjectActivitySummary;
  }) => {
    const badge = projectMonogram(project.name);
    const isPaused = summary.lifecycleStatus === "paused";
    const isArchived = summary.lifecycleStatus === "archived";
    const isActiveLifecycle = summary.lifecycleStatus === "active";
    const quickPromptVal = quickPrompts[project.id] ?? "";
    const enqueuing = Boolean(busyIds[`enqueue:${project.id}`]);
    const startingQueue = Boolean(busyIds[`startqueue:${project.id}`]);
    const togglingAutoRun = Boolean(busyIds[`autorun:${project.id}`]);
    const groupedActiveSessions = groupActiveSessions(summary.activeSessions);
    const activePermSessionIds = new Set(
      summary.activeSessions
        .filter((s) => s.hasPendingPermission)
        .map((s) => s.sessionId),
    );
    const cardAttentionItems = (needsYouItemsByProjectId[project.id] ?? []).filter(
      (item) => {
        if (item.kind === "task_needs_review") return false;
        if (
          item.kind === "pending_permission" &&
          item.sessionId &&
          activePermSessionIds.has(item.sessionId)
        ) {
          return false;
        }
        return true;
      },
    );

    const readyWorkstreams = summary.readyWorkstreams ?? [];
    const readyWorkstreamsCount =
      summary.readyWorkstreamsCount ?? readyWorkstreams.length;

    const hasLiveContent =
      groupedActiveSessions.length > 0 ||
      summary.runningTasks.length > 0 ||
      readyWorkstreams.length > 0 ||
      summary.needsReviewTasks.length > 0 ||
      cardAttentionItems.length > 0;
    const isRichCard =
      summary.healthState === "needs_you" ||
      summary.healthState === "busy" ||
      hasLiveContent;
    const isQuickEnqueueOpen = expandedQuickEnqueueProjectId === project.id;
    const relTime = formatRelativeTime(summary.lastActivityAt);
    const relativeLabel =
      summary.healthState === "busy"
        ? "Active now"
        : relTime === "now"
          ? "Active now"
          : `${relTime} ago`;
    const relativeTitle = Number.isNaN(Date.parse(summary.lastActivityAt))
      ? summary.lastActivityAt
      : `Last active: ${new Date(summary.lastActivityAt).toLocaleString()}`;
    const showQueueControls =
      summary.queuedTasksCount > 0 || (summary.autoStart && isRichCard);
    const primaryActiveSessionId =
      groupedActiveSessions[0]?.session.sessionId ??
      summary.runningTasks[0]?.sessionId ??
      null;

    const renderOverflowMenu = () => (
      <div className="relative" data-mc-card-overflow="true">
        <button
          type="button"
          aria-label={`More actions for ${project.name}`}
          aria-expanded={openOverflowProjectId === project.id}
          title="More actions"
          onClick={(e) => {
            e.stopPropagation();
            setOpenOverflowProjectId((prev) =>
              prev === project.id ? null : project.id,
            );
          }}
          className="p-1 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
        {openOverflowProjectId === project.id && (
          <div
            role="menu"
            aria-label={`${project.name} actions`}
            className="absolute right-0 top-full mt-1 z-40 w-48 max-w-[calc(100vw-1.5rem)] rounded-lg border border-border bg-popover p-1 shadow-xl text-xs"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpenOverflowProjectId(null);
                onCreateSession(project.id);
              }}
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent text-left text-foreground cursor-pointer"
            >
              <MessageSquarePlus className="h-3.5 w-3.5 text-muted-foreground" />
              <span>New Chat</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpenOverflowProjectId(null);
                if (onOpenProjectIssues) {
                  onOpenProjectIssues(project.id);
                } else {
                  onOpenProject(project.id);
                }
              }}
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent text-left text-foreground cursor-pointer"
            >
              <CircleDot className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Issues / PRs</span>
            </button>
            {isActiveLifecycle && (
              <button
                type="button"
                role="menuitem"
                disabled={startingQueue || summary.queuedTasksCount === 0}
                onClick={() => {
                  setOpenOverflowProjectId(null);
                  void handleStartQueue(project.id);
                }}
                className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded hover:bg-accent text-left text-foreground cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <span className="inline-flex items-center gap-2">
                  <Play className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>Start Queue</span>
                </span>
                {summary.queuedTasksCount > 0 && (
                  <span className="text-[10px] tabular-nums text-muted-foreground">
                    {summary.queuedTasksCount}
                  </span>
                )}
              </button>
            )}
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={summary.autoStart}
              aria-label={`Auto-run queue for ${project.name}`}
              disabled={togglingAutoRun}
              onClick={() => {
                setOpenOverflowProjectId(null);
                void handleToggleAutoRun(project.id, summary.autoStart);
              }}
              className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded hover:bg-accent text-left text-foreground cursor-pointer disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-2">
                <ListTodo className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Auto-run</span>
              </span>
              <span
                className={cn(
                  "text-[10px] font-semibold px-1.5 py-0.5 rounded",
                  summary.autoStart
                    ? "bg-emerald-500/15 text-emerald-500"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {summary.autoStart ? "ON" : "OFF"}
              </span>
            </button>
            {(onTogglePinProject || onSetProjectLifecycle) && (
              <div className="my-1 border-t border-border/60" />
            )}
            {onTogglePinProject && (
              <button
                type="button"
                role="menuitem"
                aria-label={
                  project.pinned ? `Unpin ${project.name}` : `Pin ${project.name}`
                }
                onClick={() => {
                  setOpenOverflowProjectId(null);
                  void onTogglePinProject(project);
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent text-left text-foreground cursor-pointer"
              >
                {project.pinned ? (
                  <>
                    <PinOff className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>Unpin project</span>
                  </>
                ) : (
                  <>
                    <Pin className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>Pin project</span>
                  </>
                )}
              </button>
            )}
            {onSetProjectLifecycle && !isArchived && (
              <button
                type="button"
                role="menuitem"
                aria-label={
                  isPaused ? `Resume ${project.name}` : `Pause ${project.name}`
                }
                onClick={() => {
                  setOpenOverflowProjectId(null);
                  void onSetProjectLifecycle(
                    project,
                    isPaused ? "active" : "paused",
                  );
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent text-left text-foreground cursor-pointer"
              >
                {isPaused ? (
                  <>
                    <PlayCircle className="h-3.5 w-3.5 text-emerald-500" />
                    <span>Resume project</span>
                  </>
                ) : (
                  <>
                    <PauseCircle className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>Pause project</span>
                  </>
                )}
              </button>
            )}
            {onSetProjectLifecycle && (
              <button
                type="button"
                role="menuitem"
                aria-label={
                  isArchived
                    ? `Restore ${project.name}`
                    : `Archive ${project.name}`
                }
                onClick={() => {
                  setOpenOverflowProjectId(null);
                  void onSetProjectLifecycle(
                    project,
                    isArchived ? "active" : "archived",
                  );
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent text-left text-foreground cursor-pointer"
              >
                {isArchived ? (
                  <>
                    <ArchiveRestore className="h-3.5 w-3.5 text-primary" />
                    <span>Restore project</span>
                  </>
                ) : (
                  <>
                    <Archive className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>Archive project</span>
                  </>
                )}
              </button>
            )}
          </div>
        )}
      </div>
    );

    const renderQuickEnqueueForm = () => (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleQuickEnqueue(project.id);
        }}
        className="flex items-center gap-1.5 pt-2 border-t border-border/50"
      >
        <Input
          autoFocus
          value={quickPromptVal}
          onChange={(e) =>
            setQuickPrompts((prev) => ({
              ...prev,
              [project.id]: e.target.value,
            }))
          }
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setExpandedQuickEnqueueProjectId(null);
            }
          }}
          placeholder={`Queue task for ${project.name}...`}
          aria-label={`Quick enqueue for ${project.name}`}
          className="h-7 text-xs flex-1"
        />
        <Button
          type="submit"
          size="xs"
          variant="secondary"
          disabled={enqueuing || !quickPromptVal.trim()}
          aria-label={`Enqueue task in ${project.name}`}
        >
          {enqueuing ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Send className="h-3 w-3" />
          )}
        </Button>
        <button
          type="button"
          aria-label={`Close quick enqueue for ${project.name}`}
          onClick={() => setExpandedQuickEnqueueProjectId(null)}
          className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </form>
    );

    // Compact low-noise mini-tile for IDLE / PAUSED / ARCHIVED projects
    if (!isRichCard) {
      return (
        <div
          key={project.id}
          data-testid={`mc-project-card-${project.id}`}
          data-mc-card-density="compact"
          className={cn(
            "group rounded-xl border border-border/70 bg-card/55 hover:bg-card/85 hover:border-border px-3 py-2.5 flex flex-col gap-2 transition-colors",
            (isPaused || isArchived) && "opacity-70",
          )}
        >
          <div className="flex items-center justify-between gap-2 min-w-0">
            <button
              type="button"
              onClick={() => onOpenProject(project.id)}
              className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
            >
              <span
                className={cn(
                  "h-7 w-7 rounded-md border inline-flex items-center justify-center text-xs font-bold shrink-0",
                  badge.colorClass,
                )}
                style={
                  project.accent_color
                    ? {
                        borderColor: project.accent_color,
                        backgroundColor: `${project.accent_color}22`,
                        color: project.accent_color,
                      }
                    : undefined
                }
              >
                {badge.initials}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-sm font-medium text-foreground group-hover:text-primary truncate transition-colors">
                    {project.name}
                  </span>
                  {project.pinned && (
                    <Pin className="h-3 w-3 text-primary fill-current shrink-0" />
                  )}
                  {project.group_name && (
                    <span className="hidden sm:inline px-1.5 py-0 rounded bg-muted/70 text-[10px] text-muted-foreground shrink-0">
                      {project.group_name}
                    </span>
                  )}
                </div>
              </div>
            </button>

            <div className="flex items-center gap-1.5 shrink-0">
              {readyWorkstreamsCount > 0 && (
                <span
                  data-testid={`mc-ready-pill-${project.id}`}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 text-[10px] font-medium tabular-nums shrink-0"
                >
                  {readyWorkstreamsCount} ready
                </span>
              )}
              {summary.queuedTasksCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("task_queue");
                    setTaskStatusFilter("queued");
                    setTaskProjectFilter(project.id);
                  }}
                  title={`${summary.queuedTasksCount} queued task${summary.queuedTasksCount === 1 ? "" : "s"}`}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-muted/70 hover:bg-accent text-[10px] font-medium text-muted-foreground hover:text-foreground tabular-nums cursor-pointer"
                >
                  <ListTodo className="h-3 w-3" />
                  <span>{summary.queuedTasksCount}</span>
                </button>
              )}
              <span
                title={relativeTitle}
                className="text-[11px] text-muted-foreground tabular-nums whitespace-nowrap"
              >
                {relativeLabel}
              </span>
              <div
                className={cn(
                  "flex items-center gap-0.5 transition-opacity",
                  isQuickEnqueueOpen || openOverflowProjectId === project.id
                    ? "opacity-100"
                    : "opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100",
                )}
              >
                {isActiveLifecycle && (
                  <>
                    <button
                      type="button"
                      aria-label={`New chat in ${project.name}`}
                      title="New Chat"
                      disabled={isCreatingSession}
                      onClick={() => onCreateSession(project.id)}
                      className="p-1 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <MessageSquarePlus className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Quick queue task in ${project.name}`}
                      aria-expanded={isQuickEnqueueOpen}
                      title="Quick Queue Task"
                      onClick={() =>
                        setExpandedQuickEnqueueProjectId((prev) =>
                          prev === project.id ? null : project.id,
                        )
                      }
                      className={cn(
                        "p-1 rounded-md hover:bg-accent transition-colors cursor-pointer",
                        isQuickEnqueueOpen
                          ? "bg-accent text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
                {renderOverflowMenu()}
              </div>
            </div>
          </div>

          {isActiveLifecycle && isQuickEnqueueOpen && renderQuickEnqueueForm()}
        </div>
      );
    }

    // Expanded high-signal monitor card for BUSY / NEEDS ATTENTION projects
    return (
      <div
        key={project.id}
        data-testid={`mc-project-card-${project.id}`}
        data-mc-card-density="rich"
        className={cn(
          "rounded-xl border bg-card/85 p-3.5 flex flex-col gap-3 transition-colors",
          summary.healthState === "needs_you"
            ? "border-amber-500/45 shadow-xs"
            : summary.healthState === "busy"
              ? "border-emerald-500/35 shadow-xs"
              : "border-border/80 hover:border-border",
        )}
      >
        {/* Top Row: Identity + Live Timestamp + Overflow */}
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={() => onOpenProject(project.id)}
            className="flex items-center gap-2.5 min-w-0 text-left group cursor-pointer"
          >
            <span
              className={cn(
                "h-8 w-8 rounded-md border inline-flex items-center justify-center text-xs font-bold shrink-0",
                badge.colorClass,
              )}
              style={
                project.accent_color
                  ? {
                      borderColor: project.accent_color,
                      backgroundColor: `${project.accent_color}22`,
                      color: project.accent_color,
                    }
                  : undefined
              }
            >
              {badge.initials}
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-semibold text-foreground group-hover:text-primary truncate transition-colors">
                  {project.name}
                </span>
                {project.pinned && (
                  <Pin className="h-3 w-3 text-primary fill-current shrink-0" />
                )}
                {project.group_name && (
                  <span className="px-1.5 py-0 rounded bg-muted/70 text-[10px] text-muted-foreground">
                    {project.group_name}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground flex-wrap">
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full shrink-0",
                    summary.healthState === "needs_you"
                      ? "bg-amber-500 animate-pulse"
                      : summary.healthState === "busy"
                        ? "bg-emerald-500 animate-pulse"
                        : "bg-emerald-500",
                  )}
                />
                <span title={relativeTitle}>{relativeLabel}</span>
                {summary.runningSessionsCount + summary.runningTasksCount > 1 && (
                  <>
                    <span className="text-muted-foreground/50">·</span>
                    <span className="tabular-nums">
                      {summary.runningSessionsCount + summary.runningTasksCount} active
                    </span>
                  </>
                )}
                {readyWorkstreamsCount > 0 && (
                  <span
                    data-testid={`mc-ready-pill-${project.id}`}
                    className="inline-flex items-center gap-1 px-1.5 py-0 rounded-full border border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 text-[10px] font-medium tabular-nums shrink-0"
                  >
                    {readyWorkstreamsCount} ready
                  </span>
                )}
                {(summary.queuedWorkstreamsCount ?? 0) > 0 && (
                  <>
                    <span className="text-muted-foreground/50">·</span>
                    <span
                      data-testid={`mc-queued-workstreams-count-${project.id}`}
                      className="tabular-nums text-amber-600 dark:text-amber-300 font-medium"
                    >
                      {summary.queuedWorkstreamsCount} queued
                    </span>
                  </>
                )}
              </div>
            </div>
          </button>

          <div className="flex items-center gap-1 shrink-0">
            {renderOverflowMenu()}
          </div>
        </div>

        {/* Active Sessions, Tasks & Attention Items */}
        {hasLiveContent && (
          <div className="space-y-1.5">
            {groupedActiveSessions.slice(0, 3).map(({ session: sess, children }) => {
              const queuedBusy = Boolean(busyIds[`queued-ws:${sess.sessionId}`]);
              return (
              <div
                key={sess.sessionId}
                data-testid={`mc-session-group-${sess.sessionId}`}
                className="space-y-1"
              >
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 rounded-lg bg-muted/45 hover:bg-accent/70 transition-colors">
                  <button
                    type="button"
                    data-testid={`mc-active-session-${sess.sessionId}`}
                    onClick={() => onOpenSession(sess.sessionId, project.id)}
                    className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2.5 py-2 text-xs text-left cursor-pointer"
                  >
                    <span className="flex items-start gap-2 min-w-0">
                      {sess.hasPendingPermission ? (
                        <ShieldAlert className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                      ) : sess.isQueued ? (
                        <Clock className="h-3.5 w-3.5 text-amber-500 shrink-0 mt-0.5" />
                      ) : sess.isTeamwork ? (
                        <Users className="h-3.5 w-3.5 text-violet-400 shrink-0 mt-0.5" />
                      ) : (
                        <Loader2 className="h-3.5 w-3.5 text-emerald-500 animate-spin shrink-0 mt-0.5" />
                      )}
                      <span className="min-w-0 flex flex-col">
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <span className="truncate font-medium text-foreground">
                            {sess.title}
                          </span>
                        </span>
                        <span
                          className={cn(
                            "text-[10px] truncate",
                            sess.isQueued
                              ? "text-amber-700 dark:text-amber-300 font-medium"
                              : "text-muted-foreground",
                          )}
                          title={
                            sess.isQueued && sess.queueReasonDetail
                              ? sess.queueReasonDetail
                              : undefined
                          }
                        >
                          {sess.hasPendingPermission
                            ? "Waiting for approval"
                            : sess.isQueued
                              ? `Queued · waiting for resources${typeof sess.queuePosition === "number" ? ` (#${sess.queuePosition})` : ""}`
                              : sess.isTeamwork
                                ? `Teamwork · ${formatTeamworkRunStatus(sess.teamworkRunStatus)}${children.length > 0 ? ` · ${children.length} worker${children.length === 1 ? "" : "s"}` : ""}`
                                : `Running · ${relativeLabel}`}
                        </span>
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1.5 shrink-0">
                      {!sess.isQueued && sess.isTeamwork && !sess.hasPendingPermission && (
                        <span
                          data-testid={`mc-teamwork-status-${sess.sessionId}`}
                          className="inline-flex items-center gap-1 px-1.5 py-0 rounded-full bg-emerald-500/15 text-emerald-500 text-[10px] font-medium"
                        >
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                          {formatTeamworkRunStatus(sess.teamworkRunStatus)}
                        </span>
                      )}
                      <ArrowUpRight className="h-3 w-3 text-muted-foreground shrink-0" />
                    </span>
                  </button>
                  {sess.isQueued && (
                    <div className="flex items-center gap-1 px-2 pb-1.5 sm:px-0 sm:pr-2 sm:pb-0 shrink-0">
                      <button
                        type="button"
                        data-testid={`mc-queued-force-start-${sess.sessionId}`}
                        disabled={queuedBusy}
                        onClick={() =>
                          void handleForceStartQueuedWorkstream(sess.sessionId)
                        }
                        aria-label={`Force start ${sess.title}`}
                        title="Start immediately, bypassing the local resource queue"
                        className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md border border-primary/35 bg-primary/10 hover:bg-primary/20 text-primary text-[10px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <Play className="h-2.5 w-2.5 fill-current" />
                        <span>Force Start</span>
                      </button>
                      <button
                        type="button"
                        data-testid={`mc-queued-cancel-${sess.sessionId}`}
                        disabled={queuedBusy}
                        onClick={() =>
                          void handleCancelQueuedWorkstream(sess.sessionId)
                        }
                        aria-label={`Cancel queued workstream ${sess.title}`}
                        title="Cancel queued workstream"
                        className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md border border-destructive/30 bg-destructive/10 hover:bg-destructive/20 text-destructive text-[10px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <X className="h-2.5 w-2.5" />
                        <span>Cancel</span>
                      </button>
                    </div>
                  )}
                </div>
                {children.length > 0 && (
                  <div
                    data-testid={`mc-session-children-${sess.sessionId}`}
                    className="ml-3 pl-2.5 border-l-2 border-violet-500/30 space-y-1"
                  >
                    {children.slice(0, 4).map((child) => {
                      const roleLabel = formatTeamworkRole(child.teamworkRole);
                      return (
                        <button
                          key={child.sessionId}
                          type="button"
                          data-testid={`mc-subtask-session-${child.sessionId}`}
                          onClick={() => onOpenSession(child.sessionId, project.id)}
                          className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded-md bg-muted/25 hover:bg-accent/60 text-[11px] text-left transition-colors cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            {child.hasPendingPermission ? (
                              <ShieldAlert className="h-3 w-3 text-amber-500 shrink-0" />
                            ) : (
                              <Loader2 className="h-3 w-3 text-violet-400 animate-spin shrink-0" />
                            )}
                            {child.teamworkTaskKey && (
                              <span className="px-1 py-0 rounded bg-violet-500/15 text-violet-400 font-mono text-[10px] font-semibold shrink-0">
                                {child.teamworkTaskKey}
                              </span>
                            )}
                            <span className="truncate text-foreground/90">
                              {child.title}
                            </span>
                            {roleLabel && (
                              <span className="hidden sm:inline text-[10px] text-muted-foreground truncate shrink-0">
                                · {roleLabel}
                              </span>
                            )}
                          </span>
                          <ArrowUpRight className="h-2.5 w-2.5 text-muted-foreground shrink-0" />
                        </button>
                      );
                    })}
                    {children.length > 4 && (
                      <div className="px-2 py-0.5 text-[10px] text-muted-foreground">
                        +{children.length - 4} more active subtask
                        {children.length - 4 === 1 ? "" : "s"}
                      </div>
                    )}
                  </div>
                )}
              </div>
              );
            })}
            {summary.runningTasks.slice(0, 2).map((task) => (
              <button
                key={task.taskId}
                type="button"
                onClick={() =>
                  task.sessionId
                    ? onOpenSession(task.sessionId, project.id)
                    : onOpenProject(project.id)
                }
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-primary/5 hover:bg-primary/10 text-xs text-left transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
                  <span className="truncate font-medium text-foreground">
                    {task.title}
                  </span>
                  {task.worktreeBranch && (
                    <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0 rounded bg-muted/70 text-[10px] font-mono text-muted-foreground shrink-0">
                      <GitBranch className="h-2.5 w-2.5" />
                      {task.worktreeBranch}
                    </span>
                  )}
                </span>
                <span className="text-[10px] text-primary font-medium shrink-0">
                  Running
                </span>
              </button>
            ))}
            {readyWorkstreams.slice(0, 3).map((ws) => (
              <button
                key={ws.sessionId}
                type="button"
                data-testid={`mc-ready-workstream-${ws.sessionId}`}
                onClick={() => onOpenSession(ws.sessionId, project.id)}
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-emerald-500/20 bg-emerald-500/8 hover:bg-emerald-500/15 text-xs text-left transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="truncate font-medium text-foreground">
                    {ws.title}
                  </span>
                  {ws.worktreeBranch && (
                    <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0 rounded bg-muted/70 text-[10px] font-mono text-muted-foreground shrink-0">
                      <GitBranch className="h-2.5 w-2.5" />
                      {ws.worktreeBranch}
                    </span>
                  )}
                </span>
                <span className="inline-flex items-center gap-1 shrink-0">
                  <span className="text-[10px] text-emerald-700 dark:text-emerald-400 font-medium">
                    Ready
                  </span>
                  <ArrowUpRight className="h-3 w-3 text-muted-foreground shrink-0" />
                </span>
              </button>
            ))}
            {readyWorkstreams.length > 3 && (
              <div className="px-2.5 text-[10px] text-muted-foreground">
                +{readyWorkstreams.length - 3} more ready workstream
                {readyWorkstreams.length - 3 === 1 ? "" : "s"}
              </div>
            )}
            {summary.needsReviewTasks.slice(0, 2).map((task) => (
              <button
                key={task.taskId}
                type="button"
                onClick={() => {
                  setActiveTab("task_queue");
                  setTaskStatusFilter("needs_review");
                  setTaskProjectFilter(project.id);
                }}
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/15 text-xs text-left transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <FileDiff className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                  <span className="truncate text-foreground">{task.title}</span>
                </span>
                <span className="text-[10px] text-amber-500 font-semibold shrink-0">
                  Review
                </span>
              </button>
            ))}
            {cardAttentionItems.slice(0, 2).map((item) => {
              const targetSessionId =
                item.kind === "teamwork_blocked"
                  ? ((item.payload as TeamworkBlockedActionPayload)
                      .workerSessionId ||
                      (item.payload as TeamworkBlockedActionPayload)
                        .sessionId ||
                      item.sessionId)
                  : item.sessionId;
              const isMilestoneNotif =
                item.kind === "agent_notification" &&
                (item.payload as AgentNotificationActionPayload).kind ===
                  "captain_milestone";
              const badgeLabel =
                item.kind === "workflow_approval_gate"
                  ? "Gate"
                  : item.kind === "pending_question"
                    ? "Question"
                    : item.kind === "teamwork_blocked"
                      ? "Teamwork"
                      : isMilestoneNotif
                        ? "Milestone"
                        : item.kind === "agent_notification"
                          ? "Alert"
                          : "Approve";
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`mc-card-attention-${project.id}-${item.kind}`}
                  onClick={() => {
                    if (targetSessionId) {
                      onOpenSession(targetSessionId, project.id);
                    } else if (onOpenInbox) {
                      onOpenInbox();
                    } else {
                      onOpenProject(project.id);
                    }
                  }}
                  className={cn(
                    "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs text-left transition-colors cursor-pointer",
                    isMilestoneNotif
                      ? "bg-emerald-500/10 hover:bg-emerald-500/15"
                      : "bg-amber-500/10 hover:bg-amber-500/15",
                  )}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    {item.kind === "pending_question" ? (
                      <HelpCircle className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                    ) : item.kind === "teamwork_blocked" ? (
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                    ) : isMilestoneNotif ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    ) : item.kind === "agent_notification" ? (
                      <BellRing className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                    )}
                    <span className="truncate text-foreground">
                      {isMilestoneNotif
                        ? item.title
                        : item.sessionTitle ||
                          (item.kind === "pending_question"
                            ? stripMarkdown(item.title)
                            : item.title)}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "text-[10px] font-semibold shrink-0",
                      isMilestoneNotif
                        ? "text-emerald-700 dark:text-emerald-400"
                        : "text-amber-500",
                    )}
                  >
                    {badgeLabel}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Expandable Quick Enqueue (on-demand only) */}
        {isActiveLifecycle && isQuickEnqueueOpen && renderQuickEnqueueForm()}

        {/* Clean Action Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/50">
          <div className="flex flex-wrap items-center gap-1.5">
            {primaryActiveSessionId ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onOpenSession(primaryActiveSessionId, project.id)}
              >
                <ArrowUpRight className="h-3 w-3 mr-1" />
                Open Chat
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isCreatingSession}
                onClick={() => onCreateSession(project.id)}
              >
                <MessageSquarePlus className="h-3 w-3 mr-1" />
                New Chat
              </Button>
            )}
            {isActiveLifecycle && (
              <Button
                type="button"
                size="xs"
                variant={isQuickEnqueueOpen ? "secondary" : "ghost"}
                aria-label={`Quick queue task in ${project.name}`}
                aria-expanded={isQuickEnqueueOpen}
                onClick={() =>
                  setExpandedQuickEnqueueProjectId((prev) =>
                    prev === project.id ? null : project.id,
                  )
                }
              >
                <Plus className="h-3 w-3 mr-1" />
                Queue Task
              </Button>
            )}
            {isActiveLifecycle && summary.queuedTasksCount > 0 && (
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={startingQueue}
                onClick={() => void handleStartQueue(project.id)}
                title={`Start processing ${summary.queuedTasksCount} queued task${summary.queuedTasksCount === 1 ? "" : "s"} now`}
              >
                {startingQueue ? (
                  <Loader2 className="h-3 w-3 animate-spin mr-1" />
                ) : (
                  <Play className="h-3 w-3 mr-1" />
                )}
                Start Queue ({summary.queuedTasksCount})
              </Button>
            )}
          </div>

          {showQueueControls && (
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              {summary.queuedTasksCount > 0 && (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <ListTodo className="h-3 w-3" />
                  <span>{summary.queuedTasksCount} queued</span>
                </span>
              )}
              <button
                type="button"
                role="switch"
                aria-checked={summary.autoStart}
                aria-label={`Auto-run queue for ${project.name}`}
                disabled={togglingAutoRun}
                title={
                  summary.autoStart
                    ? "Auto-run is ON — click to pause automatic task claiming"
                    : "Auto-run is OFF — click to enable automatic task claiming"
                }
                onClick={() =>
                  void handleToggleAutoRun(project.id, summary.autoStart)
                }
                className={cn(
                  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold transition-colors cursor-pointer disabled:opacity-50",
                  summary.autoStart
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-500 hover:bg-emerald-500/20"
                    : "border-border bg-muted/50 text-muted-foreground hover:text-foreground",
                )}
              >
                <span>Auto-run {summary.autoStart ? "ON" : "OFF"}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderProjectTableRow = ({
    project,
    summary,
  }: {
    project: Project;
    summary: ProjectActivitySummary;
  }) => {
    const isPaused = summary.lifecycleStatus === "paused";
    const isArchived = summary.lifecycleStatus === "archived";
    const runningCount = summary.runningSessionsCount + summary.runningTasksCount;
    const readyWorkstreamsCount =
      summary.readyWorkstreamsCount ?? summary.readyWorkstreams?.length ?? 0;
    const groupedActiveSessions = groupActiveSessions(summary.activeSessions);
    const relTime = formatRelativeTime(summary.lastActivityAt);
    const relativeLabel =
      summary.healthState === "busy"
        ? "Active now"
        : relTime === "now"
          ? "Active now"
          : `${relTime} ago`;
    const relativeTitle = Number.isNaN(Date.parse(summary.lastActivityAt))
      ? summary.lastActivityAt
      : `Last active: ${new Date(summary.lastActivityAt).toLocaleString()}`;

    return (
      <tr
        key={project.id}
        data-testid={`mc-project-row-${project.id}`}
        className={cn(
          "border-b border-border/50 hover:bg-accent/30 transition-colors",
          (isPaused || isArchived) && "opacity-70",
        )}
      >
        <td className="py-2 px-3">
          <button
            type="button"
            onClick={() => onOpenProject(project.id)}
            className="inline-flex items-center gap-2 text-left font-medium text-xs text-foreground hover:text-primary cursor-pointer"
          >
            <span>{project.name}</span>
            {project.pinned && (
              <Pin className="h-3 w-3 text-primary fill-current shrink-0" />
            )}
            {project.group_name && (
              <span className="px-1.5 py-0 rounded bg-muted text-[10px] text-muted-foreground font-normal">
                {project.group_name}
              </span>
            )}
          </button>
        </td>
        <td
          className="py-2 px-2 text-xs tabular-nums text-muted-foreground whitespace-nowrap"
          title={relativeTitle}
        >
          <span className="inline-flex items-center gap-1.5">
            {summary.healthState === "busy" ? (
              <span className="inline-flex items-center gap-1.5 text-emerald-500 font-medium">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                {relativeLabel}
              </span>
            ) : (
              relativeLabel
            )}
            {readyWorkstreamsCount > 0 && (
              <span
                data-testid={`mc-table-ready-pill-${project.id}`}
                className="inline-flex items-center px-1.5 py-0 rounded-full border border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 text-[10px] font-medium tabular-nums"
              >
                {readyWorkstreamsCount} ready
              </span>
            )}
          </span>
        </td>
        <td className="py-2 px-2 text-xs tabular-nums text-muted-foreground">
          {groupedActiveSessions.length > 0 ? (
            <div className="space-y-1 max-w-xs">
              {groupedActiveSessions.slice(0, 2).map(({ session: sess, children }) => {
                const queuedBusy = Boolean(busyIds[`queued-ws:${sess.sessionId}`]);
                return (
                <div key={sess.sessionId} className="space-y-0.5">
                  <div className="flex items-center gap-1.5 max-w-full">
                    <button
                      type="button"
                      data-testid={`mc-table-session-${sess.sessionId}`}
                      onClick={() => onOpenSession(sess.sessionId, project.id)}
                      className="inline-flex items-center gap-1.5 min-w-0 text-left text-foreground hover:text-primary transition-colors cursor-pointer"
                    >
                      {sess.hasPendingPermission ? (
                        <ShieldAlert className="h-3 w-3 text-amber-500 shrink-0" />
                      ) : sess.isQueued ? (
                        <Clock className="h-3 w-3 text-amber-500 shrink-0" />
                      ) : sess.isTeamwork ? (
                        <Users className="h-3 w-3 text-violet-400 shrink-0" />
                      ) : (
                        <Loader2 className="h-3 w-3 text-primary animate-spin shrink-0" />
                      )}
                      <span className="truncate">{sess.title}</span>
                    </button>
                    {sess.isQueued && (
                      <span
                        className="inline-flex items-center px-1.5 py-0 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium shrink-0"
                        title={sess.queueReasonDetail ?? "Queued · waiting for resources"}
                      >
                        Queued · waiting for resources
                      </span>
                    )}
                    {sess.isQueued && (
                      <span className="inline-flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={queuedBusy}
                          onClick={() =>
                            void handleForceStartQueuedWorkstream(sess.sessionId)
                          }
                          aria-label={`Force start ${sess.title}`}
                          className="px-1.5 py-0.5 rounded border border-primary/35 bg-primary/10 hover:bg-primary/20 text-primary text-[10px] font-medium cursor-pointer disabled:opacity-50"
                        >
                          Force Start
                        </button>
                        <button
                          type="button"
                          disabled={queuedBusy}
                          onClick={() =>
                            void handleCancelQueuedWorkstream(sess.sessionId)
                          }
                          aria-label={`Cancel queued workstream ${sess.title}`}
                          className="px-1.5 py-0.5 rounded border border-destructive/30 bg-destructive/10 hover:bg-destructive/20 text-destructive text-[10px] font-medium cursor-pointer disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </span>
                    )}
                  </div>
                  {children.length > 0 && (
                    <div
                      data-testid={`mc-table-session-children-${sess.sessionId}`}
                      className="ml-2.5 pl-2 border-l border-violet-500/35 space-y-0.5"
                    >
                      {children.slice(0, 3).map((child) => (
                        <button
                          key={child.sessionId}
                          type="button"
                          data-testid={`mc-table-subtask-${child.sessionId}`}
                          onClick={() => onOpenSession(child.sessionId, project.id)}
                          className="flex items-center gap-1 max-w-full text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                        >
                          {child.teamworkTaskKey && (
                            <span className="font-mono text-[10px] text-violet-400 shrink-0">
                              {child.teamworkTaskKey}
                            </span>
                          )}
                          <span className="truncate">{child.title}</span>
                        </button>
                      ))}
                      {children.length > 3 && (
                        <div className="text-[10px] text-muted-foreground/80">
                          +{children.length - 3} more
                        </div>
                      )}
                    </div>
                  )}
                </div>
                );
              })}
            </div>
          ) : runningCount > 0 ? (
            `${runningCount} running`
          ) : (
            "—"
          )}
        </td>
        <td
          className="py-2 px-2 text-xs text-right tabular-nums text-muted-foreground whitespace-nowrap"
          title={`${summary.queuedTasksCount} queued · Max ${summary.maxConcurrency}x`}
        >
          {summary.queuedTasksCount > 0 ? (
            <span className="text-foreground font-medium">
              {summary.queuedTasksCount} queued · {summary.maxConcurrency}x
            </span>
          ) : (
            <span className="text-muted-foreground/45">—</span>
          )}
        </td>
        <td className="py-2 px-2">
          <button
            type="button"
            role="switch"
            aria-checked={summary.autoStart}
            aria-label={`Auto-run queue for ${project.name}`}
            onClick={() =>
              void handleToggleAutoRun(project.id, summary.autoStart)
            }
            className={cn(
              "px-2 py-0.5 rounded-full border text-[10px] font-medium transition-opacity cursor-pointer",
              summary.autoStart
                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-500"
                : "border-border/70 bg-muted/40 text-muted-foreground opacity-55 hover:opacity-100",
            )}
          >
            {summary.autoStart ? "Auto On" : "Auto Off"}
          </button>
        </td>
        <td className="py-2 px-3 text-right">
          <div className="inline-flex items-center gap-1">
            {summary.lifecycleStatus === "active" && (
              <Button
                type="button"
                size="xs"
                variant={summary.queuedTasksCount > 0 ? "default" : "outline"}
                disabled={summary.queuedTasksCount === 0}
                title={
                  summary.queuedTasksCount > 0
                    ? `Start Queue (${summary.queuedTasksCount} queued)`
                    : "No queued tasks waiting"
                }
                onClick={() => void handleStartQueue(project.id)}
                className={cn(
                  summary.queuedTasksCount === 0 && "opacity-45",
                )}
              >
                <Play className="h-3 w-3 mr-1" />
                Start Queue
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onCreateSession(project.id)}
            >
              New Chat
            </Button>
          </div>
        </td>
      </tr>
    );
  };

  const renderProjectSection = (
    id: string,
    title: string,
    items: Array<{ project: Project; summary: ProjectActivitySummary }>,
    accentClass?: string,
    collapsible = false,
  ) => {
    if (items.length === 0) return null;
    const isOpen = collapsible ? pausedArchivedExpanded : true;

    return (
      <section
        key={id}
        data-testid={`mc-section-${id}`}
        className="space-y-2.5"
      >
        <div className="flex items-center gap-2">
          {collapsible ? (
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setPausedArchivedExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <span>{title}</span>
              <span className="text-[11px] tabular-nums opacity-75">
                ({items.length})
              </span>
            </button>
          ) : (
            <h2
              className={cn(
                "text-xs font-semibold uppercase tracking-wider flex items-center gap-2",
                accentClass ?? "text-muted-foreground",
              )}
            >
              <span>{title}</span>
              <span className="text-[11px] tabular-nums opacity-75">
                {items.length}
              </span>
            </h2>
          )}
        </div>

        {isOpen &&
          (viewMode === "cards" ? (
            <div
              className={cn(
                "grid gap-3",
                id === "needs-attention" || id === "busy"
                  ? "grid-cols-1 lg:grid-cols-2"
                  : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2.5",
              )}
            >
              {items.map(renderProjectCard)}
            </div>
          ) : (
            <div className="rounded-xl border border-border/80 bg-card/60 overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border/70 text-[11px] text-muted-foreground">
                    <th className="py-2 px-3 font-medium">Project</th>
                    <th className="py-2 px-2 font-medium">Last Active</th>
                    <th className="py-2 px-2 font-medium">Active</th>
                    <th className="py-2 px-2 font-medium text-right">Queue</th>
                    <th className="py-2 px-2 font-medium">Auto-run</th>
                    <th className="py-2 px-3 font-medium text-right">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>{items.map(renderProjectTableRow)}</tbody>
              </table>
            </div>
          ))}
      </section>
    );
  };

  const hasActiveProjectFilters =
    searchQuery.trim().length > 0 || groupFilter !== "__all__";
  const hasActiveTaskFilters =
    taskProjectFilter !== "__all__" || taskStatusFilter !== "active";

  return (
    <div
      data-testid="mission-control-view"
      className="h-full flex flex-col bg-background overflow-hidden"
    >
      {/* Top Header Bar */}
      <header className="px-2 sm:px-3 md:px-5 py-1.5 md:py-3 border-b border-border/80 bg-card/40 flex flex-nowrap md:flex-wrap items-center justify-between gap-1 sm:gap-1.5 md:gap-3 shrink-0">
        <div className="flex items-center gap-1 sm:gap-1.5 md:gap-x-3 md:gap-y-2 md:flex-wrap min-w-0">
          <h1 className="hidden md:block text-base font-semibold text-foreground tracking-tight whitespace-nowrap">
            {t("missionControl:header.title")}
          </h1>

          {/* List | Board segmented toggle */}
          <div
            role="group"
            aria-label={t("missionControl:header.viewGroupAria")}
            data-testid="mc-layout-toggle"
            className="inline-flex items-center rounded-lg border border-border/80 bg-muted/40 p-0.5 max-w-full shrink-0"
          >
            <button
              type="button"
              data-testid="mc-layout-toggle-board"
              aria-pressed={layoutMode === "board"}
              onClick={() => setLayoutMode("board")}
              className={cn(
                "px-1.5 sm:px-2 md:px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap",
                layoutMode === "board"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Columns3 className="hidden sm:inline h-3.5 w-3.5" />
              <span>{t("missionControl:header.board")}</span>
            </button>
            <button
              type="button"
              data-testid="mc-layout-toggle-list"
              aria-pressed={layoutMode === "list"}
              onClick={() => setLayoutMode("list")}
              className={cn(
                "px-1.5 sm:px-2 md:px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap",
                layoutMode === "list"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <List className="hidden sm:inline h-3.5 w-3.5" />
              <span>{t("missionControl:header.list")}</span>
            </button>
          </div>

          <div className="inline-flex items-center rounded-lg border border-border/80 bg-muted/40 p-0.5 max-w-full min-w-0">
            <button
              type="button"
              role="tab"
              aria-selected={layoutMode === "list" && activeTab === "projects"}
              onClick={() => {
                setLayoutMode("list");
                setActiveTab("projects");
              }}
              className={cn(
                "px-1.5 sm:px-2 md:px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap",
                layoutMode === "list" && activeTab === "projects"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{t("missionControl:header.projects")}</span>{" "}
              <span
                data-testid="mc-projects-tab-count"
                className="hidden sm:inline"
              >
                ({projects.length})
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={
                layoutMode === "list" && activeTab === "task_queue"
              }
              onClick={() => {
                setLayoutMode("list");
                setActiveTab("task_queue");
              }}
              className={cn(
                "px-1.5 sm:px-2 md:px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 sm:gap-1.5 transition-colors cursor-pointer whitespace-nowrap",
                layoutMode === "list" && activeTab === "task_queue"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>
                <span className="hidden md:inline">
                  {t("missionControl:header.taskPrefix")}
                </span>{" "}
                <span>{t("missionControl:header.queueSuffix")}</span>
              </span>
              {activeTasksCount > 0 && (
                <span className="px-1 sm:px-1.5 py-0 rounded-full bg-primary/15 text-primary text-[10px] font-semibold tabular-nums">
                  {activeTasksCount}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 md:gap-2 shrink-0">
          {globalPaused && (
            <span
              data-testid="mc-global-paused-badge"
              className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-500/40 bg-amber-500/10 text-amber-500 text-[11px] font-medium"
            >
              <Pause className="h-3 w-3" />
              {t("missionControl:header.queuesPaused")}
            </span>
          )}
          {layoutMode === "list" &&
            (activeTab === "task_queue" || projects.length > 0) && (
              <Button
                type="button"
                size="xs"
                variant={
                  mobileFiltersOpen ||
                  (activeTab === "projects"
                    ? hasActiveProjectFilters
                    : hasActiveTaskFilters)
                    ? "secondary"
                    : "outline"
                }
                data-testid="mc-mobile-filter-toggle"
                aria-label={
                  activeTab === "projects"
                    ? t("missionControl:header.toggleProjectFilters")
                    : t("missionControl:header.toggleTaskFilters")
                }
                aria-expanded={mobileFiltersOpen}
                onClick={() => setMobileFiltersOpen((v) => !v)}
                className="md:hidden h-7 px-1.5 sm:px-2 relative"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {(activeTab === "projects"
                  ? hasActiveProjectFilters
                  : hasActiveTaskFilters) && (
                  <span
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-primary"
                  />
                )}
              </Button>
            )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loading}
            onClick={() => void loadData()}
            aria-label={t("missionControl:header.refreshAria")}
            className="h-7 px-1.5 sm:px-2 md:px-2.5"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5 md:mr-1", loading && "animate-spin")}
            />
            <span className="hidden md:inline">
              {t("missionControl:header.refresh")}
            </span>
          </Button>
          {onOpenCreateProject && (
            <Button
              type="button"
              size="xs"
              onClick={onOpenCreateProject}
              aria-label={t("missionControl:header.newProject")}
              className="h-7 px-1.5 sm:px-2 md:px-2.5"
            >
              <FolderPlus className="h-3.5 w-3.5 md:mr-1" />
              <span className="hidden md:inline">
                {t("missionControl:header.newProject")}
              </span>
            </Button>
          )}
        </div>
      </header>

      {error && (
        <div
          role="alert"
          className="mx-3 sm:mx-5 mt-3 px-3 py-2 rounded-lg border border-destructive/40 bg-destructive/10 text-destructive text-xs flex items-center justify-between gap-2 shrink-0"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </span>
          <button
            type="button"
            aria-label={t("missionControl:header.dismissError")}
            onClick={() => setError(null)}
            className="p-0.5 rounded hover:bg-destructive/20 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <OverlayScrollArea
        className="flex-1 min-h-0"
        contentClassName={cn(
          "p-2.5 md:p-5 space-y-3 md:space-y-5 mx-auto w-full",
          layoutMode === "board" ? "max-w-[1600px]" : "max-w-7xl",
        )}
      >
        {/* Top Needs You Strip (shared ActionNeededCard with UnifiedInboxView) */}
        {needsYouItems.length > 0 && (
          <section
            data-testid="mc-needs-you-strip"
            aria-label={t("missionControl:needsYou.ariaLabel")}
            className="rounded-xl border border-amber-500/40 bg-amber-500/8 px-3 py-2.5 sm:p-3.5 space-y-2.5"
          >
            <div className="flex items-center justify-between gap-2 min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse shrink-0" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-500 truncate">
                  {t("missionControl:needsYou.title", {
                    count: needsYouItems.length,
                  })}
                </h2>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-[11px] text-muted-foreground hidden lg:inline">
                  {t("missionControl:needsYou.subtitle")}
                </span>
                <button
                  type="button"
                  data-testid="mc-needs-you-toggle"
                  aria-expanded={needsYouExpanded}
                  aria-controls="mc-needs-you-items"
                  aria-label={
                    needsYouExpanded
                      ? t("missionControl:needsYou.hideAria")
                      : t("missionControl:needsYou.showAria")
                  }
                  onClick={() => setNeedsYouExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-500 hover:underline cursor-pointer"
                >
                  {needsYouExpanded ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                  {needsYouExpanded
                    ? t("missionControl:needsYou.hide")
                    : t("missionControl:needsYou.show")}
                </button>
                {onOpenInbox && (
                  <button
                    type="button"
                    onClick={onOpenInbox}
                    className="text-[11px] font-medium text-amber-500 hover:underline cursor-pointer whitespace-nowrap"
                  >
                    {t("missionControl:needsYou.openInbox")}
                  </button>
                )}
              </div>
            </div>

            {needsYouExpanded && (
              <div
                id="mc-needs-you-items"
                data-testid="mc-needs-you-items"
                className={cn(
                  "grid gap-2",
                  needsYouItems.length === 1
                    ? "grid-cols-1"
                    : needsYouItems.length === 2
                      ? "grid-cols-1 md:grid-cols-2"
                      : "grid-cols-1 md:grid-cols-2 xl:grid-cols-3",
                )}
              >
                {needsYouItems.map((item) => {
                  const cardTestId =
                    item.kind === "pending_permission"
                      ? `mc-needs-you-perm-${(item.payload as PendingPermissionActionPayload).requestId}`
                      : item.kind === "task_needs_review"
                        ? `mc-needs-you-review-${(item.payload as TaskNeedsReviewActionPayload).taskId}`
                        : `mc-needs-you-item-${item.id}`;
                  return (
                    <ActionNeededCard
                      key={item.id}
                      item={item}
                      compact
                      testId={cardTestId}
                      onOpenSession={onOpenSession}
                      onOpenTaskReview={(_taskId, pid) => {
                        setLayoutMode("list");
                        setActiveTab("task_queue");
                        setTaskStatusFilter("needs_review");
                        if (pid) setTaskProjectFilter(pid);
                      }}
                      onDismissItem={handleDismissActionItem}
                      onResolved={loadData}
                      onError={setError}
                    />
                  );
                })}
              </div>
            )}
          </section>
        )}

        {layoutMode === "board" &&
        (projects.length > 0 || workstreams.length > 0 || allTasks.length > 0) ? (
          <MissionControlKanbanBoard
            workstreams={workstreams}
            queuedTasks={allTasks}
            projects={projects}
            loading={loading}
            busyIds={busyIds}
            onOpenSession={onOpenSession}
            onOpenProject={onOpenProject}
            onDismissWorkstream={handleDismissWorkstream}
            onRestoreWorkstream={handleRestoreWorkstream}
            onMarkWorkstreamMerged={handleMarkWorkstreamMerged}
            onReopenWorkstream={handleReopenWorkstream}
            onOpenTaskQueue={() => {
              setLayoutMode("list");
              setActiveTab("task_queue");
            }}
          />
        ) : activeTab === "projects" ? (
          projects.length === 0 ? (
            /* Clean First-Run Empty State with Quick Launch Cards */
            <div className="py-8 flex flex-col items-center justify-center space-y-6">
              <div className="text-center space-y-1.5 max-w-md">
                <h2 className="text-lg font-semibold text-foreground">
                  {t("missionControl:emptyState.welcomeTitle")}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {t("missionControl:emptyState.welcomeDescription")}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 w-full max-w-3xl">
                <button
                  type="button"
                  disabled={isCreatingSession}
                  onClick={onCreateStandaloneSession}
                  className="group text-left items-stretch rounded-xl border border-border/80 bg-card/40 hover:bg-card/80 hover:border-primary/40 p-4 transition-all flex flex-col gap-3 cursor-pointer disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                >
                  <div className="w-full flex items-center justify-between gap-2">
                    <div className="h-8 w-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0">
                      <MessageSquarePlus className="h-4 w-4" />
                    </div>
                    <kbd className="hidden sm:inline-block text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/60 shrink-0">
                      Ctrl+N
                    </kbd>
                  </div>
                  <div className="w-full text-left">
                    <div className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
                      {t("missionControl:emptyState.quickChatTitle")}
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                      {t("missionControl:emptyState.quickChatDesc", {
                        agent:
                          defaultAgent?.name ??
                          t("missionControl:emptyState.defaultAgentFallback"),
                      })}
                    </p>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={isCreatingSession}
                  onClick={onStartTeamworkSession}
                  className="group text-left items-stretch rounded-xl border border-border/80 bg-card/40 hover:bg-card/80 hover:border-violet-500/40 p-4 transition-all flex flex-col gap-3 cursor-pointer disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                >
                  <div className="w-full flex items-center justify-between gap-2">
                    <div className="h-8 w-8 rounded-lg bg-violet-500/15 text-violet-400 flex items-center justify-center shrink-0">
                      <Users className="h-4 w-4" />
                    </div>
                    <kbd className="hidden sm:inline-block text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/60 shrink-0">
                      Ctrl+Shift+N
                    </kbd>
                  </div>
                  <div className="w-full text-left">
                    <div className="text-sm font-semibold text-foreground group-hover:text-violet-400 transition-colors">
                      {t("missionControl:emptyState.orchestrateTeamTitle")}
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                      {t("missionControl:emptyState.orchestrateTeamDesc")}
                    </p>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={onOpenCommandPalette}
                  className="group text-left items-stretch rounded-xl border border-border/80 bg-card/40 hover:bg-card/80 hover:border-emerald-500/40 p-4 transition-all flex flex-col gap-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                >
                  <div className="w-full flex items-center justify-between gap-2">
                    <div className="h-8 w-8 rounded-lg bg-emerald-500/15 text-emerald-400 flex items-center justify-center shrink-0">
                      <FolderKanban className="h-4 w-4" />
                    </div>
                    <kbd className="hidden sm:inline-block text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/60 shrink-0">
                      Ctrl+K
                    </kbd>
                  </div>
                  <div className="w-full text-left">
                    <div className="text-sm font-semibold text-foreground group-hover:text-emerald-400 transition-colors">
                      {t("missionControl:emptyState.workspaceProjectsTitle")}
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                      {t("missionControl:emptyState.workspaceProjectsDesc")}
                    </p>
                  </div>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
                {onOpenAgents && (
                  <button
                    type="button"
                    onClick={onOpenAgents}
                    className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-border/70 bg-card/40 hover:bg-accent/60 hover:text-foreground transition-colors cursor-pointer"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    <span>
                      {t("missionControl:emptyState.agentStatus", {
                        agent:
                          defaultAgent?.name ??
                          t("missionControl:emptyState.agentFallback"),
                        count: agentConnections.length,
                        backend: activeBackendLabel,
                      })}
                    </span>
                  </button>
                )}
                {onOpenBackends && (
                  <button
                    type="button"
                    onClick={onOpenBackends}
                    className="hover:text-foreground transition-colors cursor-pointer"
                  >
                    {t("missionControl:emptyState.manageServers")}
                  </button>
                )}
                {onOpenPullRequests && (
                  <button
                    type="button"
                    onClick={onOpenPullRequests}
                    className="inline-flex items-center gap-1 hover:text-foreground transition-colors cursor-pointer"
                  >
                    <GitPullRequest className="h-3.5 w-3.5" />
                    {t("missionControl:emptyState.pullRequests")}
                  </button>
                )}
              </div>
            </div>
          ) : (
            /* Projects Sub-Tab */
            <div className="space-y-3 md:space-y-5">
              {/* Filter & View Mode Toolbar */}
              <div
                data-testid="mc-projects-filter-bar"
                className={cn(
                  mobileFiltersOpen ? "flex" : "hidden md:flex",
                  "flex-wrap items-center justify-between gap-2",
                )}
              >
                <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t("missionControl:projects.filterPlaceholder")}
                    aria-label={t("missionControl:projects.filterAria")}
                    className="h-7 flex-1 min-w-[140px] sm:flex-none sm:w-48 text-xs"
                  />
                  <div className="flex-1 min-w-[130px] sm:flex-none sm:w-40">
                    <SearchableConfigSelect
                      ariaLabel={t("missionControl:projects.filterByGroupAria")}
                      optionName={t("missionControl:projects.groupOptionName")}
                      choices={groupChoices}
                      value={groupFilter}
                      onChange={setGroupFilter}
                      variant="compact"
                    />
                  </div>
                </div>

                <div className="inline-flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5 shrink-0">
                  <button
                    type="button"
                    aria-label={t("missionControl:projects.cardsViewAria")}
                    aria-pressed={viewMode === "cards"}
                    onClick={() => setViewMode("cards")}
                    className={cn(
                      "px-2 py-1 rounded text-xs inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap",
                      viewMode === "cards"
                        ? "bg-background text-foreground shadow-xs font-medium"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" />
                    {t("missionControl:projects.cardsView")}
                  </button>
                  <button
                    type="button"
                    aria-label={t("missionControl:projects.tableViewAria")}
                    aria-pressed={viewMode === "table"}
                    onClick={() => setViewMode("table")}
                    className={cn(
                      "px-2 py-1 rounded text-xs inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap",
                      viewMode === "table"
                        ? "bg-background text-foreground shadow-xs font-medium"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Table2 className="h-3.5 w-3.5" />
                    {t("missionControl:projects.tableView")}
                  </button>
                </div>
              </div>

              {filteredProjectSections.totalFiltered === 0 ? (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  {t("missionControl:projects.noMatches")}
                </div>
              ) : (
                <div className="space-y-6">
                  {renderProjectSection(
                    "needs-attention",
                    t("missionControl:projects.sections.needsAttention"),
                    filteredProjectSections.needsAttention,
                    "text-amber-500",
                  )}
                  {renderProjectSection(
                    "busy",
                    t("missionControl:projects.sections.busy"),
                    filteredProjectSections.busy,
                    "text-primary",
                  )}
                  {renderProjectSection(
                    "idle",
                    t("missionControl:projects.sections.idle"),
                    filteredProjectSections.idle,
                    "text-emerald-500",
                  )}
                  {renderProjectSection(
                    "paused-archived",
                    t("missionControl:projects.sections.pausedArchived"),
                    filteredProjectSections.pausedOrArchived,
                    "text-muted-foreground",
                    true,
                  )}
                </div>
              )}
            </div>
          )
        ) : (
          /* Sub-Tab 2: Cross-Project Task Queue */
          <div data-testid="mc-task-queue-tab" className="space-y-3 md:space-y-4">
            <div className="flex flex-col md:flex-row md:flex-wrap md:items-center md:justify-between gap-2">
              <div className="flex items-center gap-1 md:gap-1.5 overflow-x-auto no-scrollbar flex-nowrap md:flex-wrap min-w-0">
                {(
                  [
                    {
                      id: "active",
                      label: t("missionControl:taskQueue.filters.active"),
                    },
                    {
                      id: "needs_review",
                      label: t("missionControl:taskQueue.filters.needsReview"),
                    },
                    {
                      id: "running",
                      label: t("missionControl:taskQueue.filters.running"),
                    },
                    {
                      id: "queued",
                      label: t("missionControl:taskQueue.filters.queued"),
                    },
                    {
                      id: "all",
                      label: t("missionControl:taskQueue.filters.all"),
                    },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={taskStatusFilter === opt.id}
                    onClick={() => setTaskStatusFilter(opt.id)}
                    className={cn(
                      "px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0",
                      taskStatusFilter === opt.id
                        ? "bg-primary/15 text-primary"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
                <div className="hidden md:block md:w-44">
                  <SearchableConfigSelect
                    ariaLabel={t(
                      "missionControl:taskQueue.filterByProjectAria",
                    )}
                    optionName={t("missionControl:taskQueue.projectOptionName")}
                    choices={taskProjectChoices}
                    value={taskProjectFilter}
                    onChange={setTaskProjectFilter}
                    variant="compact"
                  />
                </div>
              </div>

              <div
                data-testid="mc-task-queue-mobile-controls"
                className={cn(
                  mobileFiltersOpen ? "flex" : "hidden md:flex",
                  "flex-wrap items-center gap-1.5",
                )}
              >
                <div className="w-full sm:w-44 md:hidden">
                  <SearchableConfigSelect
                    ariaLabel={t(
                      "missionControl:taskQueue.filterByProjectMobileAria",
                    )}
                    optionName={t("missionControl:taskQueue.projectOptionName")}
                    choices={taskProjectChoices}
                    value={taskProjectFilter}
                    onChange={setTaskProjectFilter}
                    variant="compact"
                  />
                </div>
                <TaskQueueHelpButton
                  open={queueHelp.open}
                  onToggle={queueHelp.toggle}
                  size="xs"
                />
                <Button
                  type="button"
                  size="xs"
                  variant={globalPaused ? "default" : "outline"}
                  title={
                    globalPaused
                      ? t("missionControl:taskQueue.resumeAllQueuesTitle")
                      : t("missionControl:taskQueue.pauseAllQueuesTitle")
                  }
                  disabled={Boolean(busyIds["global-pause"])}
                  onClick={() => void handleToggleGlobalPause()}
                >
                  {globalPaused ? (
                    <>
                      <Play className="h-3.5 w-3.5 mr-1" />
                      {t("missionControl:taskQueue.resumeAllQueues")}
                    </>
                  ) : (
                    <>
                      <Pause className="h-3.5 w-3.5 mr-1" />
                      {t("missionControl:taskQueue.pauseAllQueues")}
                    </>
                  )}
                </Button>
              </div>
            </div>

            <TaskQueueHelpBanner
              open={queueHelp.open}
              onDismiss={queueHelp.dismiss}
            />

            {filteredTasks.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border/80 p-10 text-center space-y-1.5">
                <List className="h-6 w-6 text-muted-foreground mx-auto opacity-60" />
                <p className="text-xs font-medium text-foreground">
                  {t("missionControl:taskQueue.emptyTitle")}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {t("missionControl:taskQueue.emptyDescription")}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {filteredTasks.map((task) => {
                  const isBusy = Boolean(busyIds[`task:${task.id}`]);
                  const isDiffOpen = expandedDiffTaskId === task.id;
                  const diffDetail = diffByTaskId[task.id];
                  const isLoadingDiff = loadingDiffTaskId === task.id;
                  const proj = projectById.get(task.projectId);

                  return (
                    <div
                      key={task.id}
                      data-testid={`mc-task-item-${task.id}`}
                      className="rounded-xl border border-border/80 bg-card/70 p-3 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={cn(
                                "px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide",
                                task.status === "needs_review"
                                  ? "bg-amber-500/15 text-amber-500"
                                  : task.status === "running"
                                    ? "bg-primary/15 text-primary"
                                    : task.status === "queued"
                                      ? "bg-muted text-muted-foreground"
                                      : task.status === "done"
                                        ? "bg-emerald-500/15 text-emerald-500"
                                        : "bg-destructive/15 text-destructive",
                              )}
                            >
                              {task.status.replace("_", " ")}
                            </span>
                            <button
                              type="button"
                              onClick={() => onOpenProject(task.projectId)}
                              className="px-1.5 py-0.5 rounded bg-muted/60 hover:bg-accent text-[10px] font-medium text-foreground cursor-pointer"
                            >
                              {task.projectName || proj?.name || task.projectId}
                            </button>
                            <span className="text-xs font-semibold text-foreground truncate">
                              {task.title}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                            {task.worktreeBranch && (
                              <span className="inline-flex items-center gap-1 font-mono text-[10px]">
                                <GitBranch className="h-3 w-3" />
                                {task.worktreeBranch}
                              </span>
                            )}
                            {task.executionMode === "teamwork" && (
                              <span className="inline-flex items-center gap-1 text-violet-400">
                                <Users className="h-3 w-3" />
                                Teamwork
                              </span>
                            )}
                            {task.error && (
                              <span className="text-destructive truncate max-w-full sm:max-w-md">
                                {task.error}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {task.sessionId && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                onOpenSession(task.sessionId!, task.projectId)
                              }
                            >
                              <Bot className="h-3 w-3 mr-1" />
                              {t("missionControl:taskQueue.session")}
                            </Button>
                          )}
                          {task.status === "needs_review" && (
                            <>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => void handleToggleDiff(task.id)}
                              >
                                <FileDiff className="h-3 w-3 mr-1" />
                                {isDiffOpen
                                  ? t("missionControl:taskQueue.hideDiff")
                                  : t("missionControl:taskQueue.reviewDiff")}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleApproveTask(task.id, false)
                                }
                              >
                                <CheckCircle2 className="h-3 w-3 mr-1" />
                                Approve
                              </Button>
                              {task.worktreeBranch && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="secondary"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleApproveTask(task.id, true)
                                  }
                                >
                                  <GitMerge className="h-3 w-3 mr-1" />
                                  Approve &amp; Merge
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={isBusy}
                                title="Dismiss task"
                                aria-label={`Dismiss ${task.title}`}
                                onClick={() => void handleCancelTask(task.id)}
                              >
                                <XCircle className="h-3.5 w-3.5 mr-1 text-muted-foreground" />
                                Dismiss
                              </Button>
                            </>
                          )}
                          {(task.status === "queued" ||
                            task.status === "running") && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={isBusy}
                              title="Cancel task"
                              aria-label={`Cancel ${task.title}`}
                              onClick={() => void handleCancelTask(task.id)}
                            >
                              <XCircle className="h-3.5 w-3.5 text-muted-foreground" />
                            </Button>
                          )}
                          {(task.status === "failed" ||
                            task.status === "cancelled") && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => void handleRetryTask(task.id)}
                            >
                              <RotateCcw className="h-3 w-3 mr-1" />
                              Retry
                            </Button>
                          )}
                        </div>
                      </div>

                      {/* Inline Needs Review Diff Viewer */}
                      {isDiffOpen && (
                        <div
                          data-testid={`mc-task-diff-${task.id}`}
                          className="mt-2 rounded-lg border border-border bg-background/80 p-3 space-y-2 text-xs"
                        >
                          {isLoadingDiff ? (
                            <div className="flex items-center gap-2 text-muted-foreground py-2">
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              <span>Loading diff…</span>
                            </div>
                          ) : diffDetail ? (
                            <>
                              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                                <span>
                                  {diffDetail.summary.filesChanged} files
                                  changed (
                                  <span className="text-emerald-500">
                                    +{diffDetail.summary.insertions}
                                  </span>{" "}
                                  /{" "}
                                  <span className="text-destructive">
                                    -{diffDetail.summary.deletions}
                                  </span>
                                  )
                                </span>
                                {diffDetail.branch && (
                                  <span className="font-mono">
                                    {diffDetail.branch}
                                  </span>
                                )}
                              </div>
                              {diffDetail.files.length === 0 ? (
                                <p className="text-[11px] text-muted-foreground">
                                  No file changes recorded.
                                </p>
                              ) : (
                                <div className="space-y-2 max-h-72 overflow-y-auto">
                                  {diffDetail.files.map((f) => (
                                    <div
                                      key={f.path}
                                      className="rounded border border-border/70 overflow-hidden"
                                    >
                                      <div className="px-2.5 py-1 bg-muted/50 flex items-center justify-between text-[11px] font-mono">
                                        <span className="truncate">
                                          {f.path}
                                        </span>
                                        <span className="shrink-0">
                                          <span className="text-emerald-500">
                                            +{f.insertions}
                                          </span>{" "}
                                          <span className="text-destructive">
                                            -{f.deletions}
                                          </span>
                                        </span>
                                      </div>
                                      {f.patch && (
                                        <pre className="p-2 text-[11px] font-mono overflow-x-auto bg-background text-foreground/90 whitespace-pre">
                                          {f.patch}
                                        </pre>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </>
                          ) : (
                            <p className="text-[11px] text-muted-foreground">
                              Unable to load diff.
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </OverlayScrollArea>
    </div>
  );
}
