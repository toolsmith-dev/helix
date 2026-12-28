import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Loader2, Repeat, Terminal, Timer, X } from "lucide-react";
import type { CaptainWakeup } from "../../types";
import { cn } from "../../lib/utils";
import { useAnchoredPopoverPosition } from "../../utils/useAnchoredPopoverPosition";

interface CaptainWakeupsPillProps {
  wakeups: CaptainWakeup[];
  onCancel: (wakeupId: string) => Promise<void> | void;
  className?: string;
}

export function isConditionalWakeup(wakeup: CaptainWakeup): boolean {
  return (
    typeof wakeup.checkCommand === "string" &&
    wakeup.checkCommand.trim().length > 0
  );
}

export function isHeartbeatWakeup(wakeup: CaptainWakeup): boolean {
  return (
    typeof wakeup.wakeOn === "string" &&
    wakeup.wakeOn.trim().toLowerCase() === "child_state_changed"
  );
}

export function formatWakeOnLabel(wakeOn?: string | null): string {
  switch ((wakeOn ?? "exit_0").trim().toLowerCase()) {
    case "exit_0":
      return "exit 0";
    case "exit_nonzero":
      return "exit ≠ 0";
    case "output_changed":
      return "output changed";
    case "child_state_changed":
      return "child state changed";
    default:
      return (wakeOn ?? "exit_0").trim();
  }
}

export function formatCheckProgress(
  checkCount?: number,
  maxChecks?: number | null,
): string {
  const count =
    typeof checkCount === "number" && Number.isFinite(checkCount) && checkCount >= 0
      ? checkCount
      : 0;
  if (typeof maxChecks === "number" && maxChecks > 0) {
    return `${count}/${maxChecks}`;
  }
  return `${count} ${count === 1 ? "check" : "checks"}`;
}

export const MAX_STDERR_SNIPPET_CHARS = 96;

export function truncateStderrSnippet(
  stderr: string,
  maxChars: number = MAX_STDERR_SNIPPET_CHARS,
): { text: string; truncated: boolean } {
  const normalized = stderr.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  const keep = Math.max(1, maxChars - 1);
  return {
    text: `${normalized.slice(0, keep).trimEnd()}…`,
    truncated: true,
  };
}

export function formatRelativeCountdown(
  fireAtIso: string,
  nowMs: number,
): string {
  const targetMs = Date.parse(fireAtIso);
  if (Number.isNaN(targetMs)) return "scheduled";
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return "due now";
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const remSec = diffSec % 60;
  if (mins < 60) {
    return remSec > 0 && mins < 5 ? `in ${mins}m ${remSec}s` : `in ${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `in ${hours}h ${remMins}m` : `in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
}

export function formatIntervalCompact(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  const mins = Math.floor(seconds / 60);
  const remSec = seconds % 60;
  return `${mins}m ${remSec}s`;
}

function formatLocalFireTime(fireAtIso: string): string {
  const parsed = new Date(fireAtIso);
  if (Number.isNaN(parsed.getTime())) return fireAtIso;
  try {
    return parsed.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return parsed.toISOString();
  }
}

export default function CaptainWakeupsPill({
  wakeups,
  onCancel,
  className,
}: CaptainWakeupsPillProps) {
  const { t } = useTranslation(["captain", "common"]);
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const popoverPosition = useAnchoredPopoverPosition({
    open,
    anchorRef: triggerRef,
    popoverRef,
    preferredWidth: 352,
    align: "end",
    offset: 6,
    margin: 8,
  });

  const sortedWakeups = useMemo(() => {
    return [...wakeups].sort((a, b) => {
      const aMs = Date.parse(a.fireAt);
      const bMs = Date.parse(b.fireAt);
      if (Number.isNaN(aMs) && Number.isNaN(bMs)) return a.id.localeCompare(b.id);
      if (Number.isNaN(aMs)) return 1;
      if (Number.isNaN(bMs)) return -1;
      return aMs - bMs;
    });
  }, [wakeups]);

  const nextTargetMs =
    sortedWakeups.length > 0 ? Date.parse(sortedWakeups[0].fireAt) : Number.NaN;
  const showsSeconds =
    open ||
    (Number.isFinite(nextTargetMs) && nextTargetMs - nowMs < 5 * 60 * 1000);

  useEffect(() => {
    if (sortedWakeups.length === 0) {
      setOpen(false);
      return;
    }
    setNowMs(Date.now());
    const intervalMs = showsSeconds ? 1000 : 15000;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [sortedWakeups.length, showsSeconds]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !containerRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  if (sortedWakeups.length === 0) {
    return null;
  }

  const nextWakeup = sortedWakeups[0];
  const nextCountdown = formatRelativeCountdown(nextWakeup.fireAt, nowMs);
  const count = sortedWakeups.length;
  const conditionalCount = sortedWakeups.filter(isConditionalWakeup).length;
  const nextIsConditional = isConditionalWakeup(nextWakeup);
  const nextCheckProgress = nextIsConditional
    ? formatCheckProgress(nextWakeup.checkCount, nextWakeup.maxChecks)
    : null;

  const handleCancelClick = async (wakeupId: string) => {
    setCancellingIds((prev) => {
      const next = new Set(prev);
      next.add(wakeupId);
      return next;
    });
    try {
      await onCancel(wakeupId);
    } finally {
      setCancellingIds((prev) => {
        if (!prev.has(wakeupId)) return prev;
        const next = new Set(prev);
        next.delete(wakeupId);
        return next;
      });
    }
  };

  return (
    <div
      ref={containerRef}
      className={cn("relative inline-flex items-center shrink-0", className)}
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="captain-wakeups-pill"
        aria-label={
          count === 1
            ? nextIsConditional
              ? `1 conditional Captain wakeup (${nextCountdown}, ${nextCheckProgress} checks)`
              : `1 scheduled Captain wakeup (${nextCountdown})`
            : conditionalCount > 0
              ? `${count} scheduled Captain wakeups (${conditionalCount} conditional, next ${nextCountdown})`
              : `${count} scheduled Captain wakeups (next ${nextCountdown})`
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "inline-flex items-center gap-1 sm:gap-1.5 h-7 px-1.5 sm:px-2 rounded-md border text-xs font-medium transition-colors cursor-pointer shrink-0",
          open
            ? "border-primary/45 bg-primary/15 text-primary"
            : "border-border/80 bg-muted/40 hover:bg-accent text-foreground/85 hover:text-foreground",
        )}
      >
        <Timer
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            open ? "text-primary" : "text-sky-600 dark:text-sky-400",
          )}
          aria-hidden="true"
        />
        <span className="hidden sm:inline">
          {count === 1 ? t("captain:wakeups.wakeup") : t("captain:wakeups.wakeups")}
        </span>
        {count > 1 ? (
          <span
            data-testid="captain-wakeups-count"
            className="tabular-nums text-[11px] px-1 rounded bg-background/70"
          >
            {count}
          </span>
        ) : (
          <span className="sm:hidden tabular-nums text-[11px] px-1 rounded bg-background/70">
            {count}
          </span>
        )}
        {nextIsConditional && nextCheckProgress && (
          <span
            data-testid="captain-wakeups-conditional-badge"
            className="hidden md:inline-flex items-center gap-0.5 tabular-nums text-[10.5px] px-1 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25"
          >
            <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span>{nextCheckProgress}</span>
          </span>
        )}
        <span
          data-testid="captain-wakeups-countdown"
          className="hidden sm:inline text-[11px] text-muted-foreground tabular-nums"
        >
          {nextCountdown}
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t("captain:wakeups.popoverAria")}
            data-testid="captain-wakeups-popover"
            style={{
              position: "fixed",
              left: popoverPosition?.left ?? 8,
              width: popoverPosition?.width ?? 352,
              maxHeight: popoverPosition?.maxHeight,
              ...(popoverPosition?.top !== undefined
                ? { top: popoverPosition.top }
                : popoverPosition?.bottom !== undefined
                  ? { bottom: popoverPosition.bottom }
                  : { top: 8 }),
            }}
            className="z-[90] flex flex-col rounded-lg border border-border bg-popover text-popover-foreground shadow-lg overflow-hidden"
          >
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/70 bg-muted/30 shrink-0">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Timer className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                <span>{t("captain:wakeups.title")}</span>
                <span className="tabular-nums text-[10.5px] font-medium px-1.5 py-0 rounded-full bg-muted text-muted-foreground">
                  {count}
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {conditionalCount > 0
                  ? t("captain:wakeups.subtitleConditional")
                  : t("captain:wakeups.subtitleDefault")}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label={t("captain:wakeups.closeAria")}
              className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

            <ul className="divide-y divide-border/60 min-h-0 flex-1 max-h-80 overflow-y-auto">
            {sortedWakeups.map((wakeup) => {
              const isCancelling = cancellingIds.has(wakeup.id);
              const relative = formatRelativeCountdown(wakeup.fireAt, nowMs);
              const localTime = formatLocalFireTime(wakeup.fireAt);
              const hasRecurrence =
                typeof wakeup.intervalSeconds === "number" &&
                wakeup.intervalSeconds > 0;
              const conditional = isConditionalWakeup(wakeup);
              const checkProgress = conditional
                ? formatCheckProgress(wakeup.checkCount, wakeup.maxChecks)
                : null;
              const wakeOnLabel = conditional
                ? formatWakeOnLabel(wakeup.wakeOn)
                : null;
              const hasLastExit = typeof wakeup.lastCheckExitCode === "number";
              const isFailingExit =
                hasLastExit && wakeup.lastCheckExitCode !== 0;
              const rawLastStderr =
                typeof wakeup.lastCheckStderr === "string"
                  ? wakeup.lastCheckStderr.trim()
                  : "";
              const stderrInfo = rawLastStderr
                ? truncateStderrSnippet(rawLastStderr)
                : null;
              const showLastDiagnostic = isFailingExit || Boolean(stderrInfo);
              return (
                <li
                  key={wakeup.id}
                  data-testid={`captain-wakeup-item-${wakeup.id}`}
                  className="px-3 py-2.5 flex items-start justify-between gap-2.5 text-xs hover:bg-muted/25 transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <p className="text-foreground leading-snug break-words">
                      {wakeup.reason}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                      <span className="font-medium text-sky-700 dark:text-sky-300 tabular-nums">
                        {relative}
                      </span>
                      <span aria-hidden="true" className="opacity-50">
                        ·
                      </span>
                      <span className="tabular-nums">{localTime}</span>
                      {hasRecurrence && (
                        <span
                          data-testid={`captain-wakeup-recurrence-${wakeup.id}`}
                          className="inline-flex items-center gap-1 px-1.5 py-0 rounded bg-muted text-muted-foreground text-[10.5px] tabular-nums"
                        >
                          <Repeat className="h-2.5 w-2.5 shrink-0" />
                          <span>
                            {t("captain:wakeups.everyInterval", {
                              interval: formatIntervalCompact(wakeup.intervalSeconds!),
                            })}
                            {typeof wakeup.maxFires === "number"
                              ? ` (${wakeup.fireCount}/${wakeup.maxFires})`
                              : wakeup.fireCount > 0
                                ? ` (${t("captain:wakeups.firedCount", { count: wakeup.fireCount })})`
                                : ""}
                          </span>
                        </span>
                      )}
                      {wakeup.dedupeKey && (
                        <span className="font-mono text-[10px] px-1 py-0 rounded bg-muted/70 text-muted-foreground truncate max-w-[140px]">
                          {wakeup.dedupeKey}
                        </span>
                      )}
                      {isHeartbeatWakeup(wakeup) && (
                        <span
                          data-testid={`captain-wakeup-heartbeat-${wakeup.id}`}
                          className="inline-flex items-center px-1.5 py-0 rounded bg-sky-500/12 text-sky-800 dark:text-sky-300 border border-sky-500/25 text-[10.5px]"
                        >
                          {t("captain:wakeups.heartbeat")}
                        </span>
                      )}
                    </div>
                    {conditional && (
                      <div
                        data-testid={`captain-wakeup-condition-${wakeup.id}`}
                        className="space-y-1 pt-0.5"
                      >
                        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                          <span
                            data-testid={`captain-wakeup-checks-${wakeup.id}`}
                            className="inline-flex items-center gap-1 px-1.5 py-0 rounded bg-emerald-500/12 text-emerald-800 dark:text-emerald-300 border border-emerald-500/25 font-medium tabular-nums"
                          >
                            <Terminal
                              className="h-2.5 w-2.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {t("captain:wakeups.preCheck", {
                                progress: checkProgress,
                              })}
                            </span>
                          </span>
                          {wakeOnLabel && (
                            <span
                              data-testid={`captain-wakeup-wakeon-${wakeup.id}`}
                              className="inline-flex items-center px-1.5 py-0 rounded bg-muted text-foreground/80 border border-border/70"
                            >
                              {t("captain:wakeups.wakeOn", { label: wakeOnLabel })}
                            </span>
                          )}
                          {showLastDiagnostic && hasLastExit && (
                            <span
                              data-testid={`captain-wakeup-last-exit-${wakeup.id}`}
                              className={cn(
                                "inline-flex items-center px-1.5 py-0 rounded border font-medium tabular-nums",
                                isFailingExit
                                  ? "bg-amber-500/12 text-amber-800 dark:text-amber-300 border-amber-500/30"
                                  : "bg-muted text-muted-foreground border-border/70",
                              )}
                            >
                              exit {wakeup.lastCheckExitCode}
                            </span>
                          )}
                        </div>
                        <code
                          data-testid={`captain-wakeup-command-${wakeup.id}`}
                          className="block font-mono text-[10.5px] leading-snug text-foreground/85 bg-muted/60 dark:bg-muted/40 border border-border/60 rounded px-1.5 py-1 truncate"
                        >
                          $ {wakeup.checkCommand!.trim()}
                        </code>
                        {stderrInfo && (
                          <div
                            data-testid={`captain-wakeup-last-stderr-${wakeup.id}`}
                            title={stderrInfo.truncated ? rawLastStderr : undefined}
                            className="flex items-start gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-1 text-[10.5px] leading-snug text-amber-900 dark:text-amber-200"
                          >
                            <AlertTriangle
                              className="h-3 w-3 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400"
                              aria-hidden="true"
                            />
                            <span className="font-mono break-all line-clamp-2">
                              {stderrInfo.text}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={isCancelling}
                    data-testid={`captain-wakeup-cancel-${wakeup.id}`}
                    aria-label={`Cancel wakeup: ${wakeup.reason}`}
                    onClick={() => void handleCancelClick(wakeup.id)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border/80 bg-background/80 text-[11px] font-medium text-muted-foreground hover:text-destructive hover:border-destructive/40 hover:bg-destructive/10 transition-colors disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    {isCancelling ? (
                      <>
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>{t("captain:wakeups.cancelling")}</span>
                      </>
                    ) : (
                      <span>{t("common:actions.cancel")}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          </div>,
          document.body,
        )}
    </div>
  );
}
