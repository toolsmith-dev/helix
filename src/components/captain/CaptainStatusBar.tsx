import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Clock,
  Compass,
  GitFork,
  Loader2,
  PauseCircle,
  Play,
  Terminal,
  AlertCircle,
} from "lucide-react";
import type { CaptainLiveState, CaptainState } from "../../types";
import { cn } from "../../lib/utils";

interface CaptainStatusBarProps {
  liveState: CaptainLiveState | null;
  workstreamCount: number;
  runningWorkstreamCount: number;
  queuedWorkstreamCount?: number;
  attentionWorkstreamCount?: number;
  pendingAttentionCount?: number;
  isBusy?: boolean;
  onToggleWorkstreams: () => void;
  onToggleInternalLog: () => void;
  internalLogOpen?: boolean;
  onResumeMonitoring?: () => void | Promise<void>;
}

function defaultSummaryForState(
  state: CaptainState,
  runningWorkstreamCount: number,
  t: TFunction<"captain">,
): string {
  switch (state) {
    case "thinking":
      return t("statusBar.thinking");
    case "delegating":
      return t("statusBar.delegating");
    case "waiting_on_children":
      return t("statusBar.waitingOnChildren", {
        count: runningWorkstreamCount,
      });
    case "awaiting_user":
      return t("statusBar.awaitingUser");
    case "idle":
    default:
      return t("statusBar.ready");
  }
}

export default function CaptainStatusBar({
  liveState,
  workstreamCount,
  runningWorkstreamCount,
  queuedWorkstreamCount = 0,
  attentionWorkstreamCount = 0,
  pendingAttentionCount = 0,
  isBusy = false,
  onToggleWorkstreams,
  onToggleInternalLog,
  internalLogOpen = false,
  onResumeMonitoring,
}: CaptainStatusBarProps) {
  const { t } = useTranslation("captain");
  const [isResumingMonitoring, setIsResumingMonitoring] = useState(false);
  const effectiveState: CaptainState =
    liveState?.state ??
    (isBusy
      ? "thinking"
      : runningWorkstreamCount > 0
        ? "waiting_on_children"
        : pendingAttentionCount > 0 || attentionWorkstreamCount > 0
          ? "awaiting_user"
          : "idle");

  const isActive =
    isBusy ||
    effectiveState === "thinking" ||
    effectiveState === "delegating" ||
    effectiveState === "waiting_on_children";

  const summary =
    liveState?.summary?.trim() ||
    defaultSummaryForState(effectiveState, runningWorkstreamCount, t);

  const loopGuardPaused = Boolean(liveState?.loopGuardPaused);

  const handleResumeMonitoring = async () => {
    if (!onResumeMonitoring || isResumingMonitoring) return;
    setIsResumingMonitoring(true);
    try {
      await onResumeMonitoring();
    } finally {
      setIsResumingMonitoring(false);
    }
  };

  // Only render when there is something informative to show (active work, loop guard, attention, or existing workstreams)
  if (
    !isActive &&
    !loopGuardPaused &&
    pendingAttentionCount === 0 &&
    workstreamCount === 0 &&
    queuedWorkstreamCount === 0 &&
    effectiveState === "idle"
  ) {
    return null;
  }

  return (
    <div data-testid="captain-status-bar" className="space-y-1.5">
      {loopGuardPaused && (
        <div
          role="status"
          data-testid="captain-loop-guard-banner"
          className="flex items-center gap-2 px-3 py-2 rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-200"
        >
          <PauseCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="flex-1 min-w-0">
            {t("statusBar.loopGuardPaused", {
              count: liveState?.consecutiveWakeups ?? 10,
            })}
          </span>
          {onResumeMonitoring && (
            <button
              type="button"
              data-testid="captain-loop-guard-resume-btn"
              disabled={isResumingMonitoring}
              aria-busy={isResumingMonitoring || undefined}
              onClick={() => void handleResumeMonitoring()}
              className="inline-flex items-center gap-1.5 shrink-0 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-900 dark:text-amber-100 hover:bg-amber-500/25 transition-colors cursor-pointer active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-amber-500/50 disabled:opacity-60 disabled:cursor-wait"
            >
              {isResumingMonitoring ? (
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
              ) : (
                <Play className="h-3 w-3 shrink-0" />
              )}
              <span>
                {isResumingMonitoring
                  ? t("loopGuard.resuming")
                  : t("loopGuard.resumeMonitoring")}
              </span>
            </button>
          )}
        </div>
      )}

      <div
        className={cn(
          "flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-2 gap-y-1 px-2 sm:px-3 py-1 sm:py-1.5 rounded-lg border text-xs transition-colors",
          effectiveState === "awaiting_user" || pendingAttentionCount > 0
            ? "border-amber-500/35 bg-amber-500/[0.06] text-foreground"
            : isActive
              ? "border-primary/25 bg-primary/[0.05] text-foreground"
              : "border-border/70 bg-muted/30 text-muted-foreground",
        )}
      >
        <div className="flex items-center gap-2 min-w-[140px] flex-1">
          {isActive ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary shrink-0" />
          ) : effectiveState === "awaiting_user" || pendingAttentionCount > 0 ? (
            <AlertCircle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
          ) : (
            <Compass className="h-3.5 w-3.5 text-primary/80 shrink-0" />
          )}
          <span className="truncate font-medium" title={summary}>
            {summary}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
          <button
            type="button"
            onClick={onToggleWorkstreams}
            aria-label={t("statusBar.toggleActiveWorkstreams")}
            className="inline-flex items-center gap-1.5 min-h-[24px] sm:min-h-0 px-1.5 sm:px-2 py-0.5 rounded-md border border-border/80 bg-background/70 hover:bg-accent text-[11px] font-medium text-foreground transition-colors cursor-pointer"
          >
            <GitFork className="h-3 w-3 text-muted-foreground" />
            <span>
              {t("statusBar.workstreamCount", { count: workstreamCount })}
            </span>
            {attentionWorkstreamCount > 0 && (
              <span
                data-testid="captain-status-bar-attention-dot"
                className="h-1.5 w-1.5 rounded-full bg-amber-500"
                aria-hidden="true"
              />
            )}
            {runningWorkstreamCount > 0 && (
              <span
                data-testid="captain-status-bar-running-dot"
                className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse"
                aria-hidden="true"
              />
            )}
            {queuedWorkstreamCount > 0 && (
              <span
                data-testid="captain-status-queued-chip"
                title={t("header.queuedTooltip")}
                className="inline-flex items-center gap-0.5 px-1.5 py-0 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium tabular-nums"
              >
                <Clock className="h-2.5 w-2.5 shrink-0" />
                {t("header.queuedCount", { count: queuedWorkstreamCount })}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onToggleInternalLog}
            aria-label={t("header.toggleInternalLog")}
            aria-pressed={internalLogOpen}
            className={cn(
              "inline-flex items-center gap-1 min-h-[24px] sm:min-h-0 px-1.5 sm:px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors cursor-pointer",
              internalLogOpen
                ? "border-primary/40 bg-primary/15 text-primary"
                : "border-border/80 bg-background/70 hover:bg-accent text-muted-foreground hover:text-foreground",
            )}
          >
            <Terminal className="h-3 w-3" />
            <span>{t("statusBar.log")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
