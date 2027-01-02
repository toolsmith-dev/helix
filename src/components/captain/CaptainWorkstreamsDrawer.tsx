import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  GitBranch,
  GitFork,
  GitMerge,
  MessageSquarePlus,
  MoreVertical,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Timer,
  X,
} from "lucide-react";
import type {
  CaptainWorkstreamState,
  CaptainWorkstreamSummary,
} from "../../types";
import { cn } from "../../lib/utils";
import { formatWorkstreamClipboardRef } from "../../utils/captainWorkstreamRefs";
import { stripMarkdown } from "../../utils/stripMarkdown";
import {
  getWorkstreamTimingDisplay,
  groupCompletedWorkstreams,
  sortCompletedWorkstreamsDesc,
  type WorkstreamTimingLabels,
} from "../../utils/workstreamTiming";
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

function resolveStopConfirmFocusTarget(
  trigger: HTMLButtonElement | null,
  fallbackTarget: HTMLElement | null,
): HTMLElement | null {
  // Inline quick-action triggers are hover/focus-only: once the modal moves
  // focus into itself the trigger becomes display:none (zero client rects)
  // and can no longer receive focus. Only restore to the trigger when it is
  // connected and rendered; otherwise restore to the card's always-visible
  // overflow menu trigger (or the card itself) captured when the modal opened.
  if (trigger?.isConnected && trigger.getClientRects().length > 0) {
    return trigger;
  }
  return fallbackTarget?.isConnected ? fallbackTarget : null;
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
    const card = previousFocus?.closest<HTMLElement>('[role="button"]');
    const fallbackFocus =
      card?.querySelector<HTMLElement>(
        '[data-testid^="captain-workstream-menu-trigger-"]',
      ) ??
      card ??
      null;
    cancelButtonRef.current?.focus();
    return () => {
      resolveStopConfirmFocusTarget(previousFocus, fallbackFocus)?.focus();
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

interface OpenMenuState {
  sessionId: string;
  isDismissed: boolean;
  trigger: HTMLButtonElement;
  left: number;
  top?: number;
  bottom?: number;
}

interface CaptainWorkstreamsDrawerProps {
  workstreams: CaptainWorkstreamSummary[];
  loading?: boolean;
  onOpenSession: (sessionId: string) => void;
  onReferenceWorkstream?: (workstream: CaptainWorkstreamSummary) => void;
  onCancelWorkstream?: (sessionId: string) => void;
  onDismissWorkstream?: (sessionId: string) => void;
  onRestoreWorkstream?: (sessionId: string) => void;
  onMarkWorkstreamMerged?: (sessionId: string) => void | Promise<void>;
  onReopenWorkstream?: (sessionId: string) => void | Promise<void>;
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
  if (normalized === "awaiting_approval" || normalized === "awaiting_gate") {
    return "needs_you";
  }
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
  const explicit = ws.workstreamStatus?.trim().toLowerCase();
  // Explicit merged beats derived needs_you/running/failed just like the backend
  // derivation, so the workstream classifies as Done/Merged after "Mark done" or
  // merged-PR auto-reconciliation even if pending flags or active runs remain.
  if (explicit === "merged") return "merged";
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
  if (explicit === "failed" || teamworkFallback === "failed") return "failed";
  if (explicit === "ready") return "ready";
  return "idle";
}

export type WorkstreamFilterKey =
  | "needs_you"
  | "failed"
  | "running"
  | "watching"
  | "queued"
  | "ready"
  | "idle"
  | "merged";

const DEFAULT_WORKSTREAM_FILTERS: Record<WorkstreamFilterKey, boolean> = {
  needs_you: true,
  failed: true,
  running: true,
  watching: true,
  queued: true,
  ready: true,
  idle: true,
  merged: false,
};

export const WORKSTREAM_FILTERS_STORAGE_KEY =
  "helix_captain_workstreams_filters";

export function loadStoredWorkstreamFilters(): Record<
  WorkstreamFilterKey,
  boolean
> {
  try {
    const raw = window.localStorage.getItem(WORKSTREAM_FILTERS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WORKSTREAM_FILTERS };
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { ...DEFAULT_WORKSTREAM_FILTERS };
    }
    const stored = parsed as Record<string, unknown>;
    const filters: Record<WorkstreamFilterKey, boolean> = {
      ...DEFAULT_WORKSTREAM_FILTERS,
    };
    for (const key of Object.keys(filters) as WorkstreamFilterKey[]) {
      const value = stored[key];
      if (typeof value === "boolean") {
        filters[key] = value;
      }
    }
    return filters;
  } catch {
    return { ...DEFAULT_WORKSTREAM_FILTERS };
  }
}

const WORKSTREAM_FILTER_PRIORITY: Record<WorkstreamFilterKey, number> = {
  needs_you: 0,
  failed: 1,
  running: 2,
  watching: 3,
  queued: 4,
  ready: 5,
  idle: 6,
  merged: 7,
};

export function hasActiveWakeup(ws: CaptainWorkstreamSummary): boolean {
  return typeof ws.activeWakeupCount === "number" && ws.activeWakeupCount > 0;
}

export function isLiveWorkstream(ws: CaptainWorkstreamSummary): boolean {
  if (ws.isQueued || ws.isRunning) return true;
  if (ws.completionState?.trim().toLowerCase() === "running") return true;
  return resolveWorkstreamState(ws) === "running";
}

export function isWatchingWorkstream(ws: CaptainWorkstreamSummary): boolean {
  if ((ws.dismissedAt && !hasActiveWakeup(ws)) || ws.isQueued) return false;
  const state = resolveWorkstreamState(ws);
  if (state === "running" || ws.isRunning) return false;
  return hasActiveWakeup(ws);
}

export function resolveWorkstreamFilterKey(
  ws: CaptainWorkstreamSummary,
): WorkstreamFilterKey {
  const explicitMerged = ws.workstreamStatus?.trim().toLowerCase() === "merged";
  if (
    !explicitMerged &&
    ws.isQueued &&
    !ws.hasPendingPermission &&
    !ws.hasPendingQuestion
  ) {
    return "queued";
  }
  const state = resolveWorkstreamState(ws);
  if (
    hasActiveWakeup(ws) &&
    state !== "needs_you" &&
    state !== "failed" &&
    state !== "running"
  ) {
    return "watching";
  }
  return state;
}

export function isActiveNonMergedWorkstream(
  ws: CaptainWorkstreamSummary,
): boolean {
  if (
    ws.dismissedAt &&
    !hasActiveWakeup(ws) &&
    !isLiveWorkstream(ws)
  ) {
    return false;
  }
  return resolveWorkstreamFilterKey(ws) !== "merged";
}

function formatWakeupCountdownText(
  nextWakeupAt: string | null | undefined,
  nowMs: number,
  t: TFunction<"captain">,
): string | null {
  if (!nextWakeupAt) return null;
  const targetMs = Date.parse(nextWakeupAt);
  if (Number.isNaN(targetMs)) return null;
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) {
    return t("workstreams.watching.checking");
  }
  let time: string;
  if (diffSec < 60) {
    time = `${diffSec}s`;
  } else {
    const mins = Math.floor(diffSec / 60);
    const remSec = diffSec % 60;
    if (mins < 60) {
      time = remSec > 0 && mins < 5 ? `${mins}m ${remSec}s` : `${mins}m`;
    } else {
      const hours = Math.floor(mins / 60);
      const remMins = mins % 60;
      if (hours < 24) {
        time = remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
      } else {
        const days = Math.floor(hours / 24);
        const remHours = hours % 24;
        time = remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
      }
    }
  }
  return t("workstreams.watching.inTime", { time });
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

function getTeamworkMeta(
  ws: CaptainWorkstreamSummary,
  t: TFunction<"captain">,
): {
  label: string;
  title: string;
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
  const isWorkflow = Boolean(ws.teamworkWorkflowSlug?.trim());
  const prefix = isWorkflow ? "workstreams.workflow" : "workstreams.teamwork";
  const statusKeys = {
    planning: `${prefix}.planning`,
    running: `${prefix}.running`,
    synthesizing: `${prefix}.synthesizing`,
    awaiting_approval: `${prefix}.awaitingApproval`,
    awaiting_gate: `${prefix}.awaitingGate`,
    failed: `${prefix}.failed`,
    blocked: `${prefix}.blocked`,
    paused: `${prefix}.paused`,
    completed: `${prefix}.completed`,
    cancelled: `${prefix}.cancelled`,
  } as const;

  let label: string;
  if (progress) {
    label = t(`${prefix}.progress`, { progress });
  } else if (normalized in statusKeys) {
    label = t(statusKeys[normalized as keyof typeof statusKeys]);
  } else {
    label = t(`${prefix}.other`, { status: normalized });
  }

  const statusText = normalized.replace(/_/g, " ");
  const title = hasTaskCounts
    ? t(`${prefix}.tooltipWithCounts`, {
        status: statusText,
        completed,
        total: ws.teamworkTotalTasks,
      })
    : t(`${prefix}.tooltip`, { status: statusText });

  return { label, title };
}

function getWorkstreamStatusMeta(
  ws: CaptainWorkstreamSummary,
  t: TFunction<"captain">,
): {
  state: CaptainWorkstreamState;
  label: string;
  tooltip: string;
  dotClassName: string;
  pulse?: boolean;
} {
  const explicitMerged = ws.workstreamStatus?.trim().toLowerCase() === "merged";
  if (
    !explicitMerged &&
    ws.isQueued &&
    !ws.hasPendingPermission &&
    !ws.hasPendingQuestion
  ) {
    const label = t("workstreams.status.queuedWaiting");
    return {
      state: "idle",
      label,
      tooltip: ws.queueReasonDetail ? `${label} — ${ws.queueReasonDetail}` : label,
      dotClassName: "bg-indigo-400 dark:bg-indigo-400",
    };
  }
  const state = resolveWorkstreamState(ws);
  const teamworkNormalized = ws.teamworkStatus?.trim().toLowerCase();
  switch (state) {
    case "running": {
      const label = t("workstreams.status.running");
      return {
        state,
        label,
        tooltip: label,
        dotClassName: "bg-teal-500 dark:bg-teal-400 animate-pulse",
        pulse: true,
      };
    }
    case "needs_you": {
      const isTeamworkApproval =
        teamworkNormalized === "awaiting_approval" &&
        !ws.hasPendingQuestion &&
        !ws.hasPendingPermission;
      const label = isTeamworkApproval
        ? t("workstreams.status.needsApproval")
        : t("workstreams.status.needsYou");
      return {
        state,
        label,
        tooltip: label,
        dotClassName: "bg-amber-500",
      };
    }
    case "ready": {
      const label = t("workstreams.status.ready");
      return {
        state,
        label,
        tooltip: label,
        dotClassName: "bg-emerald-500",
      };
    }
    case "merged": {
      const label = t("workstreams.status.merged");
      return {
        state,
        label,
        tooltip: label,
        dotClassName: "bg-emerald-500/75",
      };
    }
    case "failed": {
      const label = t("workstreams.status.failed");
      return {
        state,
        label,
        tooltip: label,
        dotClassName: "bg-red-500",
      };
    }
    case "idle":
    default: {
      const label = t("workstreams.status.idle");
      return {
        state: "idle",
        label,
        tooltip: label,
        dotClassName: "bg-muted-foreground/50",
      };
    }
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

const MENU_WIDTH_PX = 224;
const ESTIMATED_MENU_HEIGHT_PX = 232;
const COMPLETED_PAGE_SIZE = 20;

type WorkstreamCopyKind = "ref" | "branch" | "worktree";

interface CopiedWorkstreamValue {
  sessionId: string;
  kind: WorkstreamCopyKind;
}

export default function CaptainWorkstreamsDrawer({
  workstreams,
  loading = false,
  onOpenSession,
  onReferenceWorkstream,
  onCancelWorkstream,
  onDismissWorkstream,
  onRestoreWorkstream,
  onMarkWorkstreamMerged,
  onReopenWorkstream,
  onClearCompleted,
  onForceStartWorkstream,
  onRefresh,
  onClose,
}: CaptainWorkstreamsDrawerProps) {
  const { t, i18n } = useTranslation("captain");
  const [showCompleted, setShowCompleted] = useState(false);
  const [visibleCompletedCount, setVisibleCompletedCount] = useState(
    COMPLETED_PAGE_SIZE,
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [copiedValue, setCopiedValue] = useState<CopiedWorkstreamValue | null>(
    null,
  );
  const copyResetTimerRef = useRef<number | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenuState | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  const handleCopyWorkstreamValue = useCallback(
    async (sessionId: string, kind: WorkstreamCopyKind, value: string) => {
      try {
        await navigator.clipboard?.writeText(value);
      } catch {
        // Ignore clipboard permission errors in restricted environments
      }
      setCopiedValue({ sessionId, kind });
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = window.setTimeout(() => {
        copyResetTimerRef.current = null;
        setCopiedValue((prev) =>
          prev && prev.sessionId === sessionId && prev.kind === kind
            ? null
            : prev,
        );
      }, 1500);
    },
    [],
  );

  const handleCopyWorkstreamRef = useCallback(
    async (ws: CaptainWorkstreamSummary) => {
      await handleCopyWorkstreamValue(
        ws.sessionId,
        "ref",
        formatWorkstreamClipboardRef(ws),
      );
    },
    [handleCopyWorkstreamValue],
  );

  const [enabledFilters, setEnabledFilters] = useState<
    Record<WorkstreamFilterKey, boolean>
  >(() => loadStoredWorkstreamFilters());
  const [stopConfirmTarget, setStopConfirmTarget] =
    useState<StopWorkstreamConfirmTarget | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        WORKSTREAM_FILTERS_STORAGE_KEY,
        JSON.stringify(enabledFilters),
      );
    } catch {
      // Ignore quota/privacy-mode storage errors
    }
  }, [enabledFilters]);

  const closeStopConfirm = useCallback(() => {
    setStopConfirmTarget(null);
  }, []);

  const confirmStopWorkstream = useCallback(() => {
    if (stopConfirmTarget && onCancelWorkstream) {
      onCancelWorkstream(stopConfirmTarget.sessionId);
    }
    setStopConfirmTarget(null);
  }, [onCancelWorkstream, stopConfirmTarget]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpenMenu((prev) => {
      if (restoreFocus && prev?.trigger && prev.trigger.isConnected) {
        prev.trigger.focus();
      }
      return null;
    });
  }, []);

  const toggleMenu = useCallback(
    (
      sessionId: string,
      isDismissed: boolean,
      trigger: HTMLButtonElement,
    ) => {
      setOpenMenu((prev) => {
        if (prev?.sessionId === sessionId) {
          return null;
        }
        const rect = trigger.getBoundingClientRect();
        const viewportW =
          typeof window !== "undefined" ? window.innerWidth : 1024;
        const viewportH =
          typeof window !== "undefined" ? window.innerHeight : 768;
        const left = Math.max(
          8,
          Math.min(rect.right - MENU_WIDTH_PX, viewportW - MENU_WIDTH_PX - 8),
        );
        const spaceBelow = viewportH - rect.bottom;
        const openUpward =
          spaceBelow < ESTIMATED_MENU_HEIGHT_PX && rect.top > spaceBelow;
        if (openUpward) {
          return {
            sessionId,
            isDismissed,
            trigger,
            left,
            bottom: Math.max(8, viewportH - rect.top + 4),
          };
        }
        return {
          sessionId,
          isDismissed,
          trigger,
          left,
          top: Math.max(8, Math.min(rect.bottom + 4, viewportH - 8)),
        };
      });
    },
    [],
  );

  // Close overflow menu when the referenced workstream disappears
  useEffect(() => {
    if (!openMenu) return;
    const exists = workstreams.some((w) => w.sessionId === openMenu.sessionId);
    if (!exists) {
      setOpenMenu(null);
    }
  }, [openMenu, workstreams]);

  // Outside click, Escape, scroll, and resize close handlers for overflow menu
  useEffect(() => {
    if (!openMenu) return;

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (openMenu.trigger.contains(target)) return;
      setOpenMenu(null);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeMenu(true);
      }
    };

    const handleViewportChange = () => {
      setOpenMenu(null);
    };

    const scrollEl = scrollContainerRef.current;
    document.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleViewportChange);
    scrollEl?.addEventListener("scroll", handleViewportChange, { passive: true });
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleViewportChange);
      scrollEl?.removeEventListener("scroll", handleViewportChange);
    };
  }, [openMenu, closeMenu]);

  useEffect(() => {
    if (!onClose) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (stopConfirmTarget || openMenu) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, stopConfirmTarget, openMenu]);

  const activeWorkstreams = useMemo(
    () =>
      workstreams.filter(
        (w) => !w.dismissedAt || hasActiveWakeup(w) || isLiveWorkstream(w),
      ),
    [workstreams],
  );
  const dismissedWorkstreams = useMemo(
    () =>
      workstreams.filter(
        (w) =>
          Boolean(w.dismissedAt) &&
          !hasActiveWakeup(w) &&
          !isLiveWorkstream(w),
      ),
    [workstreams],
  );

  const visibleWorkstreams = useMemo(
    () =>
      activeWorkstreams
        .filter((ws) => enabledFilters[resolveWorkstreamFilterKey(ws)])
        .sort(compareWorkstreamsByPriority),
    [activeWorkstreams, enabledFilters],
  );

  const hasLiveActiveWorkstream = useMemo(
    () => activeWorkstreams.some((ws) => isLiveWorkstream(ws)),
    [activeWorkstreams],
  );

  const hasVisibleWatchingCountdown = useMemo(
    () =>
      visibleWorkstreams.some(
        (ws) => isWatchingWorkstream(ws) && Boolean(ws.nextWakeupAt),
      ),
    [visibleWorkstreams],
  );

  const needsOneSecondTicker =
    hasLiveActiveWorkstream || hasVisibleWatchingCountdown;

  const hasSettledTimingWorkstream = useMemo(
    () =>
      workstreams.some(
        (ws) =>
          !isLiveWorkstream(ws) &&
          ((Boolean(ws.dismissedAt) && !hasActiveWakeup(ws)) ||
            (!ws.isQueued &&
              resolveWorkstreamState(ws) !== "running" &&
              !ws.isRunning)),
      ),
    [workstreams],
  );

  // Tick every 1s only while the drawer is mounted and at least 1 active workstream is running/queued
  // or at least 1 visible watching workstream has a live wakeup countdown (`nextWakeupAt`).
  useEffect(() => {
    if (!needsOneSecondTicker) return;
    setNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(intervalId);
  }, [needsOneSecondTicker]);

  // Refresh completed/relative timestamps every 30s when no 1s timer is active.
  useEffect(() => {
    if (needsOneSecondTicker || !hasSettledTimingWorkstream) return;
    setNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(intervalId);
  }, [needsOneSecondTicker, hasSettledTimingWorkstream]);

  const sortedCompletedWorkstreams = useMemo(
    () => sortCompletedWorkstreamsDesc(dismissedWorkstreams),
    [dismissedWorkstreams],
  );

  const paginatedCompletedWorkstreams = useMemo(
    () => sortedCompletedWorkstreams.slice(0, visibleCompletedCount),
    [sortedCompletedWorkstreams, visibleCompletedCount],
  );

  const remainingCompletedCount = Math.max(
    0,
    sortedCompletedWorkstreams.length - paginatedCompletedWorkstreams.length,
  );

  const groupedCompletedWorkstreams = useMemo(
    () => groupCompletedWorkstreams(paginatedCompletedWorkstreams, nowMs),
    [paginatedCompletedWorkstreams, nowMs],
  );

  const timingLabels = useMemo<WorkstreamTimingLabels>(
    () => ({
      justNow: t("workstreams.timing.justNow"),
      yesterday: t("workstreams.timing.yesterday"),
      started: (time) => t("workstreams.timing.started", { time }),
      finished: (time) => t("workstreams.timing.finished", { time }),
      duration: (duration) => t("workstreams.timing.duration", { duration }),
      elapsed: (elapsed) => t("workstreams.timing.elapsed", { elapsed }),
    }),
    [t],
  );

  const filterCounts = useMemo(() => {
    const counts: Record<WorkstreamFilterKey, number> = {
      needs_you: 0,
      failed: 0,
      running: 0,
      watching: 0,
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

  const filterPills: Array<{
    key: WorkstreamFilterKey;
    text: string;
    activeClassName: string;
    dotClassName: string;
  }> = [];
  if (filterCounts.needs_you > 0) {
    filterPills.push({
      key: "needs_you",
      text: t("workstreams.summaryCounts.needsYou", {
        count: filterCounts.needs_you,
      }),
      activeClassName:
        "bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20",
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
        "bg-red-500/15 text-red-700 dark:text-red-300 hover:bg-red-500/20",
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
        "bg-teal-500/15 text-teal-700 dark:text-teal-300 hover:bg-teal-500/20",
      dotClassName: "bg-teal-500 animate-pulse",
    });
  }
  if (filterCounts.watching > 0) {
    filterPills.push({
      key: "watching",
      text: t("workstreams.summaryCounts.watching", {
        count: filterCounts.watching,
      }),
      activeClassName:
        "bg-sky-500/15 text-sky-700 dark:text-sky-300 hover:bg-sky-500/20",
      dotClassName: "bg-sky-500 dark:bg-sky-400 animate-pulse",
    });
  }
  if (filterCounts.queued > 0) {
    filterPills.push({
      key: "queued",
      text: t("workstreams.summaryCounts.queued", {
        count: filterCounts.queued,
      }),
      activeClassName:
        "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/20",
      dotClassName: "bg-indigo-400",
    });
  }
  if (filterCounts.ready > 0) {
    filterPills.push({
      key: "ready",
      text: t("workstreams.summaryCounts.ready", {
        count: filterCounts.ready,
      }),
      activeClassName:
        "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20",
      dotClassName: "bg-emerald-500",
    });
  }
  if (filterCounts.idle > 0) {
    filterPills.push({
      key: "idle",
      text: t("workstreams.summaryCounts.idle", {
        count: filterCounts.idle,
      }),
      activeClassName: "bg-muted text-foreground/85 hover:bg-muted/80",
      dotClassName: "bg-muted-foreground/60",
    });
  }
  if (filterCounts.merged > 0) {
    filterPills.push({
      key: "merged",
      text: t("workstreams.summaryCounts.merged", {
        count: filterCounts.merged,
      }),
      activeClassName:
        "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20",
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

  // Only show header filter pills when genuinely useful:
  // multiple mixed states, actionable states (needs_you / failed / queued),
  // hidden merged items, or a manually toggled-off filter.
  const hasActionableStates =
    filterCounts.needs_you > 0 ||
    filterCounts.failed > 0 ||
    filterCounts.watching > 0 ||
    filterCounts.queued > 0;
  const hasDisabledNonMergedFilter = (
    Object.entries(enabledFilters) as Array<[WorkstreamFilterKey, boolean]>
  ).some(([key, enabled]) => key !== "merged" && !enabled);
  const showFilterPills =
    filterPills.length > 1 ||
    hasActionableStates ||
    filterCounts.merged > 0 ||
    hasDisabledNonMergedFilter;

  const openMenuWorkstream = useMemo(() => {
    if (!openMenu) return null;
    return (
      workstreams.find((w) => w.sessionId === openMenu.sessionId) ?? null
    );
  }, [openMenu, workstreams]);

  const renderCard = (ws: CaptainWorkstreamSummary, isDismissed: boolean) => {
    const status = getWorkstreamStatusMeta(ws, t);
    const teamworkMeta = getTeamworkMeta(ws, t);
    const isRunning = !ws.isQueued && (status.state === "running" || ws.isRunning);
    const isWatching = !isDismissed && isWatchingWorkstream(ws);
    const wakeupCount = ws.activeWakeupCount ?? 0;
    const watchingCountdown = isWatching
      ? formatWakeupCountdownText(ws.nextWakeupAt, nowMs, t)
      : null;
    const watchingBadgeText = watchingCountdown
      ? t("workstreams.watching.badgeWithCountdown", {
          countdown: watchingCountdown,
        })
      : t("workstreams.status.watching");
    const watchingNextTime =
      ws.nextWakeupAt && !Number.isNaN(Date.parse(ws.nextWakeupAt))
        ? new Date(ws.nextWakeupAt).toLocaleTimeString(i18n.language, {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })
        : watchingCountdown ?? t("workstreams.status.watching");
    const watchingTooltip = ws.nextWakeupLabel?.trim()
      ? t("workstreams.watching.tooltipWithLabel", {
          label: ws.nextWakeupLabel.trim(),
          count: wakeupCount,
          next: watchingNextTime,
        })
      : t("workstreams.watching.tooltip", {
          count: wakeupCount,
          next: watchingNextTime,
        });
    const isProjectCaptain = Boolean(ws.isProjectCaptain);
    const isHelper = Boolean(ws.isHelper);
    const nestedActiveCount = ws.nestedActiveWorkstreamCount ?? 0;
    const nestedTotalCount = Math.max(
      ws.nestedWorkstreamCount ?? 0,
      nestedActiveCount,
    );
    const isMenuOpen = openMenu?.sessionId === ws.sessionId;
    const previewText = previewTextBySessionId.get(ws.sessionId) ?? "";
    const showActionablePreview =
      !isDismissed &&
      !ws.isQueued &&
      (status.state === "needs_you" || status.state === "failed") &&
      previewText.length > 0;

    const openAriaLabel = isProjectCaptain
      ? t("workstreams.actions.openProjectCaptainAria", { title: ws.title })
      : t("workstreams.actions.openWorkstreamAria", { title: ws.title });

    // Build Line 2 borderless metadata segments
    const metadataSegments: Array<{ key: string; node: ReactNode }> = [];

    if (!isDismissed && ws.isQueued) {
      metadataSegments.push({
        key: "queued",
        node: (
          <span
            data-testid={`captain-workstream-inline-status-${ws.sessionId}`}
            className="font-medium text-indigo-600 dark:text-indigo-400 tabular-nums shrink-0"
          >
            {typeof ws.queuePosition === "number"
              ? t("workstreams.status.queuePosition", {
                  position: ws.queuePosition,
                })
              : t("workstreams.status.queued")}
          </span>
        ),
      });
    } else if (status.state === "needs_you") {
      metadataSegments.push({
        key: "needs-you",
        node: (
          <span
            data-testid={`captain-workstream-inline-status-${ws.sessionId}`}
            className="font-medium text-amber-600 dark:text-amber-400 shrink-0"
          >
            {status.label}
          </span>
        ),
      });
    } else if (status.state === "failed") {
      metadataSegments.push({
        key: "failed",
        node: (
          <span
            data-testid={`captain-workstream-inline-status-${ws.sessionId}`}
            className="font-medium text-red-600 dark:text-red-400 shrink-0"
          >
            {status.label}
          </span>
        ),
      });
    }

    if (isProjectCaptain) {
      metadataSegments.push({
        key: "project-captain",
        node: (
          <span
            data-testid={`captain-workstream-project-captain-badge-${ws.sessionId}`}
            className="font-medium text-indigo-600 dark:text-indigo-400 shrink-0"
          >
            {t("workstreams.projectCaptain")}
          </span>
        ),
      });
    }

    if (ws.projectName) {
      metadataSegments.push({
        key: "project",
        node: (
          <span
            data-testid={`captain-workstream-project-pill-${ws.sessionId}`}
            className="truncate min-w-0 max-w-[130px]"
            title={ws.projectName}
          >
            {ws.projectName}
          </span>
        ),
      });
    }

    if (ws.worktreeBranch) {
      metadataSegments.push({
        key: "branch",
        node: (
          <span
            className="font-mono text-[10.5px] text-muted-foreground/85 truncate min-w-0 max-w-[165px]"
            title={ws.worktreeBranch}
          >
            {ws.worktreeBranch}
          </span>
        ),
      });
    }

    if (teamworkMeta) {
      metadataSegments.push({
        key: "teamwork",
        node: (
          <span
            data-testid={`captain-workstream-teamwork-${ws.sessionId}`}
            title={teamworkMeta.title}
            className="tabular-nums shrink-0"
          >
            {teamworkMeta.label}
          </span>
        ),
      });
    }

    if (isHelper) {
      metadataSegments.push({
        key: "helper",
        node: (
          <span
            data-testid={`captain-workstream-helper-badge-${ws.sessionId}`}
            title={t("workstreams.helperTooltip")}
            className="shrink-0"
          >
            {t("workstreams.helper")}
          </span>
        ),
      });
    }

    if (isProjectCaptain) {
      metadataSegments.push({
        key: "nested",
        node: (
          <span
            data-testid={`captain-workstream-nested-count-${ws.sessionId}`}
            title={t("workstreams.nested.tooltip", {
              active: nestedActiveCount,
              total: nestedTotalCount,
            })}
            className="tabular-nums shrink-0"
          >
            {formatNestedWorkstreamLabel(
              nestedActiveCount,
              nestedTotalCount,
              t,
            )}
          </span>
        ),
      });
    }

    if (ws.workerNodeId) {
      metadataSegments.push({
        key: "worker",
        node: (
          <span
            className="truncate min-w-0 max-w-[110px]"
            title={ws.workerNodeId}
          >
            {ws.workerNodeId}
          </span>
        ),
      });
    }

    const isActiveLive = !isDismissed && (isRunning || Boolean(ws.isQueued));
    const timingDisplay = getWorkstreamTimingDisplay(ws, {
      isActiveLive,
      nowMs,
      locale: i18n.language,
      labels: timingLabels,
    });

    return (
      <div
        key={ws.sessionId}
        role="button"
        tabIndex={0}
        aria-label={openAriaLabel}
        data-testid={`captain-workstream-${ws.sessionId}`}
        data-workstream-state={ws.isQueued ? "queued" : status.state}
        data-watching={isWatching ? "true" : undefined}
        data-project-captain={isProjectCaptain ? "true" : undefined}
        data-helper={isHelper ? "true" : undefined}
        data-dismissed={isDismissed ? "true" : undefined}
        onClick={(e) => {
          e.stopPropagation();
          onOpenSession(ws.sessionId);
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            onOpenSession(ws.sessionId);
          }
        }}
        className={cn(
          "group relative rounded-lg border px-3 py-2 transition-colors min-w-0 cursor-pointer select-none",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
          isDismissed
            ? "border-border/50 bg-muted/20 opacity-75 hover:opacity-100 hover:bg-accent/35 hover:border-border/80"
            : isProjectCaptain
              ? "border-indigo-500/30 bg-indigo-500/[0.04] dark:bg-indigo-500/[0.07] hover:border-indigo-500/50 hover:bg-indigo-500/[0.08]"
              : status.state === "needs_you"
                ? "border-amber-500/35 bg-amber-500/[0.04] hover:border-amber-500/55 hover:bg-amber-500/[0.08]"
                : status.state === "failed"
                  ? "border-red-500/30 bg-red-500/[0.03] hover:border-red-500/50 hover:bg-red-500/[0.06]"
                  : isWatching
                    ? "border-sky-500/30 bg-sky-500/[0.04] dark:bg-sky-500/[0.06] hover:border-sky-500/50 hover:bg-sky-500/[0.08]"
                    : "border-border/65 bg-background/75 hover:bg-accent/40 hover:border-border",
          isMenuOpen && "border-primary/40 bg-accent/35",
        )}
      >
        {/* Line 1: Status dot + Title + Hover quick actions + Always-visible overflow menu */}
        <div className="flex items-center gap-2 min-w-0">
          <span
            data-testid={`captain-workstream-status-dot-${ws.sessionId}`}
            role="img"
            aria-label={status.label}
            title={status.tooltip}
            className="relative inline-flex h-2 w-2 shrink-0 items-center justify-center"
          >
            {status.pulse && (
              <span
                aria-hidden="true"
                className="absolute inline-flex h-2.5 w-2.5 rounded-full bg-teal-400/50 animate-ping"
              />
            )}
            <span
              aria-hidden="true"
              className={cn(
                "relative inline-flex h-2 w-2 rounded-full",
                status.dotClassName,
              )}
            />
          </span>

          <span
            className="text-[13px] font-medium leading-snug text-foreground group-hover:text-primary transition-colors line-clamp-2 break-words flex-1 min-w-0"
            title={ws.title}
          >
            {ws.title}
          </span>

          <div className="flex items-center gap-0.5 shrink-0 -mr-1">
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
                className={cn(
                  "hidden group-hover:inline-flex group-focus-within:inline-flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors cursor-pointer",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                  isMenuOpen && "inline-flex",
                )}
              >
                <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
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
                className={cn(
                  "hidden group-hover:inline-flex group-focus-within:inline-flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                  isMenuOpen && "inline-flex",
                )}
              >
                <Square className="h-2.5 w-2.5 fill-current shrink-0" />
              </button>
            )}

            <button
              type="button"
              data-testid={`captain-workstream-menu-trigger-${ws.sessionId}`}
              aria-label={t("workstreams.actions.moreActionsAria", {
                title: ws.title,
              })}
              title={t("workstreams.actions.moreActions")}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              onClick={(e) => {
                e.stopPropagation();
                toggleMenu(ws.sessionId, isDismissed, e.currentTarget);
              }}
              className={cn(
                "inline-flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/80 transition-colors cursor-pointer",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                isMenuOpen && "bg-accent text-foreground",
              )}
            >
              <MoreVertical className="h-3.5 w-3.5 shrink-0" />
            </button>
          </div>
        </div>

        {/* Line 2: Left metadata ("What/Where") | Right-aligned timing column ("When/How long") */}
        {(metadataSegments.length > 0 || timingDisplay) && (
          <div
            data-testid={`captain-workstream-meta-row-${ws.sessionId}`}
            className="mt-0.5 pl-4 flex items-center justify-between gap-2 text-[11px] leading-snug text-muted-foreground min-w-0"
          >
            <div
              data-testid={`captain-workstream-meta-left-${ws.sessionId}`}
              className="flex items-center flex-nowrap gap-x-1.5 min-w-0 overflow-hidden truncate"
            >
              {metadataSegments.map((seg, idx) => (
                <Fragment key={seg.key}>
                  {idx > 0 && (
                    <span
                      aria-hidden="true"
                      className="text-muted-foreground/40 select-none shrink-0"
                    >
                      ·
                    </span>
                  )}
                  {seg.node}
                </Fragment>
              ))}
            </div>
            {timingDisplay && (
              <span
                data-testid={`captain-workstream-timing-${ws.sessionId}`}
                title={timingDisplay.tooltip}
                className="shrink-0 flex items-center gap-1 tabular-nums whitespace-nowrap"
              >
                {timingDisplay.durationText && (
                  <span
                    data-testid={`captain-workstream-duration-${ws.sessionId}`}
                    className="inline-flex items-center gap-0.5 text-foreground/75"
                  >
                    <Timer
                      data-testid={`captain-workstream-duration-icon-${ws.sessionId}`}
                      className="h-[11px] w-[11px] shrink-0"
                      aria-hidden="true"
                    />
                    <span>{timingDisplay.durationText}</span>
                  </span>
                )}
                {timingDisplay.durationText && timingDisplay.relativeText && (
                  <span
                    aria-hidden="true"
                    data-testid={`captain-workstream-timing-sep-${ws.sessionId}`}
                    className="text-muted-foreground/65 select-none"
                  >
                    ·
                  </span>
                )}
                {timingDisplay.relativeText && (
                  <span
                    data-testid={`captain-workstream-relative-time-${ws.sessionId}`}
                    className="text-muted-foreground/65"
                  >
                    {timingDisplay.relativeText}
                  </span>
                )}
              </span>
            )}
          </div>
        )}

        {/* Armed wakeup watching strip (preserves git outcome like Merged alongside live countdown) */}
        {isWatching && (
          <div
            data-testid={`captain-workstream-watching-row-${ws.sessionId}`}
            className="mt-1.5 pl-4 flex items-center gap-1.5 min-w-0 overflow-hidden"
          >
            <span
              data-testid={`captain-workstream-watching-${ws.sessionId}`}
              title={watchingTooltip}
              className="inline-flex items-center gap-1 shrink-0 rounded-full border border-sky-500/30 bg-sky-500/12 dark:bg-sky-500/15 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 dark:text-sky-300 tabular-nums leading-tight whitespace-nowrap"
            >
              <Timer
                className="h-2.5 w-2.5 shrink-0 text-sky-600 dark:text-sky-400"
                aria-hidden="true"
              />
              <span>{watchingBadgeText}</span>
              {wakeupCount > 1 && (
                <span
                  data-testid={`captain-workstream-watching-extra-${ws.sessionId}`}
                  className="text-[10px] text-sky-600/85 dark:text-sky-300/80"
                >
                  {t("workstreams.watching.moreWakeups", {
                    count: wakeupCount - 1,
                  })}
                </span>
              )}
            </span>
            {status.state === "merged" && (
              <span
                data-testid={`captain-workstream-outcome-${ws.sessionId}`}
                className="inline-flex items-center gap-0.5 shrink-0 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 leading-tight whitespace-nowrap"
              >
                <GitMerge className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                <span>{t("workstreams.status.merged")}</span>
              </span>
            )}
            {ws.nextWakeupLabel?.trim() && (
              <span
                data-testid={`captain-workstream-watching-label-${ws.sessionId}`}
                title={ws.nextWakeupLabel.trim()}
                className="text-[10.5px] font-mono text-muted-foreground/85 truncate min-w-0 flex-1 max-md:whitespace-normal max-md:line-clamp-2 max-md:break-words"
              >
                {ws.nextWakeupLabel.trim()}
              </span>
            )}
          </div>
        )}

        {/* Actionable queue reason or error/attention snippet only when genuinely actionable */}
        {!isDismissed && ws.isQueued && ws.queueReasonDetail && (
          <p
            data-testid={`captain-workstream-queue-reason-${ws.sessionId}`}
            title={ws.queueReasonDetail}
            className="mt-1 pl-4 text-[11px] leading-snug text-indigo-600/90 dark:text-indigo-300/90 truncate max-md:whitespace-normal max-md:line-clamp-2 max-md:break-words"
          >
            {ws.queueReasonDetail}
          </p>
        )}

        {showActionablePreview && (
          <p
            data-testid={`captain-workstream-actionable-preview-${ws.sessionId}`}
            className={cn(
              "mt-1 pl-4 text-[11px] leading-snug line-clamp-2 break-words",
              status.state === "failed"
                ? "text-red-600/90 dark:text-red-300/90"
                : "text-amber-700/90 dark:text-amber-300/90",
            )}
          >
            {previewText}
          </p>
        )}
      </div>
    );
  };

  const renderOverflowMenu = () => {
    if (!openMenu || !openMenuWorkstream || typeof document === "undefined") {
      return null;
    }
    const ws = openMenuWorkstream;
    const isDismissed = openMenu.isDismissed;
    const status = getWorkstreamStatusMeta(ws, t);
    const isRunning = !ws.isQueued && (status.state === "running" || ws.isRunning);
    const isWatching = !isDismissed && isWatchingWorkstream(ws);
    const branch = ws.worktreeBranch?.trim() ? ws.worktreeBranch : null;
    const worktreePath = ws.worktreePath?.trim() ? ws.worktreePath : null;
    const isCopiedRef =
      copiedValue?.sessionId === ws.sessionId && copiedValue.kind === "ref";
    const isCopiedBranch =
      copiedValue?.sessionId === ws.sessionId && copiedValue.kind === "branch";
    const isCopiedWorktree =
      copiedValue?.sessionId === ws.sessionId && copiedValue.kind === "worktree";
    const isMerged =
      status.state === "merged" ||
      ws.workstreamStatus?.trim().toLowerCase() === "merged";

    const showForceStart =
      !isDismissed && Boolean(ws.isQueued) && Boolean(onForceStartWorkstream);
    const showMarkDone =
      !isDismissed &&
      !ws.isQueued &&
      !isRunning &&
      !isMerged &&
      Boolean(onMarkWorkstreamMerged);
    const showReopen = isMerged && Boolean(onReopenWorkstream);
    const showDismiss =
      !isDismissed &&
      !ws.isQueued &&
      !isRunning &&
      !isWatching &&
      Boolean(onDismissWorkstream);
    const showRestore = isDismissed && Boolean(onRestoreWorkstream);
    const showStop =
      !isDismissed && !ws.isQueued && isRunning && Boolean(onCancelWorkstream);
    const showCancelQueued =
      !isDismissed && Boolean(ws.isQueued) && Boolean(onCancelWorkstream);
    const hasDestructiveAction = showStop || showCancelQueued;

    return createPortal(
      <div
        ref={menuRef}
        role="menu"
        aria-label={t("workstreams.actions.moreActionsAria", {
          title: ws.title,
        })}
        data-testid={`captain-workstream-menu-${ws.sessionId}`}
        style={{
          left: `${openMenu.left}px`,
          ...(openMenu.top !== undefined
            ? { top: `${openMenu.top}px` }
            : {}),
          ...(openMenu.bottom !== undefined
            ? { bottom: `${openMenu.bottom}px` }
            : {}),
        }}
        onClick={(e) => e.stopPropagation()}
        className="fixed z-[80] w-56 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg py-1 text-xs focus:outline-none"
      >
        {onReferenceWorkstream && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-menu-reference-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              closeMenu(false);
              onReferenceWorkstream(ws);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <MessageSquarePlus className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.referenceInCaptain")}
            </span>
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          data-testid={`captain-workstream-menu-copy-${ws.sessionId}`}
          onClick={(e) => {
            e.stopPropagation();
            void handleCopyWorkstreamRef(ws);
          }}
          className={cn(
            "w-full flex items-center gap-2 px-2.5 py-1.5 text-left transition-colors cursor-pointer",
            isCopiedRef
              ? "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10"
              : "text-foreground hover:bg-accent",
          )}
        >
          {isCopiedRef ? (
            <Check className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <Copy className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          )}
          <span className="truncate">
            {isCopiedRef
              ? t("workstreams.actions.copiedRef")
              : t("workstreams.actions.copyWorkstreamRef")}
          </span>
        </button>

        {branch && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-menu-copy-branch-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              void handleCopyWorkstreamValue(ws.sessionId, "branch", branch);
            }}
            className={cn(
              "w-full flex items-center gap-2 px-2.5 py-1.5 text-left transition-colors cursor-pointer",
              isCopiedBranch
                ? "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10"
                : "text-foreground hover:bg-accent",
            )}
          >
            {isCopiedBranch ? (
              <Check className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <GitBranch className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            )}
            <span className="truncate">
              {isCopiedBranch
                ? t("workstreams.actions.copiedBranch")
                : t("workstreams.actions.copyBranch")}
            </span>
          </button>
        )}

        {worktreePath && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-menu-copy-worktree-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              void handleCopyWorkstreamValue(
                ws.sessionId,
                "worktree",
                worktreePath,
              );
            }}
            className={cn(
              "w-full flex items-center gap-2 px-2.5 py-1.5 text-left transition-colors cursor-pointer",
              isCopiedWorktree
                ? "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10"
                : "text-foreground hover:bg-accent",
            )}
          >
            {isCopiedWorktree ? (
              <Check className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <FolderOpen className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            )}
            <span className="truncate">
              {isCopiedWorktree
                ? t("workstreams.actions.copiedWorktreePath")
                : t("workstreams.actions.copyWorktreePath")}
            </span>
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          data-testid={`captain-workstream-menu-open-${ws.sessionId}`}
          onClick={(e) => {
            e.stopPropagation();
            closeMenu(false);
            onOpenSession(ws.sessionId);
          }}
          className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-foreground hover:bg-accent transition-colors cursor-pointer"
        >
          <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <span className="truncate">
            {t("workstreams.actions.openSession")}
          </span>
        </button>

        {showMarkDone && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-menu-mark-done-${ws.sessionId}`}
            aria-label={t("workstreams.actions.markMergedAria", {
              title: ws.title,
            })}
            title={t("workstreams.actions.markMergedTitle")}
            onClick={(e) => {
              e.stopPropagation();
              closeMenu(false);
              onMarkWorkstreamMerged?.(ws.sessionId);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.markMerged")}
            </span>
          </button>
        )}

        {showReopen && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-menu-reopen-${ws.sessionId}`}
            aria-label={t("workstreams.actions.reopenAria", {
              title: ws.title,
            })}
            title={t("workstreams.actions.reopenTitle")}
            onClick={(e) => {
              e.stopPropagation();
              closeMenu(false);
              onReopenWorkstream?.(ws.sessionId);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.reopen")}
            </span>
          </button>
        )}

        {showForceStart && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-force-start-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              closeMenu(false);
              onForceStartWorkstream?.(ws.sessionId);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <Play className="h-3.5 w-3.5 text-primary fill-current shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.forceStart")}
            </span>
          </button>
        )}

        {showDismiss && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-dismiss-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              closeMenu(false);
              onDismissWorkstream?.(ws.sessionId);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <Archive className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.dismiss")}
            </span>
          </button>
        )}

        {showRestore && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-restore-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              closeMenu(false);
              onRestoreWorkstream?.(ws.sessionId);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.restore")}
            </span>
          </button>
        )}

        {hasDestructiveAction && (
          <div role="separator" className="my-1 h-px bg-border/70" />
        )}

        {showStop && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-menu-stop-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              const triggerBtn = openMenu.trigger;
              closeMenu(false);
              setStopConfirmTarget({
                sessionId: ws.sessionId,
                title: ws.title,
                trigger: triggerBtn,
              });
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
          >
            <Square className="h-3 w-3 fill-current shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.stopWorkstream")}
            </span>
          </button>
        )}

        {showCancelQueued && (
          <button
            type="button"
            role="menuitem"
            data-testid={`captain-workstream-cancel-${ws.sessionId}`}
            onClick={(e) => {
              e.stopPropagation();
              closeMenu(false);
              onCancelWorkstream?.(ws.sessionId);
            }}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
          >
            <X className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {t("workstreams.actions.cancelQueued")}
            </span>
          </button>
        )}
      </div>,
      document.body,
    );
  };

  const hasSummaryRow =
    showFilterPills ||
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
            <div className="flex items-center justify-between gap-2 px-3.5 pb-2 -mt-0.5">
              {showFilterPills ? (
                <div
                  role="group"
                  aria-label={t("workstreams.filters.groupAria")}
                  data-testid="captain-workstreams-header-counts"
                  className="flex flex-wrap items-center gap-1 min-w-0 flex-1"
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
                          "inline-flex items-center gap-1.5 min-h-[26px] md:min-h-[22px] px-2 py-0.5 rounded-full text-[11px] font-medium tabular-nums transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                          isEnabled
                            ? pill.activeClassName
                            : "bg-transparent text-muted-foreground/75 hover:text-foreground hover:bg-muted/50",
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
              ) : (
                <span aria-hidden="true" />
              )}

              {clearableCompletedCount > 0 && onClearCompleted && (
                <button
                  type="button"
                  onClick={onClearCompleted}
                  disabled={loading}
                  data-testid="captain-workstreams-clear-completed"
                  className="shrink-0 min-h-[26px] md:min-h-[22px] px-2 py-0.5 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  {t("workstreams.clearCompleted")}
                </button>
              )}
            </div>
          )}
        </div>

        <div
          ref={scrollContainerRef}
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-2.5 space-y-2"
        >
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
              className="flex flex-col gap-1.5"
            >
              {visibleWorkstreams.map((ws) => renderCard(ws, false))}
            </div>
          )}

          {dismissedWorkstreams.length > 0 && (
            <div className="pt-2 border-t border-border/60">
              <button
                type="button"
                onClick={() =>
                  setShowCompleted((v) => {
                    if (v) {
                      setVisibleCompletedCount(COMPLETED_PAGE_SIZE);
                    }
                    return !v;
                  })
                }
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
                  className="flex flex-col gap-2 mt-1.5"
                >
                  {groupedCompletedWorkstreams.map((group) => (
                    <div
                      key={group.key}
                      data-testid={`captain-workstreams-completed-group-${group.key}`}
                      className="flex flex-col gap-1.5"
                    >
                      <div className="px-1 pt-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/75 select-none">
                        {t(`workstreams.groups.${group.key}`)}
                      </div>
                      {group.items.map((ws) => renderCard(ws, true))}
                    </div>
                  ))}
                  {remainingCompletedCount > 0 && (
                    <button
                      type="button"
                      data-testid="captain-workstreams-completed-show-more"
                      onClick={() =>
                        setVisibleCompletedCount(
                          (prev) => prev + COMPLETED_PAGE_SIZE,
                        )
                      }
                      className="w-full py-1.5 px-2 rounded-md border border-border/60 bg-muted/20 hover:bg-accent/50 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer tabular-nums"
                    >
                      {t("workstreams.showMore", {
                        remaining: remainingCompletedCount,
                      })}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </aside>
      {renderOverflowMenu()}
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
