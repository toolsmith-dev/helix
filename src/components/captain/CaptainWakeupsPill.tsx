import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Repeat,
  Terminal,
  Timer,
  X,
} from "lucide-react";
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

export function formatRelativeCountdownCompact(
  fireAtIso: string,
  nowMs: number,
): string {
  const targetMs = Date.parse(fireAtIso);
  if (Number.isNaN(targetMs)) return "--";
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return "0s";
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    const remMins = mins % 60;
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatIntervalCompact(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  const mins = Math.floor(seconds / 60);
  const remSec = seconds % 60;
  return `${mins}m ${remSec}s`;
}

export const MAX_WAKEUP_TITLE_CHARS = 64;

const MIN_WAKEUP_TITLE_CLAUSE_CHARS = 18;
const WAKEUP_TITLE_BOUNDARY_PATTERN =
  /[.!?](?:\s|$)|;|:|\s[\u2014\u2013-]\s|\s(?:and|after|before|until|unless|once|when|so|then|for)\s/gi;

export function deriveWakeupShortTitle(
  reason: string,
  maxChars: number = MAX_WAKEUP_TITLE_CHARS,
): string {
  const normalized = (reason ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  for (const match of normalized.matchAll(WAKEUP_TITLE_BOUNDARY_PATTERN)) {
    const clause = normalized
      .slice(0, match.index ?? 0)
      .replace(/[\s.;:,!?-]+$/, "")
      .trim();
    if (
      clause.length >= MIN_WAKEUP_TITLE_CLAUSE_CHARS &&
      clause.length <= maxChars
    ) {
      return clause;
    }
  }
  let candidate = normalized.replace(/[\s.;:,!?-]+$/, "").trim();
  if (!candidate) candidate = normalized;
  if (candidate.length <= maxChars) return candidate;
  const sliced = candidate.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = sliced.lastIndexOf(" ");
  const trimmed =
    lastSpace > Math.floor(maxChars * 0.5)
      ? sliced.slice(0, lastSpace)
      : sliced;
  return `${trimmed.trimEnd()}…`;
}

function formatLocalFireTimeShort(fireAtIso: string): string {
  const parsed = new Date(fireAtIso);
  if (Number.isNaN(parsed.getTime())) return fireAtIso;
  try {
    return parsed.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return parsed.toISOString();
  }
}

function formatLocalFireDateTime(fireAtIso: string): string {
  const parsed = new Date(fireAtIso);
  if (Number.isNaN(parsed.getTime())) return fireAtIso;
  try {
    return parsed.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return parsed.toISOString();
  }
}

const POPOVER_WIDTH = 440;
const PREVIEW_WIDTH = 288;
const COPIED_RESET_MS = 1600;

export default function CaptainWakeupsPill({
  wakeups,
  onCancel,
  className,
}: CaptainWakeupsPillProps) {
  const { t } = useTranslation(["captain", "common"]);
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [cancelErrorIds, setCancelErrorIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef(false);
  const openViaKeyboardRef = useRef(false);
  const copyResetTimerRef = useRef<number | null>(null);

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

  const hasWakeups = sortedWakeups.length > 0;
  const showPreview = hovered && !open && hasWakeups;

  const popoverPosition = useAnchoredPopoverPosition({
    open,
    anchorRef: triggerRef,
    popoverRef,
    preferredWidth: POPOVER_WIDTH,
    align: "end",
    offset: 6,
    margin: 8,
  });

  const previewPosition = useAnchoredPopoverPosition({
    open: showPreview,
    anchorRef: triggerRef,
    popoverRef: previewRef,
    preferredWidth: PREVIEW_WIDTH,
    align: "end",
    offset: 6,
    margin: 8,
  });

  const nextTargetMs = hasWakeups
    ? Date.parse(sortedWakeups[0].fireAt)
    : Number.NaN;
  const showsSeconds =
    open ||
    (Number.isFinite(nextTargetMs) && nextTargetMs - nowMs < 5 * 60 * 1000);

  useEffect(() => {
    if (!hasWakeups) {
      setOpen(false);
      return;
    }
    setNowMs(Date.now());
    const intervalMs = showsSeconds ? 1000 : 15000;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [hasWakeups, showsSeconds]);

  const closePopover = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus;
    setOpen(false);
  }, []);

  // Keyboard activation moves focus to the first wakeup row; pointer/touch
  // activation focuses the dialog container so no row shows a focus ring.
  useEffect(() => {
    if (!open) return;
    const popover = popoverRef.current;
    const openedViaKeyboard = openViaKeyboardRef.current;
    openViaKeyboardRef.current = false;
    if (openedViaKeyboard) {
      const firstToggle = popover?.querySelector<HTMLButtonElement>(
        "[data-wakeup-toggle]",
      );
      (firstToggle ?? popover)?.focus();
    } else {
      popover?.focus();
    }
  }, [open]);

  // Restore focus to the trigger pill when the dialog closes (unless the pill
  // itself is unmounting because the last wakeup was cancelled).
  useEffect(() => {
    if (open) return;
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [open]);

  // Reset transient row state once the popover is closed.
  useEffect(() => {
    if (open) return;
    setExpandedIds((prev) => (prev.size === 0 ? prev : new Set()));
    setCancelErrorIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, [open]);

  useEffect(() => () => {
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !containerRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        closePopover(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePopover(true);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, closePopover]);

  if (!hasWakeups) {
    return null;
  }

  const nextWakeup = sortedWakeups[0];
  const nextCountdown = formatRelativeCountdown(nextWakeup.fireAt, nowMs);
  const nextCompactCountdown = formatRelativeCountdownCompact(
    nextWakeup.fireAt,
    nowMs,
  );
  const nextShortTitle = deriveWakeupShortTitle(nextWakeup.reason);
  const count = sortedWakeups.length;
  const conditionalCount = sortedWakeups.filter(isConditionalWakeup).length;
  const nextIsConditional = isConditionalWakeup(nextWakeup);
  const nextCheckProgress = nextIsConditional
    ? formatCheckProgress(nextWakeup.checkCount, nextWakeup.maxChecks)
    : null;
  const nextIsFailing =
    typeof nextWakeup.lastCheckExitCode === "number" &&
    nextWakeup.lastCheckExitCode !== 0;
  const nextHasStderr =
    typeof nextWakeup.lastCheckStderr === "string" &&
    nextWakeup.lastCheckStderr.trim().length > 0;
  const hasFailingCheck = sortedWakeups.some(
    (wakeup) =>
      typeof wakeup.lastCheckExitCode === "number" &&
      wakeup.lastCheckExitCode !== 0,
  );

  const baseAriaLabel =
    count === 1
      ? nextIsConditional
        ? `1 conditional Captain wakeup (${nextCountdown}, ${nextCheckProgress} checks)`
        : `1 scheduled Captain wakeup (${nextCountdown})`
      : conditionalCount > 0
        ? `${count} scheduled Captain wakeups (${conditionalCount} conditional, next ${nextCountdown})`
        : `${count} scheduled Captain wakeups (next ${nextCountdown})`;
  const pillAriaLabel = hasFailingCheck
    ? `${baseAriaLabel}, pre-check failing`
    : baseAriaLabel;

  const handleTriggerClick = () => {
    if (open) {
      closePopover(false);
    } else {
      setOpen(true);
    }
  };

  const scrollWakeupIntoView = (wakeupId: string) => {
    window.requestAnimationFrame(() => {
      const popover = popoverRef.current;
      const list = popover?.querySelector<HTMLElement>(
        '[data-testid="captain-wakeups-list"]',
      );
      const item = popover?.querySelector<HTMLElement>(
        `[data-testid="captain-wakeup-item-${wakeupId}"]`,
      );
      if (!list || !item) return;
      const listRect = list.getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      if (itemRect.height >= listRect.height) {
        list.scrollTop += itemRect.top - listRect.top;
      } else if (itemRect.bottom > listRect.bottom) {
        list.scrollTop += itemRect.bottom - listRect.bottom;
      } else if (itemRect.top < listRect.top) {
        list.scrollTop += itemRect.top - listRect.top;
      }
    });
  };

  const toggleExpanded = (wakeupId: string) => {
    const willExpand = !expandedIds.has(wakeupId);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(wakeupId)) {
        next.delete(wakeupId);
      } else {
        next.add(wakeupId);
      }
      return next;
    });
    if (willExpand) {
      scrollWakeupIntoView(wakeupId);
    }
  };

  const handleCancelClick = async (wakeupId: string) => {
    setCancelErrorIds((prev) => {
      if (!prev.has(wakeupId)) return prev;
      const next = new Set(prev);
      next.delete(wakeupId);
      return next;
    });
    setCancellingIds((prev) => {
      const next = new Set(prev);
      next.add(wakeupId);
      return next;
    });
    try {
      await onCancel(wakeupId);
    } catch {
      setCancelErrorIds((prev) => {
        const next = new Set(prev);
        next.add(wakeupId);
        return next;
      });
    } finally {
      setCancellingIds((prev) => {
        if (!prev.has(wakeupId)) return prev;
        const next = new Set(prev);
        next.delete(wakeupId);
        return next;
      });
    }
  };

  const handleCopyCommand = async (wakeupId: string, command: string) => {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(command);
    } catch {
      return;
    }
    setCopiedId(wakeupId);
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = window.setTimeout(() => {
      setCopiedId((prev) => (prev === wakeupId ? null : prev));
      copyResetTimerRef.current = null;
    }, COPIED_RESET_MS);
  };

  const handlePopoverKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const popover = popoverRef.current;
    if (!popover) return;
    const focusables = Array.from(
      popover.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([hidden]), [href], input:not([disabled]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.getAttribute("aria-hidden") !== "true");
    if (focusables.length === 0) {
      event.preventDefault();
      popover.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    const activeInside = Boolean(active && popover.contains(active));
    if (event.shiftKey) {
      if (!activeInside || active === first || active === popover) {
        event.preventDefault();
        last.focus();
      }
    } else if (!activeInside || active === last || active === popover) {
      event.preventDefault();
      first.focus();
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
        aria-label={pillAriaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onBlur={() => setHovered(false)}
        onPointerDown={() => {
          openViaKeyboardRef.current = false;
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            openViaKeyboardRef.current = true;
          }
        }}
        onClick={handleTriggerClick}
        className={cn(
          "inline-flex items-center gap-1 sm:gap-1.5 h-7 px-1.5 sm:px-2 rounded-md border text-xs font-medium transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          open
            ? "border-primary/45 bg-primary/15 text-primary"
            : hasFailingCheck
              ? "border-warning/45 bg-warning/10 text-foreground hover:bg-warning/15"
              : "border-border/80 bg-muted/40 hover:bg-accent text-foreground/85 hover:text-foreground",
        )}
      >
        <Timer
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            open
              ? "text-primary"
              : hasFailingCheck
                ? "text-warning"
                : "text-info",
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
            className="hidden md:inline-flex items-center gap-0.5 tabular-nums text-[10.5px] px-1 rounded bg-success/12 text-success border border-success/25"
          >
            <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            <span>{nextCheckProgress}</span>
          </span>
        )}
        {hasFailingCheck && (
          <span
            data-testid="captain-wakeups-warning"
            className="inline-flex items-center shrink-0 text-warning"
            aria-hidden="true"
          >
            <AlertTriangle className="h-3 w-3 shrink-0" />
          </span>
        )}
        <span
          data-testid="captain-wakeups-countdown-compact"
          className={cn(
            "sm:hidden text-[11px] tabular-nums",
            open ? "text-primary" : "text-muted-foreground",
          )}
        >
          {nextCompactCountdown}
        </span>
        <span
          data-testid="captain-wakeups-countdown"
          className={cn(
            "hidden sm:inline text-[11px] tabular-nums",
            open ? "text-primary" : "text-muted-foreground",
          )}
        >
          {nextCountdown}
        </span>
        <ChevronDown
          data-testid="captain-wakeups-chevron"
          className={cn(
            "h-3 w-3 shrink-0 transition-transform",
            open && "rotate-180",
            open
              ? "text-primary"
              : hasFailingCheck
                ? "text-warning"
                : "text-muted-foreground",
          )}
          aria-hidden="true"
        />
      </button>

      {showPreview &&
        createPortal(
          <div
            ref={previewRef}
            role="tooltip"
            data-testid="captain-wakeups-preview"
            style={{
              position: "fixed",
              left: previewPosition?.left ?? 8,
              width: previewPosition?.width ?? PREVIEW_WIDTH,
              ...(previewPosition?.top !== undefined
                ? { top: previewPosition.top }
                : previewPosition?.bottom !== undefined
                  ? { bottom: previewPosition.bottom }
                  : { top: 8 }),
            }}
            className="pointer-events-none z-[85] rounded-md border border-border bg-popover px-2.5 py-2 text-popover-foreground shadow-xl ring-1 ring-foreground/10"
          >
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              <Timer className="h-3 w-3 text-info shrink-0" aria-hidden="true" />
              <span>{t("captain:wakeups.nextUp")}</span>
              <span
                data-testid="captain-wakeups-preview-countdown"
                className="ml-auto normal-case tracking-normal font-medium text-info tabular-nums"
              >
                {nextCountdown}
              </span>
            </div>
            <p className="mt-1 text-xs font-medium leading-snug text-foreground break-words">
              {nextShortTitle}
            </p>
            {(nextIsFailing || (nextIsConditional && nextCheckProgress)) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px]">
                {nextIsFailing && (
                  <span className="inline-flex items-center gap-0.5 rounded border border-warning/35 bg-warning/12 px-1 py-0 font-semibold text-warning tabular-nums">
                    <AlertTriangle
                      className="h-2.5 w-2.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>exit {nextWakeup.lastCheckExitCode}</span>
                  </span>
                )}
                {nextIsConditional && nextCheckProgress && (
                  <span className="inline-flex items-center gap-0.5 rounded border border-success/25 bg-success/12 px-1 py-0 font-medium text-success tabular-nums">
                    <Terminal
                      className="h-2.5 w-2.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {t("captain:wakeups.preCheck", {
                        progress: nextCheckProgress,
                      })}
                    </span>
                  </span>
                )}
                {nextHasStderr && nextIsFailing && (
                  <span className="inline-flex items-center gap-0.5 rounded border border-warning/35 bg-warning/12 px-1 py-0 font-medium text-warning">
                    <AlertTriangle
                      className="h-2.5 w-2.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t("captain:wakeups.errorOutput")}</span>
                  </span>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t("captain:wakeups.popoverAria")}
            data-testid="captain-wakeups-popover"
            tabIndex={-1}
            onKeyDown={handlePopoverKeyDown}
            style={{
              position: "fixed",
              left: popoverPosition?.left ?? 8,
              width: popoverPosition?.width ?? POPOVER_WIDTH,
              maxHeight: popoverPosition?.maxHeight,
              ...(popoverPosition?.top !== undefined
                ? { top: popoverPosition.top }
                : popoverPosition?.bottom !== undefined
                  ? { bottom: popoverPosition.bottom }
                  : { top: 8 }),
            }}
            className="z-[90] flex flex-col rounded-lg border border-border bg-popover text-popover-foreground shadow-2xl ring-1 ring-foreground/15 overflow-hidden max-w-[calc(100vw-16px)] focus-visible:outline-none"
          >
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/70 bg-muted/30 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Timer
                    className="h-3.5 w-3.5 text-info shrink-0"
                    aria-hidden="true"
                  />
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
                data-testid="captain-wakeups-close"
                onClick={() => closePopover(true)}
                aria-label={t("captain:wakeups.closeAria")}
                className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <ul
              data-testid="captain-wakeups-list"
              className="divide-y divide-border/60 min-h-0 flex-1 overflow-y-auto max-h-[min(520px,70vh)]"
            >
              {sortedWakeups.map((wakeup) => {
                const isCancelling = cancellingIds.has(wakeup.id);
                const hasCancelError = cancelErrorIds.has(wakeup.id);
                const isExpanded = expandedIds.has(wakeup.id);
                const shortTitle = deriveWakeupShortTitle(wakeup.reason);
                const relative = formatRelativeCountdown(wakeup.fireAt, nowMs);
                const localTimeShort = formatLocalFireTimeShort(wakeup.fireAt);
                const localTimeLong = formatLocalFireDateTime(wakeup.fireAt);
                const hasRecurrence =
                  typeof wakeup.intervalSeconds === "number" &&
                  wakeup.intervalSeconds > 0;
                const conditional = isConditionalWakeup(wakeup);
                const heartbeat = isHeartbeatWakeup(wakeup);
                const checkProgress = conditional
                  ? formatCheckProgress(wakeup.checkCount, wakeup.maxChecks)
                  : null;
                const wakeOnLabel = conditional
                  ? formatWakeOnLabel(wakeup.wakeOn)
                  : null;
                const hasLastExit =
                  typeof wakeup.lastCheckExitCode === "number";
                const isFailingExit =
                  hasLastExit && wakeup.lastCheckExitCode !== 0;
                const rawLastStderr =
                  typeof wakeup.lastCheckStderr === "string"
                    ? wakeup.lastCheckStderr.trim()
                    : "";
                const detailsId = `captain-wakeup-details-${wakeup.id}`;
                return (
                  <li
                    key={wakeup.id}
                    data-testid={`captain-wakeup-item-${wakeup.id}`}
                    className={cn(
                      "text-xs transition-colors",
                      isExpanded ? "bg-muted/20" : "hover:bg-muted/25",
                    )}
                  >
                    <div className="px-3 py-2">
                      <button
                        type="button"
                        data-wakeup-toggle="true"
                        data-testid={`captain-wakeup-toggle-${wakeup.id}`}
                        aria-expanded={isExpanded}
                        aria-controls={detailsId}
                        aria-label={
                          isExpanded
                            ? t("captain:wakeups.collapseAria", {
                                title: shortTitle,
                              })
                            : t("captain:wakeups.expandAria", {
                                title: shortTitle,
                              })
                        }
                        onClick={() => toggleExpanded(wakeup.id)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            toggleExpanded(wakeup.id);
                          }
                        }}
                        className="flex w-full min-w-0 items-center gap-1.5 text-left rounded -mx-1 px-1 py-0.5 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset transition-colors cursor-pointer"
                      >
                        {isExpanded ? (
                          <ChevronDown
                            className="h-3 w-3 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        ) : (
                          <ChevronRight
                            className="h-3 w-3 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                        )}
                        <span
                          data-testid={`captain-wakeup-title-${wakeup.id}`}
                          className="min-w-0 truncate text-[12px] font-medium text-foreground"
                        >
                          {shortTitle}
                        </span>
                      </button>
                      <div className="mt-1 ml-[18px] flex items-center gap-2 min-w-0">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10.5px] text-muted-foreground">
                          <span
                            data-testid={`captain-wakeup-countdown-${wakeup.id}`}
                            className="font-medium text-info tabular-nums"
                          >
                            {relative}
                          </span>
                          <span aria-hidden="true" className="opacity-50">
                            ·
                          </span>
                          <span className="tabular-nums">{localTimeShort}</span>
                          {hasRecurrence && (
                            <span
                              data-testid={`captain-wakeup-recurrence-${wakeup.id}`}
                              className="inline-flex items-center gap-0.5 rounded bg-muted px-1 py-0 text-[10px] tabular-nums"
                            >
                              <Repeat
                                className="h-2.5 w-2.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                {t("captain:wakeups.everyInterval", {
                                  interval: formatIntervalCompact(
                                    wakeup.intervalSeconds!,
                                  ),
                                })}
                              </span>
                            </span>
                          )}
                          {conditional && checkProgress && (
                            <span
                              data-testid={`captain-wakeup-checks-${wakeup.id}`}
                              className="inline-flex items-center gap-0.5 rounded border border-success/25 bg-success/12 px-1 py-0 font-medium text-success tabular-nums"
                            >
                              <Terminal
                                className="h-2.5 w-2.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span>{checkProgress}</span>
                            </span>
                          )}
                          {heartbeat && (
                            <span
                              data-testid={`captain-wakeup-heartbeat-${wakeup.id}`}
                              className="inline-flex items-center rounded border border-info/25 bg-info/12 px-1 py-0 text-[10px] text-info"
                            >
                              {t("captain:wakeups.heartbeat")}
                            </span>
                          )}
                          {isFailingExit && (
                            <span
                              data-testid={`captain-wakeup-last-exit-${wakeup.id}`}
                              className="inline-flex items-center gap-0.5 rounded border border-warning/35 bg-warning/12 px-1 py-0 font-semibold text-warning tabular-nums"
                            >
                              <AlertTriangle
                                className="h-2.5 w-2.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                exit {wakeup.lastCheckExitCode}
                              </span>
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={isCancelling}
                          data-testid={`captain-wakeup-cancel-${wakeup.id}`}
                          aria-label={t("captain:wakeups.cancelAria", {
                            title: shortTitle,
                          })}
                          onClick={() => void handleCancelClick(wakeup.id)}
                          className="inline-flex shrink-0 items-center gap-1 px-2 py-1 rounded-md border border-border/80 bg-background/80 text-[11px] font-medium text-muted-foreground hover:text-destructive hover:border-destructive/40 hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                        >
                          {isCancelling ? (
                            <>
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                              <span>{t("captain:wakeups.cancelling")}</span>
                            </>
                          ) : (
                            <span>{t("common:actions.cancel")}</span>
                          )}
                        </button>
                      </div>
                    </div>

                    {hasCancelError && (
                      <div
                        data-testid={`captain-wakeup-cancel-error-${wakeup.id}`}
                        role="alert"
                        className="px-3 pb-2 ml-[18px] flex items-start gap-1.5 text-[10.5px] text-danger"
                      >
                        <AlertTriangle
                          className="h-3 w-3 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                        <span>{t("captain:wakeups.cancelFailed")}</span>
                      </div>
                    )}

                    {isExpanded && (
                      <div
                        id={detailsId}
                        data-testid={`captain-wakeup-details-${wakeup.id}`}
                        className="ml-[28px] mr-3 mb-3 mt-0.5 space-y-2 border-l border-border/70 pl-2.5 pb-0.5"
                      >
                        <p
                          data-testid={`captain-wakeup-reason-${wakeup.id}`}
                          className="text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words"
                        >
                          {wakeup.reason}
                        </p>

                        {conditional && (
                          <div
                            data-testid={`captain-wakeup-condition-${wakeup.id}`}
                            className="space-y-1.5"
                          >
                            <div className="rounded border border-border/60 bg-muted/50">
                              <div className="flex items-center justify-between gap-2 px-1.5 pt-1 pb-0.5">
                                <span className="text-[10px] font-medium text-muted-foreground">
                                  {t("captain:wakeups.checkCommandLabel")}
                                </span>
                                <button
                                  type="button"
                                  data-testid={`captain-wakeup-copy-command-${wakeup.id}`}
                                  aria-label={t(
                                    "captain:wakeups.copyCommandAria",
                                  )}
                                  onClick={() =>
                                    void handleCopyCommand(
                                      wakeup.id,
                                      wakeup.checkCommand!.trim(),
                                    )
                                  }
                                  className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                                >
                                  {copiedId === wakeup.id ? (
                                    <Check
                                      className="h-3 w-3 text-success"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy
                                      className="h-3 w-3"
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span>
                                    {copiedId === wakeup.id
                                      ? t("common:actions.copied")
                                      : t("common:actions.copy")}
                                  </span>
                                </button>
                              </div>
                              <code
                                data-testid={`captain-wakeup-command-${wakeup.id}`}
                                className="block font-mono text-[10.5px] leading-snug text-foreground/90 px-1.5 pb-1.5 whitespace-pre-wrap [overflow-wrap:anywhere]"
                              >
                                $ {wakeup.checkCommand!.trim()}
                              </code>
                            </div>

                            {rawLastStderr && (
                              <div
                                data-testid={`captain-wakeup-last-stderr-${wakeup.id}`}
                                className="flex items-start gap-1.5 rounded border border-warning/30 bg-warning/10 px-2 py-1.5 text-[10.5px]"
                              >
                                <AlertTriangle
                                  className="h-3 w-3 shrink-0 mt-0.5 text-warning"
                                  aria-hidden="true"
                                />
                                <pre className="min-w-0 flex-1 font-mono whitespace-pre-wrap break-words text-warning max-h-44 overflow-y-auto">
                                  {rawLastStderr}
                                </pre>
                              </div>
                            )}
                          </div>
                        )}

                        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-[10.5px] leading-snug">
                          {conditional && wakeOnLabel && (
                            <>
                              <dt className="text-muted-foreground">
                                {t("captain:wakeups.wakeOnLabel")}
                              </dt>
                              <dd
                                data-testid={`captain-wakeup-wakeon-${wakeup.id}`}
                                className="text-foreground/90"
                              >
                                {wakeOnLabel}
                              </dd>
                            </>
                          )}
                          {hasLastExit && !isFailingExit && (
                            <>
                              <dt className="text-muted-foreground">
                                {t("captain:wakeups.lastExitLabel")}
                              </dt>
                              <dd
                                data-testid={`captain-wakeup-exit-${wakeup.id}`}
                                className="tabular-nums text-foreground/90"
                              >
                                exit {wakeup.lastCheckExitCode}
                              </dd>
                            </>
                          )}
                          {hasRecurrence && (
                            <>
                              <dt className="text-muted-foreground">
                                {t("captain:wakeups.intervalLabel")}
                              </dt>
                              <dd
                                data-testid={`captain-wakeup-schedule-${wakeup.id}`}
                                className="text-foreground/90 tabular-nums"
                              >
                                {t("captain:wakeups.everyInterval", {
                                  interval: formatIntervalCompact(
                                    wakeup.intervalSeconds!,
                                  ),
                                })}
                                {typeof wakeup.maxFires === "number"
                                  ? ` · ${wakeup.fireCount}/${wakeup.maxFires}`
                                  : wakeup.fireCount > 0
                                    ? ` · ${t("captain:wakeups.firedCount", {
                                        count: wakeup.fireCount,
                                      })}`
                                    : ""}
                              </dd>
                            </>
                          )}
                          <dt className="text-muted-foreground">
                            {t("captain:wakeups.fireAtLabel")}
                          </dt>
                          <dd
                            data-testid={`captain-wakeup-fire-time-${wakeup.id}`}
                            className="text-foreground/90 tabular-nums"
                          >
                            {localTimeLong}
                            <span className="ml-1 text-muted-foreground">
                              ({relative})
                            </span>
                          </dd>
                          {wakeup.dedupeKey && (
                            <>
                              <dt className="text-muted-foreground">
                                {t("captain:wakeups.dedupeLabel")}
                              </dt>
                              <dd
                                data-testid={`captain-wakeup-dedupe-${wakeup.id}`}
                                className="font-mono text-[10px] text-foreground/85 [overflow-wrap:anywhere]"
                              >
                                {wakeup.dedupeKey}
                              </dd>
                            </>
                          )}
                        </dl>
                      </div>
                    )}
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
