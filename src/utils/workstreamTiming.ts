import type { CaptainWorkstreamSummary } from "../types";

export type CompletedDateGroupKey = "today" | "yesterday" | "earlier";

export interface WorkstreamTimingLabels {
  justNow?: string;
  yesterday?: string;
  started?: (time: string) => string;
  finished?: (time: string) => string;
  duration?: (duration: string) => string;
  elapsed?: (elapsed: string) => string;
}

const DEFAULT_LABELS: Required<WorkstreamTimingLabels> = {
  justNow: "just now",
  yesterday: "Yesterday",
  started: (time) => `Started: ${time}`,
  finished: (time) => `Finished: ${time}`,
  duration: (duration) => `Duration: ${duration}`,
  elapsed: (elapsed) => `Elapsed: ${elapsed}`,
};

export function parseWorkstreamTimestampMs(ts?: string | null): number | null {
  if (!ts) return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Formats a positive duration in milliseconds into a compact, fixed-feel string:
 * - `< 60s`: `42s` (or `0s` when `allowZero` is true)
 * - `1m..59m 59s`: `2m 14s` (seconds zero-padded when < 10, e.g. `2m 05s`), or `2m` when `compact` is true (floored)
 * - `1h..23h 59m`: `1h 05m`
 * - `>= 24h`: `1d 02h`
 *
 * Returns `null` when duration is invalid/negative or (when `allowZero` is false) < 1s.
 */
export function formatWorkstreamDuration(
  durationMs: number,
  options?: { allowZero?: boolean; compact?: boolean },
): string | null {
  if (!Number.isFinite(durationMs)) return null;
  const allowZero = options?.allowZero ?? false;
  const compact = options?.compact ?? false;
  const totalSeconds = Math.floor(durationMs / 1000);
  if (totalSeconds < 0) {
    return allowZero ? "0s" : null;
  }
  if (totalSeconds === 0) {
    return allowZero ? "0s" : null;
  }
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    if (compact) {
      return `${totalMinutes}m`;
    }
    const seconds = totalSeconds % 60;
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return `${totalHours}h ${String(minutes).padStart(2, "0")}m`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return `${days}d ${String(hours).padStart(2, "0")}h`;
}

function startOfLocalDayMs(timestampMs: number): number {
  const d = new Date(timestampMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function getLocalCalendarDayDiff(fromMs: number, toMs: number): number {
  const fromDay = startOfLocalDayMs(fromMs);
  const toDay = startOfLocalDayMs(toMs);
  return Math.round((toDay - fromDay) / 86_400_000);
}

export function getCompletedDateGroup(
  timestampMs: number,
  nowMs: number,
): CompletedDateGroupKey {
  const dayDiff = getLocalCalendarDayDiff(timestampMs, nowMs);
  if (dayDiff <= 0) return "today";
  if (dayDiff === 1) return "yesterday";
  return "earlier";
}

/**
 * Formats a completed timestamp relative to `nowMs`:
 * `just now`, `3m ago`, `2h ago`, `Yesterday`, `5d ago`, `Mar 12`.
 */
export function formatRelativeFinishedTime(
  finishedMs: number,
  nowMs: number,
  options?: {
    locale?: string;
    justNowLabel?: string;
    yesterdayLabel?: string;
  },
): string {
  const justNowLabel = options?.justNowLabel ?? DEFAULT_LABELS.justNow;
  const yesterdayLabel = options?.yesterdayLabel ?? DEFAULT_LABELS.yesterday;
  const diffMs = nowMs - finishedMs;

  if (diffMs < 60_000) {
    return justNowLabel;
  }
  if (diffMs < 3_600_000) {
    const mins = Math.floor(diffMs / 60_000);
    return `${mins}m ago`;
  }

  const dayDiff = getLocalCalendarDayDiff(finishedMs, nowMs);
  if (dayDiff <= 0) {
    const hours = Math.max(1, Math.floor(diffMs / 3_600_000));
    return `${hours}h ago`;
  }
  if (dayDiff === 1) {
    return yesterdayLabel;
  }
  if (dayDiff < 7) {
    return `${dayDiff}d ago`;
  }

  const finishedDate = new Date(finishedMs);
  const nowDate = new Date(nowMs);
  const sameYear = finishedDate.getFullYear() === nowDate.getFullYear();
  try {
    return new Intl.DateTimeFormat(options?.locale, {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    }).format(finishedDate);
  } catch {
    return finishedDate.toLocaleDateString();
  }
}

export function formatShortLocalizedTime(
  timestampMs: number,
  nowMs: number,
  locale?: string,
): string {
  const date = new Date(timestampMs);
  const nowDate = new Date(nowMs);
  const isToday = getLocalCalendarDayDiff(timestampMs, nowMs) === 0;
  const sameYear = date.getFullYear() === nowDate.getFullYear();

  try {
    if (isToday) {
      return new Intl.DateTimeFormat(locale, {
        hour: "numeric",
        minute: "2-digit",
      }).format(date);
    }
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    return date.toLocaleTimeString();
  }
}

export function resolveWorkstreamStartMs(
  ws: CaptainWorkstreamSummary,
  isQueued: boolean,
): number | null {
  if (isQueued) {
    return (
      parseWorkstreamTimestampMs(ws.queuedAt) ??
      parseWorkstreamTimestampMs(ws.startedAt) ??
      parseWorkstreamTimestampMs(ws.createdAt)
    );
  }
  return (
    parseWorkstreamTimestampMs(ws.startedAt) ??
    parseWorkstreamTimestampMs(ws.createdAt)
  );
}

export function resolveWorkstreamCompletedMs(
  ws: CaptainWorkstreamSummary,
): number | null {
  return (
    parseWorkstreamTimestampMs(ws.completedAt) ??
    parseWorkstreamTimestampMs(ws.updatedAt) ??
    parseWorkstreamTimestampMs(ws.dismissedAt) ??
    parseWorkstreamTimestampMs(ws.createdAt)
  );
}

export interface WorkstreamTimingDisplay {
  /** Compact inline text shown on line 2 (e.g. `2m 14s` or `4m · 3m ago`). */
  inlineText: string;
  /** Compact duration text for the inline duration slot (e.g. `2m 14s` live, `4m` completed, or `null` when unavailable). */
  durationText: string | null;
  /** Exact duration text including seconds (used in hover tooltips, e.g. `4m 12s`). */
  exactDurationText: string | null;
  /** Relative finished timestamp for completed/settled items (e.g. `3m ago`, `Yesterday`), or `null` for live active items. */
  relativeText: string | null;
  /** Detailed hover tooltip text (e.g. `Started: 10:42 · Finished: 10:46 · Duration: 4m 12s`). */
  tooltip: string;
}

export function getWorkstreamTimingDisplay(
  ws: CaptainWorkstreamSummary,
  options: {
    isActiveLive: boolean;
    nowMs: number;
    locale?: string;
    labels?: WorkstreamTimingLabels;
  },
): WorkstreamTimingDisplay | null {
  const { isActiveLive, nowMs, locale } = options;
  const labels: Required<WorkstreamTimingLabels> = {
    ...DEFAULT_LABELS,
    ...options.labels,
  };

  if (isActiveLive) {
    const startMs = resolveWorkstreamStartMs(ws, Boolean(ws.isQueued));
    if (startMs === null) return null;
    const elapsedMs = Math.max(0, nowMs - startMs);
    const elapsedText =
      formatWorkstreamDuration(elapsedMs, { allowZero: true }) ?? "0s";
    const startedTimeText = formatShortLocalizedTime(startMs, nowMs, locale);
    return {
      inlineText: elapsedText,
      durationText: elapsedText,
      exactDurationText: elapsedText,
      relativeText: null,
      tooltip: `${labels.started(startedTimeText)} · ${labels.elapsed(elapsedText)}`,
    };
  }

  const finishedMs = resolveWorkstreamCompletedMs(ws);
  if (finishedMs === null) return null;
  const startMs = resolveWorkstreamStartMs(ws, false);
  const rawDurationMs =
    startMs !== null && finishedMs > startMs ? finishedMs - startMs : null;
  const durationText =
    rawDurationMs !== null
      ? formatWorkstreamDuration(rawDurationMs, {
          allowZero: false,
          compact: true,
        })
      : null;
  const exactDurationText =
    rawDurationMs !== null
      ? formatWorkstreamDuration(rawDurationMs, { allowZero: false })
      : null;

  const relativeText = formatRelativeFinishedTime(finishedMs, nowMs, {
    locale,
    justNowLabel: labels.justNow,
    yesterdayLabel: labels.yesterday,
  });

  const inlineText = durationText
    ? `${durationText} · ${relativeText}`
    : relativeText;

  const tooltipParts: string[] = [];
  if (startMs !== null) {
    tooltipParts.push(
      labels.started(formatShortLocalizedTime(startMs, nowMs, locale)),
    );
  }
  tooltipParts.push(
    labels.finished(formatShortLocalizedTime(finishedMs, nowMs, locale)),
  );
  if (exactDurationText) {
    tooltipParts.push(labels.duration(exactDurationText));
  }

  return {
    inlineText,
    durationText,
    exactDurationText,
    relativeText,
    tooltip: tooltipParts.join(" · "),
  };
}

export interface CompletedWorkstreamGroup {
  key: CompletedDateGroupKey;
  items: CaptainWorkstreamSummary[];
}

export function sortCompletedWorkstreamsDesc(
  workstreams: CaptainWorkstreamSummary[],
): CaptainWorkstreamSummary[] {
  return [...workstreams].sort((a, b) => {
    const bMs = resolveWorkstreamCompletedMs(b) ?? 0;
    const aMs = resolveWorkstreamCompletedMs(a) ?? 0;
    if (bMs !== aMs) return bMs - aMs;
    return a.sessionId.localeCompare(b.sessionId);
  });
}

export function groupCompletedWorkstreams(
  workstreams: CaptainWorkstreamSummary[],
  nowMs: number,
): CompletedWorkstreamGroup[] {
  const buckets: Record<CompletedDateGroupKey, CaptainWorkstreamSummary[]> = {
    today: [],
    yesterday: [],
    earlier: [],
  };

  for (const ws of workstreams) {
    const ts = resolveWorkstreamCompletedMs(ws);
    const groupKey: CompletedDateGroupKey =
      ts !== null ? getCompletedDateGroup(ts, nowMs) : "earlier";
    buckets[groupKey].push(ws);
  }

  const order: CompletedDateGroupKey[] = ["today", "yesterday", "earlier"];
  return order
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, items: buckets[key] }));
}
