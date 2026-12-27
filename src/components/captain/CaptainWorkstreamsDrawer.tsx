import { Fragment, useEffect, useState } from "react";
import {
  AlertCircle,
  Archive,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  Compass,
  FolderGit2,
  GitBranch,
  GitFork,
  GitMerge,
  HelpCircle,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  Square,
  Users,
  X,
} from "lucide-react";
import type {
  CaptainWorkstreamState,
  CaptainWorkstreamSummary,
} from "../../types";
import { cn } from "../../lib/utils";
import { stripMarkdown } from "../../utils/stripMarkdown";

interface CaptainWorkstreamsDrawerProps {
  workstreams: CaptainWorkstreamSummary[];
  loading?: boolean;
  onOpenSession: (sessionId: string) => void;
  onCancelWorkstream?: (sessionId: string) => void;
  onDismissWorkstream?: (sessionId: string) => void;
  onRestoreWorkstream?: (sessionId: string) => void;
  onClearCompleted?: () => void;
  onForceStartWorkstream?: (sessionId: string) => void;
  onRefresh?: () => void;
  onClose?: () => void;
}

function resolveTeamworkFallbackState(
  teamworkStatus?: string | null,
): CaptainWorkstreamState | null {
  const normalized = teamworkStatus?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "awaiting_approval") return "needs_you";
  if (
    normalized === "planning" ||
    normalized === "running" ||
    normalized === "synthesizing"
  ) {
    return "running";
  }
  if (normalized === "failed" || normalized === "blocked") return "failed";
  return null;
}

export function resolveWorkstreamState(
  ws: CaptainWorkstreamSummary,
): CaptainWorkstreamState {
  const teamworkFallback = resolveTeamworkFallbackState(ws.teamworkStatus);
  if (ws.state) {
    if (ws.state === "idle" && teamworkFallback) {
      return teamworkFallback;
    }
    return ws.state;
  }
  if (ws.hasPendingPermission || ws.hasPendingQuestion) {
    return "needs_you";
  }
  if (teamworkFallback === "needs_you") {
    return "needs_you";
  }
  if (ws.isRunning || teamworkFallback === "running") {
    return "running";
  }
  const explicit = ws.workstreamStatus?.trim().toLowerCase();
  if (explicit === "failed" || teamworkFallback === "failed") return "failed";
  if (explicit === "merged") return "merged";
  if (explicit === "ready") return "ready";
  return "idle";
}

function getTeamworkBadgeMeta(ws: CaptainWorkstreamSummary): {
  label: string;
  title: string;
  className: string;
} | null {
  const normalized = ws.teamworkStatus?.trim().toLowerCase();
  if (!normalized) return null;

  const hasTaskCounts =
    typeof ws.teamworkTotalTasks === "number" && ws.teamworkTotalTasks > 0;
  const completed =
    typeof ws.teamworkCompletedTasks === "number"
      ? ws.teamworkCompletedTasks
      : 0;
  const progress = hasTaskCounts
    ? `${completed}/${ws.teamworkTotalTasks}`
    : null;

  let label: string;
  let className: string;

  switch (normalized) {
    case "planning":
      label = progress ? `Teamwork ${progress}` : "Teamwork planning";
      className =
        "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/25";
      break;
    case "running":
      label = progress ? `Teamwork ${progress}` : "Teamwork running";
      className =
        "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/25";
      break;
    case "synthesizing":
      label = progress ? `Teamwork ${progress}` : "Teamwork synthesizing";
      className =
        "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/25";
      break;
    case "awaiting_approval":
      label = progress ? `Teamwork ${progress}` : "Teamwork awaiting approval";
      className =
        "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25";
      break;
    case "failed":
    case "blocked":
      label = progress ? `Teamwork ${progress}` : `Teamwork ${normalized}`;
      className =
        "bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/25";
      break;
    case "paused":
      label = progress ? `Teamwork ${progress}` : "Teamwork paused";
      className =
        "bg-muted/70 text-muted-foreground border-border/70";
      break;
    case "completed":
      label = progress ? `Teamwork ${progress}` : "Teamwork done";
      className =
        "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25";
      break;
    case "cancelled":
      label = progress ? `Teamwork ${progress}` : "Teamwork cancelled";
      className =
        "bg-muted/70 text-muted-foreground border-border/70";
      break;
    default:
      label = progress ? `Teamwork ${progress}` : `Teamwork ${normalized}`;
      className =
        "bg-muted/70 text-muted-foreground border-border/70";
      break;
  }

  const title = hasTaskCounts
    ? `Teamwork (${normalized.replace(/_/g, " ")}) — ${completed}/${ws.teamworkTotalTasks} tasks completed`
    : `Teamwork (${normalized.replace(/_/g, " ")})`;

  return { label, title, className };
}

function getWorkstreamStatusMeta(ws: CaptainWorkstreamSummary): {
  state: CaptainWorkstreamState;
  label: string;
  className: string;
  Icon: typeof Loader2;
  spin?: boolean;
} {
  if (ws.isQueued && !ws.hasPendingPermission && !ws.hasPendingQuestion) {
    return {
      state: "idle",
      label: "Queued · waiting for resources",
      className:
        "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
      Icon: Clock,
    };
  }
  const state = resolveWorkstreamState(ws);
  const teamworkNormalized = ws.teamworkStatus?.trim().toLowerCase();
  switch (state) {
    case "running":
      return {
        state,
        label: "Running",
        className:
          "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30",
        Icon: Loader2,
        spin: true,
      };
    case "needs_you": {
      const isTeamworkApproval =
        teamworkNormalized === "awaiting_approval" &&
        !ws.hasPendingQuestion &&
        !ws.hasPendingPermission;
      return {
        state,
        label: isTeamworkApproval ? "Needs approval" : "Needs you",
        className:
          "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
        Icon: ws.hasPendingQuestion && !ws.hasPendingPermission
          ? HelpCircle
          : ShieldAlert,
      };
    }
    case "ready":
      return {
        state,
        label: "Ready",
        className:
          "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
        Icon: CheckCircle2,
      };
    case "merged":
      return {
        state,
        label: "Merged",
        className:
          "bg-emerald-500/10 text-emerald-700/80 dark:text-emerald-400/80 border-emerald-500/20",
        Icon: GitMerge,
      };
    case "failed":
      return {
        state,
        label: "Failed",
        className:
          "bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30",
        Icon: AlertCircle,
      };
    case "idle":
    default:
      return {
        state: "idle",
        label: "Idle",
        className: "bg-muted text-muted-foreground border-border/70",
        Icon: CircleDot,
      };
  }
}

function formatNestedWorkstreamLabel(
  activeCount: number,
  totalCount: number,
): string {
  if (activeCount > 0 && totalCount > activeCount) {
    return `${activeCount} active / ${totalCount} workstreams`;
  }
  if (activeCount > 0) {
    return activeCount === 1
      ? "1 active workstream"
      : `${activeCount} active workstreams`;
  }
  if (totalCount > 0) {
    return totalCount === 1
      ? "0 active · 1 workstream"
      : `0 active · ${totalCount} workstreams`;
  }
  return "0 active workstreams";
}

export default function CaptainWorkstreamsDrawer({
  workstreams,
  loading = false,
  onOpenSession,
  onCancelWorkstream,
  onDismissWorkstream,
  onRestoreWorkstream,
  onClearCompleted,
  onForceStartWorkstream,
  onRefresh,
  onClose,
}: CaptainWorkstreamsDrawerProps) {
  const [showCompleted, setShowCompleted] = useState(false);

  useEffect(() => {
    if (!onClose) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const activeWorkstreams = workstreams.filter((w) => !w.dismissedAt);
  const dismissedWorkstreams = workstreams.filter((w) =>
    Boolean(w.dismissedAt),
  );
  const queuedCount = activeWorkstreams.filter((w) => w.isQueued).length;

  const stateCounts: Record<CaptainWorkstreamState, number> = {
    needs_you: 0,
    running: 0,
    ready: 0,
    failed: 0,
    merged: 0,
    idle: 0,
  };
  for (const ws of activeWorkstreams) {
    if (ws.isQueued && !ws.hasPendingPermission && !ws.hasPendingQuestion) {
      continue;
    }
    stateCounts[resolveWorkstreamState(ws)] += 1;
  }

  const clearableCompletedCount = stateCounts.ready + stateCounts.merged;

  const headerStateSegments: Array<{
    key: CaptainWorkstreamState;
    text: string;
    className: string;
  }> = [];
  if (stateCounts.needs_you > 0) {
    headerStateSegments.push({
      key: "needs_you",
      text: `${stateCounts.needs_you} needs you`,
      className: "text-amber-700 dark:text-amber-300 font-medium",
    });
  }
  if (stateCounts.running > 0) {
    headerStateSegments.push({
      key: "running",
      text: `${stateCounts.running} running`,
      className: "text-cyan-700 dark:text-cyan-300 font-medium",
    });
  }
  if (stateCounts.ready > 0) {
    headerStateSegments.push({
      key: "ready",
      text: `${stateCounts.ready} ready`,
      className: "text-emerald-700 dark:text-emerald-300 font-medium",
    });
  }
  if (stateCounts.failed > 0) {
    headerStateSegments.push({
      key: "failed",
      text: `${stateCounts.failed} failed`,
      className: "text-red-700 dark:text-red-300 font-medium",
    });
  }
  if (stateCounts.merged > 0) {
    headerStateSegments.push({
      key: "merged",
      text: `${stateCounts.merged} merged`,
      className: "text-emerald-700/80 dark:text-emerald-400/80 font-medium",
    });
  }
  if (stateCounts.idle > 0) {
    headerStateSegments.push({
      key: "idle",
      text: `${stateCounts.idle} idle`,
      className: "text-muted-foreground",
    });
  }

  const renderCard = (ws: CaptainWorkstreamSummary, isDismissed: boolean) => {
    const status = getWorkstreamStatusMeta(ws);
    const teamworkBadge = getTeamworkBadgeMeta(ws);
    const StatusIcon = status.Icon;
    const isRunning = !ws.isQueued && (status.state === "running" || ws.isRunning);
    const isProjectCaptain = Boolean(ws.isProjectCaptain);
    const nestedActiveCount = ws.nestedActiveWorkstreamCount ?? 0;
    const nestedTotalCount = Math.max(
      ws.nestedWorkstreamCount ?? 0,
      nestedActiveCount,
    );
    const alwaysShowDismiss =
      !ws.isQueued && (status.state === "ready" || status.state === "merged");
    const hasLeftActions =
      (!isDismissed && ws.isQueued && Boolean(onForceStartWorkstream || onCancelWorkstream)) ||
      (!isDismissed && !ws.isQueued && isRunning && Boolean(onCancelWorkstream)) ||
      (!isDismissed && !ws.isQueued && !isRunning && Boolean(onDismissWorkstream)) ||
      (isDismissed && Boolean(onRestoreWorkstream));
    const previewText = ws.lastMessagePreview
      ? stripMarkdown(ws.lastMessagePreview)
      : "";

    return (
      <div
        key={ws.sessionId}
        data-testid={`captain-workstream-${ws.sessionId}`}
        data-workstream-state={ws.isQueued ? "queued" : status.state}
        data-project-captain={isProjectCaptain ? "true" : undefined}
        data-dismissed={isDismissed ? "true" : undefined}
        className={cn(
          "group rounded-xl border p-2.5 space-y-1.5 transition-colors min-w-0",
          isProjectCaptain && !isDismissed
            ? "border-indigo-500/35 bg-indigo-500/[0.05] dark:bg-indigo-500/[0.08] hover:border-indigo-500/55"
            : "border-border/80 bg-background/90 hover:border-primary/40 shadow-2xs",
          isDismissed && "opacity-80 hover:opacity-100 bg-muted/30",
        )}
      >
        {/* Row 1: Title + Status pill */}
        <div className="flex items-start justify-between gap-2 min-w-0">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenSession(ws.sessionId);
            }}
            className="text-[13px] font-semibold leading-snug text-foreground hover:text-primary text-left truncate block min-w-0 flex-1 cursor-pointer"
            title={ws.title}
          >
            {ws.title}
          </button>
          <span
            className={cn(
              "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-medium shrink-0 whitespace-nowrap",
              status.className,
            )}
            title={
              ws.isQueued && ws.queueReasonDetail
                ? ws.queueReasonDetail
                : undefined
            }
          >
            <StatusIcon
              className={cn(
                "h-2.5 w-2.5 shrink-0",
                status.spin && "animate-spin",
              )}
            />
            {status.label}
          </span>
        </div>

        {/* Row 2: Metadata badges */}
        {(isProjectCaptain ||
          (ws.isQueued && typeof ws.queuePosition === "number") ||
          teamworkBadge ||
          ws.projectName ||
          ws.worktreeBranch) && (
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {isProjectCaptain && (
              <span
                data-testid={`captain-workstream-project-captain-badge-${ws.sessionId}`}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-indigo-500/30 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 text-[10px] font-medium"
              >
                <Compass className="h-2.5 w-2.5 shrink-0" />
                <span>Project Captain</span>
              </span>
            )}
            {ws.isQueued && typeof ws.queuePosition === "number" && (
              <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-muted text-[10px] font-mono text-muted-foreground tabular-nums">
                #{ws.queuePosition}
              </span>
            )}
            {teamworkBadge && (
              <span
                data-testid={`captain-workstream-teamwork-${ws.sessionId}`}
                title={teamworkBadge.title}
                className={cn(
                  "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10px] font-medium tabular-nums",
                  teamworkBadge.className,
                )}
              >
                <Users className="h-2.5 w-2.5 shrink-0" />
                <span>{teamworkBadge.label}</span>
              </span>
            )}
            {ws.projectName && (
              <span
                data-testid={`captain-workstream-project-pill-${ws.sessionId}`}
                className={cn(
                  "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] max-w-[140px] truncate",
                  isProjectCaptain
                    ? "bg-muted/80 text-foreground/85 border border-border/60 font-medium"
                    : "bg-muted/70 text-muted-foreground",
                )}
              >
                <FolderGit2 className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">{ws.projectName}</span>
              </span>
            )}
            {isProjectCaptain && (
              <span
                data-testid={`captain-workstream-nested-count-${ws.sessionId}`}
                title={`${nestedActiveCount} active of ${nestedTotalCount} nested workstreams`}
                className={cn(
                  "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] tabular-nums",
                  nestedActiveCount > 0
                    ? "border-cyan-500/25 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 font-medium"
                    : "border-border/60 bg-muted/60 text-muted-foreground",
                )}
              >
                <GitFork className="h-2.5 w-2.5 shrink-0" />
                <span>
                  {formatNestedWorkstreamLabel(
                    nestedActiveCount,
                    nestedTotalCount,
                  )}
                </span>
              </span>
            )}
            {ws.worktreeBranch && (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted/70 font-mono text-[10px] text-muted-foreground max-w-[175px] truncate"
                title={ws.worktreeBranch}
              >
                <GitBranch className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">{ws.worktreeBranch}</span>
              </span>
            )}
          </div>
        )}

        {/* Row 3: Queue detail or message preview */}
        {ws.isQueued && (ws.queueReasonDetail || ws.workerNodeName) && (
          <div
            data-testid={`captain-workstream-queue-reason-${ws.sessionId}`}
            className="flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300/90 min-w-0"
            title={ws.queueReasonDetail ?? undefined}
          >
            {ws.workerNodeName && (
              <span
                data-testid={`captain-workstream-worker-badge-${ws.sessionId}`}
                className="inline-flex items-center gap-1 px-1.5 py-0 rounded-full border border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300 text-[10px] font-medium shrink-0"
              >
                <Server className="h-2.5 w-2.5 shrink-0" />
                <span>{ws.workerNodeName}</span>
              </span>
            )}
            {ws.queueReasonDetail && (
              <span className="truncate">{ws.queueReasonDetail}</span>
            )}
          </div>
        )}

        {previewText ? (
          <p className="text-[11.5px] text-muted-foreground line-clamp-2 leading-relaxed break-words">
            {previewText}
          </p>
        ) : null}

        {/* Row 4: Action bar */}
        <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-border/50">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {!isDismissed && ws.isQueued && onForceStartWorkstream && (
              <button
                type="button"
                data-testid={`captain-workstream-force-start-${ws.sessionId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onForceStartWorkstream(ws.sessionId);
                }}
                aria-label={`Force start workstream ${ws.title}`}
                title="Start immediately, bypassing the local resource queue"
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-primary/35 bg-primary/10 hover:bg-primary/20 text-primary text-[11px] font-medium transition-colors cursor-pointer"
              >
                <Play className="h-2.5 w-2.5 fill-current shrink-0" />
                <span>Force Start</span>
              </button>
            )}
            {!isDismissed && ws.isQueued && onCancelWorkstream && (
              <button
                type="button"
                data-testid={`captain-workstream-cancel-${ws.sessionId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCancelWorkstream(ws.sessionId);
                }}
                aria-label={`Cancel queued workstream ${ws.title}`}
                title="Cancel queued workstream"
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-destructive/30 bg-destructive/10 hover:bg-destructive/20 text-destructive text-[11px] font-medium transition-colors cursor-pointer"
              >
                <X className="h-2.5 w-2.5 shrink-0" />
                <span>Cancel</span>
              </button>
            )}
            {!isDismissed && !ws.isQueued && isRunning && onCancelWorkstream && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCancelWorkstream(ws.sessionId);
                }}
                aria-label={`Cancel workstream ${ws.title}`}
                title="Stop workstream"
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-destructive/30 bg-destructive/10 hover:bg-destructive/20 text-destructive text-[11px] font-medium transition-colors cursor-pointer"
              >
                <Square className="h-2.5 w-2.5 fill-current shrink-0" />
                <span>Stop</span>
              </button>
            )}
            {!isDismissed && !ws.isQueued && !isRunning && onDismissWorkstream && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismissWorkstream(ws.sessionId);
                }}
                aria-label={`Dismiss workstream ${ws.title}`}
                title="Dismiss workstream"
                data-testid={`captain-workstream-dismiss-${ws.sessionId}`}
                className={cn(
                  "inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border text-[11px] font-medium transition-all cursor-pointer",
                  alwaysShowDismiss
                    ? "opacity-100 border-border/70 bg-muted/40 hover:bg-accent text-muted-foreground hover:text-foreground"
                    : "md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100 md:focus-visible:opacity-100 border-transparent hover:border-border/70 hover:bg-accent text-muted-foreground hover:text-foreground",
                )}
              >
                <Archive className="h-3 w-3 shrink-0" />
                <span>Dismiss</span>
              </button>
            )}
            {isDismissed && onRestoreWorkstream && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRestoreWorkstream(ws.sessionId);
                }}
                aria-label={`Restore workstream ${ws.title}`}
                title="Restore to active workstreams"
                data-testid={`captain-workstream-restore-${ws.sessionId}`}
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-border/80 bg-muted/40 hover:bg-accent text-muted-foreground hover:text-foreground text-[11px] font-medium transition-colors cursor-pointer"
              >
                <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                <span>Restore</span>
              </button>
            )}
            {!hasLeftActions && <span aria-hidden="true" />}
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenSession(ws.sessionId);
            }}
            aria-label={
              isProjectCaptain
                ? `Open Project Captain ${ws.title}`
                : `Open workstream ${ws.title}`
            }
            title={
              isProjectCaptain
                ? "Open Project Captain session"
                : "Open workstream session"
            }
            className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2.5 py-1 rounded-md border border-border/80 bg-muted/50 hover:bg-accent text-foreground text-[11px] font-medium transition-colors cursor-pointer shrink-0 ml-auto"
          >
            <span>Open</span>
            <ArrowUpRight className="h-3 w-3 shrink-0" />
          </button>
        </div>
      </div>
    );
  };

  const hasSummaryRow =
    headerStateSegments.length > 0 ||
    queuedCount > 0 ||
    (clearableCompletedCount > 0 && Boolean(onClearCompleted));

  return (
    <>
      <div
        data-testid="captain-workstreams-backdrop"
        aria-hidden="true"
        onClick={() => onClose?.()}
        className="fixed inset-0 z-[44] bg-black/50 backdrop-blur-[2px] md:hidden"
      />
      <aside
        aria-label="Active Workstreams"
        data-testid="captain-workstreams-drawer"
        className={cn(
          "fixed inset-y-0 right-0 z-[45] flex flex-col w-[min(92vw,380px)] max-w-full h-dvh",
          "pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pr-[env(safe-area-inset-right)]",
          "bg-card text-foreground border-l border-border shadow-2xl",
          "md:static md:inset-auto md:z-auto md:h-full md:w-[368px] lg:w-[388px] xl:w-[400px] md:max-w-[42vw] md:shrink-0",
          "md:pt-0 md:pb-0 md:pr-0 md:shadow-none md:bg-card/80 md:backdrop-blur-sm",
          "min-w-0 overflow-hidden",
        )}
      >
        <div className="shrink-0 border-b border-border/70 bg-card/90">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <GitFork className="h-3.5 w-3.5 text-primary shrink-0" />
              <h3 className="text-xs font-semibold text-foreground tracking-tight truncate">
                Active Workstreams
              </h3>
              <span
                data-testid="captain-workstreams-active-count"
                className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium tabular-nums shrink-0"
              >
                {activeWorkstreams.length}
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {onRefresh && (
                <button
                  type="button"
                  onClick={onRefresh}
                  aria-label="Refresh workstreams"
                  title="Refresh workstreams"
                  disabled={loading}
                  className="inline-flex items-center justify-center h-8 w-8 md:h-7 md:w-7 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw
                    className={cn("h-3.5 w-3.5", loading && "animate-spin")}
                  />
                </button>
              )}
              {onClose && (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close workstreams drawer"
                  title="Close workstreams drawer"
                  className="inline-flex items-center justify-center h-8 w-8 md:h-7 md:w-7 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  <X className="h-4 w-4 md:h-3.5 md:w-3.5" />
                </button>
              )}
            </div>
          </div>

          {hasSummaryRow && (
            <div className="flex items-start justify-between gap-2 px-3.5 pb-2.5 -mt-0.5">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 min-w-0 flex-1">
                {headerStateSegments.length > 0 && (
                  <span
                    data-testid="captain-workstreams-header-counts"
                    className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] tabular-nums"
                  >
                    {headerStateSegments.map((seg, idx) => (
                      <Fragment key={seg.key}>
                        {idx > 0 && (
                          <span
                            className="text-muted-foreground/60"
                            aria-hidden="true"
                          >
                            ·
                          </span>
                        )}
                        <span className={seg.className}>{seg.text}</span>
                      </Fragment>
                    ))}
                  </span>
                )}
                {queuedCount > 0 && (
                  <span
                    data-testid="captain-workstreams-queued-count"
                    className="text-[11px] px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium tabular-nums shrink-0"
                  >
                    {queuedCount} queued
                  </span>
                )}
              </div>

              {clearableCompletedCount > 0 && onClearCompleted && (
                <button
                  type="button"
                  onClick={onClearCompleted}
                  disabled={loading}
                  data-testid="captain-workstreams-clear-completed"
                  className="shrink-0 px-2 py-0.5 rounded-md border border-border/70 bg-muted/40 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  Clear completed
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 space-y-2.5">
          {activeWorkstreams.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-3.5 py-5 text-center">
              <p className="text-xs text-muted-foreground leading-relaxed">
                {dismissedWorkstreams.length > 0
                  ? "No active workstreams. Completed workstreams are archived below."
                  : "No active workstreams yet. Ask Captain to tackle a task and it will delegate here."}
              </p>
            </div>
          ) : (
            <div
              data-testid="captain-workstreams-active-list"
              className="flex flex-col gap-2.5"
            >
              {activeWorkstreams.map((ws) => renderCard(ws, false))}
            </div>
          )}

          {dismissedWorkstreams.length > 0 && (
            <div className="pt-2 border-t border-border/60">
              <button
                type="button"
                onClick={() => setShowCompleted((v) => !v)}
                aria-expanded={showCompleted}
                data-testid="captain-workstreams-completed-toggle"
                className="w-full inline-flex items-center gap-1.5 py-1.5 px-1 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors cursor-pointer"
              >
                {showCompleted ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>Completed ({dismissedWorkstreams.length})</span>
              </button>
              {showCompleted && (
                <div
                  data-testid="captain-workstreams-completed-list"
                  className="flex flex-col gap-2.5 mt-2"
                >
                  {dismissedWorkstreams.map((ws) => renderCard(ws, true))}
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
