import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Compass,
  Cpu,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  Inbox,
  LayoutDashboard,
  Plus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  Project,
  Session,
  SourceControlProviderKind,
} from "../types";
import type { SessionActivity } from "./ProjectSidebar";
import type { DetachedWorkspaceParams } from "./DetachedWorkspaceWindow";
import OriginPlatformBadge, { getOriginPlatform } from "./OriginPlatformBadge";
import { cn } from "../lib/utils";
import { disambiguateCaptainTabTitles } from "../utils/captainTitle";

export type TabKind =
  | "mission-control"
  | "inbox"
  | "session"
  | "project"
  | "pr"
  | "issue";

export interface CloseableTabRef {
  kind: TabKind;
  id: string;
}

export interface PullRequestWorkspaceTab {
  id: string;
  kind: "inbox" | "detail";
  title: string;
  projectId?: string;
  projectName?: string;
  repoPath?: string;
  provider?: SourceControlProviderKind;
  prNumber?: number;
  state?: string;
  isDraft?: boolean;
}

export interface IssueWorkspaceTab {
  id: string;
  kind: "inbox" | "detail";
  title: string;
  projectId?: string;
  projectName?: string;
  issueScope?: string;
  provider?: SourceControlProviderKind;
  issueKey?: string;
  displayKey?: string;
  state?: string;
  stateCategory?: string;
}

interface SessionTabBarProps {
  openSessions: Session[];
  focusedSessionId: string | null;
  visibleSessionIds?: string[];
  openProjectTabs?: Project[];
  focusedProjectTabId?: string | null;
  openPrTabs?: PullRequestWorkspaceTab[];
  focusedPrTabId?: string | null;
  openIssueTabs?: IssueWorkspaceTab[];
  focusedIssueTabId?: string | null;
  openMissionControlTab?: boolean;
  focusedMissionControlTab?: boolean;
  missionControlBadgeCount?: number;
  onSelectMissionControlTab?: () => void;
  onCloseMissionControlTab?: () => void;
  openInboxTab?: boolean;
  focusedInboxTab?: boolean;
  inboxBadgeCount?: number;
  onSelectInboxTab?: () => void;
  onCloseInboxTab?: () => void;
  projects: Project[];
  agentConnections: AgentConnection[];
  sessionActivity: Record<string, SessionActivity>;
  onSelectSession: (session: Session) => void;
  onCloseSession: (sessionId: string) => void;
  onSelectProjectTab?: (project: Project) => void;
  onCloseProjectTab?: (projectId: string) => void;
  onOpenProjectSettings?: (projectId: string) => void;
  onSelectPrTab?: (tab: PullRequestWorkspaceTab) => void;
  onClosePrTab?: (tabId: string) => void;
  onSelectIssueTab?: (tab: IssueWorkspaceTab) => void;
  onCloseIssueTab?: (tabId: string) => void;
  onCloseManySessions?: (sessionIds: string[]) => void;
  onCloseTabs?: (tabs: CloseableTabRef[]) => void;
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  onDetachSession?: (session: Session) => void;
  onDetachWorkspaceTab?: (target: DetachedWorkspaceParams) => void;
  pinnedSessionIds?: string[];
  onTogglePinSession?: (sessionId: string) => void;
  onNewTab?: () => void;
  isCreatingSession?: boolean;
}

interface HoveredTabState {
  sessionId: string;
  left: number;
  top: number;
}

interface TabContextMenuState {
  kind: TabKind;
  id: string;
  x: number;
  y: number;
}

function parseDefaultModel(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed?.model === "string" && parsed.model.trim()) {
      return parsed.model.trim();
    }
  } catch {
    // ignore malformed JSON
  }
  return null;
}

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_PROJECT_TABS: Project[] = [];
const EMPTY_PR_TABS: PullRequestWorkspaceTab[] = [];
const EMPTY_ISSUE_TABS: IssueWorkspaceTab[] = [];

export default function SessionTabBar({
  openSessions,
  focusedSessionId,
  visibleSessionIds = EMPTY_STRING_ARRAY,
  openProjectTabs = EMPTY_PROJECT_TABS,
  focusedProjectTabId = null,
  openPrTabs = EMPTY_PR_TABS,
  focusedPrTabId = null,
  openIssueTabs = EMPTY_ISSUE_TABS,
  focusedIssueTabId = null,
  openMissionControlTab = false,
  focusedMissionControlTab = false,
  missionControlBadgeCount = 0,
  onSelectMissionControlTab,
  onCloseMissionControlTab,
  openInboxTab = false,
  focusedInboxTab = false,
  inboxBadgeCount = 0,
  onSelectInboxTab,
  onCloseInboxTab,
  projects,
  agentConnections,
  sessionActivity,
  onSelectSession,
  onCloseSession,
  onSelectProjectTab,
  onCloseProjectTab,
  onOpenProjectSettings,
  onSelectPrTab,
  onClosePrTab,
  onSelectIssueTab,
  onCloseIssueTab,
  onCloseManySessions,
  onCloseTabs,
  onReorderSessions,
  onDetachSession,
  onDetachWorkspaceTab,
  pinnedSessionIds = EMPTY_STRING_ARRAY,
  onTogglePinSession,
  onNewTab,
  isCreatingSession = false,
}: SessionTabBarProps) {
  const { t } = useTranslation(["navigation", "common"]);
  const [hoveredTab, setHoveredTab] = useState<HoveredTabState | null>(null);
  const captainDisplayTitles = useMemo(
    () => disambiguateCaptainTabTitles(openSessions),
    [openSessions],
  );
  const getSessionDisplayTitle = useCallback(
    (s: Session) => captainDisplayTitles.get(s.id) ?? s.title,
    [captainDisplayTitles],
  );
  const [pulseTick, setPulseTick] = useState(0);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(
    null,
  );
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const allTabsButtonRef = useRef<HTMLButtonElement | null>(null);
  const allTabsMenuRef = useRef<HTMLDivElement | null>(null);
  const allTabsSearchRef = useRef<HTMLInputElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [isCompactTabs, setIsCompactTabs] = useState(false);
  const [allTabsMenuPos, setAllTabsMenuPos] = useState<{
    right: number;
    top: number;
  } | null>(null);
  const [allTabsQuery, setAllTabsQuery] = useState("");
  const [draggedIdx, setDraggedIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [dragGhost, setDragGhost] = useState<{
    x: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const dragOverIdxRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const lastPointerTypeRef = useRef<string>("mouse");
  const pendingDragRef = useRef<{
    index: number;
    startX: number;
    startY: number;
    offsetX: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const updateScrollState = useCallback(() => {
    const strip = scrollContainerRef.current;
    const header = headerRef.current;
    if (!strip) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      setIsOverflowing(false);
      setIsCompactTabs(false);
      return;
    }
    const maxScrollLeft = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const overflowing = maxScrollLeft > 1;
    setIsOverflowing(overflowing);
    setCanScrollLeft(strip.scrollLeft > 1);
    setCanScrollRight(strip.scrollLeft < maxScrollLeft - 1);
    const availableWidth = header?.clientWidth || strip.clientWidth;
    setIsCompactTabs(
      availableWidth > 0 &&
        ((openMissionControlTab ? 1 : 0) +
          (openInboxTab ? 1 : 0) +
          openSessions.length +
          openProjectTabs.length +
          openPrTabs.length +
          openIssueTabs.length) *
          110 >
          availableWidth,
    );
  }, [
    openMissionControlTab,
    openInboxTab,
    openSessions.length,
    openProjectTabs.length,
    openPrTabs.length,
    openIssueTabs.length,
  ]);

  useEffect(() => {
    updateScrollState();
  }, [
    updateScrollState,
    openMissionControlTab,
    focusedMissionControlTab,
    openInboxTab,
    focusedInboxTab,
    openSessions,
    openProjectTabs,
    openPrTabs,
    openIssueTabs,
    focusedSessionId,
    focusedProjectTabId,
    focusedPrTabId,
    focusedIssueTabId,
  ]);

  useEffect(() => {
    if (!isOverflowing && allTabsMenuPos) {
      setAllTabsMenuPos(null);
    }
  }, [isOverflowing, allTabsMenuPos]);

  useEffect(() => {
    const strip = scrollContainerRef.current;
    const header = headerRef.current;
    if (!strip) return;

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        updateScrollState();
      });
      observer.observe(strip);
      if (header) observer.observe(header);
    }

    window.addEventListener("resize", updateScrollState);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateScrollState);
    };
  }, [updateScrollState, openSessions.length]);

  useEffect(() => {
    const strip = scrollContainerRef.current;
    if (!strip) return;

    const handleWheel = (e: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth + 1) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        setHoveredTab(null);
        const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
        strip.scrollLeft = Math.max(
          0,
          Math.min(maxScroll, strip.scrollLeft + e.deltaY),
        );
        updateScrollState();
      }
    };

    strip.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      strip.removeEventListener("wheel", handleWheel);
    };
  }, [updateScrollState, openSessions.length]);

  useEffect(() => {
    const strip = scrollContainerRef.current;
    if (!strip) return;

    let activeEl: HTMLElement | undefined;
    if (focusedMissionControlTab) {
      activeEl =
        strip.querySelector<HTMLElement>(
          '[data-workspace-tab-id="mission-control"]',
        ) ?? undefined;
    } else if (focusedInboxTab) {
      activeEl =
        strip.querySelector<HTMLElement>('[data-workspace-tab-id="inbox"]') ??
        undefined;
    } else if (focusedPrTabId) {
      activeEl = Array.from(
        strip.querySelectorAll<HTMLElement>("[data-pr-tab-id]"),
      ).find((el) => el.getAttribute("data-pr-tab-id") === focusedPrTabId);
    } else if (focusedIssueTabId) {
      activeEl = Array.from(
        strip.querySelectorAll<HTMLElement>("[data-issue-tab-id]"),
      ).find((el) => el.getAttribute("data-issue-tab-id") === focusedIssueTabId);
    } else if (focusedProjectTabId) {
      activeEl = Array.from(
        strip.querySelectorAll<HTMLElement>("[data-project-tab-id]"),
      ).find(
        (el) => el.getAttribute("data-project-tab-id") === focusedProjectTabId,
      );
    } else if (focusedSessionId) {
      activeEl = Array.from(
        strip.querySelectorAll<HTMLElement>("[data-session-id]"),
      ).find((el) => el.getAttribute("data-session-id") === focusedSessionId);
    }
    if (!activeEl) return;

    const tabLeft = activeEl.offsetLeft;
    const tabRight = tabLeft + activeEl.offsetWidth;
    const viewLeft = strip.scrollLeft;
    const viewRight = viewLeft + strip.clientWidth;

    let targetLeft: number | null = null;
    if (tabLeft < viewLeft) {
      targetLeft = Math.max(0, tabLeft - 8);
    } else if (tabRight > viewRight) {
      targetLeft = Math.max(0, tabRight - strip.clientWidth + 8);
    }

    if (targetLeft !== null) {
      if (typeof strip.scrollTo === "function") {
        strip.scrollTo({ left: targetLeft, behavior: "smooth" });
      } else {
        strip.scrollLeft = targetLeft;
      }
      updateScrollState();
    }
  }, [
    focusedMissionControlTab,
    focusedInboxTab,
    focusedSessionId,
    focusedProjectTabId,
    focusedPrTabId,
    focusedIssueTabId,
    openMissionControlTab,
    openInboxTab,
    openSessions,
    openProjectTabs,
    openPrTabs,
    openIssueTabs,
    updateScrollState,
  ]);

  useEffect(() => {
    if (!allTabsMenuPos) return;
    allTabsSearchRef.current?.focus();
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        allTabsMenuRef.current?.contains(target) ||
        allTabsButtonRef.current?.contains(target)
      ) {
        return;
      }
      setAllTabsMenuPos(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAllTabsMenuPos(null);
    };
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [allTabsMenuPos]);

  useEffect(() => {
    if (
      hoveredTab &&
      !openSessions.some((s) => s.id === hoveredTab.sessionId)
    ) {
      setHoveredTab(null);
    }
    if (contextMenu) {
      const stillOpen =
        (contextMenu.kind === "mission-control" && openMissionControlTab) ||
        (contextMenu.kind === "inbox" && openInboxTab) ||
        (contextMenu.kind === "session" &&
          openSessions.some((s) => s.id === contextMenu.id)) ||
        (contextMenu.kind === "project" &&
          openProjectTabs.some((p) => p.id === contextMenu.id)) ||
        (contextMenu.kind === "pr" &&
          openPrTabs.some((t) => t.id === contextMenu.id)) ||
        (contextMenu.kind === "issue" &&
          openIssueTabs.some((t) => t.id === contextMenu.id));
      if (!stillOpen) {
        setContextMenu(null);
      }
    }
  }, [
    openMissionControlTab,
    openInboxTab,
    openSessions,
    openProjectTabs,
    openPrTabs,
    openIssueTabs,
    hoveredTab,
    contextMenu,
  ]);

  useEffect(() => {
    if (!contextMenu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (
        contextMenuRef.current &&
        !contextMenuRef.current.contains(e.target as Node)
      ) {
        setContextMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const handleScroll = () => setContextMenu(null);
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      let activeFromIdx = draggedIdx;

      if (pending && activeFromIdx === null) {
        const dx = e.clientX - pending.startX;
        const dy = e.clientY - pending.startY;
        if (Math.hypot(dx, dy) <= 4) return;
        activeFromIdx = pending.index;
        dragOverIdxRef.current = pending.index;
        suppressClickRef.current = true;
        setHoveredTab(null);
        setContextMenu(null);
        setDraggedIdx(pending.index);
        setDragOverIdx(pending.index);
        setDragGhost({
          x: e.clientX - pending.offsetX,
          top: pending.top,
          width: pending.width,
          height: pending.height,
        });
      } else if (activeFromIdx !== null && pending) {
        setDragGhost((prev) =>
          prev ? { ...prev, x: e.clientX - pending.offsetX } : prev,
        );
      }

      if (activeFromIdx === null) return;

      const container = scrollContainerRef.current;
      if (!container) return;
      const tabEls = Array.from(
        container.querySelectorAll<HTMLElement>("[data-tab-index]"),
      );
      let matchedIdx: number | null = null;
      for (const el of tabEls) {
        const idxAttr = el.getAttribute("data-tab-index");
        if (idxAttr === null) continue;
        const rect = el.getBoundingClientRect();
        if (e.clientX >= rect.left && e.clientX <= rect.right) {
          matchedIdx = Number(idxAttr);
          break;
        }
      }
      if (matchedIdx === null && tabEls.length > 0) {
        const firstRect = tabEls[0].getBoundingClientRect();
        const lastRect = tabEls[tabEls.length - 1].getBoundingClientRect();
        if (e.clientX < firstRect.left) {
          matchedIdx = 0;
        } else if (e.clientX > lastRect.right) {
          matchedIdx = tabEls.length - 1;
        }
      }
      if (matchedIdx !== null) {
        dragOverIdxRef.current = matchedIdx;
        setDragOverIdx(matchedIdx);
      }
    };

    const handlePointerEnd = () => {
      const pending = pendingDragRef.current;
      const fromIdx = draggedIdx ?? (suppressClickRef.current ? pending?.index ?? null : null);
      const targetIdx = dragOverIdxRef.current;
      if (
        fromIdx !== null &&
        targetIdx !== null &&
        targetIdx !== fromIdx &&
        onReorderSessions
      ) {
        onReorderSessions(fromIdx, targetIdx);
      }
      pendingDragRef.current = null;
      dragOverIdxRef.current = null;
      setDraggedIdx(null);
      setDragOverIdx(null);
      setDragGhost(null);
      if (suppressClickRef.current) {
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
    };
  }, [draggedIdx, onReorderSessions]);

  useEffect(() => {
    if (draggedIdx === null) return;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "grabbing";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
    };
  }, [draggedIdx]);

  useEffect(() => {
    const currentNow = Date.now();
    let earliestExpiry: number | null = null;
    for (const s of openSessions) {
      const until = sessionActivity[s.id]?.completionPulseUntil;
      if (typeof until === "number" && until > currentNow) {
        if (earliestExpiry === null || until < earliestExpiry) {
          earliestExpiry = until;
        }
      }
    }
    if (earliestExpiry === null) return;
    const delay = Math.max(0, earliestExpiry - currentNow) + 16;
    const timer = window.setTimeout(() => {
      setPulseTick((t) => t + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [openSessions, sessionActivity, pulseTick]);

  const closeBatch = (ids: string[]) => {
    if (ids.length === 0) return;
    if (onCloseManySessions) {
      onCloseManySessions(ids);
    } else {
      ids.forEach((id) => onCloseSession(id));
    }
  };

  const openTabContextMenu = (
    e: React.MouseEvent,
    kind: TabKind,
    id: string,
  ) => {
    e.preventDefault();
    setHoveredTab(null);
    setAllTabsMenuPos(null);
    const vw = typeof window !== "undefined" ? window.innerWidth : 800;
    const vh = typeof window !== "undefined" ? window.innerHeight : 600;
    const x = Math.max(8, Math.min(e.clientX, vw - 200));
    const y = Math.max(8, Math.min(e.clientY, vh - 230));
    setContextMenu({ kind, id, x, y });
  };

  const canCloseTab = (tab: CloseableTabRef): boolean => {
    switch (tab.kind) {
      case "mission-control":
        return Boolean(onCloseMissionControlTab);
      case "inbox":
        return Boolean(onCloseInboxTab);
      case "session":
        return true;
      case "project":
        return Boolean(onCloseProjectTab);
      case "pr":
        return Boolean(onClosePrTab);
      case "issue":
        return Boolean(onCloseIssueTab);
    }
  };

  const closeSingleTab = (tab: CloseableTabRef) => {
    switch (tab.kind) {
      case "mission-control":
        onCloseMissionControlTab?.();
        break;
      case "inbox":
        onCloseInboxTab?.();
        break;
      case "session":
        onCloseSession(tab.id);
        break;
      case "project":
        onCloseProjectTab?.(tab.id);
        break;
      case "pr":
        onClosePrTab?.(tab.id);
        break;
      case "issue":
        onCloseIssueTab?.(tab.id);
        break;
    }
  };

  const closeTabList = (tabs: CloseableTabRef[]) => {
    const closable = tabs.filter(canCloseTab);
    if (closable.length === 0) return;
    if (onCloseTabs) {
      onCloseTabs(closable);
      return;
    }
    const sessionIds: string[] = [];
    for (const tab of closable) {
      if (tab.kind === "session") {
        sessionIds.push(tab.id);
      } else {
        closeSingleTab(tab);
      }
    }
    if (sessionIds.length > 0) {
      closeBatch(sessionIds);
    }
  };

  if (
    !openMissionControlTab &&
    !openInboxTab &&
    openSessions.length === 0 &&
    openProjectTabs.length === 0 &&
    openPrTabs.length === 0 &&
    openIssueTabs.length === 0
  ) {
    return null;
  }

  const defaultAgent = agentConnections.find((a) => a.is_default);

  const showTooltipFor = (sessionId: string, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    const viewportWidth =
      typeof window !== "undefined" ? window.innerWidth : 0;
    const left =
      viewportWidth > 0
        ? Math.max(8, Math.min(rect.left, viewportWidth - 280))
        : rect.left;
    setHoveredTab({
      sessionId,
      left,
      top: rect.bottom + 6,
    });
  };

  const hoveredSession = hoveredTab
    ? openSessions.find((s) => s.id === hoveredTab.sessionId) ?? null
    : null;

  const now = Date.now();
  const isCompletionPulsing = (act?: SessionActivity) =>
    typeof act?.completionPulseUntil === "number" &&
    act.completionPulseUntil > now;

  const resolveMeta = (session: Session) => {
    const project = session.project_id
      ? projects.find((p) => p.id === session.project_id)
      : undefined;
    const agentId =
      session.agent_connection_id ?? project?.default_agent_connection_id;
    const agent = agentId
      ? agentConnections.find((a) => a.id === agentId)
      : defaultAgent;
    const act = sessionActivity[session.id];
    const pulsing = isCompletionPulsing(act);
    const model =
      act?.model ||
      parseDefaultModel(project?.default_config_options) ||
      parseDefaultModel(agent?.default_config_options) ||
      null;
    const mode = act?.mode ?? null;
    const statusLabel = act?.hasPendingPermission
      ? t("navigation:tabBar.status.waitingPermission")
      : act?.isLoading
        ? t("navigation:tabBar.status.running")
        : act?.completionState === "error"
          ? t("navigation:tabBar.status.finishedWithError")
          : act?.completionState === "finished"
            ? t("navigation:tabBar.status.finished")
            : t("navigation:tabBar.status.idle");
    const statusTone = act?.hasPendingPermission
      ? "bg-amber-500/15 text-amber-400 border-amber-500/30"
      : act?.isLoading
        ? "bg-primary/15 text-primary border-primary/30"
        : act?.completionState === "error"
          ? "bg-rose-500/15 text-rose-400 border-rose-500/30"
          : act?.completionState === "finished"
            ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
            : "bg-muted text-muted-foreground border-border";
    const dotTone = act?.hasPendingPermission
      ? "bg-amber-500 animate-pulse"
      : act?.isLoading
        ? "bg-primary animate-pulse"
        : act?.completionState === "error"
          ? cn("bg-rose-500", pulsing && "animate-pulse")
          : act?.completionState === "finished"
            ? cn("bg-emerald-500", pulsing && "animate-pulse")
            : "bg-muted-foreground/50";

    return {
      project,
      agent,
      model,
      mode,
      statusLabel,
      statusTone,
      dotTone,
    };
  };

  const hoveredMeta = hoveredSession ? resolveMeta(hoveredSession) : null;

  const hasAnyPendingPermission = openSessions.some(
    (s) => sessionActivity[s.id]?.hasPendingPermission,
  );
  const hasAnyError = openSessions.some((s) => {
    const act = sessionActivity[s.id];
    return !act?.hasPendingPermission && !act?.isLoading && act?.completionState === "error";
  });
  const hasAnyErrorPulsing = openSessions.some((s) => {
    const act = sessionActivity[s.id];
    return (
      !act?.hasPendingPermission &&
      !act?.isLoading &&
      act?.completionState === "error" &&
      isCompletionPulsing(act)
    );
  });
  const hasAnyFinished = openSessions.some((s) => {
    const act = sessionActivity[s.id];
    return !act?.hasPendingPermission && !act?.isLoading && act?.completionState === "finished";
  });
  const hasAnyFinishedPulsing = openSessions.some((s) => {
    const act = sessionActivity[s.id];
    return (
      !act?.hasPendingPermission &&
      !act?.isLoading &&
      act?.completionState === "finished" &&
      isCompletionPulsing(act)
    );
  });
  const hasAnyLoading = openSessions.some(
    (s) => sessionActivity[s.id]?.isLoading,
  );
  const overflowStatus = hasAnyPendingPermission
    ? {
        key: "permission" as const,
        className: "bg-amber-500 animate-pulse",
        label: t("navigation:tabBar.status.waitingPermission"),
      }
    : hasAnyError
      ? {
          key: "error" as const,
          className: cn("bg-rose-500", hasAnyErrorPulsing && "animate-pulse"),
          label: t("navigation:tabBar.status.finishedWithError"),
        }
      : hasAnyFinished
        ? {
            key: "finished" as const,
            className: cn(
              "bg-emerald-500",
              hasAnyFinishedPulsing && "animate-pulse",
            ),
            label: t("navigation:tabBar.status.finished"),
          }
        : hasAnyLoading
          ? {
              key: "running" as const,
              className: "bg-primary animate-pulse",
              label: t("navigation:tabBar.status.running"),
            }
          : null;

  const scrollTabsBy = (direction: -1 | 1) => {
    const strip = scrollContainerRef.current;
    if (!strip) return;
    setHoveredTab(null);
    const step = Math.max(200, Math.round(strip.clientWidth * 0.75));
    const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const nextLeft = Math.max(
      0,
      Math.min(maxScroll, strip.scrollLeft + direction * step),
    );
    if (typeof strip.scrollTo === "function") {
      strip.scrollTo({ left: nextLeft, behavior: "smooth" });
    } else {
      strip.scrollLeft = nextLeft;
    }
    updateScrollState();
  };

  const normalizedQuery = allTabsQuery.trim().toLowerCase();
  const filteredOpenSessions = normalizedQuery
    ? openSessions.filter((s) => {
        if (s.title.toLowerCase().includes(normalizedQuery)) return true;
        const proj = s.project_id
          ? projects.find((p) => p.id === s.project_id)
          : undefined;
        const projectLabel = proj?.name ?? "quick chat";
        return projectLabel.toLowerCase().includes(normalizedQuery);
      })
    : openSessions;
  const filteredOpenProjectTabs = normalizedQuery
    ? openProjectTabs.filter(
        (p) =>
          p.name.toLowerCase().includes(normalizedQuery) ||
          "project settings".includes(normalizedQuery),
      )
    : openProjectTabs;
  const showMissionControlInOverflow =
    openMissionControlTab &&
    (!normalizedQuery || "mission control".includes(normalizedQuery));
  const showInboxInOverflow =
    openInboxTab &&
    (!normalizedQuery || "inbox".includes(normalizedQuery));
  const totalOpenTabCount =
    (openMissionControlTab ? 1 : 0) +
    (openInboxTab ? 1 : 0) +
    openSessions.length +
    openProjectTabs.length +
    openPrTabs.length +
    openIssueTabs.length;

  return (
    <>
      <header
        ref={headerRef}
        className="hidden md:flex h-8 md:h-9 bg-muted/25 helix-glass-tab-bar items-stretch min-w-0 shrink-0 select-none"
      >
        {canScrollLeft && (
          <button
            type="button"
            aria-label={t("navigation:tabBar.scrollLeft")}
            title={t("navigation:tabBar.scrollLeft")}
            onClick={() => scrollTabsBy(-1)}
            className="hidden md:flex h-full px-1.5 items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/40 border-r border-border/50 border-b border-border transition-colors shrink-0"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        )}

        <div
          ref={scrollContainerRef}
          data-testid="session-tab-strip"
          onScroll={() => {
            setHoveredTab(null);
            updateScrollState();
          }}
          className="flex items-stretch min-w-0 overflow-x-auto no-scrollbar"
        >
          {openMissionControlTab && (
            <div
              key="workspace:mission-control"
              data-workspace-tab-id="mission-control"
              data-testid="tab-mission-control"
              title={t("navigation:views.missionControl")}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1 && onCloseMissionControlTab) {
                  e.preventDefault();
                  e.stopPropagation();
                  onCloseMissionControlTab();
                }
              }}
              onContextMenu={(e) =>
                openTabContextMenu(e, "mission-control", "mission-control")
              }
              onClick={(e) => {
                const target = e.target as HTMLElement | null;
                if (target?.closest('button[aria-label^="Close tab"]')) {
                  return;
                }
                onSelectMissionControlTab?.();
              }}
              className={cn(
                "group relative flex items-center h-full text-xs transition-colors shrink-0 cursor-pointer min-w-[110px] max-w-[200px] border-r border-border/50 border-t-2 border-b",
                isCompactTabs ? "gap-1.5 pl-2.5 pr-1.5" : "gap-2 pl-3 pr-2",
                focusedMissionControlTab
                  ? "bg-background helix-glass-tab-active text-foreground font-medium border-t-primary border-b-transparent z-10"
                  : "bg-transparent text-muted-foreground hover:text-foreground hover:bg-background/40 border-t-transparent border-b-border",
              )}
            >
              <LayoutDashboard
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  focusedMissionControlTab ? "text-primary" : "text-primary/75",
                )}
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectMissionControlTab?.();
                }}
                className="h-full flex items-center flex-1 min-w-0 text-left cursor-pointer"
              >
                <span className="truncate">{t("navigation:views.missionControl")}</span>
              </button>
              {missionControlBadgeCount > 0 && (
                <span
                  data-testid="tab-mission-control-badge"
                  className="px-1.5 py-0.25 rounded-full text-[10px] leading-tight font-semibold tabular-nums bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0"
                >
                  {missionControlBadgeCount > 99 ? "99+" : missionControlBadgeCount}
                </span>
              )}
              {onCloseMissionControlTab && (
                <button
                  type="button"
                  aria-label="Close tab Mission Control"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseMissionControlTab();
                  }}
                  className={cn(
                    "h-6 w-6 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity shrink-0",
                    focusedMissionControlTab
                      ? "opacity-80 md:opacity-70 hover:opacity-100"
                      : "opacity-70 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100",
                  )}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {openInboxTab && (
            <div
              key="workspace:inbox"
              data-workspace-tab-id="inbox"
              data-testid="tab-inbox"
              title={t("navigation:views.inbox")}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                }
              }}
              onAuxClick={(e) => {
                if (e.button === 1 && onCloseInboxTab) {
                  e.preventDefault();
                  e.stopPropagation();
                  onCloseInboxTab();
                }
              }}
              onContextMenu={(e) => openTabContextMenu(e, "inbox", "inbox")}
              onClick={(e) => {
                const target = e.target as HTMLElement | null;
                if (target?.closest('button[aria-label^="Close tab"]')) {
                  return;
                }
                onSelectInboxTab?.();
              }}
              className={cn(
                "group relative flex items-center h-full text-xs transition-colors shrink-0 cursor-pointer min-w-[96px] max-w-[180px] border-r border-border/50 border-t-2 border-b",
                isCompactTabs ? "gap-1.5 pl-2.5 pr-1.5" : "gap-2 pl-3 pr-2",
                focusedInboxTab
                  ? "bg-background helix-glass-tab-active text-foreground font-medium border-t-primary border-b-transparent z-10"
                  : "bg-transparent text-muted-foreground hover:text-foreground hover:bg-background/40 border-t-transparent border-b-border",
              )}
            >
              <Inbox
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  focusedInboxTab ? "text-primary" : "text-primary/75",
                )}
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectInboxTab?.();
                }}
                className="h-full flex items-center flex-1 min-w-0 text-left cursor-pointer"
              >
                <span className="truncate">{t("navigation:views.inbox")}</span>
              </button>
              {inboxBadgeCount > 0 && (
                <span
                  data-testid="tab-inbox-badge"
                  className="px-1.5 py-0.25 rounded-full text-[10px] leading-tight font-semibold tabular-nums bg-primary/15 text-primary border border-primary/30 shrink-0"
                >
                  {inboxBadgeCount > 99 ? "99+" : inboxBadgeCount}
                </span>
              )}
              {onCloseInboxTab && (
                <button
                  type="button"
                  aria-label="Close tab Inbox"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseInboxTab();
                  }}
                  className={cn(
                    "h-6 w-6 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity shrink-0",
                    focusedInboxTab
                      ? "opacity-80 md:opacity-70 hover:opacity-100"
                      : "opacity-70 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100",
                  )}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {openSessions.map((s, idx) => {
            const isFocused =
              !focusedMissionControlTab &&
              !focusedInboxTab &&
              !focusedPrTabId &&
              !focusedIssueTabId &&
              !focusedProjectTabId &&
              focusedSessionId === s.id;
            const isVisibleInPane =
              visibleSessionIds.length > 1 &&
              !isFocused &&
              visibleSessionIds.includes(s.id);
            const act = sessionActivity[s.id];
            const isHovered = hoveredTab?.sessionId === s.id;
            const isDraggingThis = draggedIdx === idx;
            const showDropBefore =
              draggedIdx !== null && dragOverIdx === idx && draggedIdx > idx;
            const showDropAfter =
              draggedIdx !== null && dragOverIdx === idx && draggedIdx < idx;

            return (
              <div
                key={s.id}
                data-tab-index={idx}
                data-session-id={s.id}
                data-pane-visible={isVisibleInPane ? "true" : undefined}
                onPointerEnter={(e) => {
                  lastPointerTypeRef.current = e.pointerType || "mouse";
                }}
                onPointerDown={(e) => {
                  lastPointerTypeRef.current = e.pointerType || "mouse";
                  if (e.pointerType === "touch") {
                    setHoveredTab(null);
                    return;
                  }
                  if (
                    e.button !== 0 ||
                    !onReorderSessions ||
                    openSessions.length <= 1
                  ) {
                    return;
                  }
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('button[aria-label^="Close tab"]')) {
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  pendingDragRef.current = {
                    index: idx,
                    startX: e.clientX,
                    startY: e.clientY,
                    offsetX: e.clientX - rect.left,
                    top: rect.top,
                    width: rect.width,
                    height: rect.height,
                  };
                }}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                  }
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    e.stopPropagation();
                    setHoveredTab(null);
                    setContextMenu(null);
                    onCloseSession(s.id);
                  }
                }}
                onContextMenu={(e) => openTabContextMenu(e, "session", s.id)}
                onMouseEnter={(e) => {
                  if (
                    !contextMenu &&
                    !allTabsMenuPos &&
                    lastPointerTypeRef.current !== "touch"
                  ) {
                    showTooltipFor(s.id, e.currentTarget);
                  }
                }}
                onMouseLeave={() =>
                  setHoveredTab((prev) =>
                    prev?.sessionId === s.id ? null : prev,
                  )
                }
                onFocus={(e) => {
                  if (
                    !allTabsMenuPos &&
                    lastPointerTypeRef.current !== "touch"
                  ) {
                    showTooltipFor(s.id, e.currentTarget);
                  }
                }}
                onBlur={(e) => {
                  if (
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    setHoveredTab((prev) =>
                      prev?.sessionId === s.id ? null : prev,
                    );
                  }
                }}
                onClick={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('button[aria-label^="Close tab"]')) {
                    return;
                  }
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    return;
                  }
                  onSelectSession(s);
                }}
                className={cn(
                  "group relative flex items-center h-full text-xs transition-colors shrink-0 cursor-pointer min-w-[128px] max-w-[220px] md:flex-[0_1_200px] md:min-w-[128px] border-r border-border/50 border-t-2 border-b",
                  isCompactTabs
                    ? "gap-2 pl-3 pr-2 md:gap-1 md:px-1.5"
                    : "gap-2 pl-3 pr-2",
                  isFocused
                    ? "bg-background helix-glass-tab-active text-foreground font-medium border-t-primary border-b-transparent z-10"
                    : isVisibleInPane
                      ? "bg-background/55 text-foreground/90 hover:text-foreground hover:bg-background/75 border-t-primary/45 border-b-border"
                      : "bg-transparent text-muted-foreground hover:text-foreground hover:bg-background/40 border-t-transparent border-b-border",
                  isDraggingThis && "opacity-40",
                )}
              >
                {showDropBefore && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute left-0 top-0 bottom-0 w-0.5 bg-primary z-20"
                  />
                )}
                {showDropAfter && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-0 top-0 bottom-0 w-0.5 bg-primary z-20"
                  />
                )}
                {(() => {
                  const tabStatus = act?.hasPendingPermission
                    ? {
                        key: "permission",
                        label: t("navigation:tabBar.status.waitingPermission"),
                        className: "bg-amber-500 animate-pulse",
                      }
                    : act?.isLoading
                      ? {
                          key: "running",
                          label: t("navigation:tabBar.status.running"),
                          className: "bg-primary animate-pulse",
                        }
                      : act?.completionState === "error"
                        ? {
                            key: "error",
                            label: t("navigation:tabBar.status.finishedWithError"),
                            className: cn(
                              "bg-rose-500",
                              isCompletionPulsing(act) && "animate-pulse",
                            ),
                          }
                        : act?.completionState === "finished"
                          ? {
                              key: "finished",
                              label: t("navigation:tabBar.status.finished"),
                              className: cn(
                                "bg-emerald-500",
                                isCompletionPulsing(act) && "animate-pulse",
                              ),
                            }
                          : null;

                  if (tabStatus) {
                    return (
                      <span
                        data-testid={`tab-status-dot-${s.id}`}
                        data-status={tabStatus.key}
                        aria-label={tabStatus.label}
                        className={cn(
                          "h-1.5 w-1.5 rounded-full shrink-0",
                          tabStatus.className,
                        )}
                      />
                    );
                  }
                  if (isVisibleInPane) {
                    return (
                      <span
                        aria-hidden="true"
                        data-testid={`tab-visible-dot-${s.id}`}
                        title={t("navigation:tabBar.visibleInPane")}
                        className="h-1.5 w-1.5 rounded-full shrink-0 bg-primary/50"
                      />
                    );
                  }
                  return null;
                })()}
                <button
                  type="button"
                  aria-describedby={
                    isHovered ? `tab-tooltip-${s.id}` : undefined
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false;
                      return;
                    }
                    onSelectSession(s);
                  }}
                  className="h-full flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer"
                >
                  {s.session_kind === "captain" && (
                    <Compass
                      aria-hidden="true"
                      data-testid={`tab-captain-icon-${s.id}`}
                      className="h-3.5 w-3.5 text-primary shrink-0"
                    />
                  )}
                  {getOriginPlatform(s) && (
                    <OriginPlatformBadge
                      platform={getOriginPlatform(s)}
                      iconOnly
                      testId={`tab-origin-badge-${s.id}`}
                    />
                  )}
                  <span className="truncate">{getSessionDisplayTitle(s)}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Close tab ${getSessionDisplayTitle(s)}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHoveredTab((prev) =>
                      prev?.sessionId === s.id ? null : prev,
                    );
                    onCloseSession(s.id);
                  }}
                  className={cn(
                    "h-6 w-6 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity shrink-0",
                    isFocused
                      ? cn(
                          "opacity-80 md:opacity-70 hover:opacity-100",
                          isCompactTabs &&
                            "md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 md:absolute md:right-1 md:bg-background/90 md:shadow-sm",
                        )
                      : cn(
                          "opacity-70 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100",
                          isCompactTabs &&
                            "md:absolute md:right-1 md:bg-background/90 md:shadow-sm",
                        ),
                  )}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
          {openProjectTabs.map((project) => {
            const isFocused =
              !focusedMissionControlTab &&
              !focusedInboxTab &&
              !focusedPrTabId &&
              !focusedIssueTabId &&
              focusedProjectTabId === project.id;
            const tooltipTitle = project.working_dir
              ? `${project.name} · ${project.working_dir}`
              : `${project.name} · ${t("navigation:tabBar.projectSettings")}`;
            return (
              <div
                key={`project:${project.id}`}
                data-project-tab-id={project.id}
                title={tooltipTitle}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                  }
                }}
                onAuxClick={(e) => {
                  if (e.button === 1 && onCloseProjectTab) {
                    e.preventDefault();
                    e.stopPropagation();
                    onCloseProjectTab(project.id);
                  }
                }}
                onContextMenu={(e) =>
                  openTabContextMenu(e, "project", project.id)
                }
                onClick={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('button[aria-label^="Close tab"]')) {
                    return;
                  }
                  onSelectProjectTab?.(project);
                }}
                className={cn(
                  "group relative flex items-center h-full text-xs transition-colors shrink-0 cursor-pointer min-w-[110px] max-w-[220px] md:flex-[0_1_200px] md:min-w-[60px] border-r border-border/50 border-t-2 border-b",
                  isCompactTabs
                    ? "gap-1.5 pl-2.5 pr-1.5"
                    : "gap-2 pl-3 pr-2",
                  isFocused
                    ? "bg-background helix-glass-tab-active text-foreground font-medium border-t-primary border-b-transparent z-10"
                    : "bg-transparent text-muted-foreground hover:text-foreground hover:bg-background/40 border-t-transparent border-b-border",
                )}
              >
                <FolderOpen
                  className={cn(
                    "h-3.5 w-3.5 shrink-0",
                    isFocused ? "text-primary" : "text-primary/75",
                  )}
                />
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectProjectTab?.(project);
                  }}
                  className="h-full flex items-center flex-1 min-w-0 text-left cursor-pointer"
                >
                  <span className="truncate">{project.name}</span>
                </button>
                {onCloseProjectTab && (
                  <button
                    type="button"
                    aria-label={`Close tab ${project.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseProjectTab(project.id);
                    }}
                    className={cn(
                      "h-6 w-6 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity shrink-0",
                      isFocused
                        ? "opacity-80 md:opacity-70 hover:opacity-100"
                        : "opacity-70 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100",
                    )}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
          {openPrTabs.map((tab) => {
            const isFocused =
              !focusedMissionControlTab &&
              !focusedInboxTab &&
              focusedPrTabId === tab.id;
            const iconTone =
              tab.kind === "inbox"
                ? "text-primary"
                : tab.isDraft && tab.state === "open"
                  ? "text-muted-foreground"
                  : tab.state === "merged"
                    ? "text-violet-500"
                    : tab.state === "closed"
                      ? "text-rose-500"
                      : "text-emerald-500";
            const tooltipTitle =
              tab.kind === "inbox"
                ? t("navigation:tabBar.allPullRequests")
                : `${tab.projectName ? `${tab.projectName} · ` : ""}PR #${tab.prNumber}: ${tab.title}`;
            const label =
              tab.kind === "inbox"
                ? t("navigation:views.pullRequests")
                : `#${tab.prNumber} ${tab.title}`;
            return (
              <div
                key={tab.id}
                data-pr-tab-id={tab.id}
                title={tooltipTitle}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                  }
                }}
                onAuxClick={(e) => {
                  if (e.button === 1 && onClosePrTab) {
                    e.preventDefault();
                    e.stopPropagation();
                    onClosePrTab(tab.id);
                  }
                }}
                onContextMenu={(e) => openTabContextMenu(e, "pr", tab.id)}
                onClick={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('button[aria-label^="Close tab"]')) {
                    return;
                  }
                  onSelectPrTab?.(tab);
                }}
                className={cn(
                  "group relative flex items-center h-full text-xs transition-colors shrink-0 cursor-pointer min-w-[110px] max-w-[240px] md:flex-[0_1_210px] md:min-w-[60px] border-r border-border/50 border-t-2 border-b",
                  isCompactTabs
                    ? "gap-1.5 pl-2.5 pr-1.5"
                    : "gap-2 pl-3 pr-2",
                  isFocused
                    ? "bg-background helix-glass-tab-active text-foreground font-medium border-t-primary border-b-transparent z-10"
                    : "bg-transparent text-muted-foreground hover:text-foreground hover:bg-background/40 border-t-transparent border-b-border",
                )}
              >
                <GitPullRequest className={cn("h-3.5 w-3.5 shrink-0", iconTone)} />
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectPrTab?.(tab);
                  }}
                  className="h-full flex items-center flex-1 min-w-0 text-left cursor-pointer"
                >
                  <span className="truncate">{label}</span>
                </button>
                {onClosePrTab && (
                  <button
                    type="button"
                    aria-label={`Close tab ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClosePrTab(tab.id);
                    }}
                    className={cn(
                      "h-6 w-6 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity shrink-0",
                      isFocused
                        ? "opacity-80 md:opacity-70 hover:opacity-100"
                        : "opacity-70 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100",
                    )}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}

          {openIssueTabs.map((tab) => {
            const isFocused =
              !focusedMissionControlTab &&
              !focusedInboxTab &&
              !focusedPrTabId &&
              focusedIssueTabId === tab.id;
            const iconTone =
              tab.kind === "inbox"
                ? "text-primary"
                : tab.stateCategory === "closed"
                  ? "text-violet-500"
                  : tab.stateCategory === "in_progress"
                    ? "text-amber-500"
                    : "text-emerald-500";
            const label =
              tab.kind === "inbox"
                ? t("navigation:views.issuesAndWorkItems")
                : `${tab.displayKey || `#${tab.issueKey}`} ${tab.title}`;
            const tooltipTitle =
              tab.kind === "inbox"
                ? t("navigation:tabBar.allIssuesAndWorkItems")
                : `${tab.projectName ? `${tab.projectName} · ` : ""}${label}`;
            return (
              <div
                key={tab.id}
                data-issue-tab-id={tab.id}
                title={tooltipTitle}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                  }
                }}
                onAuxClick={(e) => {
                  if (e.button === 1 && onCloseIssueTab) {
                    e.preventDefault();
                    e.stopPropagation();
                    onCloseIssueTab(tab.id);
                  }
                }}
                onContextMenu={(e) => openTabContextMenu(e, "issue", tab.id)}
                onClick={(e) => {
                  const target = e.target as HTMLElement | null;
                  if (target?.closest('button[aria-label^="Close tab"]')) {
                    return;
                  }
                  onSelectIssueTab?.(tab);
                }}
                className={cn(
                  "group relative flex items-center h-full text-xs transition-colors shrink-0 cursor-pointer min-w-[110px] max-w-[240px] md:flex-[0_1_210px] md:min-w-[60px] border-r border-border/50 border-t-2 border-b",
                  isCompactTabs
                    ? "gap-1.5 pl-2.5 pr-1.5"
                    : "gap-2 pl-3 pr-2",
                  isFocused
                    ? "bg-background helix-glass-tab-active text-foreground font-medium border-t-primary border-b-transparent z-10"
                    : "bg-transparent text-muted-foreground hover:text-foreground hover:bg-background/40 border-t-transparent border-b-border",
                )}
              >
                <CircleDot className={cn("h-3.5 w-3.5 shrink-0", iconTone)} />
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectIssueTab?.(tab);
                  }}
                  className="h-full flex items-center flex-1 min-w-0 text-left cursor-pointer"
                >
                  <span className="truncate">{label}</span>
                </button>
                {onCloseIssueTab && (
                  <button
                    type="button"
                    aria-label={`Close tab ${label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseIssueTab(tab.id);
                    }}
                    className={cn(
                      "h-6 w-6 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity shrink-0",
                      isFocused
                        ? "opacity-80 md:opacity-70 hover:opacity-100"
                        : "opacity-70 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100",
                    )}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {canScrollRight && (
          <button
            type="button"
            aria-label={t("navigation:tabBar.scrollRight")}
            title={t("navigation:tabBar.scrollRight")}
            onClick={() => scrollTabsBy(1)}
            className="hidden md:flex h-full px-1.5 items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/40 border-l border-border/50 border-b border-border transition-colors shrink-0"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        )}

        {onNewTab && (
          <button
            type="button"
            aria-label={t("navigation:tabBar.newChatTab")}
            title={t("navigation:sidebar.newChat")}
            disabled={isCreatingSession}
            onClick={onNewTab}
            className="h-full px-2 md:px-2.5 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/40 border-b border-border transition-colors shrink-0 disabled:opacity-50 disabled:pointer-events-none"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}

        {isOverflowing && (
          <button
            ref={allTabsButtonRef}
            type="button"
            aria-label={t("navigation:tabBar.showAllOpenTabs")}
            aria-expanded={Boolean(allTabsMenuPos)}
            aria-haspopup="dialog"
            title={t("navigation:tabBar.allOpenTabsCount", {
              count: totalOpenTabCount,
            })}
            onClick={() => {
              setHoveredTab(null);
              setContextMenu(null);
              if (allTabsMenuPos) {
                setAllTabsMenuPos(null);
                return;
              }
              const rect = allTabsButtonRef.current?.getBoundingClientRect();
              const vw =
                typeof window !== "undefined" ? window.innerWidth : 800;
              const right = rect ? Math.max(8, vw - rect.right) : 8;
              const top = rect ? rect.bottom + 4 : 40;
              setAllTabsQuery("");
              setAllTabsMenuPos({ right, top });
            }}
            className={cn(
              "h-full px-1.5 md:px-2 flex items-center gap-1 text-xs border-l border-border/50 border-b border-border transition-colors shrink-0",
              allTabsMenuPos
                ? "bg-background text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-background/40",
            )}
          >
            {overflowStatus && (
              <span
                data-testid="overflow-tabs-status-dot"
                data-status={overflowStatus.key}
                aria-label={overflowStatus.label}
                className={cn(
                  "h-1.5 w-1.5 rounded-full shrink-0",
                  overflowStatus.className,
                )}
              />
            )}
            <span className="tabular-nums font-medium">
              » {totalOpenTabCount}
            </span>
            <ChevronDown className="h-3 w-3 shrink-0" />
          </button>
        )}

        <div
          aria-hidden="true"
          className="flex-1 min-w-0 border-b border-border"
        />
      </header>

      {!contextMenu &&
        !allTabsMenuPos &&
        hoveredTab &&
        hoveredSession &&
        hoveredMeta && (
        <div
          id={`tab-tooltip-${hoveredSession.id}`}
          role="tooltip"
          style={{ left: hoveredTab.left, top: hoveredTab.top }}
          className="fixed pointer-events-none z-50 bg-card text-card-foreground border border-border rounded-lg shadow-lg px-3 py-2 text-xs max-w-[280px] space-y-1.5"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="font-medium text-foreground break-words leading-snug">
              {getSessionDisplayTitle(hoveredSession)}
            </span>
            <span
              className={cn(
                "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0",
                hoveredMeta.statusTone,
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full shrink-0",
                  hoveredMeta.dotTone,
                )}
              />
              {hoveredMeta.statusLabel}
            </span>
          </div>

          <div className="space-y-1 text-muted-foreground">
            <div className="flex items-center gap-1.5 min-w-0">
              {hoveredMeta.project ? (
                <>
                  <FolderOpen className="h-3 w-3 shrink-0" />
                  <span className="truncate text-foreground/90">
                    {hoveredMeta.project.name}
                  </span>
                </>
              ) : hoveredSession.session_kind === "captain" ? (
                <>
                  <Compass className="h-3 w-3 shrink-0 text-primary" />
                  <span className="truncate text-foreground/90">
                    {t("navigation:simpleMode.workspace")}
                  </span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span className="truncate text-foreground/90">
                    {t("navigation:tabBar.quickChat")}
                  </span>
                </>
              )}
            </div>

            {hoveredSession.worktree_branch && (
              <div className="flex items-center gap-1.5 min-w-0">
                <GitBranch className="h-3 w-3 shrink-0" />
                <span className="truncate font-mono text-[11px]">
                  {hoveredSession.worktree_branch}
                </span>
              </div>
            )}

            {hoveredMeta.agent && (
              <div className="flex items-center gap-1.5 min-w-0">
                <Bot className="h-3 w-3 shrink-0" />
                <span className="truncate">{hoveredMeta.agent.name}</span>
              </div>
            )}

            {(hoveredMeta.model || hoveredMeta.mode) && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {hoveredMeta.model && (
                  <span className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
                    <Cpu className="h-3 w-3 shrink-0" />
                    <span className="truncate">{hoveredMeta.model}</span>
                  </span>
                )}
                {hoveredMeta.mode && (
                  <span className="px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-[10px] font-medium">
                    {hoveredMeta.mode}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {contextMenu &&
        (() => {
          const orderedTabs: CloseableTabRef[] = [
            ...(openMissionControlTab
              ? [{ kind: "mission-control" as const, id: "mission-control" }]
              : []),
            ...(openInboxTab
              ? [{ kind: "inbox" as const, id: "inbox" }]
              : []),
            ...openSessions.map((s) => ({
              kind: "session" as const,
              id: s.id,
            })),
            ...openProjectTabs.map((p) => ({
              kind: "project" as const,
              id: p.id,
            })),
            ...openPrTabs.map((t) => ({
              kind: "pr" as const,
              id: t.id,
            })),
            ...openIssueTabs.map((t) => ({
              kind: "issue" as const,
              id: t.id,
            })),
          ];

          const targetIdx = orderedTabs.findIndex(
            (t) => t.kind === contextMenu.kind && t.id === contextMenu.id,
          );
          if (targetIdx === -1) return null;

          const targetRef = orderedTabs[targetIdx];
          const canCloseTarget = canCloseTab(targetRef);
          const otherTabs = orderedTabs
            .filter((_, i) => i !== targetIdx)
            .filter(canCloseTab);
          const rightTabs = orderedTabs
            .slice(targetIdx + 1)
            .filter(canCloseTab);
          const allTabs = orderedTabs.filter(canCloseTab);

          const targetSession =
            targetRef.kind === "session"
              ? (openSessions.find((s) => s.id === targetRef.id) ?? null)
              : null;
          const isTargetPinned = Boolean(
            targetSession && pinnedSessionIds.includes(targetSession.id),
          );

          let detachAction: (() => void) | null = null;
          if (targetRef.kind === "session" && targetSession && onDetachSession) {
            detachAction = () => onDetachSession(targetSession);
          } else if (onDetachWorkspaceTab) {
            if (targetRef.kind === "mission-control") {
              detachAction = () =>
                onDetachWorkspaceTab({
                  kind: "mission-control",
                  title: "Mission Control",
                });
            } else if (targetRef.kind === "inbox") {
              detachAction = () =>
                onDetachWorkspaceTab({
                  kind: "inbox",
                  title: "Inbox",
                });
            } else if (targetRef.kind === "pr") {
              const prTab = openPrTabs.find((t) => t.id === targetRef.id);
              if (prTab) {
                if (prTab.kind === "inbox") {
                  detachAction = () =>
                    onDetachWorkspaceTab({
                      kind: "pull-requests",
                      title: prTab.title || "Pull Requests",
                    });
                } else if (prTab.projectId && prTab.prNumber != null) {
                  detachAction = () =>
                    onDetachWorkspaceTab({
                      kind: "pr-detail",
                      title: `#${prTab.prNumber} ${prTab.title}`,
                      projectId: prTab.projectId,
                      projectName: prTab.projectName,
                      repoPath: prTab.repoPath,
                      prNumber: prTab.prNumber,
                    });
                }
              }
            } else if (targetRef.kind === "issue") {
              const issueTab = openIssueTabs.find((t) => t.id === targetRef.id);
              if (issueTab) {
                if (issueTab.kind === "inbox") {
                  detachAction = () =>
                    onDetachWorkspaceTab({
                      kind: "issues",
                      title: "Issues & Work Items",
                    });
                } else if (issueTab.projectId && issueTab.issueKey) {
                  detachAction = () =>
                    onDetachWorkspaceTab({
                      kind: "issue-detail",
                      title: `${issueTab.displayKey || `#${issueTab.issueKey}`} ${issueTab.title}`,
                      projectId: issueTab.projectId,
                      projectName: issueTab.projectName,
                      issueScope: issueTab.issueScope,
                      issueKey: issueTab.issueKey,
                    });
                }
              }
            }
          }

          const hasTopActions = Boolean(
            (targetSession &&
              (onTogglePinSession ||
                (onOpenProjectSettings && targetSession.project_id))) ||
              detachAction,
          );

          return (
            <div
              ref={contextMenuRef}
              role="menu"
              aria-label={t("navigation:tabBar.tabActions")}
              style={{ left: contextMenu.x, top: contextMenu.y }}
              className="fixed z-50 min-w-[180px] rounded-lg border border-border bg-card text-card-foreground shadow-xl py-1 text-xs"
            >
              {onTogglePinSession && targetSession && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setContextMenu(null);
                    onTogglePinSession(targetSession.id);
                  }}
                  className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors"
                >
                  {isTargetPinned
                    ? t("navigation:sidebar.contextMenu.unpinChat")
                    : t("navigation:sidebar.contextMenu.pinChat")}
                </button>
              )}
              {onOpenProjectSettings && targetSession?.project_id && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setContextMenu(null);
                    onOpenProjectSettings(targetSession.project_id!);
                  }}
                  className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors"
                >
                  {t("navigation:tabBar.openProjectSettings")}
                </button>
              )}
              {detachAction && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const action = detachAction;
                    setContextMenu(null);
                    action();
                  }}
                  className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors"
                >
                  {t("navigation:tabBar.popOutToWindow")}
                </button>
              )}
              {hasTopActions && (
                <div className="my-1 border-t border-border/70" />
              )}
              <button
                type="button"
                role="menuitem"
                disabled={!canCloseTarget}
                onClick={() => {
                  setContextMenu(null);
                  closeSingleTab(targetRef);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                {t("common:actions.close")}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={otherTabs.length === 0}
                onClick={() => {
                  setContextMenu(null);
                  closeTabList(otherTabs);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                {t("navigation:tabBar.closeOtherTabs")}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={rightTabs.length === 0}
                onClick={() => {
                  setContextMenu(null);
                  closeTabList(rightTabs);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                {t("navigation:tabBar.closeTabsToRight")}
              </button>
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                role="menuitem"
                disabled={allTabs.length === 0}
                onClick={() => {
                  setContextMenu(null);
                  closeTabList(allTabs);
                }}
                className="w-full text-left px-3 py-1.5 text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                {t("navigation:tabBar.closeAllTabs")}
              </button>
            </div>
          );
        })()}

      {allTabsMenuPos && (
        <div
          ref={allTabsMenuRef}
          role="dialog"
          aria-label={t("navigation:tabBar.allOpenTabs")}
          style={{ right: allTabsMenuPos.right, top: allTabsMenuPos.top }}
          className="fixed z-50 w-80 max-w-[calc(100vw-16px)] rounded-lg border border-border bg-card text-card-foreground shadow-xl overflow-hidden text-xs"
        >
          <div className="px-3 py-2 border-b border-border flex items-center gap-2">
            <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <input
              ref={allTabsSearchRef}
              type="text"
              value={allTabsQuery}
              onChange={(e) => setAllTabsQuery(e.target.value)}
              placeholder={t("navigation:tabBar.filterOpenTabsPlaceholder")}
              aria-label={t("navigation:tabBar.filterOpenTabsAria")}
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </div>
          <div className="max-h-[min(60vh,28rem)] overflow-y-auto py-1">
            {!showMissionControlInOverflow &&
            !showInboxInOverflow &&
            filteredOpenSessions.length === 0 &&
            filteredOpenProjectTabs.length === 0 ? (
              <div className="px-3 py-4 text-center text-muted-foreground">
                {t("navigation:tabBar.noMatchingTabs")}
              </div>
            ) : (
              <>
                {showMissionControlInOverflow && (
                  <div
                    key="overflow-workspace:mission-control"
                    className={cn(
                      "group flex items-center gap-2 px-3 py-1.5 transition-colors",
                      focusedMissionControlTab
                        ? "bg-accent text-accent-foreground font-medium"
                        : "hover:bg-accent/60 text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setAllTabsMenuPos(null);
                        onSelectMissionControlTab?.();
                      }}
                      className="flex-1 min-w-0 flex items-center gap-2 text-left"
                    >
                      <span className="w-3 flex items-center justify-center shrink-0">
                        <LayoutDashboard className="h-3 w-3 text-primary" />
                      </span>
                      <span className="min-w-0 flex-1 flex items-center gap-1.5">
                        <span className="truncate">{t("navigation:views.missionControl")}</span>
                        {missionControlBadgeCount > 0 && (
                          <span className="px-1.5 py-0.25 rounded-full text-[10px] leading-tight font-semibold tabular-nums bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
                            {missionControlBadgeCount > 99
                              ? "99+"
                              : missionControlBadgeCount}
                          </span>
                        )}
                      </span>
                    </button>
                    {onCloseMissionControlTab && (
                      <button
                        type="button"
                        aria-label="Close tab Mission Control from list"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseMissionControlTab();
                        }}
                        className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground opacity-60 group-hover:opacity-100 transition-opacity shrink-0"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}
                {showInboxInOverflow && (
                  <div
                    key="overflow-workspace:inbox"
                    className={cn(
                      "group flex items-center gap-2 px-3 py-1.5 transition-colors",
                      focusedInboxTab
                        ? "bg-accent text-accent-foreground font-medium"
                        : "hover:bg-accent/60 text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setAllTabsMenuPos(null);
                        onSelectInboxTab?.();
                      }}
                      className="flex-1 min-w-0 flex items-center gap-2 text-left"
                    >
                      <span className="w-3 flex items-center justify-center shrink-0">
                        <Inbox className="h-3 w-3 text-primary" />
                      </span>
                      <span className="min-w-0 flex-1 flex items-center gap-1.5">
                        <span className="truncate">{t("navigation:views.inbox")}</span>
                        {inboxBadgeCount > 0 && (
                          <span className="px-1.5 py-0.25 rounded-full text-[10px] leading-tight font-semibold tabular-nums bg-primary/15 text-primary border border-primary/30 shrink-0">
                            {inboxBadgeCount > 99 ? "99+" : inboxBadgeCount}
                          </span>
                        )}
                      </span>
                    </button>
                    {onCloseInboxTab && (
                      <button
                        type="button"
                        aria-label="Close tab Inbox from list"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseInboxTab();
                        }}
                        className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground opacity-60 group-hover:opacity-100 transition-opacity shrink-0"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}
                {filteredOpenSessions.map((s) => {
                  const isFocused =
                    !focusedMissionControlTab &&
                    !focusedInboxTab &&
                    !focusedPrTabId &&
                    !focusedIssueTabId &&
                    !focusedProjectTabId &&
                    focusedSessionId === s.id;
                const act = sessionActivity[s.id];
                const proj = s.project_id
                  ? projects.find((p) => p.id === s.project_id)
                  : undefined;

                return (
                  <div
                    key={s.id}
                    className={cn(
                      "group flex items-center gap-2 px-3 py-1.5 transition-colors",
                      isFocused
                        ? "bg-accent text-accent-foreground font-medium"
                        : "hover:bg-accent/60 text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setAllTabsMenuPos(null);
                        onSelectSession(s);
                      }}
                      className="flex-1 min-w-0 flex items-center gap-2 text-left"
                    >
                      <span className="w-3 flex items-center justify-center shrink-0">
                        {act?.hasPendingPermission ? (
                          <span
                            data-testid={`overflow-tab-status-dot-${s.id}`}
                            data-status="permission"
                            title="Waiting for permission"
                            className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse"
                          />
                        ) : act?.isLoading ? (
                          <span
                            data-testid={`overflow-tab-status-dot-${s.id}`}
                            data-status="running"
                            title="Running"
                            className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse"
                          />
                        ) : act?.completionState === "error" ? (
                          <span
                            data-testid={`overflow-tab-status-dot-${s.id}`}
                            data-status="error"
                            title="Finished with error"
                            className={cn(
                              "h-1.5 w-1.5 rounded-full bg-rose-500",
                              isCompletionPulsing(act) && "animate-pulse",
                            )}
                          />
                        ) : act?.completionState === "finished" ? (
                          <span
                            data-testid={`overflow-tab-status-dot-${s.id}`}
                            data-status="finished"
                            title="Finished"
                            className={cn(
                              "h-1.5 w-1.5 rounded-full bg-emerald-500",
                              isCompletionPulsing(act) && "animate-pulse",
                            )}
                          />
                        ) : isFocused ? (
                          <Check className="h-3 w-3 text-primary" />
                        ) : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 min-w-0">
                          {s.session_kind === "captain" && (
                    <Compass
                      aria-hidden="true"
                      data-testid={`tab-captain-icon-${s.id}`}
                      className="h-3.5 w-3.5 text-primary shrink-0"
                    />
                  )}
                  {getOriginPlatform(s) && (
                            <OriginPlatformBadge
                              platform={getOriginPlatform(s)}
                              iconOnly
                              testId={`sheet-tab-origin-badge-${s.id}`}
                            />
                          )}
                          <span className="block truncate">{getSessionDisplayTitle(s)}</span>
                        </span>
                        <span className="block truncate text-[11px] text-muted-foreground font-normal">
                          {proj
                            ? proj.name
                            : s.session_kind === "captain"
                              ? t("navigation:simpleMode.workspace")
                              : t("navigation:tabBar.quickChat")}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Close tab ${getSessionDisplayTitle(s)} from list`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseSession(s.id);
                      }}
                      className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground opacity-60 group-hover:opacity-100 transition-opacity shrink-0"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
                {filteredOpenProjectTabs.map((project) => {
                  const isFocused =
                    !focusedMissionControlTab &&
                    !focusedInboxTab &&
                    !focusedPrTabId &&
                    !focusedIssueTabId &&
                    focusedProjectTabId === project.id;
                  return (
                    <div
                      key={`overflow-project:${project.id}`}
                      className={cn(
                        "group flex items-center gap-2 px-3 py-1.5 transition-colors",
                        isFocused
                          ? "bg-accent text-accent-foreground font-medium"
                          : "hover:bg-accent/60 text-foreground",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setAllTabsMenuPos(null);
                          onSelectProjectTab?.(project);
                        }}
                        className="flex-1 min-w-0 flex items-center gap-2 text-left"
                      >
                        <span className="w-3 flex items-center justify-center shrink-0">
                          <FolderOpen className="h-3 w-3 text-primary" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{project.name}</span>
                          <span className="block truncate text-[11px] text-muted-foreground font-normal">
                            {t("navigation:tabBar.projectSettings")}
                          </span>
                        </span>
                      </button>
                      {onCloseProjectTab && (
                        <button
                          type="button"
                          aria-label={`Close tab ${project.name} from list`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onCloseProjectTab(project.id);
                          }}
                          className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground opacity-60 group-hover:opacity-100 transition-opacity shrink-0"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </div>
          {openSessions.length > 1 && (
            <div className="border-t border-border px-3 py-2 flex items-center justify-between gap-2 bg-muted/20">
              <button
                type="button"
                disabled={!focusedSessionId}
                onClick={() => {
                  if (!focusedSessionId) return;
                  const otherIds = openSessions
                    .filter((s) => s.id !== focusedSessionId)
                    .map((s) => s.id);
                  setAllTabsMenuPos(null);
                  closeBatch(otherIds);
                }}
                className="text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors"
              >
                {t("navigation:tabBar.closeOtherTabs")}
              </button>
              <button
                type="button"
                onClick={() => {
                  const allIds = openSessions.map((s) => s.id);
                  setAllTabsMenuPos(null);
                  closeBatch(allIds);
                }}
                className="text-[11px] text-destructive hover:underline transition-colors"
              >
                {t("navigation:tabBar.closeAll")}
              </button>
            </div>
          )}
        </div>
      )}

      {draggedIdx !== null && dragGhost && openSessions[draggedIdx] && (
        <div
          aria-hidden="true"
          style={{
            left: dragGhost.x,
            top: dragGhost.top,
            width: dragGhost.width,
            height: dragGhost.height,
          }}
          className="fixed pointer-events-none z-50 bg-background/95 border border-primary/50 shadow-lg rounded-sm text-xs font-medium text-foreground flex items-center gap-2 pl-3 pr-2"
        >
          <span className="truncate flex-1 text-left">
            {openSessions[draggedIdx].title}
          </span>
        </div>
      )}
    </>
  );
}
