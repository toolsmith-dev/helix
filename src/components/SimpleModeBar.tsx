import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Bell,
  Check,
  ChevronDown,
  CircleDot,
  Compass,
  GitPullRequest,
  LayoutGrid,
  MessageSquare,
  Plus,
} from "lucide-react";
import type { Project, Session } from "../types";
import { cn } from "../lib/utils";
import { disambiguateCaptainTabTitles } from "../utils/captainTitle";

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

function getProjectMonogram(name: string): string {
  const parts = name
    .trim()
    .split(/[\s\-_/]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  const single = parts[0] ?? "PR";
  return single.slice(0, 2).toUpperCase();
}

export type SimpleModeNavView =
  | "chat"
  | "mission_control"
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
  showingInbox: boolean;
  activeView?: SimpleModeActiveView;
  prBadgeCount?: number;
  showMissionControl?: boolean;
  showInbox?: boolean;
  showPullRequests?: boolean;
  showIssues?: boolean;
  isCreatingSession?: boolean;
  onSelectView?: (view: SimpleModeNavView) => void;
  onSelectCaptainSession: (session: Session) => void;
  onNewCaptainSession: (projectId: string | null) => void;
  onToggleInbox: () => void;
}

export default function SimpleModeBar({
  captainSessions,
  activeCaptainSessionId,
  projects,
  runningSessionIds,
  unreadCaptainSessions,
  inboxBadgeCount,
  showingInbox,
  activeView = showingInbox ? "inbox" : "chat",
  prBadgeCount = 0,
  showMissionControl = true,
  showInbox = true,
  showPullRequests = true,
  showIssues = true,
  isCreatingSession = false,
  onSelectView,
  onSelectCaptainSession,
  onNewCaptainSession,
  onToggleInbox,
}: SimpleModeBarProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [pickerMode, setPickerMode] = useState<"threads" | "new">("threads");
  const switcherRef = useRef<HTMLDivElement | null>(null);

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
  const isOnChatView = !showingInbox && activeView === "chat";

  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
  const disambiguatedTitles = disambiguateCaptainTabTitles(captainSessions);
  const triggerLabel = activeSession
    ? (disambiguatedTitles.get(activeSession.id) ??
        activeSession.title?.trim()) ||
      "Workspace Captain"
    : "Workspace Captain";

  const closeSwitcher = () => {
    setSwitcherOpen(false);
    setPickerMode("threads");
  };

  useEffect(() => {
    if (!switcherOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        switcherRef.current &&
        !switcherRef.current.contains(e.target as Node)
      ) {
        closeSwitcher();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeSwitcher();
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [switcherOpen]);

  return (
    <div
      data-testid="simple-mode-bar"
      className="relative z-20 h-10 px-3 border-b border-border/60 bg-background/85 backdrop-blur-sm grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 shrink-0"
    >
      <div className="flex items-center gap-2 min-w-0 justify-self-start">
        <div ref={switcherRef} className="relative">
          <button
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
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-border/70 bg-muted/40 hover:bg-accent text-xs font-medium text-foreground transition-colors cursor-pointer max-w-[260px]"
          >
            <Compass className="h-3.5 w-3.5 text-primary shrink-0" />
            <span className="truncate">{triggerLabel}</span>
            {otherUnreadKind && (
              <span
                data-testid="simple-captain-switcher-unread-dot"
                data-unread-kind={otherUnreadKind}
                aria-label={
                  otherUnreadKind === "milestone"
                    ? "Another Captain thread has an unread milestone"
                    : "Another Captain thread has unread updates"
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

          {switcherOpen && (
            <div
              role="menu"
              aria-label={
                pickerMode === "new" ? "New Captain scope" : "Captain threads"
              }
              data-testid="simple-captain-switcher-menu"
              className="absolute left-0 top-full mt-1.5 w-72 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-popover text-popover-foreground shadow-xl py-1.5 z-50 text-xs"
            >
              {pickerMode === "new" ? (
                <div data-testid="simple-new-captain-scope-picker">
                  <div className="px-2.5 py-1 flex items-center justify-between border-b border-border/60 mb-1">
                    <button
                      type="button"
                      data-testid="simple-new-captain-back"
                      onClick={() => setPickerMode("threads")}
                      className="inline-flex items-center gap-1 px-1 py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors cursor-pointer"
                    >
                      <ArrowLeft className="h-3 w-3" />
                      <span>Back</span>
                    </button>
                    <span className="text-[11px] font-medium text-muted-foreground pr-1">
                      New Captain
                    </span>
                  </div>
                  <div className="py-0.5">
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="simple-new-captain-workspace"
                      disabled={isCreatingSession}
                      onClick={() => {
                        closeSwitcher();
                        onNewCaptainSession(null);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-primary/15 text-primary border border-primary/25 shrink-0">
                        <Compass className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0">
                        <span className="block font-medium text-foreground truncate">
                          Workspace
                        </span>
                        <span className="block text-[10px] text-muted-foreground truncate">
                          All projects
                        </span>
                      </span>
                    </button>
                    {projects.length > 0 && (
                      <>
                        <div className="my-1 border-t border-border/60" />
                        <div className="max-h-56 overflow-y-auto">
                          {projects.map((proj) => (
                            <button
                              key={proj.id}
                              type="button"
                              role="menuitem"
                              data-testid={`simple-new-captain-project-${proj.id}`}
                              disabled={isCreatingSession}
                              onClick={() => {
                                closeSwitcher();
                                onNewCaptainSession(proj.id);
                              }}
                              className="w-full flex items-center gap-2.5 px-3 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer disabled:opacity-50"
                            >
                              <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-muted text-[10px] font-semibold text-foreground/85 border border-border/70 shrink-0">
                                {getProjectMonogram(proj.name)}
                              </span>
                              <span className="truncate font-medium text-foreground/90">
                                {proj.name}
                              </span>
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="px-3 py-1 flex items-center justify-between border-b border-border/60 mb-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      Captain Threads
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
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium text-primary hover:bg-primary/10 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Plus className="h-3 w-3" />
                      <span>New</span>
                    </button>
                  </div>
                  {captainSessions.length === 0 ? (
                    <div className="px-3 py-2 text-[11px] text-muted-foreground">
                      No Captain threads yet.
                    </div>
                  ) : (
                    <div className="max-h-64 overflow-y-auto py-0.5">
                      {captainSessions.map((sess) => {
                        const isSelected = sess.id === activeCaptainSessionId;
                        const isRunning =
                          runningSessionIds?.has(sess.id) ?? false;
                        const unreadKind = unreadCaptainSessions?.[sess.id] ?? null;
                        const projName = sess.project_id
                          ? projectNameById.get(sess.project_id)
                          : undefined;
                        const scopeLabel = sess.project_id
                          ? (projName ?? "Project")
                          : "Workspace";
                        const rowTitle =
                          disambiguatedTitles.get(sess.id) ??
                          (sess.title.trim() ||
                            (projName ? `${projName} Captain` : "Workspace Captain"));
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
                              "w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer",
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
                                      ? "Unread milestone"
                                      : "Unread update"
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
                                  aria-label="Running"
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
          )}
        </div>
      </div>

      {onSelectView && (() => {
        const navItems: Array<{
          id: SimpleModeNavView;
          label: string;
          testId: string;
          icon: typeof MessageSquare;
          badge?: number;
        }> = [
          {
            id: "chat",
            label: "Chat",
            testId: "simple-view-chat",
            icon: MessageSquare,
          },
          ...(showMissionControl
            ? [
                {
                  id: "mission_control" as const,
                  label: "Mission Control",
                  testId: "simple-view-mission-control",
                  icon: LayoutGrid,
                },
              ]
            : []),
          ...(showInbox
            ? [
                {
                  id: "inbox" as const,
                  label: "Inbox",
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
                  label: "PRs",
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
                  label: "Issues",
                  testId: "simple-view-issues",
                  icon: CircleDot,
                },
              ]
            : []),
        ];
        if (navItems.length <= 1) return <div />;
        return (
          <nav
            aria-label="Workspace views"
            data-testid="simple-view-switcher"
            className="justify-self-center inline-flex items-center rounded-lg border border-border/60 bg-muted/35 p-0.5 text-xs"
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
                    onSelectView(item.id);
                  }}
                  className={cn(
                    "inline-flex items-center gap-1.5 h-6 px-2.5 rounded-md font-medium transition-colors cursor-pointer whitespace-nowrap",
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
                          ? "Unread Captain milestone"
                          : "Unread Captain update"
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
        );
      })()}

      <div className="flex items-center gap-1.5 shrink-0 justify-self-end">
        {(inboxBadgeCount > 0 || !onSelectView) && (
          <button
            type="button"
            data-testid="simple-needs-attention-btn"
            aria-pressed={showingInbox}
            onClick={onToggleInbox}
            title={
              inboxBadgeCount > 0
                ? `${inboxBadgeCount} item${inboxBadgeCount === 1 ? "" : "s"} needing attention`
                : "Open Inbox"
            }
            className={cn(
              "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border text-xs font-medium transition-colors cursor-pointer",
              showingInbox
                ? "border-primary/40 bg-primary/15 text-primary"
                : inboxBadgeCount > 0
                  ? "border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20"
                  : "border-border/70 bg-muted/30 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <Bell className="h-3.5 w-3.5 shrink-0" />
            <span>{inboxBadgeCount > 0 ? "Needs Attention" : "Inbox"}</span>
            {inboxBadgeCount > 0 && (
              <span
                data-testid="simple-needs-attention-count"
                className="tabular-nums text-[11px] px-1.5 py-0.25 rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold"
              >
                {inboxBadgeCount}
              </span>
            )}
          </button>
        )}
      </div>
    </div>
  );
}
