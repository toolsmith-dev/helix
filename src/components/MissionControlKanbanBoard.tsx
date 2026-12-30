import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  AlertCircle,
  Archive,
  ArrowUpRight,
  CheckCircle2,
  CircleDot,
  Clock,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  HelpCircle,
  ListTodo,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Users,
} from "lucide-react";
import type {
  CaptainWorkstreamState,
  CaptainWorkstreamSummary,
  CrossProjectQueuedTask,
  Project,
} from "../types";
import { cn } from "../lib/utils";
import { stripMarkdown } from "../utils/stripMarkdown";
import { openExternalUrl } from "../utils/openExternalUrl";
import { resolveWorkstreamState } from "./captain/CaptainWorkstreamsDrawer";
import { formatRelativeTime } from "./ProjectSidebar";
import SearchableConfigSelect from "./SearchableConfigSelect";

export type KanbanColumnId = "queued" | "in_progress" | "ready" | "landed";
export type LandedTimeframe = "24h" | "7d" | "all";

export interface MissionControlKanbanBoardProps {
  workstreams: CaptainWorkstreamSummary[];
  queuedTasks?: CrossProjectQueuedTask[];
  projects: Project[];
  loading?: boolean;
  busyIds?: Record<string, boolean>;
  onOpenSession: (sessionId: string, projectId?: string | null) => void;
  onOpenProject: (projectId: string) => void;
  onDismissWorkstream: (sessionId: string) => void | Promise<void>;
  onRestoreWorkstream: (sessionId: string) => void | Promise<void>;
  onMarkWorkstreamMerged?: (sessionId: string) => void | Promise<void>;
  onReopenWorkstream?: (sessionId: string) => void | Promise<void>;
  onOpenTaskQueue?: () => void;
}

const ACTIVE_TEAMWORK_STATUSES = new Set([
  "planning",
  "running",
  "synthesizing",
]);

export function isWorkstreamMergedPr(ws: CaptainWorkstreamSummary): boolean {
  const prState = ws.prState?.trim().toLowerCase() ?? "";
  if (prState === "merged") {
    return true;
  }

  const hasPrUrl = Boolean(ws.prUrl && ws.prUrl.trim().length > 0);
  const hasBranch = Boolean(
    ws.worktreeBranch && ws.worktreeBranch.trim().length > 0,
  );
  const state = resolveWorkstreamState(ws);
  const explicitStatus = ws.workstreamStatus?.trim().toLowerCase() ?? "";
  const isMergedStatus = state === "merged" || explicitStatus === "merged";

  return isMergedStatus && (hasPrUrl || hasBranch);
}

export function classifyWorkstreamColumn(
  ws: CaptainWorkstreamSummary,
): KanbanColumnId {
  if (ws.dismissedAt) {
    return "landed";
  }

  if (ws.prState?.trim().toLowerCase() === "merged") {
    return "landed";
  }

  const state = resolveWorkstreamState(ws);
  if (state === "merged") {
    return "landed";
  }
  if (state === "needs_you" || state === "ready" || state === "failed") {
    return "ready";
  }
  if (state === "running" || ws.isRunning) {
    return "in_progress";
  }

  const twStatus = ws.teamworkRunStatus?.trim().toLowerCase() ?? "";
  if (ACTIVE_TEAMWORK_STATUSES.has(twStatus)) {
    return "in_progress";
  }

  if (ws.prUrl && ws.prUrl.trim().length > 0) {
    return "ready";
  }

  return "queued";
}

export function getLandedTimestamp(ws: CaptainWorkstreamSummary): string {
  return ws.dismissedAt || ws.updatedAt || ws.createdAt;
}

export function matchesLandedTimeframe(
  timestampIso: string | null | undefined,
  timeframe: LandedTimeframe,
  nowMs = Date.now(),
): boolean {
  if (timeframe === "all") return true;
  if (!timestampIso) return false;
  const parsed = Date.parse(timestampIso);
  if (!Number.isFinite(parsed)) return false;
  const ageMs = Math.max(0, nowMs - parsed);
  if (timeframe === "24h") {
    return ageMs <= 24 * 60 * 60 * 1000;
  }
  if (timeframe === "7d") {
    return ageMs <= 7 * 24 * 60 * 60 * 1000;
  }
  return true;
}

export function formatPrLabel(prUrl: string): string {
  const match = prUrl.match(/\/(?:pull|merge_requests)\/(\d+)/i);
  return match ? `PR #${match[1]}` : "Open PR";
}

export function formatPrTooltip(prUrl: string): string {
  const match = prUrl.match(/\/(?:pull|merge_requests)\/(\d+)/i);
  return match
    ? `Open Pull Request #${match[1]} in browser`
    : "Open Pull Request in browser";
}

function safeTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function formatExactTimeTitle(prefix: string, iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return `${prefix}: ${new Date(ms).toLocaleString()}`;
}

function formatRelativeAgo(iso: string | null | undefined): string {
  if (!iso) return "just now";
  const rel = formatRelativeTime(iso);
  if (!rel || rel === "now") return "just now";
  return `${rel} ago`;
}

function getWorkstreamBadge(
  ws: CaptainWorkstreamSummary,
  column: KanbanColumnId,
  t: TFunction<["missionControl", "common"]>,
): {
  label: string;
  className: string;
  Icon: typeof Loader2;
  spin?: boolean;
} {
  const state: CaptainWorkstreamState = resolveWorkstreamState(ws);
  if (column === "landed") {
    if (isWorkstreamMergedPr(ws)) {
      return {
        label: t("missionControl:kanban.badges.merged"),
        className:
          "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/30",
        Icon: GitMerge,
      };
    }
    if (state === "merged") {
      return {
        label: t("missionControl:kanban.badges.done"),
        className:
          "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/30",
        Icon: CheckCircle2,
      };
    }
    if (ws.dismissedAt) {
      return {
        label:
          state === "failed"
            ? t("missionControl:kanban.badges.dismissedFailed")
            : t("missionControl:kanban.badges.dismissed"),
        className:
          "bg-muted/80 text-muted-foreground border-border/70",
        Icon: Archive,
      };
    }
  }

  switch (state) {
    case "running":
      return {
        label: t("missionControl:kanban.badges.running"),
        className:
          "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30",
        Icon: Loader2,
        spin: true,
      };
    case "needs_you":
      return {
        label:
          ws.hasPendingQuestion && !ws.hasPendingPermission
            ? t("missionControl:kanban.badges.question")
            : t("missionControl:kanban.badges.needsYou"),
        className:
          "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30",
        Icon:
          ws.hasPendingQuestion && !ws.hasPendingPermission
            ? HelpCircle
            : ShieldAlert,
      };
    case "ready":
      return {
        label: t("missionControl:kanban.badges.ready"),
        className:
          "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
        Icon: CheckCircle2,
      };
    case "failed":
      return {
        label: t("missionControl:kanban.badges.failed"),
        className:
          "bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30",
        Icon: AlertCircle,
      };
    case "merged":
      return isWorkstreamMergedPr(ws)
        ? {
            label: t("missionControl:kanban.badges.merged"),
            className:
              "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/30",
            Icon: GitMerge,
          }
        : {
            label: t("missionControl:kanban.badges.done"),
            className:
              "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/30",
            Icon: CheckCircle2,
          };
    case "idle":
    default:
      if (column === "in_progress") {
        return {
          label: t("missionControl:kanban.badges.inProgress"),
          className:
            "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30",
          Icon: Loader2,
          spin: true,
        };
      }
      if (column === "ready" && ws.prUrl) {
        return {
          label: t("missionControl:kanban.badges.inReview"),
          className:
            "bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30",
          Icon: GitPullRequest,
        };
      }
      return {
        label: t("missionControl:kanban.badges.queued"),
        className: "bg-muted/80 text-muted-foreground border-border/70",
        Icon: Clock,
      };
  }
}

function readyPriority(ws: CaptainWorkstreamSummary): number {
  const state = resolveWorkstreamState(ws);
  if (state === "needs_you") return 0;
  if (state === "failed") return 1;
  if (state === "ready") return 2;
  return 3;
}

const LANDED_TIMEFRAME_OPTIONS: Array<{ id: LandedTimeframe; label: string }> = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "all", label: "All" },
];

export default function MissionControlKanbanBoard({
  workstreams,
  queuedTasks = [],
  projects,
  loading = false,
  busyIds = {},
  onOpenSession,
  onOpenProject,
  onDismissWorkstream,
  onRestoreWorkstream,
  onMarkWorkstreamMerged,
  onReopenWorkstream,
  onOpenTaskQueue,
}: MissionControlKanbanBoardProps) {
  const { t } = useTranslation(["missionControl", "common"]);
  const [landedProjectFilter, setLandedProjectFilter] =
    useState<string>("__all__");
  const [landedTimeframe, setLandedTimeframe] =
    useState<LandedTimeframe>("all");
  const [selectedMobileColumn, setSelectedMobileColumn] =
    useState<KanbanColumnId | null>(null);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const landedProjectChoices = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of projects) {
      seen.set(p.id, p.name);
    }
    for (const ws of workstreams) {
      if (ws.projectId && !seen.has(ws.projectId)) {
        seen.set(ws.projectId, ws.projectName || ws.projectId);
      }
    }
    const choices = [
      { value: "__all__", name: t("missionControl:kanban.filters.allProjects") },
    ];
    for (const [id, name] of Array.from(seen.entries()).sort((a, b) =>
      a[1].localeCompare(b[1]),
    )) {
      choices.push({ value: id, name });
    }
    return choices;
  }, [projects, workstreams, t]);

  const effectiveLandedProjectFilter = useMemo(() => {
    if (landedProjectFilter === "__all__") return "__all__";
    return landedProjectChoices.some((c) => c.value === landedProjectFilter)
      ? landedProjectFilter
      : "__all__";
  }, [landedProjectFilter, landedProjectChoices]);

  const { columns, standaloneTasksByCol, totalLandedUnfiltered } = useMemo(() => {
    const cols: Record<KanbanColumnId, CaptainWorkstreamSummary[]> = {
      queued: [],
      in_progress: [],
      ready: [],
      landed: [],
    };
    const wsSessionIds = new Set<string>();

    for (const ws of workstreams) {
      wsSessionIds.add(ws.sessionId);
      const col = classifyWorkstreamColumn(ws);
      cols[col].push(ws);
    }

    cols.queued.sort(
      (a, b) => safeTimestampMs(b.updatedAt) - safeTimestampMs(a.updatedAt),
    );
    cols.in_progress.sort(
      (a, b) => safeTimestampMs(b.updatedAt) - safeTimestampMs(a.updatedAt),
    );
    cols.ready.sort((a, b) => {
      const pa = readyPriority(a);
      const pb = readyPriority(b);
      if (pa !== pb) return pa - pb;
      return safeTimestampMs(b.updatedAt) - safeTimestampMs(a.updatedAt);
    });
    cols.landed.sort(
      (a, b) =>
        safeTimestampMs(getLandedTimestamp(b)) -
        safeTimestampMs(getLandedTimestamp(a)),
    );

    const tasksByCol: Record<KanbanColumnId, CrossProjectQueuedTask[]> = {
      queued: [],
      in_progress: [],
      ready: [],
      landed: [],
    };
    for (const task of queuedTasks) {
      if (task.sessionId && wsSessionIds.has(task.sessionId)) continue;
      if (task.status === "queued") {
        tasksByCol.queued.push(task);
      } else if (task.status === "running") {
        tasksByCol.in_progress.push(task);
      } else if (task.status === "needs_review") {
        tasksByCol.ready.push(task);
      } else if (task.status === "done") {
        tasksByCol.landed.push(task);
      }
    }

    const totalLanded = cols.landed.length + tasksByCol.landed.length;
    const nowMs = Date.now();

    cols.landed = cols.landed.filter((ws) => {
      if (
        effectiveLandedProjectFilter !== "__all__" &&
        ws.projectId !== effectiveLandedProjectFilter
      ) {
        return false;
      }
      return matchesLandedTimeframe(
        getLandedTimestamp(ws),
        landedTimeframe,
        nowMs,
      );
    });

    tasksByCol.landed = tasksByCol.landed.filter((task) => {
      if (
        effectiveLandedProjectFilter !== "__all__" &&
        task.projectId !== effectiveLandedProjectFilter
      ) {
        return false;
      }
      return matchesLandedTimeframe(
        task.completedAt || task.updatedAt || task.createdAt,
        landedTimeframe,
        nowMs,
      );
    });

    return {
      columns: cols,
      standaloneTasksByCol: tasksByCol,
      totalLandedUnfiltered: totalLanded,
    };
  }, [
    workstreams,
    queuedTasks,
    effectiveLandedProjectFilter,
    landedTimeframe,
  ]);

  const renderWorkstreamCard = (
    ws: CaptainWorkstreamSummary,
    column: KanbanColumnId,
  ) => {
    const badge = getWorkstreamBadge(ws, column, t);
    const BadgeIcon = badge.Icon;
    const proj = ws.projectId ? projectById.get(ws.projectId) : undefined;
    const projectLabel = ws.projectName || proj?.name || null;
    const accentColor = ws.projectAccentColor || proj?.accent_color || null;
    const previewText = ws.lastMessagePreview
      ? stripMarkdown(ws.lastMessagePreview)
      : "";
    const isDismissed = Boolean(ws.dismissedAt);
    const isMerged =
      isWorkstreamMergedPr(ws) ||
      ws.prState?.trim().toLowerCase() === "merged" ||
      ws.workstreamStatus?.trim().toLowerCase() === "merged" ||
      resolveWorkstreamState(ws) === "merged";
    const isBusy = Boolean(busyIds[`ws:${ws.sessionId}`]);
    const hasTeamworkProgress =
      typeof ws.teamworkTotalTasks === "number" && ws.teamworkTotalTasks > 0;
    const completedTasks = ws.teamworkCompletedTasks ?? 0;
    const totalTasks = ws.teamworkTotalTasks ?? 0;
    const progressPct = hasTeamworkProgress
      ? Math.min(100, Math.round((completedTasks / totalTasks) * 100))
      : 0;

    const cardTimestamp =
      column === "landed" ? getLandedTimestamp(ws) : ws.updatedAt || ws.createdAt;
    const timestampPrefix =
      column === "landed"
        ? isWorkstreamMergedPr(ws)
          ? t("missionControl:kanban.badges.merged")
          : isDismissed
            ? t("missionControl:kanban.badges.dismissed")
            : t("missionControl:kanban.badges.done")
        : t("missionControl:kanban.card.updated");

    return (
      <article
        key={ws.sessionId}
        data-testid={`mc-kanban-card-${ws.sessionId}`}
        data-kanban-column={column}
        data-dismissed={isDismissed ? "true" : undefined}
        className={cn(
          "rounded-xl border bg-card/85 hover:bg-card p-3 space-y-2 transition-colors shadow-2xs",
          column === "ready" && resolveWorkstreamState(ws) === "needs_you"
            ? "border-amber-500/45"
            : column === "in_progress"
              ? "border-cyan-500/35"
              : column === "ready" && resolveWorkstreamState(ws) === "failed"
                ? "border-red-500/35"
                : "border-border/80 hover:border-border",
          isDismissed && "opacity-85 hover:opacity-100",
        )}
      >
        {/* Top metadata row: project chip + status pill */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          {projectLabel ? (
            ws.projectId ? (
              <button
                type="button"
                onClick={() => onOpenProject(ws.projectId!)}
                className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md bg-muted/65 hover:bg-accent text-[10px] font-medium text-foreground/90 max-w-[60%] cursor-pointer transition-colors"
              >
                <span
                  className="h-2 w-2 rounded-full shrink-0 bg-primary/70"
                  style={
                    accentColor ? { backgroundColor: accentColor } : undefined
                  }
                />
                <span className="truncate">{projectLabel}</span>
              </button>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md bg-muted/65 text-[10px] font-medium text-muted-foreground max-w-[60%]">
                <span
                  className="h-2 w-2 rounded-full shrink-0 bg-primary/70"
                  style={
                    accentColor ? { backgroundColor: accentColor } : undefined
                  }
                />
                <span className="truncate">{projectLabel}</span>
              </span>
            )
          ) : (
            <span className="text-[10px] text-muted-foreground">
              {t("missionControl:kanban.card.workspace")}
            </span>
          )}

          <span
            data-testid={`mc-kanban-badge-${ws.sessionId}`}
            className={cn(
              "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10px] font-medium shrink-0",
              badge.className,
            )}
          >
            <BadgeIcon
              className={cn("h-2.5 w-2.5 shrink-0", badge.spin && "animate-spin")}
            />
            <span>{badge.label}</span>
          </span>
        </div>

        {/* Title (clickable to open session) */}
        <button
          type="button"
          onClick={() => onOpenSession(ws.sessionId, ws.projectId)}
          className="block w-full text-left text-xs font-semibold text-foreground hover:text-primary transition-colors line-clamp-2 cursor-pointer"
        >
          {ws.title}
        </button>

        {/* Branch & Teamwork progress badges */}
        {(ws.worktreeBranch || hasTeamworkProgress) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {ws.worktreeBranch && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted/70 text-[10px] font-mono text-muted-foreground max-w-full">
                <GitBranch className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">{ws.worktreeBranch}</span>
              </span>
            )}
            {hasTeamworkProgress && (
              <span
                data-testid={`mc-kanban-teamwork-progress-${ws.sessionId}`}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-500/12 border border-violet-500/25 text-violet-700 dark:text-violet-300 text-[10px] font-medium tabular-nums"
              >
                <Users className="h-2.5 w-2.5 shrink-0" />
                <span>
                  {completedTasks}/{totalTasks}
                </span>
              </span>
            )}
          </div>
        )}

        {/* Mini Teamwork progress bar for active Teamwork runs */}
        {hasTeamworkProgress && column === "in_progress" && (
          <div className="h-1 w-full rounded-full bg-muted overflow-hidden">
            <div
              className="h-full rounded-full bg-violet-500 transition-all"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        )}

        {/* Message preview */}
        {previewText && (
          <p className="text-[11px] text-muted-foreground leading-snug line-clamp-2">
            {previewText}
          </p>
        )}

        {/* Footer: timestamp + quick actions */}
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pt-2 border-t border-border/50">
          <span
            title={formatExactTimeTitle(timestampPrefix, cardTimestamp)}
            className="text-[10px] text-muted-foreground tabular-nums whitespace-nowrap"
          >
            {column === "landed"
              ? `${timestampPrefix} ${formatRelativeAgo(cardTimestamp)}`
              : formatRelativeAgo(cardTimestamp)}
          </span>

          <div className="flex flex-wrap items-center justify-end gap-1 ml-auto">
            {ws.prUrl && (
              <a
                href={ws.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={formatPrTooltip(ws.prUrl)}
                data-testid={`mc-kanban-pr-${ws.sessionId}`}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openExternalUrl(ws.prUrl!);
                }}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-border/80 bg-background/80 hover:bg-accent text-[10px] font-medium text-foreground transition-colors cursor-pointer"
              >
                <GitPullRequest className="h-2.5 w-2.5 text-primary shrink-0" />
                <span>{formatPrLabel(ws.prUrl)}</span>
                <ExternalLink className="h-2.5 w-2.5 opacity-60 shrink-0" />
              </a>
            )}

            <button
              type="button"
              title={t("missionControl:kanban.card.openWorkstreamTitle")}
              data-testid={`mc-kanban-open-${ws.sessionId}`}
              onClick={() => onOpenSession(ws.sessionId, ws.projectId)}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md border border-border/70 bg-muted/40 hover:bg-accent text-[10px] font-medium text-foreground transition-colors cursor-pointer"
            >
              <span>{t("missionControl:kanban.card.open")}</span>
              <ArrowUpRight className="h-2.5 w-2.5 shrink-0" />
            </button>

            {isMerged ? (
              onReopenWorkstream ? (
                <button
                  type="button"
                  title={t("missionControl:kanban.card.reopenTitle")}
                  data-testid={`mc-kanban-reopen-${ws.sessionId}`}
                  aria-label={t("missionControl:kanban.card.reopenAria", {
                    title: ws.title,
                  })}
                  disabled={isBusy}
                  onClick={() => void onReopenWorkstream(ws.sessionId)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-border/70 bg-background/80 hover:bg-accent text-[10px] font-medium text-foreground transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isBusy ? (
                    <Loader2 className="h-2.5 w-2.5 animate-spin shrink-0" />
                  ) : (
                    <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                  )}
                  <span>{t("missionControl:kanban.card.reopen")}</span>
                </button>
              ) : null
            ) : isDismissed ? (
              <button
                type="button"
                title={t("missionControl:kanban.card.restoreTitle")}
                data-testid={`mc-kanban-restore-${ws.sessionId}`}
                aria-label={t("missionControl:kanban.card.restoreAria", {
                  title: ws.title,
                })}
                disabled={isBusy}
                onClick={() => void onRestoreWorkstream(ws.sessionId)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-border/70 bg-muted/40 hover:bg-accent text-[10px] font-medium text-foreground transition-colors cursor-pointer disabled:opacity-50"
              >
                {isBusy ? (
                  <Loader2 className="h-2.5 w-2.5 animate-spin shrink-0" />
                ) : (
                  <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                )}
                <span>{t("missionControl:kanban.card.restore")}</span>
              </button>
            ) : (
              <>
                {column === "ready" && onMarkWorkstreamMerged && (
                  <button
                    type="button"
                    title={t("missionControl:kanban.card.markDoneTitle")}
                    data-testid={`mc-kanban-mark-done-${ws.sessionId}`}
                    aria-label={t("missionControl:kanban.card.markDoneAria", {
                      title: ws.title,
                    })}
                    disabled={isBusy}
                    onClick={() => void onMarkWorkstreamMerged(ws.sessionId)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {isBusy ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin shrink-0" />
                    ) : (
                      <CheckCircle2 className="h-2.5 w-2.5 shrink-0" />
                    )}
                    <span>{t("missionControl:kanban.card.markDone")}</span>
                  </button>
                )}
                <button
                  type="button"
                  title={t("missionControl:kanban.card.dismissTitle")}
                  data-testid={`mc-kanban-dismiss-${ws.sessionId}`}
                  aria-label={t("missionControl:kanban.card.dismissAria", {
                    title: ws.title,
                  })}
                  disabled={isBusy}
                  onClick={() => void onDismissWorkstream(ws.sessionId)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-transparent hover:border-border/70 hover:bg-accent text-[10px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isBusy ? (
                    <Loader2 className="h-2.5 w-2.5 animate-spin shrink-0" />
                  ) : (
                    <Archive className="h-2.5 w-2.5 shrink-0" />
                  )}
                  <span>{t("missionControl:kanban.card.dismiss")}</span>
                </button>
              </>
            )}
          </div>
        </div>
      </article>
    );
  };

  const renderQueuedTaskCard = (
    task: CrossProjectQueuedTask,
    column: KanbanColumnId,
  ) => {
    const proj = projectById.get(task.projectId);
    const projectLabel = task.projectName || proj?.name || task.projectId;
    const accentColor = task.projectAccentColor || proj?.accent_color || null;
    const timestamp =
      column === "landed"
        ? task.completedAt || task.updatedAt || task.createdAt
        : task.updatedAt || task.createdAt;

    return (
      <article
        key={`task-${task.id}`}
        data-testid={`mc-kanban-task-${task.id}`}
        data-kanban-column={column}
        className="rounded-xl border border-border/80 bg-card/75 hover:bg-card p-3 space-y-2 transition-colors"
      >
        <div className="flex items-center justify-between gap-2 min-w-0">
          <button
            type="button"
            onClick={() => onOpenProject(task.projectId)}
            className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-md bg-muted/65 hover:bg-accent text-[10px] font-medium text-foreground/90 max-w-[60%] cursor-pointer transition-colors"
          >
            <span
              className="h-2 w-2 rounded-full shrink-0 bg-primary/70"
              style={accentColor ? { backgroundColor: accentColor } : undefined}
            />
            <span className="truncate">{projectLabel}</span>
          </button>

          <span
            data-testid={`mc-kanban-task-badge-${task.id}`}
            className={cn(
              "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10px] font-medium shrink-0",
              task.status === "done"
                ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
                : "border-border/70 bg-muted/70 text-muted-foreground",
            )}
          >
            {task.status === "done" ? (
              <CheckCircle2 className="h-2.5 w-2.5 shrink-0" />
            ) : (
              <ListTodo className="h-2.5 w-2.5 shrink-0" />
            )}
            <span>
              {task.status === "needs_review"
                ? t("missionControl:kanban.badges.needsReview")
                : task.status === "running"
                  ? t("missionControl:kanban.badges.runningTask")
                  : task.status === "done"
                    ? t("missionControl:kanban.badges.done")
                    : t("missionControl:kanban.badges.queuedTask")}
            </span>
          </span>
        </div>

        <button
          type="button"
          onClick={() =>
            task.sessionId
              ? onOpenSession(task.sessionId, task.projectId)
              : onOpenTaskQueue
                ? onOpenTaskQueue()
                : onOpenProject(task.projectId)
          }
          className="block w-full text-left text-xs font-semibold text-foreground hover:text-primary transition-colors line-clamp-2 cursor-pointer"
        >
          {task.title}
        </button>

        {task.worktreeBranch && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted/70 text-[10px] font-mono text-muted-foreground max-w-full">
              <GitBranch className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{task.worktreeBranch}</span>
            </span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pt-2 border-t border-border/50">
          <span
            title={formatExactTimeTitle(
              task.status === "done" ? "Done" : "Updated",
              timestamp,
            )}
            className="text-[10px] text-muted-foreground tabular-nums whitespace-nowrap"
          >
            {task.status === "done"
              ? `Done ${formatRelativeAgo(timestamp)}`
              : formatRelativeAgo(timestamp)}
          </span>
          <div className="flex flex-wrap items-center justify-end gap-1 ml-auto">
            {task.prUrl && (
              <a
                href={task.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={formatPrTooltip(task.prUrl)}
                data-testid={`mc-kanban-task-pr-${task.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openExternalUrl(task.prUrl!);
                }}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-border/80 bg-background/80 hover:bg-accent text-[10px] font-medium text-foreground transition-colors cursor-pointer"
              >
                <GitPullRequest className="h-2.5 w-2.5 text-primary shrink-0" />
                <span>{formatPrLabel(task.prUrl)}</span>
                <ExternalLink className="h-2.5 w-2.5 opacity-60 shrink-0" />
              </a>
            )}
            {task.sessionId ? (
              <button
                type="button"
                title={t("missionControl:kanban.card.openTaskTitle")}
                onClick={() => onOpenSession(task.sessionId!, task.projectId)}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md border border-border/70 bg-muted/40 hover:bg-accent text-[10px] font-medium text-foreground transition-colors cursor-pointer"
              >
                <span>{t("missionControl:kanban.card.open")}</span>
                <ArrowUpRight className="h-2.5 w-2.5 shrink-0" />
              </button>
            ) : onOpenTaskQueue ? (
              <button
                type="button"
                title={t("missionControl:kanban.card.openTaskQueueTitle")}
                onClick={onOpenTaskQueue}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md border border-border/70 bg-muted/40 hover:bg-accent text-[10px] font-medium text-foreground transition-colors cursor-pointer"
              >
                <span>{t("missionControl:kanban.card.queue")}</span>
                <ArrowUpRight className="h-2.5 w-2.5 shrink-0" />
              </button>
            ) : null}
          </div>
        </div>
      </article>
    );
  };

  const columnDefs: Array<{
    id: KanbanColumnId;
    title: string;
    emptyText: string;
    accentDotClass: string;
    headerTextClass: string;
    Icon: typeof Clock;
  }> = [
    {
      id: "queued",
      title: t("missionControl:kanban.columns.queued"),
      emptyText: t("missionControl:kanban.empty.queued"),
      accentDotClass: "bg-muted-foreground/70",
      headerTextClass: "text-muted-foreground",
      Icon: Clock,
    },
    {
      id: "in_progress",
      title: t("missionControl:kanban.columns.inProgress"),
      emptyText: t("missionControl:kanban.empty.inProgress"),
      accentDotClass: "bg-cyan-500",
      headerTextClass: "text-cyan-700 dark:text-cyan-400",
      Icon: Loader2,
    },
    {
      id: "ready",
      title: t("missionControl:kanban.columns.ready"),
      emptyText: t("missionControl:kanban.empty.ready"),
      accentDotClass: "bg-amber-500",
      headerTextClass: "text-amber-700 dark:text-amber-400",
      Icon: CircleDot,
    },
    {
      id: "landed",
      title: t("missionControl:kanban.columns.done"),
      emptyText:
        totalLandedUnfiltered > 0
          ? t("missionControl:kanban.empty.doneFiltered")
          : t("missionControl:kanban.empty.doneDefault"),
      accentDotClass: "bg-emerald-500",
      headerTextClass: "text-emerald-700 dark:text-emerald-400",
      Icon: CheckCircle2,
    },
  ];

  const effectiveMobileColumn = useMemo<KanbanColumnId>(() => {
    if (selectedMobileColumn) return selectedMobileColumn;
    const countOf = (id: KanbanColumnId) =>
      columns[id].length + standaloneTasksByCol[id].length;
    if (countOf("in_progress") > 0) return "in_progress";
    if (countOf("ready") > 0) return "ready";
    if (countOf("queued") > 0) return "queued";
    if (countOf("landed") > 0) return "landed";
    return "in_progress";
  }, [selectedMobileColumn, columns, standaloneTasksByCol]);

  return (
    <section
      data-testid="mc-kanban-board"
      aria-label={t("missionControl:kanban.boardAria")}
      className="space-y-2.5 md:space-y-3"
    >
      {/* Mobile (< md) compact column switcher */}
      <div
        role="tablist"
        aria-label={t("missionControl:kanban.mobileTabsAria")}
        data-testid="mc-kanban-mobile-tabs"
        className="flex md:hidden items-center gap-1 overflow-x-auto no-scrollbar pb-0.5"
      >
        {columnDefs.map((col) => {
          const totalCount =
            columns[col.id].length + standaloneTasksByCol[col.id].length;
          const active = effectiveMobileColumn === col.id;
          return (
            <button
              key={col.id}
              type="button"
              role="tab"
              data-testid={`mc-kanban-mobile-tab-${col.id}`}
              aria-selected={active}
              onClick={() => setSelectedMobileColumn(col.id)}
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer",
                active
                  ? "border-primary/45 bg-primary/12 text-foreground shadow-2xs"
                  : "border-border/70 bg-muted/35 text-muted-foreground hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full shrink-0",
                  col.accentDotClass,
                )}
              />
              <span>{col.title}</span>
              <span className="px-1 py-0 rounded-full bg-background/80 border border-border/60 text-[10px] font-semibold tabular-nums text-muted-foreground">
                {totalCount}
              </span>
            </button>
          );
        })}
      </div>

      {/* Responsive container: single active column on < md, 4 columns on md+ */}
      <div className="md:overflow-x-auto pb-2 md:-mx-1 md:px-1">
        <div className="flex flex-col gap-3 md:grid md:grid-cols-4 md:min-w-[1040px] items-start">
          {columnDefs.map((col) => {
            const wsItems = columns[col.id];
            const taskItems = standaloneTasksByCol[col.id];
            const totalCount = wsItems.length + taskItems.length;
            const ColIcon = col.Icon;
            const isMobileActive = effectiveMobileColumn === col.id;

            return (
              <div
                key={col.id}
                data-testid={`mc-kanban-col-${col.id}`}
                className={cn(
                  "w-full rounded-xl border border-border/75 bg-muted/25 flex-col min-h-[160px] md:min-h-[240px]",
                  isMobileActive ? "flex" : "hidden md:flex",
                )}
              >
                {/* Column Header */}
                <div className="px-3 py-2.5 border-b border-border/60 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={cn(
                          "h-2 w-2 rounded-full shrink-0",
                          col.accentDotClass,
                          col.id === "in_progress" &&
                            totalCount > 0 &&
                            "animate-pulse",
                        )}
                      />
                      <ColIcon
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          col.headerTextClass,
                          col.id === "in_progress" &&
                            totalCount > 0 &&
                            "animate-spin",
                        )}
                      />
                      <h2 className="text-xs font-semibold tracking-tight text-foreground truncate">
                        {col.title}
                      </h2>
                    </div>

                    <span
                      data-testid={`mc-kanban-count-${col.id}`}
                      className="px-1.5 py-0.5 rounded-full bg-background/80 border border-border/70 text-[10px] font-semibold text-muted-foreground tabular-nums shrink-0"
                    >
                      {totalCount}
                    </span>
                  </div>

                  {/* Compact Project + Timeframe filters for Done column */}
                  {col.id === "landed" && (
                    <div
                      data-testid="mc-landed-filters"
                      className="flex flex-wrap items-center gap-1.5 pt-0.5"
                    >
                      <div className="flex-1 min-w-[110px]">
                        <SearchableConfigSelect
                          ariaLabel={t(
                            "missionControl:kanban.filters.filterByProjectAria",
                          )}
                          optionName={t(
                            "missionControl:taskQueue.projectOptionName",
                          )}
                          choices={landedProjectChoices}
                          value={effectiveLandedProjectFilter}
                          onChange={setLandedProjectFilter}
                          variant="compact"
                          triggerClassName="h-6 text-[10px] px-1.5"
                        />
                      </div>

                      <div
                        role="group"
                        aria-label={t(
                          "missionControl:kanban.filters.filterTimeframeAria",
                        )}
                        className="inline-flex items-center rounded-md border border-border/80 bg-background/70 p-0.5 shrink-0"
                      >
                        {LANDED_TIMEFRAME_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            data-testid={`mc-landed-timeframe-${opt.id}`}
                            aria-pressed={landedTimeframe === opt.id}
                            onClick={() => setLandedTimeframe(opt.id)}
                            className={cn(
                              "px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors cursor-pointer",
                              landedTimeframe === opt.id
                                ? "bg-primary/15 text-primary"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {opt.id === "24h"
                              ? t("missionControl:kanban.filters.timeframe24h")
                              : opt.id === "7d"
                                ? t("missionControl:kanban.filters.timeframe7d")
                                : t("missionControl:kanban.filters.timeframeAll")}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Column Cards */}
                <div className="p-2.5 space-y-2.5 flex-1">
                  {loading && totalCount === 0 ? (
                    <div className="py-8 flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>{t("common:states.loading")}</span>
                    </div>
                  ) : totalCount === 0 ? (
                    <div className="py-8 px-3 text-center text-[11px] text-muted-foreground/80 rounded-lg border border-dashed border-border/60">
                      {col.emptyText}
                    </div>
                  ) : (
                    <>
                      {wsItems.map((ws) => renderWorkstreamCard(ws, col.id))}
                      {taskItems.map((task) =>
                        renderQueuedTaskCard(task, col.id),
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
