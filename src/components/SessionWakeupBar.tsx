import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Clock,
  History,
  Loader2,
  Repeat,
  Terminal,
  Timer,
  X,
  Zap,
} from "lucide-react";
import type { CaptainWakeup } from "../types";
import { cn } from "../lib/utils";
import {
  formatCheckProgress,
  formatIntervalCompact,
  formatWakeOnLabel,
  isConditionalWakeup,
  isHeartbeatWakeup,
  truncateStderrSnippet,
} from "./captain/CaptainWakeupsPill";

interface SessionWakeupBarProps {
  wakeups: CaptainWakeup[];
  onCancel: (wakeupId: string) => Promise<void> | void;
  compact?: boolean;
  className?: string;
}

const DEFAULT_CONDITIONAL_POLL_SECONDS = 60;
const DEFAULT_HEARTBEAT_POLL_SECONDS = 300;
const MIN_INFERRED_INTERVAL_SECONDS = 5;
const MAX_INFERRED_INTERVAL_SECONDS = 86_400;

export function formatCompactDuration(totalSeconds: number): string {
  const sec = Math.max(1, Math.round(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 && mins < 5 ? `${mins}m ${remSec}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatLocalTriggerTime(
  isoString: string,
  nowMs: number,
): string | null {
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return null;
  const nowDate = new Date(nowMs);
  const sameDay =
    parsed.getFullYear() === nowDate.getFullYear() &&
    parsed.getMonth() === nowDate.getMonth() &&
    parsed.getDate() === nowDate.getDate();
  try {
    if (sameDay) {
      return parsed.toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      });
    }
    return parsed.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return parsed.toISOString();
  }
}

export function resolveLastCheckedAt(wakeup: CaptainWakeup): string | null {
  if (
    typeof wakeup.lastCheckedAt === "string" &&
    wakeup.lastCheckedAt.trim().length > 0 &&
    !Number.isNaN(Date.parse(wakeup.lastCheckedAt))
  ) {
    return wakeup.lastCheckedAt;
  }
  const hasChecked =
    (typeof wakeup.checkCount === "number" && wakeup.checkCount > 0) ||
    typeof wakeup.lastCheckExitCode === "number" ||
    (typeof wakeup.lastCheckOutputHash === "string" &&
      wakeup.lastCheckOutputHash.trim().length > 0);
  if (
    hasChecked &&
    typeof wakeup.updatedAt === "string" &&
    wakeup.updatedAt.trim().length > 0 &&
    !Number.isNaN(Date.parse(wakeup.updatedAt))
  ) {
    return wakeup.updatedAt;
  }
  return null;
}

export function resolveEffectiveIntervalSeconds(
  wakeup: CaptainWakeup,
): number | null {
  if (
    typeof wakeup.intervalSeconds === "number" &&
    Number.isFinite(wakeup.intervalSeconds) &&
    wakeup.intervalSeconds > 0
  ) {
    return Math.round(wakeup.intervalSeconds);
  }
  if (isConditionalWakeup(wakeup)) {
    const fireMs = Date.parse(wakeup.fireAt);
    const updatedMs = Date.parse(wakeup.updatedAt);
    if (Number.isFinite(fireMs) && Number.isFinite(updatedMs)) {
      const inferred = Math.round((fireMs - updatedMs) / 1000);
      if (
        inferred >= MIN_INFERRED_INTERVAL_SECONDS &&
        inferred <= MAX_INFERRED_INTERVAL_SECONDS
      ) {
        return inferred;
      }
    }
    return DEFAULT_CONDITIONAL_POLL_SECONDS;
  }
  if (isHeartbeatWakeup(wakeup)) {
    return DEFAULT_HEARTBEAT_POLL_SECONDS;
  }
  return null;
}

export default function SessionWakeupBar({
  wakeups,
  onCancel,
  compact = false,
  className,
}: SessionWakeupBarProps) {
  const { t } = useTranslation(["chat", "common"]);
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(
    () => new Set(),
  );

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

  useEffect(() => {
    if (sortedWakeups.length === 0) {
      setExpanded(false);
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [sortedWakeups.length]);

  if (sortedWakeups.length === 0) {
    return null;
  }

  const formatCountdownText = (
    wakeup: CaptainWakeup,
    variant: "compact" | "title" = "compact",
  ): { text: string; isDue: boolean } => {
    const targetMs = Date.parse(wakeup.fireAt);
    if (Number.isNaN(targetMs)) {
      return { text: t("chat:wakeup.scheduled"), isDue: false };
    }
    const diffSec = Math.round((targetMs - nowMs) / 1000);
    if (diffSec <= 0) {
      const runsCheck =
        isConditionalWakeup(wakeup) || isHeartbeatWakeup(wakeup);
      if (runsCheck) {
        return {
          text:
            variant === "title"
              ? t("chat:wakeup.checkingTitle")
              : t("chat:wakeup.checking"),
          isDue: true,
        };
      }
      return {
        text:
          variant === "title"
            ? t("chat:wakeup.dueNowTitle")
            : t("chat:wakeup.dueNow"),
        isDue: true,
      };
    }
    return {
      text: t("chat:wakeup.inDuration", {
        duration: formatCompactDuration(diffSec),
      }),
      isDue: false,
    };
  };

  const formatRelativeAgoText = (isoString: string): string | null => {
    const targetMs = Date.parse(isoString);
    if (Number.isNaN(targetMs)) return null;
    const diffSec = Math.max(0, Math.floor((nowMs - targetMs) / 1000));
    if (diffSec < 5) {
      return t("chat:wakeup.justNow");
    }
    return t("chat:wakeup.agoDuration", {
      duration: formatCompactDuration(diffSec),
    });
  };

  const formatTriggerModeText = (wakeup: CaptainWakeup): string => {
    if (isHeartbeatWakeup(wakeup)) {
      return t("chat:wakeup.triggerChildStateChanged");
    }
    if (isConditionalWakeup(wakeup)) {
      switch ((wakeup.wakeOn ?? "exit_0").trim().toLowerCase()) {
        case "exit_0":
          return t("chat:wakeup.triggerExit0");
        case "exit_nonzero":
          return t("chat:wakeup.triggerExitNonzero");
        case "output_changed":
          return t("chat:wakeup.triggerOutputChanged");
        default:
          return formatWakeOnLabel(wakeup.wakeOn);
      }
    }
    return t("chat:wakeup.triggerTimer");
  };

  const formatScheduleText = (wakeup: CaptainWakeup): string => {
    const effectiveInterval = resolveEffectiveIntervalSeconds(wakeup);
    if (effectiveInterval !== null) {
      const base = t("chat:wakeup.everyInterval", {
        interval: formatIntervalCompact(effectiveInterval),
      });
      if (typeof wakeup.maxFires === "number" && wakeup.maxFires > 1) {
        return `${base} (${wakeup.fireCount}/${wakeup.maxFires})`;
      }
      if (wakeup.fireCount > 0) {
        return `${base} (${t("chat:wakeup.firedCount", { count: wakeup.fireCount })})`;
      }
      return base;
    }
    return t("chat:wakeup.oneShotTimer");
  };

  const primary = sortedWakeups[0];
  const extraCount = sortedWakeups.length - 1;
  const primaryCountdown = formatCountdownText(primary, "compact");
  const primaryConditional = isConditionalWakeup(primary);
  const primaryProgress = primaryConditional
    ? formatCheckProgress(primary.checkCount, primary.maxChecks)
    : null;
  const primaryCancelling = cancellingIds.has(primary.id);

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

  const renderWakeupDetailBody = (wakeup: CaptainWakeup, idPrefix: string) => {
    const countdown = formatCountdownText(wakeup, "title");
    const localTime = formatLocalTriggerTime(wakeup.fireAt, nowMs);
    const scheduleText = formatScheduleText(wakeup);
    const triggerText = formatTriggerModeText(wakeup);
    const conditional = isConditionalWakeup(wakeup);
    const heartbeat = isHeartbeatWakeup(wakeup);
    const lastCheckedIso = resolveLastCheckedAt(wakeup);
    const lastCheckedAgo = lastCheckedIso
      ? formatRelativeAgoText(lastCheckedIso)
      : null;
    const lastFiredAgo =
      !lastCheckedAgo &&
      typeof wakeup.lastFiredAt === "string" &&
      wakeup.lastFiredAt.trim().length > 0
        ? formatRelativeAgoText(wakeup.lastFiredAt)
        : null;
    const checkProgress =
      conditional || heartbeat
        ? formatCheckProgress(wakeup.checkCount, wakeup.maxChecks)
        : null;
    const expiresCountdown =
      typeof wakeup.expiresAt === "string" &&
      wakeup.expiresAt.trim().length > 0 &&
      !Number.isNaN(Date.parse(wakeup.expiresAt))
        ? (() => {
            const expMs = Date.parse(wakeup.expiresAt);
            const expDiff = Math.round((expMs - nowMs) / 1000);
            const expLocal = formatLocalTriggerTime(wakeup.expiresAt, nowMs);
            const rel =
              expDiff <= 0
                ? t("chat:wakeup.dueNowTitle")
                : t("chat:wakeup.inDuration", {
                    duration: formatCompactDuration(expDiff),
                  });
            return expLocal ? `${rel} (${expLocal})` : rel;
          })()
        : null;

    const hasLastExit = typeof wakeup.lastCheckExitCode === "number";
    const isFailingExit = hasLastExit && wakeup.lastCheckExitCode !== 0;
    const rawLastStderr =
      typeof wakeup.lastCheckStderr === "string"
        ? wakeup.lastCheckStderr.trim()
        : "";
    const stderrInfo = rawLastStderr
      ? truncateStderrSnippet(rawLastStderr, 180)
      : null;
    const showLastDiagnostic = isFailingExit || Boolean(stderrInfo);

    return (
      <div className="space-y-2 min-w-0">
        <dl
          data-testid={`${idPrefix}-meta`}
          className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]"
        >
          <div className="flex items-start gap-1.5 min-w-0 leading-4">
            <dt className="inline-flex items-center gap-1 text-muted-foreground shrink-0 leading-4">
              <Clock className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
              <span>{t("chat:wakeup.nextTriggerLabel")}:</span>
            </dt>
            <dd
              data-testid={`${idPrefix}-next-trigger`}
              className={cn(
                "min-w-0 break-words font-medium tabular-nums leading-4",
                countdown.isDue
                  ? "text-amber-700 dark:text-amber-300"
                  : "text-sky-700 dark:text-sky-300",
              )}
            >
              {countdown.isDue
                ? countdown.text
                : localTime
                  ? `${countdown.text} (${localTime})`
                  : countdown.text}
            </dd>
          </div>

          <div className="flex items-start gap-1.5 min-w-0 leading-4">
            <dt className="inline-flex items-center gap-1 text-muted-foreground shrink-0 leading-4">
              <Repeat className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
              <span>{t("chat:wakeup.scheduleLabel")}:</span>
            </dt>
            <dd
              data-testid={`${idPrefix}-schedule`}
              className="min-w-0 break-words text-foreground/90 tabular-nums leading-4"
            >
              {scheduleText}
            </dd>
          </div>

          <div className="flex items-start gap-1.5 min-w-0 leading-4">
            <dt className="inline-flex items-center gap-1 text-muted-foreground shrink-0 leading-4">
              <Zap className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
              <span>{t("chat:wakeup.triggerLabel")}:</span>
            </dt>
            <dd
              data-testid={`${idPrefix}-trigger`}
              className="min-w-0 break-words text-foreground/90 leading-4"
            >
              {triggerText}
            </dd>
          </div>

          {lastCheckedAgo ? (
            <div className="flex items-start gap-1.5 min-w-0 leading-4">
              <dt className="inline-flex items-center gap-1 text-muted-foreground shrink-0 leading-4">
                <History
                  className="h-3 w-3 shrink-0 opacity-80"
                  aria-hidden="true"
                />
                <span>{t("chat:wakeup.lastCheckedLabel")}:</span>
              </dt>
              <dd
                data-testid={`${idPrefix}-last-checked`}
                className="min-w-0 break-words text-foreground/90 tabular-nums leading-4"
              >
                {lastCheckedAgo}
                {checkProgress
                  ? ` · ${
                      typeof wakeup.maxChecks === "number" &&
                      wakeup.maxChecks > 0
                        ? t("chat:wakeup.checksProgress", {
                            progress: checkProgress,
                          })
                        : checkProgress
                    }`
                  : ""}
              </dd>
            </div>
          ) : checkProgress ? (
            <div className="flex items-start gap-1.5 min-w-0 leading-4">
              <dt className="inline-flex items-center gap-1 text-muted-foreground shrink-0 leading-4">
                <History
                  className="h-3 w-3 shrink-0 opacity-80"
                  aria-hidden="true"
                />
                <span>{t("chat:wakeup.checksLabel")}:</span>
              </dt>
              <dd
                data-testid={`${idPrefix}-last-checked`}
                className="min-w-0 break-words text-foreground/90 tabular-nums leading-4"
              >
                {t("chat:wakeup.notCheckedYet")} · {checkProgress}
              </dd>
            </div>
          ) : lastFiredAgo ? (
            <div className="flex items-start gap-1.5 min-w-0 leading-4">
              <dt className="inline-flex items-center gap-1 text-muted-foreground shrink-0 leading-4">
                <History
                  className="h-3 w-3 shrink-0 opacity-80"
                  aria-hidden="true"
                />
                <span>{t("chat:wakeup.lastFiredLabel")}:</span>
              </dt>
              <dd
                data-testid={`${idPrefix}-last-fired`}
                className="min-w-0 break-words text-foreground/90 tabular-nums leading-4"
              >
                {lastFiredAgo}
              </dd>
            </div>
          ) : null}

          {expiresCountdown && (
            <div className="flex items-start gap-1.5 min-w-0 leading-4">
              <dt className="inline-flex items-center gap-1 text-muted-foreground shrink-0 leading-4">
                <Timer className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
                <span>{t("chat:wakeup.expiresLabel")}:</span>
              </dt>
              <dd
                data-testid={`${idPrefix}-expires`}
                className="min-w-0 break-words text-foreground/90 tabular-nums leading-4"
              >
                {expiresCountdown}
              </dd>
            </div>
          )}
        </dl>

        <div className="space-y-1 pt-1 border-t border-border/50 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
            <span className="font-medium uppercase tracking-wide">
              {t("chat:wakeup.taskLabel")}
            </span>
            {wakeup.dedupeKey && (
              <span className="font-mono text-[10px] px-1.5 py-0 rounded bg-muted/70 text-muted-foreground max-w-full truncate">
                {wakeup.dedupeKey}
              </span>
            )}
          </div>
          <p
            data-testid={`${idPrefix}-task`}
            className="text-[11.5px] leading-snug text-foreground/90 break-words whitespace-pre-wrap"
          >
            {wakeup.reason}
          </p>
        </div>

        {conditional && (
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
              <span className="inline-flex items-center gap-1 font-medium uppercase tracking-wide">
                <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span>{t("chat:wakeup.commandLabel")}</span>
              </span>
              {showLastDiagnostic && hasLastExit && (
                <span
                  data-testid={`${idPrefix}-exit-code`}
                  className={cn(
                    "inline-flex items-center px-1.5 py-0 rounded border font-medium tabular-nums",
                    isFailingExit
                      ? "bg-amber-500/12 text-amber-800 dark:text-amber-300 border-amber-500/30"
                      : "bg-muted text-muted-foreground border-border/70",
                  )}
                >
                  {t("chat:wakeup.exitCode", { code: wakeup.lastCheckExitCode })}
                </span>
              )}
            </div>
            <pre
              data-testid={`${idPrefix}-command`}
              className="m-0 font-mono text-[10.5px] leading-snug text-foreground/85 bg-muted/60 dark:bg-muted/40 border border-border/60 rounded px-2 py-1.5 whitespace-pre-wrap break-all overflow-x-auto max-w-full"
            >
              $ {wakeup.checkCommand!.trim()}
            </pre>
            {stderrInfo && (
              <div
                data-testid={`${idPrefix}-stderr`}
                title={stderrInfo.truncated ? rawLastStderr : undefined}
                className="flex items-start gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10.5px] leading-snug text-amber-900 dark:text-amber-200 min-w-0"
              >
                <AlertTriangle
                  className="h-3 w-3 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
                <span className="font-mono break-all min-w-0">
                  {stderrInfo.text}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      role="status"
      aria-label={t("chat:wakeup.regionAria")}
      data-testid="session-wakeup-bar"
      className={cn(
        "mb-1.5 rounded-lg border border-sky-500/25 bg-sky-500/[0.06] dark:bg-sky-500/[0.08] text-foreground overflow-hidden max-w-full",
        compact ? "text-[11px]" : "text-xs",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-1.5 sm:gap-2 px-2 sm:px-2.5 py-1.5 min-w-0">
        <button
          type="button"
          data-testid="session-wakeup-expand"
          aria-expanded={expanded}
          aria-label={
            extraCount > 0
              ? expanded
                ? t("chat:wakeup.collapseAria")
                : t("chat:wakeup.expandAria", { count: sortedWakeups.length })
              : expanded
                ? t("chat:wakeup.collapseDetailsAria")
                : t("chat:wakeup.expandDetailsAria")
          }
          onClick={() => setExpanded((prev) => !prev)}
          className="flex items-center gap-1.5 min-w-0 flex-1 text-left rounded-md py-0.5 -my-0.5 px-1 -mx-1 hover:bg-sky-500/10 transition-colors cursor-pointer overflow-hidden"
        >
          <Timer
            className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400"
            aria-hidden="true"
          />
          <span className="font-medium text-sky-700 dark:text-sky-300 shrink-0 text-[11px] sm:text-xs">
            {t("chat:wakeup.waitingLabel")}
          </span>
          <span
            data-testid="session-wakeup-reason"
            title={primary.reason}
            className="min-w-0 flex-1 truncate text-foreground/90 text-[11px] sm:text-xs"
          >
            {primary.reason}
          </span>
          <span
            data-testid="session-wakeup-countdown"
            className={cn(
              "inline-flex items-center shrink-0 tabular-nums text-[10.5px] sm:text-[11px] font-medium px-1.5 py-0.5 rounded border whitespace-nowrap",
              primaryCountdown.isDue
                ? "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30"
                : "bg-sky-500/12 text-sky-800 dark:text-sky-200 border-sky-500/25",
            )}
          >
            {primaryCountdown.text}
          </span>
          {primaryConditional && primaryProgress && (
            <span
              data-testid="session-wakeup-conditional-badge"
              title={`${t("chat:wakeup.zeroTokenBadge")} · ${formatWakeOnLabel(primary.wakeOn)}`}
              className="hidden md:inline-flex items-center gap-0.5 shrink-0 tabular-nums text-[10.5px] px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25"
            >
              <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span>{primaryProgress}</span>
            </span>
          )}
          {extraCount > 0 && (
            <span className="shrink-0 tabular-nums text-[10.5px] font-medium px-1.5 py-0.5 rounded bg-background/70 text-muted-foreground border border-border/60 whitespace-nowrap">
              {t("chat:wakeup.moreCount", { count: extraCount })}
            </span>
          )}
          {expanded ? (
            <ChevronUp
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          ) : (
            <ChevronDown
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          )}
        </button>

        <div className="flex items-center gap-1 shrink-0">
          <span
            aria-hidden="true"
            className="hidden sm:inline text-border select-none"
          >
            ·
          </span>

          <button
            type="button"
            data-testid={`session-wakeup-cancel-${primary.id}`}
            disabled={primaryCancelling}
            aria-label={t("chat:wakeup.cancelAria", { reason: primary.reason })}
            onClick={() => void handleCancelClick(primary.id)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
          >
            {primaryCancelling ? (
              <Loader2
                className="h-3 w-3 animate-spin shrink-0"
                aria-hidden="true"
              />
            ) : (
              <X className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>
              {primaryCancelling
                ? t("chat:wakeup.cancelling")
                : t("chat:wakeup.cancel")}
            </span>
          </button>
        </div>
      </div>

      {expanded && (
        <div
          data-testid="session-wakeup-details"
          className="border-t border-sky-500/20 bg-background/55 dark:bg-background/40 px-2.5 sm:px-3 py-2.5 min-w-0 overflow-hidden"
        >
          {renderWakeupDetailBody(primary, "session-wakeup-primary")}

          {extraCount > 0 && (
            <div className="mt-2.5 pt-2.5 border-t border-border/60 min-w-0">
              <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground mb-1.5">
                {t("chat:wakeup.additionalWakeups", { count: extraCount })}
              </div>
              <ul
                data-testid="session-wakeup-list"
                className="divide-y divide-border/50 rounded-md border border-border/60 bg-background/50 overflow-hidden"
              >
                {sortedWakeups.slice(1).map((wakeup) => {
                  const isCancelling = cancellingIds.has(wakeup.id);
                  const countdown = formatCountdownText(wakeup, "compact");
                  return (
                    <li
                      key={wakeup.id}
                      data-testid={`session-wakeup-item-${wakeup.id}`}
                      className="px-2.5 py-2 space-y-2 min-w-0"
                    >
                      <div className="flex items-center justify-between gap-2 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span
                            title={wakeup.reason}
                            className="truncate font-medium text-[11.5px] text-foreground/90 min-w-0 flex-1"
                          >
                            {wakeup.reason}
                          </span>
                          <span
                            className={cn(
                              "inline-flex items-center shrink-0 tabular-nums text-[10.5px] font-medium px-1.5 py-0.5 rounded border whitespace-nowrap",
                              countdown.isDue
                                ? "bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30"
                                : "bg-sky-500/12 text-sky-800 dark:text-sky-200 border-sky-500/25",
                            )}
                          >
                            {countdown.text}
                          </span>
                        </div>
                        <button
                          type="button"
                          data-testid={`session-wakeup-cancel-${wakeup.id}`}
                          disabled={isCancelling}
                          aria-label={t("chat:wakeup.cancelAria", {
                            reason: wakeup.reason,
                          })}
                          onClick={() => void handleCancelClick(wakeup.id)}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
                        >
                          {isCancelling ? (
                            <Loader2
                              className="h-3 w-3 animate-spin shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <X className="h-3 w-3 shrink-0" aria-hidden="true" />
                          )}
                          <span>
                            {isCancelling
                              ? t("chat:wakeup.cancelling")
                              : t("chat:wakeup.cancel")}
                          </span>
                        </button>
                      </div>
                      {renderWakeupDetailBody(
                        wakeup,
                        `session-wakeup-item-${wakeup.id}`,
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
