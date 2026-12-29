import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Brain, Compass, Loader2, Sparkles, Square, Wrench } from "lucide-react";
import type { CaptainLiveState } from "../types";
import { formatElapsedDuration } from "../lib/duration";
import { getCaptainWorkingPhrase } from "../utils/captainStatusPhrase";
import type { LiveActivityDisplayPhase } from "../utils/stabilizeLiveStatus";
import { formatShortcutForDisplay } from "../utils/keyboard";
import { cn } from "../lib/utils";
import { ShortcutTooltip } from "./ShortcutKbd";

export interface WorkingStatusBarProps {
  isCaptainSession: boolean;
  startedAt: number | null;
  liveState: CaptainLiveState | null;
  displayedActivityPhase: LiveActivityDisplayPhase;
  seed: number;
  isStopping: boolean;
  stopShortcut?: string | null;
  compact?: boolean;
  onStop: () => void;
}

const WorkingStatusBar = memo(function WorkingStatusBar({
  isCaptainSession,
  startedAt,
  liveState,
  displayedActivityPhase,
  seed,
  isStopping,
  stopShortcut,
  compact = false,
  onStop,
}: WorkingStatusBarProps) {
  const { t } = useTranslation("chat");
  const [elapsedMs, setElapsedMs] = useState(() =>
    startedAt !== null ? Math.max(0, Date.now() - startedAt) : 0,
  );

  useEffect(() => {
    if (startedAt === null) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const id = window.setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, [startedAt]);

  const statusLabel = isCaptainSession
    ? getCaptainWorkingPhrase({
        liveState,
        displayedActivityPhase,
        elapsedMs,
        seed,
      })
    : displayedActivityPhase === "thinking"
      ? t("workingStatus.thinking")
      : displayedActivityPhase === "tool"
        ? t("workingStatus.runningTool")
        : displayedActivityPhase === "responding"
          ? t("workingStatus.responding")
          : t("workingStatus.working");

  const statusIcon = isCaptainSession ? (
    <Compass className="h-3.5 w-3.5 text-primary/80 shrink-0" aria-hidden="true" />
  ) : displayedActivityPhase === "thinking" ? (
    <Brain className="h-3.5 w-3.5 text-primary/80 shrink-0" aria-hidden="true" />
  ) : displayedActivityPhase === "tool" ? (
    <Wrench className="h-3.5 w-3.5 text-primary/80 shrink-0" aria-hidden="true" />
  ) : (
    <Sparkles className="h-3.5 w-3.5 text-primary/80 shrink-0" aria-hidden="true" />
  );

  const statusAriaLabel = isCaptainSession
    ? "Captain is working"
    : "Agent is working";
  const statusTestId = isCaptainSession
    ? "captain-working-indicator"
    : "agent-working-indicator";

  const stopBaseLabel = isStopping
    ? t("composer.stopping")
    : t("composer.stopGeneration");
  const shortcutHint = stopShortcut
    ? formatShortcutForDisplay(stopShortcut)
    : "";
  const stopTitle =
    shortcutHint && !isStopping
      ? `${stopBaseLabel} (${shortcutHint})`
      : stopBaseLabel;

  return (
    <div
      data-testid="working-status-bar"
      className={cn("w-full", compact ? "mb-1.5" : "mb-1.5 sm:mb-2")}
    >
      <div
        className={cn(
          "flex w-full items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/40 dark:bg-card/75 backdrop-blur-sm text-xs text-muted-foreground transition-colors",
          compact ? "pl-2.5 pr-1 py-1" : "pl-2.5 sm:pl-3 pr-1.5 py-1",
        )}
      >
        <div
          role="status"
          aria-label={statusAriaLabel}
          data-testid={statusTestId}
          className="flex items-center gap-2 min-w-0 flex-1"
        >
          <span
            className="inline-flex items-center gap-0.5 shrink-0"
            aria-hidden="true"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce" />
            <span
              className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce"
              style={{ animationDelay: "150ms" }}
            />
            <span
              className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce"
              style={{ animationDelay: "300ms" }}
            />
          </span>
          {statusIcon}
          <span
            key={statusLabel}
            title={statusLabel}
            className="truncate text-foreground/85 dark:text-foreground/90 transition-opacity duration-300"
          >
            {statusLabel}
          </span>
          <span className="font-mono tabular-nums text-[11px] text-muted-foreground/85 shrink-0">
            {formatElapsedDuration(elapsedMs)}
          </span>
        </div>

        <ShortcutTooltip
          label={stopBaseLabel}
          shortcut={stopShortcut ?? undefined}
          placement="top"
        >
          <button
            type="button"
            data-testid="composer-stop-btn"
            aria-label={
              isStopping
                ? t("composer.stoppingGeneration")
                : t("composer.stopGeneration")
            }
            title={stopTitle}
            disabled={isStopping}
            onClick={onStop}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 shrink-0 h-[26px] px-2.5 rounded-[9px] border text-[11.5px] font-semibold transition-colors cursor-pointer active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40 disabled:opacity-65 disabled:cursor-wait",
              "border-destructive/30 bg-destructive/[0.12] text-destructive hover:bg-destructive/20 hover:border-destructive/45",
              "dark:border-destructive/45 dark:bg-destructive/15 dark:text-red-400 dark:hover:bg-destructive/25 dark:hover:text-red-300 dark:hover:border-red-400/50",
            )}
          >
            {isStopping ? (
              <Loader2 className="h-3 w-3 animate-spin shrink-0" aria-hidden="true" />
            ) : (
              <Square className="h-2.5 w-2.5 fill-current shrink-0" aria-hidden="true" />
            )}
            <span>
              {isStopping ? t("composer.stopping") : t("composer.stop")}
            </span>
          </button>
        </ShortcutTooltip>
      </div>
    </div>
  );
});

export default WorkingStatusBar;
