import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Bot,
  Brain,
  Check,
  CircleDot,
  Compass,
  Download,
  FolderOpen,
  GitPullRequest,
  Inbox,
  Layers,
  LayoutDashboard,
  MessageSquarePlus,
  Moon,
  MoreHorizontal,
  PanelLeft,
  Plug,
  Search,
  Settings,
  Sun,
  Workflow,
  X,
} from "lucide-react";
import type { Project, Session } from "../types";
import type { SessionActivity } from "./ProjectSidebar";
import type {
  CloseableTabRef,
  IssueWorkspaceTab,
  PullRequestWorkspaceTab,
} from "./SessionTabBar";
import { cn } from "../lib/utils";
import { disambiguateCaptainTabTitles } from "../utils/captainTitle";

export type AdvancedBottomDestination =
  | "chat"
  | "mission_control"
  | "inbox"
  | "other";

export type TabActivityTone = "permission" | "error" | "finished" | "running";

export interface AdvancedModeBottomNavProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  tabSwitcherOpen: boolean;
  onToggleTabSwitcher: () => void;
  moreSheetOpen: boolean;
  onToggleMoreSheet: () => void;
  activeDestination: AdvancedBottomDestination;
  totalOpenTabCount: number;
  tabActivityTone?: TabActivityTone | null;
  missionControlBadgeCount?: number;
  inboxBadgeCount?: number;
  prBadgeCount?: number;
  onOpenMissionControl: () => void;
  onOpenInbox: () => void;
}

export function AdvancedModeBottomNav({
  sidebarOpen,
  onToggleSidebar,
  tabSwitcherOpen,
  onToggleTabSwitcher,
  moreSheetOpen,
  onToggleMoreSheet,
  activeDestination,
  totalOpenTabCount,
  tabActivityTone = null,
  missionControlBadgeCount = 0,
  inboxBadgeCount = 0,
  prBadgeCount = 0,
  onOpenMissionControl,
  onOpenInbox,
}: AdvancedModeBottomNavProps) {
  const { t } = useTranslation("navigation");
  const isSessionsActive = sidebarOpen;
  const isMoreActive = !sidebarOpen && !tabSwitcherOpen && moreSheetOpen;
  const isTabsActive =
    !sidebarOpen &&
    !moreSheetOpen &&
    (tabSwitcherOpen ||
      activeDestination === "chat" ||
      activeDestination === "other");
  const isBoardActive =
    !sidebarOpen &&
    !tabSwitcherOpen &&
    !moreSheetOpen &&
    activeDestination === "mission_control";
  const isInboxActive =
    !sidebarOpen &&
    !tabSwitcherOpen &&
    !moreSheetOpen &&
    activeDestination === "inbox";

  const activityDotClass =
    tabActivityTone === "permission"
      ? "bg-amber-500 animate-pulse"
      : tabActivityTone === "error"
        ? "bg-rose-500"
        : tabActivityTone === "finished"
          ? "bg-emerald-500"
          : tabActivityTone === "running"
            ? "bg-primary animate-pulse"
            : null;

  const activityLabel =
    tabActivityTone === "permission"
      ? "Session waiting for permission"
      : tabActivityTone === "error"
        ? "Session finished with error"
        : tabActivityTone === "finished"
          ? "Session finished"
          : tabActivityTone === "running"
            ? "Session running"
            : undefined;

  return (
    <nav
      aria-label="Mobile workspace navigation"
      data-testid="advanced-mode-bottom-nav"
      className="md:hidden shrink-0 border-t border-border/70 bg-card/95 backdrop-blur-sm px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))] z-30 select-none"
    >
      <div className="grid grid-cols-5 items-center gap-0.5">
        <button
          type="button"
          data-testid="advanced-bottom-sessions"
          aria-pressed={isSessionsActive}
          aria-label="Sessions sidebar"
          onClick={onToggleSidebar}
          className={cn(
            "relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] py-1 px-1 rounded-lg transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isSessionsActive
              ? "text-primary bg-primary/10 font-semibold"
              : "text-muted-foreground hover:text-foreground hover:bg-accent/50 font-medium",
          )}
        >
          <span className="relative inline-flex items-center justify-center">
            <PanelLeft className="h-4 w-4 shrink-0" />
          </span>
          <span className="text-[10px] leading-tight truncate max-w-full">
            {t("views.sessions")}
          </span>
        </button>

        <button
          type="button"
          data-testid="advanced-bottom-tabs"
          aria-expanded={tabSwitcherOpen}
          aria-haspopup="dialog"
          aria-label={`Open tabs (${totalOpenTabCount})`}
          onClick={onToggleTabSwitcher}
          className={cn(
            "relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] py-1 px-1 rounded-lg transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isTabsActive
              ? "text-primary bg-primary/10 font-semibold"
              : "text-muted-foreground hover:text-foreground hover:bg-accent/50 font-medium",
          )}
        >
          <span className="relative inline-flex items-center justify-center">
            <Layers className="h-4 w-4 shrink-0" />
            {activityDotClass && (
              <span
                data-testid="advanced-bottom-tabs-activity-dot"
                data-activity-tone={tabActivityTone ?? undefined}
                aria-label={activityLabel}
                className={cn(
                  "absolute -top-0.5 -left-1.5 h-2 w-2 rounded-full ring-2 ring-card",
                  activityDotClass,
                )}
              />
            )}
            {totalOpenTabCount > 0 && (
              <span
                data-testid="advanced-bottom-tabs-badge"
                className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full text-[9.5px] leading-4 font-semibold tabular-nums text-center bg-primary text-primary-foreground"
              >
                {totalOpenTabCount > 99 ? "99+" : totalOpenTabCount}
              </span>
            )}
          </span>
          <span className="text-[10px] leading-tight truncate max-w-full">
            {t("views.tabs")}
          </span>
        </button>

        <button
          type="button"
          data-testid="advanced-bottom-mission-control"
          aria-current={isBoardActive ? "page" : undefined}
          onClick={onOpenMissionControl}
          className={cn(
            "relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] py-1 px-1 rounded-lg transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isBoardActive
              ? "text-primary bg-primary/10 font-semibold"
              : "text-muted-foreground hover:text-foreground hover:bg-accent/50 font-medium",
          )}
        >
          <span className="relative inline-flex items-center justify-center">
            <LayoutDashboard className="h-4 w-4 shrink-0" />
            {missionControlBadgeCount > 0 && (
              <span
                data-testid="advanced-bottom-mission-control-badge"
                className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full text-[9.5px] leading-4 font-semibold tabular-nums text-center bg-amber-500 text-amber-950"
              >
                {missionControlBadgeCount > 99 ? "99+" : missionControlBadgeCount}
              </span>
            )}
          </span>
          <span className="text-[10px] leading-tight truncate max-w-full">
            {t("views.board")}
          </span>
        </button>

        <button
          type="button"
          data-testid="advanced-bottom-inbox"
          aria-current={isInboxActive ? "page" : undefined}
          onClick={onOpenInbox}
          className={cn(
            "relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] py-1 px-1 rounded-lg transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isInboxActive
              ? "text-primary bg-primary/10 font-semibold"
              : "text-muted-foreground hover:text-foreground hover:bg-accent/50 font-medium",
          )}
        >
          <span className="relative inline-flex items-center justify-center">
            <Inbox className="h-4 w-4 shrink-0" />
            {inboxBadgeCount > 0 && (
              <span
                data-testid="advanced-bottom-inbox-badge"
                className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full text-[9.5px] leading-4 font-semibold tabular-nums text-center bg-amber-500 text-amber-950"
              >
                {inboxBadgeCount > 99 ? "99+" : inboxBadgeCount}
              </span>
            )}
          </span>
          <span className="text-[10px] leading-tight truncate max-w-full">
            {t("views.inbox")}
          </span>
        </button>

        <button
          type="button"
          data-testid="advanced-bottom-more"
          aria-expanded={moreSheetOpen}
          aria-haspopup="dialog"
          onClick={onToggleMoreSheet}
          className={cn(
            "relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] py-1 px-1 rounded-lg transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isMoreActive
              ? "text-primary bg-primary/10 font-semibold"
              : "text-muted-foreground hover:text-foreground hover:bg-accent/50 font-medium",
          )}
        >
          <span className="relative inline-flex items-center justify-center">
            <MoreHorizontal className="h-4 w-4 shrink-0" />
            {prBadgeCount > 0 && (
              <span
                data-testid="advanced-bottom-more-badge"
                className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full text-[9.5px] leading-4 font-semibold tabular-nums text-center bg-primary text-primary-foreground"
              >
                {prBadgeCount > 99 ? "99+" : prBadgeCount}
              </span>
            )}
          </span>
          <span className="text-[10px] leading-tight truncate max-w-full">
            {t("views.more")}
          </span>
        </button>
      </div>
    </nav>
  );
}

export interface MobileTabSwitcherSheetProps {
  open: boolean;
  onClose: () => void;
  openSessions: Session[];
  focusedSessionId: string | null;
  openProjectTabs: Project[];
  focusedProjectTabId: string | null;
  openPrTabs: PullRequestWorkspaceTab[];
  focusedPrTabId: string | null;
  openIssueTabs: IssueWorkspaceTab[];
  focusedIssueTabId: string | null;
  openMissionControlTab: boolean;
  focusedMissionControlTab: boolean;
  missionControlBadgeCount?: number;
  onSelectMissionControlTab: () => void;
  onCloseMissionControlTab?: () => void;
  openInboxTab: boolean;
  focusedInboxTab: boolean;
  inboxBadgeCount?: number;
  onSelectInboxTab: () => void;
  onCloseInboxTab?: () => void;
  projects: Project[];
  sessionActivity: Record<string, SessionActivity>;
  onSelectSession: (session: Session) => void;
  onCloseSession: (sessionId: string) => void;
  onSelectProjectTab: (project: Project) => void;
  onCloseProjectTab: (projectId: string) => void;
  onSelectPrTab: (tab: PullRequestWorkspaceTab) => void;
  onClosePrTab: (tabId: string) => void;
  onSelectIssueTab: (tab: IssueWorkspaceTab) => void;
  onCloseIssueTab: (tabId: string) => void;
  onCloseTabs?: (tabs: CloseableTabRef[]) => void;
  onNewChat: () => void;
  onNewCaptain?: () => void;
  isCreatingSession?: boolean;
}

export function MobileTabSwitcherSheet({
  open,
  onClose,
  openSessions,
  focusedSessionId,
  openProjectTabs,
  focusedProjectTabId,
  openPrTabs,
  focusedPrTabId,
  openIssueTabs,
  focusedIssueTabId,
  openMissionControlTab,
  focusedMissionControlTab,
  missionControlBadgeCount = 0,
  onSelectMissionControlTab,
  onCloseMissionControlTab,
  openInboxTab,
  focusedInboxTab,
  inboxBadgeCount = 0,
  onSelectInboxTab,
  onCloseInboxTab,
  projects,
  sessionActivity,
  onSelectSession,
  onCloseSession,
  onSelectProjectTab,
  onCloseProjectTab,
  onSelectPrTab,
  onClosePrTab,
  onSelectIssueTab,
  onCloseIssueTab,
  onCloseTabs,
  onNewChat,
  onNewCaptain,
  isCreatingSession = false,
}: MobileTabSwitcherSheetProps) {
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  const captainDisplayTitles = useMemo(
    () => disambiguateCaptainTabTitles(openSessions),
    [openSessions],
  );

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p] as const)),
    [projects],
  );

  if (!open) return null;

  const totalOpenTabCount =
    (openMissionControlTab ? 1 : 0) +
    (openInboxTab ? 1 : 0) +
    openSessions.length +
    openProjectTabs.length +
    openPrTabs.length +
    openIssueTabs.length;

  const normalizedQuery = query.trim().toLowerCase();

  const showMissionControl =
    openMissionControlTab &&
    (!normalizedQuery || "mission control board".includes(normalizedQuery));
  const showInbox =
    openInboxTab && (!normalizedQuery || "inbox".includes(normalizedQuery));

  const filteredSessions = normalizedQuery
    ? openSessions.filter((s) => {
        const displayTitle = captainDisplayTitles.get(s.id) ?? s.title;
        if (displayTitle.toLowerCase().includes(normalizedQuery)) return true;
        const projName = s.project_id
          ? projectById.get(s.project_id)?.name ?? ""
          : "quick chat";
        return projName.toLowerCase().includes(normalizedQuery);
      })
    : openSessions;

  const filteredProjectTabs = normalizedQuery
    ? openProjectTabs.filter(
        (p) =>
          p.name.toLowerCase().includes(normalizedQuery) ||
          "project".includes(normalizedQuery),
      )
    : openProjectTabs;

  const filteredPrTabs = normalizedQuery
    ? openPrTabs.filter(
        (t) =>
          t.title.toLowerCase().includes(normalizedQuery) ||
          (t.projectName?.toLowerCase().includes(normalizedQuery) ?? false) ||
          "pull requests".includes(normalizedQuery),
      )
    : openPrTabs;

  const filteredIssueTabs = normalizedQuery
    ? openIssueTabs.filter(
        (t) =>
          t.title.toLowerCase().includes(normalizedQuery) ||
          (t.projectName?.toLowerCase().includes(normalizedQuery) ?? false) ||
          "issues".includes(normalizedQuery),
      )
    : openIssueTabs;

  const hasAnyVisibleTab =
    showMissionControl ||
    showInbox ||
    filteredSessions.length > 0 ||
    filteredProjectTabs.length > 0 ||
    filteredPrTabs.length > 0 ||
    filteredIssueTabs.length > 0;

  const otherClosableTabs: CloseableTabRef[] = [];
  if (
    openMissionControlTab &&
    !focusedMissionControlTab &&
    onCloseMissionControlTab
  ) {
    otherClosableTabs.push({
      kind: "mission-control",
      id: "mission-control",
    });
  }
  if (openInboxTab && !focusedInboxTab && onCloseInboxTab) {
    otherClosableTabs.push({ kind: "inbox", id: "inbox" });
  }
  for (const s of openSessions) {
    const isFocused =
      !focusedMissionControlTab &&
      !focusedInboxTab &&
      !focusedProjectTabId &&
      !focusedPrTabId &&
      !focusedIssueTabId &&
      focusedSessionId === s.id;
    if (!isFocused) {
      otherClosableTabs.push({ kind: "session", id: s.id });
    }
  }
  for (const p of openProjectTabs) {
    if (focusedProjectTabId !== p.id) {
      otherClosableTabs.push({ kind: "project", id: p.id });
    }
  }
  for (const t of openPrTabs) {
    if (focusedPrTabId !== t.id) {
      otherClosableTabs.push({ kind: "pr", id: t.id });
    }
  }
  for (const t of openIssueTabs) {
    if (focusedIssueTabId !== t.id) {
      otherClosableTabs.push({ kind: "issue", id: t.id });
    }
  }

  const content = (
    <div
      data-testid="mobile-tab-switcher-sheet"
      role="dialog"
      aria-modal="true"
      aria-label="Open tabs"
      className="fixed inset-0 z-[55] flex flex-col justify-end"
    >
      <button
        type="button"
        aria-label="Close tab switcher backdrop"
        onClick={onClose}
        className="flex-1 bg-black/50 backdrop-blur-[1px] cursor-default"
      />
      <div className="relative w-full max-h-[80dvh] flex flex-col rounded-t-2xl border-t border-border bg-card text-card-foreground shadow-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="pt-2 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-1 rounded-full bg-muted-foreground/30" />
        </div>

        <div className="px-4 pb-2.5 flex items-center justify-between gap-2 border-b border-border/60 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-sm font-semibold text-foreground truncate">
              Open Tabs
            </h2>
            <span
              data-testid="mobile-tab-switcher-count"
              className="px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground text-[11px] font-semibold tabular-nums"
            >
              {totalOpenTabCount}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="mobile-tab-switcher-new-chat"
              disabled={isCreatingSession}
              onClick={() => {
                onClose();
                onNewChat();
              }}
              className="min-h-[36px] px-3 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-60 text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
              <span>New Chat</span>
            </button>
            <button
              type="button"
              aria-label="Close tab switcher"
              onClick={onClose}
              className="h-9 w-9 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {totalOpenTabCount >= 6 && (
          <div className="px-3 pt-2.5 pb-1 shrink-0">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter open tabs…"
                data-testid="mobile-tab-switcher-search"
                className="w-full h-9 pl-8 pr-3 rounded-lg border border-border bg-background text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-2.5 space-y-1.5">
          {showMissionControl && (
            <div
              data-testid="mobile-tab-item-mission-control"
              className={cn(
                "flex items-center gap-1 rounded-xl border transition-colors",
                focusedMissionControlTab
                  ? "border-primary/40 bg-primary/10"
                  : "border-border/60 bg-background/60 hover:bg-accent/50",
              )}
            >
              <button
                type="button"
                onClick={() => {
                  onSelectMissionControlTab();
                  onClose();
                }}
                className="flex-1 min-w-0 min-h-[48px] px-3 py-2 flex items-center gap-2.5 text-left cursor-pointer"
              >
                <LayoutDashboard
                  className={cn(
                    "h-4 w-4 shrink-0",
                    focusedMissionControlTab
                      ? "text-primary"
                      : "text-primary/75",
                  )}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-foreground truncate">
                    Mission Control
                  </div>
                  <div className="text-[11px] text-muted-foreground truncate">
                    Workspace board &amp; overview
                  </div>
                </div>
                {missionControlBadgeCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold tabular-nums bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
                    {missionControlBadgeCount > 99
                      ? "99+"
                      : missionControlBadgeCount}
                  </span>
                )}
                {focusedMissionControlTab && (
                  <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                )}
              </button>
              {onCloseMissionControlTab && (
                <button
                  type="button"
                  aria-label="Close tab Mission Control"
                  onClick={() => onCloseMissionControlTab()}
                  className="h-9 w-9 mr-1 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          )}

          {showInbox && (
            <div
              data-testid="mobile-tab-item-inbox"
              className={cn(
                "flex items-center gap-1 rounded-xl border transition-colors",
                focusedInboxTab
                  ? "border-primary/40 bg-primary/10"
                  : "border-border/60 bg-background/60 hover:bg-accent/50",
              )}
            >
              <button
                type="button"
                onClick={() => {
                  onSelectInboxTab();
                  onClose();
                }}
                className="flex-1 min-w-0 min-h-[48px] px-3 py-2 flex items-center gap-2.5 text-left cursor-pointer"
              >
                <Inbox
                  className={cn(
                    "h-4 w-4 shrink-0",
                    focusedInboxTab ? "text-primary" : "text-primary/75",
                  )}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-foreground truncate">
                    Inbox
                  </div>
                  <div className="text-[11px] text-muted-foreground truncate">
                    Notifications &amp; approvals
                  </div>
                </div>
                {inboxBadgeCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold tabular-nums bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
                    {inboxBadgeCount > 99 ? "99+" : inboxBadgeCount}
                  </span>
                )}
                {focusedInboxTab && (
                  <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                )}
              </button>
              {onCloseInboxTab && (
                <button
                  type="button"
                  aria-label="Close tab Inbox"
                  onClick={() => onCloseInboxTab()}
                  className="h-9 w-9 mr-1 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          )}

          {filteredSessions.map((session) => {
            const displayTitle =
              captainDisplayTitles.get(session.id) ?? session.title;
            const project = session.project_id
              ? projectById.get(session.project_id)
              : undefined;
            const isCaptain = session.session_kind === "captain";
            const isFocused =
              !focusedMissionControlTab &&
              !focusedInboxTab &&
              !focusedProjectTabId &&
              !focusedPrTabId &&
              !focusedIssueTabId &&
              focusedSessionId === session.id;
            const act = sessionActivity[session.id];
            const statusDotClass = act?.hasPendingPermission
              ? "bg-amber-500 animate-pulse"
              : act?.isLoading
                ? "bg-primary animate-pulse"
                : act?.completionState === "error"
                  ? "bg-rose-500"
                  : act?.completionState === "finished"
                    ? "bg-emerald-500"
                    : "bg-muted-foreground/40";
            const statusText = act?.hasPendingPermission
              ? "Needs approval"
              : act?.isLoading
                ? "Running"
                : null;

            return (
              <div
                key={session.id}
                data-testid={`mobile-tab-item-session-${session.id}`}
                className={cn(
                  "flex items-center gap-1 rounded-xl border transition-colors",
                  isFocused
                    ? "border-primary/40 bg-primary/10"
                    : "border-border/60 bg-background/60 hover:bg-accent/50",
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelectSession(session);
                    onClose();
                  }}
                  className="flex-1 min-w-0 min-h-[48px] px-3 py-2 flex items-center gap-2.5 text-left cursor-pointer"
                >
                  <span className="relative inline-flex items-center justify-center shrink-0">
                    {isCaptain ? (
                      <Compass
                        className={cn(
                          "h-4 w-4",
                          isFocused ? "text-primary" : "text-primary/80",
                        )}
                      />
                    ) : (
                      <Bot
                        className={cn(
                          "h-4 w-4",
                          isFocused
                            ? "text-foreground"
                            : "text-muted-foreground",
                        )}
                      />
                    )}
                    <span
                      className={cn(
                        "absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-card",
                        statusDotClass,
                      )}
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-foreground truncate">
                      {displayTitle}
                    </div>
                    <div className="text-[11px] text-muted-foreground truncate flex items-center gap-1.5">
                      <span className="truncate">
                        {project?.name ?? (isCaptain ? "Workspace Captain" : "Quick Chat")}
                      </span>
                      {statusText && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className={cn(
                              "shrink-0 font-medium",
                              act?.hasPendingPermission
                                ? "text-amber-500"
                                : "text-primary",
                            )}
                          >
                            {statusText}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  {isFocused && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Close tab ${displayTitle}`}
                  onClick={() => onCloseSession(session.id)}
                  className="h-9 w-9 mr-1 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            );
          })}

          {filteredProjectTabs.map((project) => {
            const isFocused = focusedProjectTabId === project.id;
            return (
              <div
                key={`project:${project.id}`}
                data-testid={`mobile-tab-item-project-${project.id}`}
                className={cn(
                  "flex items-center gap-1 rounded-xl border transition-colors",
                  isFocused
                    ? "border-primary/40 bg-primary/10"
                    : "border-border/60 bg-background/60 hover:bg-accent/50",
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelectProjectTab(project);
                    onClose();
                  }}
                  className="flex-1 min-w-0 min-h-[48px] px-3 py-2 flex items-center gap-2.5 text-left cursor-pointer"
                >
                  <FolderOpen
                    className={cn(
                      "h-4 w-4 shrink-0",
                      isFocused ? "text-primary" : "text-muted-foreground",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-foreground truncate">
                      {project.name}
                    </div>
                    <div className="text-[11px] text-muted-foreground truncate">
                      Project
                    </div>
                  </div>
                  {isFocused && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Close tab ${project.name}`}
                  onClick={() => onCloseProjectTab(project.id)}
                  className="h-9 w-9 mr-1 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            );
          })}

          {filteredPrTabs.map((tab) => {
            const isFocused = focusedPrTabId === tab.id;
            return (
              <div
                key={`pr:${tab.id}`}
                data-testid={`mobile-tab-item-pr-${tab.id}`}
                className={cn(
                  "flex items-center gap-1 rounded-xl border transition-colors",
                  isFocused
                    ? "border-primary/40 bg-primary/10"
                    : "border-border/60 bg-background/60 hover:bg-accent/50",
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelectPrTab(tab);
                    onClose();
                  }}
                  className="flex-1 min-w-0 min-h-[48px] px-3 py-2 flex items-center gap-2.5 text-left cursor-pointer"
                >
                  <GitPullRequest
                    className={cn(
                      "h-4 w-4 shrink-0",
                      isFocused ? "text-primary" : "text-muted-foreground",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-foreground truncate">
                      {tab.title}
                    </div>
                    <div className="text-[11px] text-muted-foreground truncate">
                      {tab.projectName ?? "Pull Requests"}
                    </div>
                  </div>
                  {isFocused && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Close tab ${tab.title}`}
                  onClick={() => onClosePrTab(tab.id)}
                  className="h-9 w-9 mr-1 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            );
          })}

          {filteredIssueTabs.map((tab) => {
            const isFocused = focusedIssueTabId === tab.id;
            return (
              <div
                key={`issue:${tab.id}`}
                data-testid={`mobile-tab-item-issue-${tab.id}`}
                className={cn(
                  "flex items-center gap-1 rounded-xl border transition-colors",
                  isFocused
                    ? "border-primary/40 bg-primary/10"
                    : "border-border/60 bg-background/60 hover:bg-accent/50",
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelectIssueTab(tab);
                    onClose();
                  }}
                  className="flex-1 min-w-0 min-h-[48px] px-3 py-2 flex items-center gap-2.5 text-left cursor-pointer"
                >
                  <CircleDot
                    className={cn(
                      "h-4 w-4 shrink-0",
                      isFocused ? "text-primary" : "text-muted-foreground",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium text-foreground truncate">
                      {tab.title}
                    </div>
                    <div className="text-[11px] text-muted-foreground truncate">
                      {tab.projectName ?? "Issues"}
                    </div>
                  </div>
                  {isFocused && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Close tab ${tab.title}`}
                  onClick={() => onCloseIssueTab(tab.id)}
                  className="h-9 w-9 mr-1 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            );
          })}

          {!hasAnyVisibleTab && (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {normalizedQuery
                ? `No open tabs matching "${query.trim()}"`
                : "No open tabs"}
            </div>
          )}
        </div>

        {(onNewCaptain || (onCloseTabs && otherClosableTabs.length > 0)) && (
          <div className="px-3 pt-2 border-t border-border/60 flex items-center justify-between gap-2 shrink-0">
            {onNewCaptain ? (
              <button
                type="button"
                data-testid="mobile-tab-switcher-new-captain"
                disabled={isCreatingSession}
                onClick={() => {
                  onClose();
                  onNewCaptain();
                }}
                className="min-h-[40px] px-3 rounded-lg border border-border/70 bg-background hover:bg-accent text-xs font-medium text-foreground inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
              >
                <Compass className="h-3.5 w-3.5 text-primary shrink-0" />
                <span>New Captain</span>
              </button>
            ) : (
              <span />
            )}
            {onCloseTabs && otherClosableTabs.length > 0 && (
              <button
                type="button"
                data-testid="mobile-tab-switcher-close-others"
                onClick={() => {
                  onCloseTabs(otherClosableTabs);
                  onClose();
                }}
                className="min-h-[40px] px-3 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
              >
                Close other tabs ({otherClosableTabs.length})
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}

export interface MobileAdvancedMoreSheetProps {
  open: boolean;
  onClose: () => void;
  onNewChat: () => void;
  onNewCaptain: () => void;
  onOpenWorkflows?: () => void;
  onOpenPullRequests: () => void;
  onOpenIssues: () => void;
  onOpenCommandPalette: () => void;
  onOpenSettings: () => void;
  onOpenMemory?: () => void;
  onOpenMcpServers?: () => void;
  onOpenImportSessions?: () => void;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  prBadgeCount?: number;
  showWorkflows?: boolean;
  showPullRequests?: boolean;
  showIssues?: boolean;
  isCreatingSession?: boolean;
}

export function MobileAdvancedMoreSheet({
  open,
  onClose,
  onNewChat,
  onNewCaptain,
  onOpenWorkflows,
  onOpenPullRequests,
  onOpenIssues,
  onOpenCommandPalette,
  onOpenSettings,
  onOpenMemory,
  onOpenMcpServers,
  onOpenImportSessions,
  darkMode,
  onToggleDarkMode,
  prBadgeCount = 0,
  showWorkflows = true,
  showPullRequests = true,
  showIssues = true,
  isCreatingSession = false,
}: MobileAdvancedMoreSheetProps) {
  const { t } = useTranslation("navigation");
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const runAndClose = (fn: () => void) => {
    onClose();
    fn();
  };

  const content = (
    <div
      data-testid="mobile-advanced-more-sheet"
      role="dialog"
      aria-modal="true"
      aria-label="More workspace actions"
      className="fixed inset-0 z-[55] flex flex-col justify-end"
    >
      <button
        type="button"
        aria-label="Close more menu backdrop"
        onClick={onClose}
        className="flex-1 bg-black/50 backdrop-blur-[1px] cursor-default"
      />
      <div className="relative w-full max-h-[80dvh] flex flex-col rounded-t-2xl border-t border-border bg-card text-card-foreground shadow-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="pt-2 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-1 rounded-full bg-muted-foreground/30" />
        </div>

        <div className="px-4 pb-2.5 flex items-center justify-between gap-2 border-b border-border/60 shrink-0">
          <h2 className="text-sm font-semibold text-foreground">More</h2>
          <button
            type="button"
            aria-label="Close more menu"
            onClick={onClose}
            className="h-9 w-9 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-2 space-y-1">
          <button
            type="button"
            data-testid="mobile-more-new-chat"
            disabled={isCreatingSession}
            onClick={() => runAndClose(onNewChat)}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-60 text-left"
          >
            <MessageSquarePlus className="h-4 w-4 text-primary shrink-0" />
            <span>New Chat</span>
          </button>

          <button
            type="button"
            data-testid="mobile-more-new-captain"
            disabled={isCreatingSession}
            onClick={() => runAndClose(onNewCaptain)}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-60 text-left"
          >
            <Compass className="h-4 w-4 text-primary shrink-0" />
            <span>New Captain</span>
          </button>

          <div className="my-1.5 border-t border-border/60" />

          {showWorkflows && onOpenWorkflows && (
            <button
              type="button"
              data-testid="mobile-more-workflows"
              onClick={() => runAndClose(onOpenWorkflows)}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <Workflow className="h-4 w-4 text-primary shrink-0" />
              <span>{t("views.workflows")}</span>
            </button>
          )}

          {showPullRequests && (
            <button
              type="button"
              data-testid="mobile-more-prs"
              onClick={() => runAndClose(onOpenPullRequests)}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center justify-between gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <span className="inline-flex items-center gap-3 min-w-0">
                <GitPullRequest className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="truncate">Pull Requests</span>
              </span>
              {prBadgeCount > 0 && (
                <span
                  data-testid="mobile-more-prs-badge"
                  className="px-1.5 py-0.5 rounded-full text-[11px] font-semibold tabular-nums bg-primary text-primary-foreground shrink-0"
                >
                  {prBadgeCount > 99 ? "99+" : prBadgeCount}
                </span>
              )}
            </button>
          )}

          {showIssues && (
            <button
              type="button"
              data-testid="mobile-more-issues"
              onClick={() => runAndClose(onOpenIssues)}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <CircleDot className="h-4 w-4 text-muted-foreground shrink-0" />
              <span>Issues &amp; Work Items</span>
            </button>
          )}

          {onOpenMemory && (
            <button
              type="button"
              data-testid="mobile-more-memory"
              onClick={() => runAndClose(onOpenMemory)}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <Brain className="h-4 w-4 text-muted-foreground shrink-0" />
              <span>{t("sidebar.memoryExplorer")}</span>
            </button>
          )}

          {onOpenMcpServers && (
            <button
              type="button"
              data-testid="mobile-more-mcp-servers"
              onClick={() => runAndClose(onOpenMcpServers)}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <Plug className="h-4 w-4 text-muted-foreground shrink-0" />
              <span>{t("sidebar.mcpServers")}</span>
            </button>
          )}

          {onOpenImportSessions && (
            <button
              type="button"
              data-testid="mobile-more-import-sessions"
              title={t("sidebar.importSessionsTitle")}
              onClick={() => runAndClose(onOpenImportSessions)}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
            >
              <Download className="h-4 w-4 text-muted-foreground shrink-0" />
              <span>{t("sidebar.importSessions")}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="mobile-more-command-palette"
            onClick={() => runAndClose(onOpenCommandPalette)}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
          >
            <Search className="h-4 w-4 text-muted-foreground shrink-0" />
            <span>Command Palette / Search</span>
          </button>

          <div className="my-1.5 border-t border-border/60" />

          <button
            type="button"
            data-testid="mobile-more-settings"
            onClick={() => runAndClose(onOpenSettings)}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
          >
            <Settings className="h-4 w-4 text-muted-foreground shrink-0" />
            <span>Settings</span>
          </button>

          <button
            type="button"
            data-testid="mobile-more-toggle-theme"
            onClick={() => runAndClose(onToggleDarkMode)}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-foreground hover:bg-accent transition-colors cursor-pointer text-left"
          >
            {darkMode ? (
              <Sun className="h-4 w-4 text-muted-foreground shrink-0" />
            ) : (
              <Moon className="h-4 w-4 text-muted-foreground shrink-0" />
            )}
            <span>{darkMode ? "Light Mode" : "Dark Mode"}</span>
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}

export default AdvancedModeBottomNav;
