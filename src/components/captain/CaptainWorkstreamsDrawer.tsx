import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  Compass,
  Copy,
  FolderGit2,
  GitBranch,
  GitFork,
  GitMerge,
  HelpCircle,
  Loader2,
  MessageSquarePlus,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Square,
  Users,
  X,
  Zap,
} from "lucide-react";
import type {
  CaptainWorkstreamState,
  CaptainWorkstreamSummary,
} from "../../types";
import { cn } from "../../lib/utils";
import { formatWorkstreamClipboardRef } from "../../utils/captainWorkstreamRefs";
import { stripMarkdown } from "../../utils/stripMarkdown";
import { Button } from "../ui/button";

interface StopWorkstreamConfirmTarget {
  sessionId: string;
  title: string;
  trigger: HTMLButtonElement | null;
}

interface CaptainStopWorkstreamConfirmModalProps {
  target: StopWorkstreamConfirmTarget;
  onCancel: () => void;
  onConfirm: () => void;
}

function CaptainStopWorkstreamConfirmModal({
  target,
  onCancel,
  onConfirm,
}: CaptainStopWorkstreamConfirmModalProps) {
  const { t } = useTranslation("captain");
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const hintId = useId();

  useEffect(() => {
    const previousFocus = target.trigger;
    cancelButtonRef.current?.focus();
    return () => {
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [target]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCancel();
        return;
      }
      if (e.key !== "Tab") return;
      const modalRoot = dialogRef.current;
      if (!modalRoot) return;
      const focusables = Array.from(
        modalRoot.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (el) =>
          el.tabIndex >= 0 &&
          !el.hasAttribute("hidden") &&
          el.getAttribute("aria-hidden") !== "true",
      );
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const activeElement = document.activeElement;
      const activeIndex =
        activeElement instanceof HTMLElement
          ? focusables.indexOf(activeElement)
          : -1;
      const nextIndex = e.shiftKey
        ? activeIndex <= 0
          ? focusables.length - 1
          : activeIndex - 1
        : activeIndex === -1 || activeIndex === focusables.length - 1
          ? 0
          : activeIndex + 1;
      e.preventDefault();
      e.stopPropagation();
      focusables[nextIndex]?.focus();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onCancel]);

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={`${descriptionId} ${hintId}`}
      data-testid="captain-stop-workstream-dialog"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-4"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-md rounded-xl border border-border bg-card text-card-foreground shadow-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-9 w-9 rounded-lg bg-destructive/15 text-destructive flex items-center justify-center shrink-0">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h2
                id={titleId}
                className="text-sm font-semibold text-foreground"
              >
                {t("workstreams.stopConfirm.title")}
              </h2>
              <p
                className="text-xs text-muted-foreground mt-0.5 truncate max-w-[280px]"
                title={target.title}
              >
                {target.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label={t("workstreams.stopConfirm.closeAria")}
            onClick={onCancel}
            className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="text-xs text-muted-foreground space-y-2 leading-relaxed">
          <p id={descriptionId}>
            {t("workstreams.stopConfirm.description", {
              title: target.title,
            })}
          </p>
          <p id={hintId} className="text-[11px] text-muted-foreground/80">
            {t("workstreams.stopConfirm.hint")}
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            ref={cancelButtonRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
          >
            {t("workstreams.stopConfirm.keepRunning")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={onConfirm}
          >
            <Square className="h-3.5 w-3.5 mr-1.5 fill-current" />
            {t("workstreams.stopConfirm.confirm")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

interface CaptainWorkstreamsDrawerProps {
  workstreams: CaptainWorkstreamSummary[];
  loading?: boolean;
  onOpenSession: (sessionId: string) => void;
  onReferenceWorkstream?: (workstream: CaptainWorkstreamSummary) => void;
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

export type WorkstreamFilterKey =
  | "needs_you"
  | "failed"
  | "running"
  | "queued"
  | "ready"
  | "idle"
  | "merged";

const DEFAULT_WORKSTREAM_FILTERS: Record<WorkstreamFilterKey, boolean> = {
  needs_you: true,
  failed: true,
  running: true,
  queued: true,
  ready: true,
  idle: true,
  merged: false,
};

const WORKSTREAM_FILTER_PRIORITY: Record<WorkstreamFilterKey, number> = {
  needs_you: 0,
  failed: 1,
  running: 2,
  queued: 3,
  ready: 4,
  idle: 5,
  merged: 6,
};

export function resolveWorkstreamFilterKey(
  ws: CaptainWorkstreamSummary,
): WorkstreamFilterKey {
  if (ws.isQueued && !ws.hasPendingPermission && !ws.hasPendingQuestion) {
    return "queued";
  }
  return resolveWorkstreamState(ws);
}

export function isActiveNonMergedWorkstream(
  ws: CaptainWorkstreamSummary,
): boolean {
  if (ws.dismissedAt) return false;
  return resolveWorkstreamFilterKey(ws) !== "merged";
}

function parseTimestampMs(ts?: string | null): number {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? 0 : ms;
}

function compareWorkstreamsByPriority(
  a: CaptainWorkstreamSummary,
  b: CaptainWorkstreamSummary,
): number {
  const pa = WORKSTREAM_FILTER_PRIORITY[resolveWorkstreamFilterKey(a)];
  const pb = WORKSTREAM_FILTER_PRIORITY[resolveWorkstreamFilterKey(b)];
  if (pa !== pb) return pa - pb;
  const timeDiff =
    parseTimestampMs(b.updatedAt || b.createdAt) -
    parseTimestampMs(a.updatedAt || a.createdAt);
  if (timeDiff !== 0) return timeDiff;
  return a.sessionId.localeCompare(b.sessionId);
}

function getTeamworkBadgeMeta(
  ws: CaptainWorkstreamSummary,
  t: TFunction<"captain">,
): {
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
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.planning");
      className =
        "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/25";
      break;
    case "running":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.running");
      className =
        "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/25";
      break;
    case "synthesizing":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.synthesizing");
      className =
        "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/25";
      break;
    case "awaiting_approval":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.awaitingApproval");
      className =
        "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25";
      break;
    case "failed":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.failed");
      className =
        "bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/25";
      break;
    case "blocked":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.blocked");
      className =
        "bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/25";
      break;
    case "paused":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.paused");
      className =
        "bg-muted/70 text-muted-foreground border-border/70";
      break;
    case "completed":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.completed");
      className =
        "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25";
      break;
    case "cancelled":
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.cancelled");
      className =
        "bg-muted/70 text-muted-foreground border-border/70";
      break;
    default:
      label = progress
        ? t("workstreams.teamwork.progress", { progress })
        : t("workstreams.teamwork.other", { status: normalized });
      className =
        "bg-muted/70 text-muted-foreground border-border/70";
      break;
  }

  const statusText = normalized.replace(/_/g, " ");
  const title = hasTaskCounts
    ? t("workstreams.teamwork.tooltipWithCounts", {
        status: statusText,
        completed,
        total: ws.teamworkTotalTasks,
      })
    : t("workstreams.teamwork.tooltip", { status: statusText });

  return { label, title, className };
}

function getWorkstreamStatusMeta(
  ws: CaptainWorkstreamSummary,
  t: TFunction<"captain">,
): {
  state: CaptainWorkstreamState;
  label: string;
  className: string;
  Icon: typeof Loader2;
  spin?: boolean;
} {
  if (ws.isQueued && !ws.hasPendingPermission && !ws.hasPendingQuestion) {
    return {
      state: "idle",
      label: t("workstreams.status.queuedWaiting"),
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
        label: t("workstreams.status.running"),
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
        label: isTeamworkApproval
          ? t("workstreams.status.needsApproval")
          : t("workstreams.status.needsYou"),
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
        label: t("workstreams.status.ready"),
        className:
          "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
        Icon: CheckCircle2,
      };
    case "merged":
      return {
        state,
        label: t("workstreams.status.merged"),
        className:
          "bg-emerald-500/10 text-emerald-700/80 dark:text-emerald-400/80 border-emerald-500/20",
        Icon: GitMerge,
      };
    case "failed":
      return {
        state,
        label: t("workstreams.status.failed"),
        className:
          "bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30",
        Icon: AlertCircle,
      };
    case "idle":
    default:
      return {
        state: "idle",
        label: t("workstreams.status.idle"),
        className: "bg-muted text-muted-foreground border-border/70",
        Icon: CircleDot,
      };
  }
}

function formatNestedWorkstreamLabel(
  activeCount: number,
  totalCount: number,
  t: TFunction<"captain">,
): string {
  if (activeCount > 0 && totalCount > activeCount) {
    return t("workstreams.nested.activeOfTotal", {
      active: activeCount,
      total: totalCount,
    });
  }
  if (activeCount > 0) {
    return t("workstreams.nested.active", { count: activeCount });
  }
  if (totalCount > 0) {
    return t("workstreams.nested.zeroActive", { count: totalCount });
  }
  return t("workstreams.nested.none");
}

export default function CaptainWorkstreamsDrawer({
  workstreams,
  loading = false,
  onOpenSession,
  onReferenceWorkstream,
  onCancelWorkstream,
  onDismissWorkstream,
  onRestoreWorkstream,
  onClearCompleted,
  onForceStartWorkstream,
  onRefresh,
  onClose,
}: CaptainWorkstreamsDrawerProps) {
  const { t } = useTranslation("captain");
  const [showCompleted, setShowCompleted] = useState(false);
  const [copiedSessionId, setCopiedSessionId] = useState<string | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);
  const handleCopyWorkstreamRef = useCallback(
    async (ws: CaptainWorkstreamSummary) => {
      const formatted = formatWorkstreamClipboardRef(ws);
      try {
        await navigator.clipboard?.writeText(formatted);
      } catch {
        // Ignore clipboard permission errors in restricted environments
      }
      setCopiedSessionId(ws.sessionId);
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = window.setTimeout(() => {
        copyResetTimerRef.current = null;
        setCopiedSessionId((prev) => (prev === ws.sessionId ? null : prev));
      }, 1500);
    },
    [],
  );
  const [enabledFilters, setEnabledFilters] = useState<
    Record<WorkstreamFilterKey, boolean>
  >(DEFAULT_WORKSTREAM_FILTERS);
  const [stopConfirmTarget, setStopConfirmTarget] =
    useState<StopWorkstreamConfirmTarget | null>(null);
  const closeStopConfirm = useCallback(() => {
    setStopConfirmTarget(null);
  }, []);
  const confirmStopWorkstream = useCallback(() => {
    if (stopConfirmTarget && onCancelWorkstream) {
      onCancelWorkstream(stopConfirmTarget.sessionId);
    }
    setStopConfirmTarget(null);
  }, [onCancelWorkstream, stopConfirmTarget]);

  useEffect(() => {
    if (!onClose) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (stopConfirmTarget) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, stopConfirmTarget]);

  const activeWorkstreams = useMemo(
    () => workstreams.filter((w) => !w.dismissedAt),
    [workstreams],
  );
  const dismissedWorkstreams = useMemo(
    () => workstreams.filter((w) => Boolean(w.dismissedAt)),
    [workstreams],
  );

  const filterCounts = useMemo(() => {
    const counts: Record<WorkstreamFilterKey, number> = {
      needs_you: 0,
      failed: 0,
      running: 0,
      queued: 0,
      ready: 0,
      idle: 0,
      merged: 0,
    };
    for (const ws of activeWorkstreams) {
      counts[resolveWorkstreamFilterKey(ws)] += 1;
    }
    return counts;
  }, [activeWorkstreams]);

  const inFlightActiveCount =
    activeWorkstreams.length - filterCounts.merged;

  const clearableCompletedCount = filterCounts.ready + filterCounts.merged;

  const toggleFilter = (key: WorkstreamFilterKey) => {
    setEnabledFilters((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const visibleWorkstreams = useMemo(
    () =>
      activeWorkstreams
        .filter((ws) => enabledFilters[resolveWorkstreamFilterKey(ws)])
        .sort(compareWorkstreamsByPriority),
    [activeWorkstreams, enabledFilters],
  );

  const filterPills: Array<{
    key: WorkstreamFilterKey;
    text: string;
    activeClassName: string;
    dotClassName: string;
    testId?: string;
  }> = [];
  if (filterCounts.needs_you > 0) {
    filterPills.push({
      key: "needs_you",
      text: t("workstreams.summaryCounts.needsYou", {
        count: filterCounts.needs_you,
      }),
      activeClassName:
        "border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20",
      dotClassName: "bg-amber-500",
    });
  }
  if (filterCounts.failed > 0) {
    filterPills.push({
      key: "failed",
      text: t("workstreams.summaryCounts.failed", {
        count: filterCounts.failed,
      }),
      activeClassName:
        "border-red-500/40 bg-red-500/15 text-red-800 dark:text-red-300 hover:bg-red-500/20",
      dotClassName: "bg-red-500",
    });
  }
  if (filterCounts.running > 0) {
    filterPills.push({
      key: "running",
      text: t("workstreams.summaryCounts.running", {
        count: filterCounts.running,
      }),
      activeClassName:
        "border-cyan-500/40 bg-cyan-500/15 text-cyan-800 dark:text-cyan-300 hover:bg-cyan-500/20",
      dotClassName: "bg-cyan-500 animate-pulse",
    });
  }
  if (filterCounts.queued > 0) {
    filterPills.push({
      key: "queued",
      text: t("workstreams.summaryCounts.queued", {
        count: filterCounts.queued,
      }),
      activeClassName:
        "border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20",
      dotClassName: "bg-amber-500",
    });
  }
  if (filterCounts.ready > 0) {
    filterPills.push({
      key: "ready",
      text: t("workstreams.summaryCounts.ready", {
        count: filterCounts.ready,
      }),
      activeClassName:
        "border-emerald-500/40 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/20",
      dotClassName: "bg-emerald-500",
    });
  }
  if (filterCounts.idle > 0) {
    filterPills.push({
      key: "idle",
      text: t("workstreams.summaryCounts.idle", {
        count: filterCounts.idle,
      }),
      activeClassName:
        "border-border bg-muted text-foreground/85 hover:bg-muted/80",
      dotClassName: "bg-muted-foreground",
    });
  }
  if (filterCounts.merged > 0) {
    filterPills.push({
      key: "merged",
      text: t("workstreams.summaryCounts.merged", {
        count: filterCounts.merged,
      }),
      activeClassName:
        "border-emerald-500/35 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/20",
      dotClassName: "bg-emerald-500/80",
    });
  }

  const previewTextBySessionId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workstreams) {
      if (ws.lastMessagePreview) {
        map.set(ws.sessionId, stripMarkdown(ws.lastMessagePreview));
      }
    }
    return map;
  }, [workstreams]);

  const renderCard = (ws: CaptainWorkstreamSummary, isDismissed: boolean) => {
    const status = getWorkstreamStatusMeta(ws, t);
    const teamworkBadge = getTeamworkBadgeMeta(ws, t);
    const StatusIcon = status.Icon;
    const isRunning = !ws.isQueued && (status.state === "running" || ws.isRunning);
    const isProjectCaptain = Boolean(ws.isProjectCaptain);
    const isHelper = Boolean(ws.isHelper);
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
    const previewText = previewTextBySessionId.get(ws.sessionId) ?? "";

    return (
      <div
        key={ws.sessionId}
        data-testid={`captain-workstream-${ws.sessionId}`}
        data-workstream-state={ws.isQueued ? "queued" : status.state}
        data-project-captain={isProjectCaptain ? "true" : undefined}
        data-helper={isHelper ? "true" : undefined}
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
          isHelper ||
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
                <span>{t("workstreams.projectCaptain")}</span>
              </span>
            )}
            {isHelper && (
              <span
                data-testid={`captain-workstream-helper-badge-${ws.sessionId}`}
                title={t("workstreams.helperTooltip")}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300 text-[10px] font-medium"
              >
                <Zap className="h-2.5 w-2.5 shrink-0" />
                <span>{t("workstreams.helper")}</span>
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
                title={t("workstreams.nested.tooltip", {
                  active: nestedActiveCount,
                  total: nestedTotalCount,
                })}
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
                    t,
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
        {ws.isQueued && ws.queueReasonDetail && (
          <div
            data-testid={`captain-workstream-queue-reason-${ws.sessionId}`}
            className="flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300/90 min-w-0"
            title={ws.queueReasonDetail}
          >
            <span className="truncate">{ws.queueReasonDetail}</span>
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
                aria-label={t("workstreams.actions.forceStartAria", {
                  title: ws.title,
                })}
                title={t("workstreams.actions.forceStartTitle")}
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-primary/35 bg-primary/10 hover:bg-primary/20 text-primary text-[11px] font-medium transition-colors cursor-pointer"
              >
                <Play className="h-2.5 w-2.5 fill-current shrink-0" />
                <span>{t("workstreams.actions.forceStart")}</span>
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
                aria-label={t("workstreams.actions.cancelQueuedAria", {
                  title: ws.title,
                })}
                title={t("workstreams.actions.cancelQueuedTitle")}
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-destructive/30 bg-destructive/10 hover:bg-destructive/20 text-destructive text-[11px] font-medium transition-colors cursor-pointer"
              >
                <X className="h-2.5 w-2.5 shrink-0" />
                <span>{t("workstreams.actions.cancel")}</span>
              </button>
            )}
            {!isDismissed && !ws.isQueued && isRunning && onCancelWorkstream && (
              <button
                type="button"
                data-testid={`captain-workstream-stop-${ws.sessionId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setStopConfirmTarget({
                    sessionId: ws.sessionId,
                    title: ws.title,
                    trigger: e.currentTarget,
                  });
                }}
                aria-label={t("workstreams.actions.cancelAria", {
                  title: ws.title,
                })}
                title={t("workstreams.actions.stopTitle")}
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-destructive/30 bg-destructive/10 hover:bg-destructive/20 text-destructive text-[11px] font-medium transition-colors cursor-pointer"
              >
                <Square className="h-2.5 w-2.5 fill-current shrink-0" />
                <span>{t("workstreams.actions.stop")}</span>
              </button>
            )}
            {!isDismissed && !ws.isQueued && !isRunning && onDismissWorkstream && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismissWorkstream(ws.sessionId);
                }}
                aria-label={t("workstreams.actions.dismissAria", {
                  title: ws.title,
                })}
                title={t("workstreams.actions.dismissTitle")}
                data-testid={`captain-workstream-dismiss-${ws.sessionId}`}
                className={cn(
                  "inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border text-[11px] font-medium transition-all cursor-pointer",
                  alwaysShowDismiss
                    ? "opacity-100 border-border/70 bg-muted/40 hover:bg-accent text-muted-foreground hover:text-foreground"
                    : "md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100 md:focus-visible:opacity-100 border-transparent hover:border-border/70 hover:bg-accent text-muted-foreground hover:text-foreground",
                )}
              >
                <Archive className="h-3 w-3 shrink-0" />
                <span>{t("workstreams.actions.dismiss")}</span>
              </button>
            )}
            {isDismissed && onRestoreWorkstream && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRestoreWorkstream(ws.sessionId);
                }}
                aria-label={t("workstreams.actions.restoreAria", {
                  title: ws.title,
                })}
                title={t("workstreams.actions.restoreTitle")}
                data-testid={`captain-workstream-restore-${ws.sessionId}`}
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-border/80 bg-muted/40 hover:bg-accent text-muted-foreground hover:text-foreground text-[11px] font-medium transition-colors cursor-pointer"
              >
                <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                <span>{t("workstreams.actions.restore")}</span>
              </button>
            )}
            {!hasLeftActions && <span aria-hidden="true" />}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 ml-auto">
            {onReferenceWorkstream && (
              <button
                type="button"
                data-testid={`captain-workstream-reference-${ws.sessionId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onReferenceWorkstream(ws);
                }}
                aria-label={t("workstreams.actions.referenceAria", {
                  title: ws.title,
                })}
                title={t("workstreams.actions.referenceTitle")}
                className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2 py-1 rounded-md border border-primary/30 bg-primary/10 hover:bg-primary/20 text-primary text-[11px] font-medium transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                <MessageSquarePlus className="h-3 w-3 shrink-0" />
                <span>{t("workstreams.actions.reference")}</span>
              </button>
            )}
            <button
              type="button"
              data-testid={`captain-workstream-copy-ref-${ws.sessionId}`}
              onClick={(e) => {
                e.stopPropagation();
                void handleCopyWorkstreamRef(ws);
              }}
              aria-label={
                copiedSessionId === ws.sessionId
                  ? t("workstreams.actions.copiedRef")
                  : t("workstreams.actions.copyRefAria", {
                      title: ws.title,
                    })
              }
              title={
                copiedSessionId === ws.sessionId
                  ? t("workstreams.actions.copiedRef")
                  : t("workstreams.actions.copyRefTitle")
              }
              className={cn(
                "inline-flex items-center justify-center min-h-[28px] min-w-[28px] md:min-h-[26px] md:min-w-[26px] px-1.5 py-1 rounded-md border text-[11px] transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                copiedSessionId === ws.sessionId
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "border-border/80 bg-muted/40 hover:bg-accent text-muted-foreground hover:text-foreground",
              )}
            >
              {copiedSessionId === ws.sessionId ? (
                <Check className="h-3 w-3 shrink-0" />
              ) : (
                <Copy className="h-3 w-3 shrink-0" />
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSession(ws.sessionId);
              }}
              aria-label={
                isProjectCaptain
                  ? t("workstreams.actions.openProjectCaptainAria", {
                      title: ws.title,
                    })
                  : t("workstreams.actions.openWorkstreamAria", {
                      title: ws.title,
                    })
              }
              title={
                isProjectCaptain
                  ? t("workstreams.actions.openProjectCaptainTitle")
                  : t("workstreams.actions.openWorkstreamTitle")
              }
              className="inline-flex items-center gap-1 min-h-[28px] md:min-h-[26px] px-2.5 py-1 rounded-md border border-border/80 bg-muted/50 hover:bg-accent text-foreground text-[11px] font-medium transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <span>{t("workstreams.actions.open")}</span>
              <ArrowUpRight className="h-3 w-3 shrink-0" />
            </button>
          </div>
        </div>
      </div>
    );
  };

  const hasSummaryRow =
    filterPills.length > 0 ||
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
        aria-label={t("workstreams.title")}
        data-testid="captain-workstreams-drawer"
        className={cn(
          "fixed inset-y-0 right-0 z-[45] flex flex-col w-[min(92vw,380px)] max-w-full h-dvh",
          "pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pr-[env(safe-area-inset-right)]",
          "bg-card text-foreground border-l border-border shadow-2xl",
          "md:relative md:inset-auto md:z-10 md:h-full md:w-[368px] lg:w-[388px] xl:w-[400px] md:max-w-[42vw] md:shrink-0",
          "md:pt-0 md:pb-0 md:pr-0 md:shadow-none md:bg-card/80 md:backdrop-blur-sm",
          "min-w-0 overflow-hidden",
        )}
      >
        <div className="shrink-0 border-b border-border/70 bg-card/90">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <GitFork className="h-3.5 w-3.5 text-primary shrink-0" />
              <h3 className="text-xs font-semibold text-foreground tracking-tight truncate">
                {t("workstreams.title")}
              </h3>
              <span
                data-testid="captain-workstreams-active-count"
                className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium tabular-nums shrink-0"
              >
                {inFlightActiveCount}
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {onRefresh && (
                <button
                  type="button"
                  onClick={onRefresh}
                  aria-label={t("workstreams.refresh")}
                  title={t("workstreams.refresh")}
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
                  aria-label={t("workstreams.close")}
                  title={t("workstreams.close")}
                  className="inline-flex items-center justify-center h-8 w-8 md:h-7 md:w-7 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  <X className="h-4 w-4 md:h-3.5 md:w-3.5" />
                </button>
              )}
            </div>
          </div>

          {hasSummaryRow && (
            <div className="flex items-start justify-between gap-2 px-3.5 pb-2.5 -mt-0.5">
              {filterPills.length > 0 && (
                <div
                  role="group"
                  aria-label={t("workstreams.filters.groupAria")}
                  data-testid="captain-workstreams-header-counts"
                  className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1"
                >
                  {filterPills.map((pill) => {
                    const isEnabled = enabledFilters[pill.key];
                    return (
                      <button
                        key={pill.key}
                        type="button"
                        aria-pressed={isEnabled}
                        aria-label={t("workstreams.filters.toggleAria", {
                          label: pill.text,
                        })}
                        data-testid={`captain-workstreams-filter-${pill.key}`}
                        onClick={() => toggleFilter(pill.key)}
                        className={cn(
                          "inline-flex items-center gap-1.5 min-h-[28px] md:min-h-[24px] px-2.5 md:px-2 py-0.5 rounded-full border text-[11px] font-medium tabular-nums transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                          isEnabled
                            ? pill.activeClassName
                            : "border-border/75 bg-transparent text-muted-foreground/80 hover:text-foreground hover:bg-muted/50 hover:border-border",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "h-1.5 w-1.5 rounded-full shrink-0 transition-colors",
                            isEnabled
                              ? pill.dotClassName
                              : "bg-muted-foreground/45",
                          )}
                        />
                        <span className="whitespace-nowrap">{pill.text}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {clearableCompletedCount > 0 && onClearCompleted && (
                <button
                  type="button"
                  onClick={onClearCompleted}
                  disabled={loading}
                  data-testid="captain-workstreams-clear-completed"
                  className="shrink-0 min-h-[28px] md:min-h-[24px] px-2 py-0.5 rounded-md border border-border/70 bg-muted/40 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  {t("workstreams.clearCompleted")}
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
                  ? t("workstreams.emptyNoActiveWithArchived")
                  : t("workstreams.emptyNoneYet")}
              </p>
            </div>
          ) : visibleWorkstreams.length === 0 ? (
            <div
              data-testid="captain-workstreams-filtered-empty"
              className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-3.5 py-5 text-center space-y-2.5"
            >
              {inFlightActiveCount === 0 &&
              filterCounts.merged > 0 &&
              !enabledFilters.merged ? (
                <>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t("workstreams.filters.allCaughtUp", {
                      mergedLabel: t("workstreams.summaryCounts.merged", {
                        count: filterCounts.merged,
                      }),
                    })}
                  </p>
                  <button
                    type="button"
                    data-testid="captain-workstreams-show-merged"
                    onClick={() =>
                      setEnabledFilters((prev) => ({ ...prev, merged: true }))
                    }
                    className="inline-flex items-center justify-center gap-1.5 min-h-[32px] md:min-h-[28px] px-3 py-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-xs font-medium transition-colors cursor-pointer"
                  >
                    <GitMerge className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {t("workstreams.filters.showMerged", {
                        count: filterCounts.merged,
                      })}
                    </span>
                  </button>
                </>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t("workstreams.filters.noMatching")}
                  </p>
                  <button
                    type="button"
                    data-testid="captain-workstreams-reset-filters"
                    onClick={() =>
                      setEnabledFilters(
                        inFlightActiveCount === 0 && filterCounts.merged > 0
                          ? { ...DEFAULT_WORKSTREAM_FILTERS, merged: true }
                          : DEFAULT_WORKSTREAM_FILTERS,
                      )
                    }
                    className="inline-flex items-center justify-center gap-1.5 min-h-[32px] md:min-h-[28px] px-3 py-1 rounded-full border border-border bg-muted/50 hover:bg-accent text-foreground text-xs font-medium transition-colors cursor-pointer"
                  >
                    <span>{t("workstreams.filters.resetFilters")}</span>
                  </button>
                </>
              )}
            </div>
          ) : (
            <div
              data-testid="captain-workstreams-active-list"
              className="flex flex-col gap-2.5"
            >
              {visibleWorkstreams.map((ws) => renderCard(ws, false))}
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
                <span>
                  {t("workstreams.completed", {
                    count: dismissedWorkstreams.length,
                  })}
                </span>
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
      {stopConfirmTarget && (
        <CaptainStopWorkstreamConfirmModal
          target={stopConfirmTarget}
          onCancel={closeStopConfirm}
          onConfirm={confirmStopWorkstream}
        />
      )}
    </>
  );
}
