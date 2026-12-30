import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Bell,
  Check,
  ChevronDown,
  CircleDot,
  Compass,
  GitPullRequest,
  LayoutGrid,
  MessageSquare,
  Plus,
  Workflow,
} from "lucide-react";
import type { Project, Session } from "../types";
import { cn } from "../lib/utils";
import { disambiguateCaptainTabTitles } from "../utils/captainTitle";
import { useAnchoredPopoverPosition } from "../utils/useAnchoredPopoverPosition";
import { useHistoryOverlay } from "../hooks/useBrowserNavigationHistory";
import CaptainScopePicker from "./captain/CaptainScopePicker";

export function formatCompactRelativeTime(
  iso?: string | null,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const diffMo = Math.max(1, Math.floor(diffDay / 30));
  return `${diffMo}mo`;
}

export type SimpleModeNavView =
  | "chat"
  | "mission_control"
  | "workflows"
  | "inbox"
  | "prs"
  | "issues";
export type SimpleModeActiveView = SimpleModeNavView;
export type CaptainUnreadKind = "milestone" | "update";

export interface SimpleModeBarProps {
  captainSessions: Session[];
  activeCaptainSessionId: string | null;
  projects: Project[];
  runningSessionIds?: ReadonlySet<string>;
  unreadCaptainSessions?: Readonly<Record<string, CaptainUnreadKind>>;
  inboxBadgeCount: number;
  needsAttentionCount?: number;
  showingInbox: boolean;
  needsAttentionDrawerOpen?: boolean;
  activeView?: SimpleModeActiveView;
  prBadgeCount?: number;
  showMissionControl?: boolean;
  showWorkflows?: boolean;
  showInbox?: boolean;
  showPullRequests?: boolean;
  showIssues?: boolean;
  isCreatingSession?: boolean;
  onSelectView?: (view: SimpleModeNavView) => void;
  onSelectCaptainSession: (session: Session) => void;
  onNewCaptainSession: (projectId: string | null) => void;
  onToggleInbox: () => void;
  onToggleNeedsAttentionDrawer?: () => void;
}

export default function SimpleModeBar({
  captainSessions,
  activeCaptainSessionId,
  projects,
  runningSessionIds,
  unreadCaptainSessions,
  inboxBadgeCount,
  needsAttentionCount,
  showingInbox,
  needsAttentionDrawerOpen = false,
  activeView = showingInbox ? "inbox" : "chat",
  prBadgeCount = 0,
  showMissionControl = true,
  showWorkflows = true,
  showInbox = true,
  showPullRequests = true,
  showIssues = true,
  isCreatingSession = false,
  onSelectView,
  onSelectCaptainSession,
  onNewCaptainSession,
  onToggleInbox,
  onToggleNeedsAttentionDrawer,
}: SimpleModeBarProps) {
  const { t } = useTranslation(["navigation", "common"]);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [pickerMode, setPickerMode] = useState<"threads" | "new">("threads");
  const switcherRef = useRef<HTMLDivElement | null>(null);
  const switcherTriggerRef = useRef<HTMLButtonElement | null>(null);
  const switcherMenuRef = useRef<HTMLDivElement | null>(null);

  const switcherPosition = useAnchoredPopoverPosition({
    open: switcherOpen,
    anchorRef: switcherTriggerRef,
    popoverRef: switcherMenuRef,
    preferredWidth: 288,
    align: "start",
    offset: 6,
    margin: 10,
  });

  const activeSession =
    captainSessions.find((s) => s.id === activeCaptainSessionId) ??
    captainSessions[0] ??
    null;

  const captainSessionIdSet = new Set(captainSessions.map((s) => s.id));
  const unreadEntries = Object.entries(unreadCaptainSessions ?? {}).filter(
    ([id]) => captainSessionIdSet.has(id),
  );
  const anyUnreadKind: CaptainUnreadKind | null = unreadEntries.some(
    ([, kind]) => kind === "milestone",
  )
    ? "milestone"
    : unreadEntries.length > 0
      ? "update"
      : null;
  const effectiveActiveCaptainId =
    activeSession?.id ?? activeCaptainSessionId ?? null;
  const otherUnreadEntries = unreadEntries.filter(
    ([id]) => id !== effectiveActiveCaptainId,
  );
  const otherUnreadKind: CaptainUnreadKind | null = otherUnreadEntries.some(
    ([, kind]) => kind === "milestone",
  )
    ? "milestone"
    : otherUnreadEntries.length > 0
      ? "update"
      : null;
  const effectiveNeedsAttentionCount = needsAttentionCount ?? inboxBadgeCount;
  const isOnChatView = !showingInbox && activeView === "chat";

  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
  const disambiguatedTitles = disambiguateCaptainTabTitles(captainSessions);
  const triggerLabel = activeSession
    ? (disambiguatedTitles.get(activeSession.id) ??
        activeSession.title?.trim()) ||
      t("navigation:simpleMode.workspaceCaptain")
    : t("navigation:simpleMode.workspaceCaptain");

  const closeSwitcher = () => {
    setSwitcherOpen(false);
    setPickerMode("threads");
  };

  useHistoryOverlay("simple-bar:captain-switcher", switcherOpen, closeSwitcher);

  useEffect(() => {
    if (!switcherOpen) return;
    const isOutsideSwitcher = (target: Node | null) =>
      Boolean(
        target &&
          !switcherRef.current?.contains(target) &&
          !switcherMenuRef.current?.contains(target),
      );
    const onPointerOutside = (e: MouseEvent | TouchEvent) => {
      if (isOutsideSwitcher(e.target as Node | null)) {
        closeSwitcher();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (isOutsideSwitcher(e.target as Node | null)) {
        closeSwitcher();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeSwitcher();
        switcherTriggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onPointerOutside);
    window.addEventListener("touchstart", onPointerOutside, { passive: true });
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerOutside);
      window.removeEventListener("touchstart", onPointerOutside);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [switcherOpen]);

  const navItems: Array<{
    id: SimpleModeNavView;
    label: string;
    testId: string;
    icon: typeof MessageSquare;
    badge?: number;
  }> = onSelectView
    ? [
        {
          id: "chat",
          label: t("navigation:views.chat"),
          testId: "simple-view-chat",
          icon: MessageSquare,
        },
        ...(showMissionControl
          ? [
              {
                id: "mission_control" as const,
                label: t("navigation:views.missionControl"),
                testId: "simple-view-mission-control",
                icon: LayoutGrid,
              },
            ]
          : []),
        ...(showWorkflows
          ? [
              {
                id: "workflows" as const,
                label: t("navigation:views.workflows"),
                testId: "simple-view-workflows",
                icon: Workflow,
              },
            ]
          : []),
        ...(showInbox
          ? [
              {
                id: "inbox" as const,
                label: t("navigation:views.inbox"),
                testId: "simple-view-inbox",
                icon: Bell,
                badge: inboxBadgeCount > 0 ? inboxBadgeCount : undefined,
              },
            ]
          : []),
        ...(showPullRequests
          ? [
              {
                id: "prs" as const,
                label: t("navigation:views.prs"),
                testId: "simple-view-prs",
                icon: GitPullRequest,
                badge: prBadgeCount > 0 ? prBadgeCount : undefined,
              },
            ]
          : []),
        ...(showIssues
          ? [
              {
                id: "issues" as const,
                label: t("navigation:views.issues"),
                testId: "simple-view-issues",
                icon: CircleDot,
              },
            ]
          : []),
      ]
    : [];
  const hasNav = navItems.length > 1;

  return (
    <div
      data-testid="simple-mode-bar"
      className={cn(
        "relative z-20 px-2 sm:px-3 border-b border-border/60 bg-background/85 backdrop-blur-sm grid items-center gap-x-2 shrink-0",
        hasNav
          ? "grid-cols-[minmax(0,1fr)_auto] h-9 lg:h-10 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"
          : "grid-cols-[minmax(0,1fr)_auto] h-9 lg:h-10",
      )}
    >
      <div className="col-start-1 row-start-1 flex items-center gap-2 min-w-0 max-w-full justify-self-start">
        <div ref={switcherRef} className="relative min-w-0 max-w-full">
          <button
            ref={switcherTriggerRef}
            type="button"
            data-testid="simple-captain-switcher"
            aria-haspopup="menu"
            aria-expanded={switcherOpen}
            onClick={() => {
              setSwitcherOpen((v) => {
                if (v) setPickerMode("threads");
                return !v;
              });
            }}
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-border/70 bg-muted/40 hover:bg-accent text-xs font-medium text-foreground transition-colors cursor-pointer max-w-full lg:max-w-[260px] min-w-0"
          >
            <Compass className="h-3.5 w-3.5 text-primary shrink-0" />
            <span className="truncate">{triggerLabel}</span>
            {otherUnreadKind && (
              <span
                data-testid="simple-captain-switcher-unread-dot"
                data-unread-kind={otherUnreadKind}
                aria-label={
                  otherUnreadKind === "milestone"
                    ? t("navigation:simpleMode.otherThreadUnreadMilestone")
                    : t("navigation:simpleMode.otherThreadUnreadUpdates")
                }
                className={cn(
                  "h-2 w-2 rounded-full shrink-0",
                  otherUnreadKind === "milestone"
                    ? "bg-emerald-500"
                    : "bg-primary",
                )}
              />
            )}
            <ChevronDown
              className={cn(
                "h-3 w-3 text-muted-foreground shrink-0 transition-transform duration-150",
                switcherOpen && "rotate-180",
              )}
            />
          </button>

          {switcherOpen &&
            (() => {
              const menuContent = (
                <div
                  ref={switcherMenuRef}
                  role="menu"
                  aria-label={
                    pickerMode === "new"
                      ? t("navigation:simpleMode.newCaptainScope")
                      : t("navigation:simpleMode.captainThreadsAria")
                  }
                  data-testid="simple-captain-switcher-menu"
                  style={{
                    position: "fixed",
                    left: switcherPosition?.left ?? 10,
                    width: switcherPosition?.width ?? 288,
                    maxHeight: switcherPosition?.maxHeight,
                    ...(switcherPosition?.top !== undefined
                      ? { top: switcherPosition.top }
                      : switcherPosition?.bottom !== undefined
                        ? { bottom: switcherPosition.bottom }
                        : { top: 88 }),
                  }}
                  className="fixed z-[49] max-w-[calc(100vw-1.25rem)] sm:max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-xl py-1.5 text-xs select-none"
                >
              {pickerMode === "new" ? (
                <CaptainScopePicker
                  projects={projects}
                  isCreatingSession={isCreatingSession}
                  testIdPrefix="simple-new-captain"
                  onBack={() => setPickerMode("threads")}
                  onSelectScope={(projectId) => {
                    closeSwitcher();
                    onNewCaptainSession(projectId);
                  }}
                />
              ) : (
                <>
                  <div className="px-3 py-1 flex items-center justify-between border-b border-border/60 mb-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t("navigation:simpleMode.captainThreads")}
                    </span>
                    <button
                      type="button"
                      data-testid="simple-new-captain-btn"
                      disabled={isCreatingSession}
                      onClick={() => {
                        if (projects.length === 0) {
                          closeSwitcher();
                          onNewCaptainSession(null);
                        } else {
                          setPickerMode("new");
                        }
                      }}
                      className="inline-flex items-center gap-1 px-2 py-1 lg:px-1.5 lg:py-0.5 rounded text-[11px] font-medium text-primary hover:bg-primary/10 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Plus className="h-3 w-3" />
                      <span>{t("common:actions.new")}</span>
                    </button>
                  </div>
                  {captainSessions.length === 0 ? (
                    <div className="px-3 py-2 text-[11px] text-muted-foreground">
                      {t("navigation:simpleMode.noCaptainThreads")}
                    </div>
                  ) : (
                    <div className="max-h-[min(16rem,calc(100dvh-10rem))] overflow-y-auto py-0.5">
                      {captainSessions.map((sess) => {
                        const isSelected = sess.id === activeCaptainSessionId;
                        const isRunning =
                          runningSessionIds?.has(sess.id) ?? false;
                        const unreadKind = unreadCaptainSessions?.[sess.id] ?? null;
                        const projName = sess.project_id
                          ? projectNameById.get(sess.project_id)
                          : undefined;
                        const scopeLabel = sess.project_id
                          ? (projName ?? t("navigation:simpleMode.project"))
                          : t("navigation:simpleMode.workspace");
                        const rowTitle =
                          disambiguatedTitles.get(sess.id) ??
                          (sess.title.trim() ||
                            (projName
                              ? t("navigation:simpleMode.projectCaptain", {
                                  project: projName,
                                })
                              : t("navigation:simpleMode.workspaceCaptain")));
                        const relTime = formatCompactRelativeTime(
                          sess.updated_at || sess.created_at,
                        );
                        return (
                          <button
                            key={sess.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              closeSwitcher();
                              onSelectCaptainSession(sess);
                            }}
                            className={cn(
                              "w-full flex items-center justify-between gap-2 px-3 py-2 lg:py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer",
                              isSelected && "bg-accent/60 font-medium",
                            )}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <Compass className="h-3.5 w-3.5 text-primary/80 shrink-0" />
                              <span className="min-w-0">
                                <span className="block truncate">
                                  {rowTitle}
                                </span>
                                <span className="block text-[10px] text-muted-foreground truncate">
                                  {scopeLabel}
                                </span>
                              </span>
                            </span>
                            <span className="inline-flex items-center gap-1.5 shrink-0">
                              {relTime && (
                                <span className="text-[10px] text-muted-foreground/75 tabular-nums">
                                  {relTime}
                                </span>
                              )}
                              {unreadKind && (
                                <span
                                  data-testid={`simple-captain-row-unread-dot-${sess.id}`}
                                  data-unread-kind={unreadKind}
                                  aria-label={
                                    unreadKind === "milestone"
                                      ? t("navigation:simpleMode.unreadMilestone")
                                      : t("navigation:simpleMode.unreadUpdate")
                                  }
                                  className={cn(
                                    "h-2 w-2 rounded-full shrink-0",
                                    unreadKind === "milestone"
                                      ? "bg-emerald-500"
                                      : "bg-primary",
                                  )}
                                />
                              )}
                              {isRunning && (
                                <span
                                  className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse"
                                  aria-label={t("common:states.running")}
                                />
                              )}
                              {isSelected && (
                                <Check className="h-3.5 w-3.5 text-primary" />
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
                </div>
              );
              return typeof document !== "undefined"
                ? createPortal(menuContent, document.body)
                : menuContent;
            })()}
        </div>
      </div>

      {hasNav && (
        <div
          data-testid="simple-view-switcher-scroll"
          className="hidden lg:flex lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:w-auto lg:overflow-visible lg:justify-self-center"
        >
          <nav
            aria-label={t("navigation:simpleMode.workspaceViews")}
            data-testid="simple-view-switcher"
            className="inline-flex items-center mx-auto lg:mx-0 rounded-lg border border-border/60 bg-muted/35 p-0.5 text-xs"
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive =
                item.id === "inbox"
                  ? showingInbox || activeView === "inbox"
                  : !showingInbox && activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={item.testId}
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => {
                    closeSwitcher();
                    onSelectView?.(item.id);
                  }}
                  className={cn(
                    "inline-flex items-center justify-center gap-1.5 h-8 lg:h-6 px-2 sm:px-2.5 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0",
                    isActive
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="h-3 w-3 shrink-0 opacity-80 hidden sm:inline-block" />
                  <span>{item.label}</span>
                  {item.id === "chat" && !isOnChatView && anyUnreadKind && (
                    <span
                      data-testid="simple-view-chat-unread-dot"
                      data-unread-kind={anyUnreadKind}
                      aria-label={
                        anyUnreadKind === "milestone"
                          ? t("navigation:simpleMode.unreadCaptainMilestone")
                          : t("navigation:simpleMode.unreadCaptainUpdate")
                      }
                      className={cn(
                        "h-1.5 w-1.5 rounded-full shrink-0",
                        anyUnreadKind === "milestone"
                          ? "bg-emerald-500"
                          : "bg-primary",
                      )}
                    />
                  )}
                  {item.badge !== undefined && (
                    <span
                      className={cn(
                        "tabular-nums text-[10px] px-1 rounded-full font-semibold",
                        item.id === "inbox"
                          ? "bg-amber-500/20 text-amber-600 dark:text-amber-400"
                          : "bg-primary/15 text-primary",
                      )}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      )}

      <div
        className={cn(
          "col-start-2 row-start-1 flex items-center gap-1.5 shrink-0 justify-self-end",
          hasNav && "lg:col-start-3",
        )}
      >
        {(effectiveNeedsAttentionCount > 0 ||
          !onSelectView ||
          Boolean(onToggleNeedsAttentionDrawer)) && (
          <button
            type="button"
            data-testid="simple-needs-attention-btn"
            aria-pressed={
              onToggleNeedsAttentionDrawer ? needsAttentionDrawerOpen : showingInbox
            }
            onClick={onToggleNeedsAttentionDrawer ?? onToggleInbox}
            title={
              effectiveNeedsAttentionCount > 0
                ? t("navigation:simpleMode.itemsNeedingAttention", {
                    count: effectiveNeedsAttentionCount,
                  })
                : onToggleNeedsAttentionDrawer
                  ? t("navigation:simpleMode.needsAttentionShortcut")
                  : t("navigation:simpleMode.openInbox")
            }
            className={cn(
              hasNav ? "hidden lg:inline-flex" : "inline-flex",
              "items-center gap-1.5 h-7 px-2.5 rounded-full border text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0",
              (onToggleNeedsAttentionDrawer ? needsAttentionDrawerOpen : showingInbox)
                ? "border-primary/40 bg-primary/15 text-primary"
                : effectiveNeedsAttentionCount > 0
                  ? "border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20"
                  : "border-border/70 bg-muted/30 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <Bell className="h-3.5 w-3.5 shrink-0" />
            <span>
              {effectiveNeedsAttentionCount > 0 ||
              Boolean(onToggleNeedsAttentionDrawer)
                ? t("navigation:simpleMode.needsAttention")
                : t("navigation:views.inbox")}
            </span>
            {effectiveNeedsAttentionCount > 0 && (
              <span
                data-testid="simple-needs-attention-count"
                className="tabular-nums text-[11px] px-1.5 py-0.25 rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold"
              >
                {effectiveNeedsAttentionCount}
              </span>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

export interface SimpleModeBottomNavProps {
  activeView: SimpleModeActiveView;
  showingInbox: boolean;
  inboxBadgeCount: number;
  prBadgeCount?: number;
  unreadCaptainKind?: CaptainUnreadKind | null;
  showMissionControl?: boolean;
  showWorkflows?: boolean;
  showInbox?: boolean;
  showPullRequests?: boolean;
  showIssues?: boolean;
  onSelectView: (view: SimpleModeNavView) => void;
}

export function SimpleModeBottomNav({
  activeView,
  showingInbox,
  inboxBadgeCount,
  prBadgeCount = 0,
  unreadCaptainKind = null,
  showMissionControl = true,
  showWorkflows = true,
  showInbox = true,
  showPullRequests = true,
  showIssues = true,
  onSelectView,
}: SimpleModeBottomNavProps) {
  const { t } = useTranslation("navigation");
  const isOnChatView = !showingInbox && activeView === "chat";

  const navItems: Array<{
    id: SimpleModeNavView;
    label: string;
    testId: string;
    icon: typeof MessageSquare;
    badge?: number;
  }> = [
    {
      id: "chat",
      label: t("views.chat"),
      testId: "simple-bottom-chat",
      icon: MessageSquare,
    },
    ...(showMissionControl
      ? [
          {
            id: "mission_control" as const,
            label: t("views.board"),
            testId: "simple-bottom-mission-control",
            icon: LayoutGrid,
          },
        ]
      : []),
    ...(showWorkflows
      ? [
          {
            id: "workflows" as const,
            label: t("views.workflows"),
            testId: "simple-bottom-workflows",
            icon: Workflow,
          },
        ]
      : []),
    ...(showInbox
      ? [
          {
            id: "inbox" as const,
            label: t("views.inbox"),
            testId: "simple-bottom-inbox",
            icon: Bell,
            badge: inboxBadgeCount > 0 ? inboxBadgeCount : undefined,
          },
        ]
      : []),
    ...(showPullRequests
      ? [
          {
            id: "prs" as const,
            label: t("views.prs"),
            testId: "simple-bottom-prs",
            icon: GitPullRequest,
            badge: prBadgeCount > 0 ? prBadgeCount : undefined,
          },
        ]
      : []),
    ...(showIssues
      ? [
          {
            id: "issues" as const,
            label: t("views.issues"),
            testId: "simple-bottom-issues",
            icon: CircleDot,
          },
        ]
      : []),
  ];

  if (navItems.length <= 1) {
    return null;
  }

  return (
    <nav
      aria-label={t("simpleMode.mobileWorkspaceViews")}
      data-testid="simple-mode-bottom-nav"
      className="lg:hidden shrink-0 border-t border-border/70 bg-card/95 backdrop-blur-sm px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] z-30 select-none"
    >
      <div
        className="grid items-center gap-0.5"
        style={{
          gridTemplateColumns: `repeat(${navItems.length}, minmax(0, 1fr))`,
        }}
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            item.id === "inbox"
              ? showingInbox || activeView === "inbox"
              : !showingInbox && activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={item.testId}
              aria-current={isActive ? "page" : undefined}
              onClick={() => onSelectView(item.id)}
              className={cn(
                "relative flex flex-col items-center justify-center gap-0.5 min-h-[40px] py-1 px-1 rounded-lg transition-colors cursor-pointer min-w-0",
                isActive
                  ? "text-primary bg-primary/10 font-semibold"
                  : "text-muted-foreground hover:text-foreground hover:bg-accent/50 font-medium",
              )}
            >
              <span className="relative inline-flex items-center justify-center">
                <Icon className="h-4 w-4 shrink-0" />
                {item.id === "chat" && !isOnChatView && unreadCaptainKind && (
                  <span
                    data-testid="simple-bottom-chat-unread-dot"
                    data-unread-kind={unreadCaptainKind}
                    aria-label={
                      unreadCaptainKind === "milestone"
                        ? t("simpleMode.unreadCaptainMilestone")
                        : t("simpleMode.unreadCaptainUpdate")
                    }
                    className={cn(
                      "absolute -top-0.5 -right-1 h-2 w-2 rounded-full ring-2 ring-card",
                      unreadCaptainKind === "milestone"
                        ? "bg-emerald-500"
                        : "bg-primary",
                    )}
                  />
                )}
                {item.badge !== undefined && (
                  <span
                    data-testid={`${item.testId}-badge`}
                    className={cn(
                      "absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full text-[9.5px] leading-4 font-semibold tabular-nums text-center",
                      item.id === "inbox"
                        ? "bg-amber-500 text-amber-950"
                        : "bg-primary text-primary-foreground",
                    )}
                  >
                    {item.badge > 99 ? "99+" : item.badge}
                  </span>
                )}
              </span>
              <span className="text-[10px] leading-tight truncate max-w-full">
                {item.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
