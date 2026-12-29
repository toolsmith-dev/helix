import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  ChevronUp,
  Loader2,
  Terminal,
  Timer,
  X,
} from "lucide-react";
import type { CaptainWakeup } from "../types";
import { cn } from "../lib/utils";
import {
  formatCheckProgress,
  formatRelativeCountdown,
  formatWakeOnLabel,
  isConditionalWakeup,
} from "./captain/CaptainWakeupsPill";

interface SessionWakeupBarProps {
  wakeups: CaptainWakeup[];
  onCancel: (wakeupId: string) => Promise<void> | void;
  compact?: boolean;
  className?: string;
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

  const nextTargetMs =
    sortedWakeups.length > 0 ? Date.parse(sortedWakeups[0].fireAt) : Number.NaN;
  const showsSeconds =
    expanded ||
    (Number.isFinite(nextTargetMs) && nextTargetMs - nowMs < 5 * 60 * 1000);

  useEffect(() => {
    if (sortedWakeups.length <= 1) {
      setExpanded(false);
    }
    if (sortedWakeups.length === 0) return;
    setNowMs(Date.now());
    const intervalMs = showsSeconds ? 1000 : 15000;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [sortedWakeups.length, showsSeconds]);

  if (sortedWakeups.length === 0) {
    return null;
  }

  const primary = sortedWakeups[0];
  const extraCount = sortedWakeups.length - 1;
  const primaryCountdown = formatRelativeCountdown(primary.fireAt, nowMs);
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

  return (
    <div
      role="status"
      aria-label={t("chat:wakeup.regionAria")}
      data-testid="session-wakeup-bar"
      className={cn(
        "mb-1.5 rounded-lg border border-sky-500/25 bg-sky-500/[0.06] dark:bg-sky-500/[0.08] text-foreground overflow-hidden",
        compact ? "text-[11px]" : "text-xs",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Timer
            className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400"
            aria-hidden="true"
          />
          <span className="font-medium text-sky-700 dark:text-sky-300 shrink-0">
            {t("chat:wakeup.waitingLabel")}
          </span>
          <span
            data-testid="session-wakeup-reason"
            title={primary.reason}
            className="truncate text-foreground/90"
          >
            {primary.reason}
          </span>
          <span
            data-testid="session-wakeup-countdown"
            className="hidden sm:inline-flex shrink-0 tabular-nums text-[11px] text-muted-foreground"
          >
            · {primaryCountdown}
          </span>
          {primaryConditional && primaryProgress && (
            <span
              data-testid="session-wakeup-conditional-badge"
              title={`${t("chat:wakeup.zeroTokenBadge")} · ${formatWakeOnLabel(primary.wakeOn)}`}
              className="hidden md:inline-flex items-center gap-0.5 shrink-0 tabular-nums text-[10.5px] px-1.5 py-0 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25"
            >
              <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span>{primaryProgress}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {extraCount > 0 && (
            <button
              type="button"
              data-testid="session-wakeup-expand"
              aria-expanded={expanded}
              aria-label={
                expanded
                  ? t("chat:wakeup.collapseAria")
                  : t("chat:wakeup.expandAria", { count: sortedWakeups.length })
              }
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent/70 transition-colors cursor-pointer"
            >
              <span>{t("chat:wakeup.moreCount", { count: extraCount })}</span>
              {expanded ? (
                <ChevronUp className="h-3 w-3 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
              )}
            </button>
          )}

          <span aria-hidden="true" className="text-border select-none">
            ·
          </span>

          <button
            type="button"
            data-testid={`session-wakeup-cancel-${primary.id}`}
            disabled={primaryCancelling}
            aria-label={t("chat:wakeup.cancelAria", { reason: primary.reason })}
            onClick={() => void handleCancelClick(primary.id)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {primaryCancelling ? (
              <Loader2 className="h-3 w-3 animate-spin shrink-0" aria-hidden="true" />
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

      {expanded && extraCount > 0 && (
        <ul
          data-testid="session-wakeup-list"
          className="border-t border-sky-500/15 divide-y divide-border/50 bg-background/40"
        >
          {sortedWakeups.slice(1).map((wakeup) => {
            const isCancelling = cancellingIds.has(wakeup.id);
            const countdown = formatRelativeCountdown(wakeup.fireAt, nowMs);
            const conditional = isConditionalWakeup(wakeup);
            const progress = conditional
              ? formatCheckProgress(wakeup.checkCount, wakeup.maxChecks)
              : null;
            return (
              <li
                key={wakeup.id}
                data-testid={`session-wakeup-item-${wakeup.id}`}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]"
              >
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                  <span
                    title={wakeup.reason}
                    className="truncate text-foreground/85"
                  >
                    {wakeup.reason}
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    · {countdown}
                  </span>
                  {conditional && progress && (
                    <span className="hidden sm:inline-flex items-center gap-0.5 shrink-0 tabular-nums text-[10px] px-1 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                      <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                      <span>{progress}</span>
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  data-testid={`session-wakeup-cancel-${wakeup.id}`}
                  disabled={isCancelling}
                  aria-label={t("chat:wakeup.cancelAria", { reason: wakeup.reason })}
                  onClick={() => void handleCancelClick(wakeup.id)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
                >
                  {isCancelling ? (
                    <Loader2 className="h-3 w-3 animate-spin shrink-0" aria-hidden="true" />
                  ) : (
                    <X className="h-3 w-3 shrink-0" aria-hidden="true" />
                  )}
                  <span>
                    {isCancelling
                      ? t("chat:wakeup.cancelling")
                      : t("chat:wakeup.cancel")}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
