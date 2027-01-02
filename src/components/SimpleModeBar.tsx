import { useTranslation } from "react-i18next";
import {
  Bell,
  CircleDot,
  GitPullRequest,
  LayoutGrid,
  MessageSquare,
  Workflow,
} from "lucide-react";
import type { Project, Session } from "../types";
import { cn } from "../lib/utils";
import CaptainSwitcher, { type CaptainUnreadKind } from "./CaptainSwitcher";

export type SimpleModeNavView =
  | "chat"
  | "mission_control"
  | "workflows"
  | "inbox"
  | "prs"
  | "issues";
export type SimpleModeActiveView = SimpleModeNavView;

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
  onRenameCaptainSession?: (
    session: Session,
    newTitle: string,
  ) => void | Promise<void>;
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
  onRenameCaptainSession,
  onToggleInbox,
  onToggleNeedsAttentionDrawer,
}: SimpleModeBarProps) {
  const { t } = useTranslation(["navigation", "common"]);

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
  const effectiveNeedsAttentionCount = needsAttentionCount ?? inboxBadgeCount;
  const isOnChatView = !showingInbox && activeView === "chat";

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
        <CaptainSwitcher
          variant="bar"
          captainSessions={captainSessions}
          activeCaptainSessionId={activeCaptainSessionId}
          projects={projects}
          runningSessionIds={runningSessionIds}
          unreadCaptainSessions={unreadCaptainSessions}
          isCreatingSession={isCreatingSession}
          onSelectCaptainSession={onSelectCaptainSession}
          onNewCaptainSession={onNewCaptainSession}
          onRenameCaptainSession={onRenameCaptainSession}
        />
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
