import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  FolderOpen,
  GitBranch,
  Plus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { AgentConnection, Project, Session } from "../types";
import type { SessionActivity } from "./ProjectSidebar";
import { cn } from "../lib/utils";

interface SessionTabBarProps {
  openSessions: Session[];
  focusedSessionId: string | null;
  visibleSessionIds?: string[];
  projects: Project[];
  agentConnections: AgentConnection[];
  sessionActivity: Record<string, SessionActivity>;
  onSelectSession: (session: Session) => void;
  onCloseSession: (sessionId: string) => void;
  onCloseManySessions?: (sessionIds: string[]) => void;
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  onDetachSession?: (session: Session) => void;
  onNewTab?: () => void;
  isCreatingSession?: boolean;
}

interface HoveredTabState {
  sessionId: string;
  left: number;
  top: number;
}

interface TabContextMenuState {
  sessionId: string;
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

export default function SessionTabBar({
  openSessions,
  focusedSessionId,
  visibleSessionIds = [],
  projects,
  agentConnections,
  sessionActivity,
  onSelectSession,
  onCloseSession,
  onCloseManySessions,
  onReorderSessions,
  onDetachSession,
  onNewTab,
  isCreatingSession = false,
}: SessionTabBarProps) {
  const [hoveredTab, setHoveredTab] = useState<HoveredTabState | null>(null);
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
    hasButtons?: boolean;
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
      availableWidth > 0 && openSessions.length * 110 > availableWidth,
    );
  }, [openSessions.length]);

  useEffect(() => {
    updateScrollState();
  }, [updateScrollState, openSessions, focusedSessionId]);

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
    if (!focusedSessionId) return;
    const strip = scrollContainerRef.current;
    if (!strip) return;
    const tabEls = Array.from(
      strip.querySelectorAll<HTMLElement>("[data-session-id]"),
    );
    const activeEl = tabEls.find(
      (el) => el.getAttribute("data-session-id") === focusedSessionId,
    );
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
  }, [focusedSessionId, openSessions, updateScrollState]);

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
    if (
      contextMenu &&
      !openSessions.some((s) => s.id === contextMenu.sessionId)
    ) {
      setContextMenu(null);
    }
  }, [openSessions, hoveredTab, contextMenu]);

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

      // Guard against missed pointerup events (e.g. window blur or focus stealing):
      // if pointerdown observed the primary button pressed and it is no longer held,
      // immediately end any pending/active drag.
      if (
        (pending || activeFromIdx !== null) &&
        pending?.hasButtons &&
        (e.buttons & 1) === 0
      ) {
        handlePointerEnd();
        return;
      }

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

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (pendingDragRef.current || draggedIdx !== null)) {
        pendingDragRef.current = null;
        dragOverIdxRef.current = null;
        setDraggedIdx(null);
        setDragOverIdx(null);
        setDragGhost(null);
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("mouseup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    window.addEventListener("blur", handlePointerEnd);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("mouseup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      window.removeEventListener("blur", handlePointerEnd);
      window.removeEventListener("keydown", handleKeyDown);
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

  const closeBatch = (ids: string[]) => {
    if (ids.length === 0) return;
    if (onCloseManySessions) {
      onCloseManySessions(ids);
    } else {
      ids.forEach((id) => onCloseSession(id));
    }
  };

  if (openSessions.length === 0) {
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
    const model =
      act?.model ||
      parseDefaultModel(project?.default_config_options) ||
      parseDefaultModel(agent?.default_config_options) ||
      null;
    const mode = act?.mode ?? null;
    const statusLabel = act?.hasPendingPermission
      ? "Needs approval"
      : act?.isLoading
        ? "Working…"
        : "Idle";
    const statusTone = act?.hasPendingPermission
      ? "bg-amber-500/15 text-amber-400 border-amber-500/30"
      : act?.isLoading
        ? "bg-primary/15 text-primary border-primary/30"
        : "bg-emerald-500/15 text-emerald-400 border-emerald-500/30";
    const dotTone = act?.hasPendingPermission
      ? "bg-amber-500 animate-pulse"
      : act?.isLoading
        ? "bg-primary animate-pulse"
        : "bg-emerald-500";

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
  const hasAnyLoading = openSessions.some(
    (s) => sessionActivity[s.id]?.isLoading,
  );
  const hasAnyAttention = hasAnyPendingPermission || hasAnyLoading;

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

  return (
    <>
      <header
        ref={headerRef}
        className="h-10 md:h-9 bg-muted/25 flex items-stretch min-w-0 shrink-0 select-none"
      >
        {canScrollLeft && (
          <button
            type="button"
            aria-label="Scroll tabs left"
            title="Scroll tabs left"
            onClick={() => scrollTabsBy(-1)}
            className="h-full px-1.5 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/40 border-r border-border/50 border-b border-border transition-colors shrink-0"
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
          {openSessions.map((s, idx) => {
            const isFocused = focusedSessionId === s.id;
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
                    hasButtons: (e.buttons & 1) !== 0,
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
                onContextMenu={(e) => {
                  e.preventDefault();
                  setHoveredTab(null);
                  setAllTabsMenuPos(null);
                  const vw =
                    typeof window !== "undefined" ? window.innerWidth : 800;
                  const vh =
                    typeof window !== "undefined" ? window.innerHeight : 600;
                  const x = Math.max(8, Math.min(e.clientX, vw - 200));
                  const y = Math.max(8, Math.min(e.clientY, vh - 160));
                  setContextMenu({ sessionId: s.id, x, y });
                }}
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
                  "group relative flex items-center h-full text-xs transition-colors shrink-0 cursor-pointer min-w-[110px] max-w-[220px] md:flex-[0_1_200px] md:min-w-[50px] border-r border-border/50 border-t-2 border-b",
                  isCompactTabs
                    ? "gap-2 pl-3 pr-2 md:gap-1 md:px-1.5"
                    : "gap-2 pl-3 pr-2",
                  isFocused
                    ? "bg-background text-foreground font-medium border-t-primary border-b-transparent z-10"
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
                {(act?.hasPendingPermission || act?.isLoading) ? (
                  <span
                    data-testid={`tab-status-dot-${s.id}`}
                    className={cn(
                      "h-1.5 w-1.5 rounded-full shrink-0 animate-pulse",
                      act?.hasPendingPermission
                        ? "bg-amber-500"
                        : "bg-primary",
                    )}
                  />
                ) : isVisibleInPane ? (
                  <span
                    aria-hidden="true"
                    data-testid={`tab-visible-dot-${s.id}`}
                    title="Visible in split/grid pane"
                    className="h-1.5 w-1.5 rounded-full shrink-0 bg-primary/50"
                  />
                ) : null}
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
                  className="h-full flex items-center flex-1 min-w-0 text-left cursor-pointer"
                >
                  <span className="truncate">{s.title}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Close tab ${s.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHoveredTab((prev) =>
                      prev?.sessionId === s.id ? null : prev,
                    );
                    onCloseSession(s.id);
                  }}
                  className={cn(
                    "h-7 w-7 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity shrink-0",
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
        </div>

        {canScrollRight && (
          <button
            type="button"
            aria-label="Scroll tabs right"
            title="Scroll tabs right"
            onClick={() => scrollTabsBy(1)}
            className="h-full px-1.5 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/40 border-l border-border/50 border-b border-border transition-colors shrink-0"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        )}

        {onNewTab && (
          <button
            type="button"
            aria-label="New chat tab"
            title="New chat"
            disabled={isCreatingSession}
            onClick={onNewTab}
            className="h-full px-3 md:px-2.5 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/40 border-b border-border transition-colors shrink-0 disabled:opacity-50 disabled:pointer-events-none"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}

        {isOverflowing && (
          <button
            ref={allTabsButtonRef}
            type="button"
            aria-label="Show all open tabs"
            aria-expanded={Boolean(allTabsMenuPos)}
            aria-haspopup="dialog"
            title={`All open tabs (${openSessions.length})`}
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
              "h-full px-2 flex items-center gap-1 text-xs border-l border-border/50 border-b border-border transition-colors shrink-0",
              allTabsMenuPos
                ? "bg-background text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-background/40",
            )}
          >
            {hasAnyAttention && (
              <span
                data-testid="overflow-tabs-status-dot"
                className={cn(
                  "h-1.5 w-1.5 rounded-full shrink-0 animate-pulse",
                  hasAnyPendingPermission ? "bg-amber-500" : "bg-primary",
                )}
              />
            )}
            <span className="tabular-nums font-medium">
              {openSessions.length}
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
              {hoveredSession.title}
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
              ) : (
                <>
                  <Sparkles className="h-3 w-3 shrink-0" />
                  <span className="truncate text-foreground/90">Quick chat</span>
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
          const targetIdx = openSessions.findIndex(
            (s) => s.id === contextMenu.sessionId,
          );
          if (targetIdx === -1) return null;
          const otherIds = openSessions
            .filter((s) => s.id !== contextMenu.sessionId)
            .map((s) => s.id);
          const rightIds = openSessions.slice(targetIdx + 1).map((s) => s.id);
          const allIds = openSessions.map((s) => s.id);

          const targetSession = openSessions[targetIdx];
          return (
            <div
              ref={contextMenuRef}
              role="menu"
              aria-label="Tab actions"
              style={{ left: contextMenu.x, top: contextMenu.y }}
              className="fixed z-50 min-w-[180px] rounded-lg border border-border bg-card text-card-foreground shadow-xl py-1 text-xs"
            >
              {onDetachSession && targetSession && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setContextMenu(null);
                      onDetachSession(targetSession);
                    }}
                    className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors"
                  >
                    Pop out to window
                  </button>
                  <div className="my-1 border-t border-border/70" />
                </>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const id = contextMenu.sessionId;
                  setContextMenu(null);
                  onCloseSession(id);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors"
              >
                Close
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={otherIds.length === 0}
                onClick={() => {
                  setContextMenu(null);
                  closeBatch(otherIds);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                Close other tabs
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={rightIds.length === 0}
                onClick={() => {
                  setContextMenu(null);
                  closeBatch(rightIds);
                }}
                className="w-full text-left px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                Close tabs to the right
              </button>
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  closeBatch(allIds);
                }}
                className="w-full text-left px-3 py-1.5 text-destructive hover:bg-destructive/10 transition-colors"
              >
                Close all tabs
              </button>
            </div>
          );
        })()}

      {allTabsMenuPos && (
        <div
          ref={allTabsMenuRef}
          role="dialog"
          aria-label="All open tabs"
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
              placeholder="Filter open tabs…"
              aria-label="Filter open tabs"
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </div>
          <div className="max-h-[min(60vh,28rem)] overflow-y-auto py-1">
            {filteredOpenSessions.length === 0 ? (
              <div className="px-3 py-4 text-center text-muted-foreground">
                No matching tabs
              </div>
            ) : (
              filteredOpenSessions.map((s) => {
                const isFocused = focusedSessionId === s.id;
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
                        {act?.hasPendingPermission || act?.isLoading ? (
                          <span
                            className={cn(
                              "h-1.5 w-1.5 rounded-full animate-pulse",
                              act?.hasPendingPermission
                                ? "bg-amber-500"
                                : "bg-primary",
                            )}
                          />
                        ) : isFocused ? (
                          <Check className="h-3 w-3 text-primary" />
                        ) : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{s.title}</span>
                        <span className="block truncate text-[11px] text-muted-foreground font-normal">
                          {proj ? proj.name : "Quick chat"}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Close tab ${s.title} from list`}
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
              })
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
                Close other tabs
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
                Close all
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
