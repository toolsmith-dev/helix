import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  MessageSquare,
  Pencil,
  Send,
  Shield,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { stripMarkdownToPlainText } from "../../utils/stripMarkdown";
import {
  hasOpenModalDialog,
  isComposingEvent,
  isEditableElement,
  isShortcutRecorderActive,
  isTerminalFocused,
} from "../../utils/keyboard";
import type {
  WorkflowApprovalGateActionPayload,
  WorkflowGateDecision,
} from "../../types";
import type { PendingActionItem, PendingActionKind } from "../../hooks/usePendingActions";
import { pendingItemGateIdentity } from "../../utils/workflowGateIdentity";

const ALL_CAUGHT_UP_MS = 1800;

const TRAILING_TITLE_PUNCT_RE = /[\s:.\-–—!?]+$/;
const LEADING_SUMMARY_SEP_RE = /^[\s:.\-–—|·,;!?]+/;
const WORD_CHAR_RE = /^[\p{L}\p{N}_]/u;

/**
 * Normalize a Focus Triage Deck card's title and summary for compact plain-text
 * display: strips Markdown syntax and removes redundant leading title text from
 * the summary so users immediately see what the card is about plus fresh detail.
 */
export function formatTriageCardText(
  rawTitle: string | null | undefined,
  rawSummary: string | null | undefined,
  options?: { preserveSummaryRaw?: boolean },
): { title: string; summary: string } {
  const title = stripMarkdownToPlainText(rawTitle).trim();
  const summaryRaw = rawSummary ?? "";
  let summary = options?.preserveSummaryRaw
    ? summaryRaw.replace(/\s+/g, " ").trim()
    : stripMarkdownToPlainText(summaryRaw).trim();

  if (title && summary) {
    const titleLower = title.toLowerCase();
    const summaryLower = summary.toLowerCase();
    const titleStem = title.replace(TRAILING_TITLE_PUNCT_RE, "");
    const titleStemLower = titleStem.toLowerCase();
    const summaryStemLower = summary
      .replace(TRAILING_TITLE_PUNCT_RE, "")
      .toLowerCase();

    if (
      summaryLower === titleLower ||
      (titleStemLower.length > 0 && summaryStemLower === titleStemLower)
    ) {
      summary = "";
    } else {
      const candidates = [titleLower];
      if (titleStemLower.length > 0 && titleStemLower !== titleLower) {
        candidates.push(titleStemLower);
      }
      for (const prefix of candidates) {
        if (!summaryLower.startsWith(prefix)) continue;
        const remainder = summary.slice(prefix.length);
        // Ensure we only strip at a non-word boundary (so "PR #34" never eats "PR #345").
        if (remainder.length > 0 && WORD_CHAR_RE.test(remainder)) {
          continue;
        }
        summary = remainder.replace(LEADING_SUMMARY_SEP_RE, "").trim();
        break;
      }
    }
  }

  return { title, summary };
}

/** Mobile-width viewports default to the compact one-line chip to preserve chat space. */
function prefersMinimizedOnNarrowViewport(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(max-width: 639px)").matches;
}

/** Persists collapsed state per session while pending items remain. */
const minimizedBySession = new Map<string, boolean>();

export function resetFocusTriageDeckSessionState(): void {
  minimizedBySession.clear();
}

export interface CaptainFocusTriageDeckProps {
  sessionId: string;
  items: PendingActionItem[];
  totalPendingCount?: number;
  /**
   * Gate identities (runId:taskId) currently rendered inline in the chat stream.
   * When the active card is the same gate, the deck auto-collapses to its chip.
   */
  inlineVisibleGateIdentities?: readonly string[];
  onOpenAllDrawer?: () => void;
  onJumpToMessage?: (
    messageId: string | null,
    notificationId?: string | null,
  ) => void;
  onTriggerSuggestedAction?: (
    item: PendingActionItem,
    prompt: string,
    label?: string,
  ) => Promise<void> | void;
  onReplyToItem?: (
    item: PendingActionItem,
    text: string,
  ) => Promise<void> | void;
  onResolvePermission?: (
    item: PendingActionItem,
    decision: "allow_once" | "allow_session" | "deny",
  ) => Promise<void> | void;
  onResolveWorkflowGate?: (
    item: PendingActionItem,
    decision: WorkflowGateDecision,
    note?: string,
    routeTo?: string | null,
  ) => Promise<void> | void;
  onDismissItem?: (item: PendingActionItem) => Promise<void> | void;
}

interface DeckActionButton {
  id: string;
  label: string;
  title?: string;
  primary?: boolean;
  destructive?: boolean;
  run: () => Promise<void> | void;
}

function getUrgencyAccent(kind: PendingActionKind): {
  dot: string;
  badge: string;
  primaryBtn: string;
  border: string;
} {
  if (kind === "workflow_gate") {
    return {
      dot: "bg-amber-500",
      badge:
        "bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/40",
      primaryBtn:
        "border-emerald-500/50 bg-emerald-600 hover:bg-emerald-500 text-white dark:bg-emerald-500 dark:hover:bg-emerald-400 dark:text-slate-950 font-semibold",
      border:
        "border-amber-500/55 dark:border-amber-400/55 bg-gradient-to-br from-amber-500/[0.08] via-card to-card dark:from-amber-500/[0.11] dark:via-card dark:to-card",
    };
  }
  if (kind === "permission" || kind === "alert") {
    return {
      dot: "bg-amber-500",
      badge: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      primaryBtn:
        "border-amber-500/50 bg-amber-500/15 hover:bg-amber-500/25 text-amber-800 dark:text-amber-200",
      border: "border-amber-500/35",
    };
  }
  if (kind === "question" || kind === "teamwork_blocked") {
    return {
      dot: "bg-sky-500",
      badge: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      primaryBtn:
        "border-sky-500/50 bg-sky-500/15 hover:bg-sky-500/25 text-sky-800 dark:text-sky-200",
      border: "border-sky-500/35",
    };
  }
  return {
    dot: "bg-emerald-500",
    badge: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    primaryBtn:
      "border-emerald-500/50 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-800 dark:text-emerald-200",
    border: "border-emerald-500/35",
  };
}

export default function CaptainFocusTriageDeck({
  sessionId,
  items,
  totalPendingCount,
  inlineVisibleGateIdentities,
  onOpenAllDrawer,
  onJumpToMessage,
  onTriggerSuggestedAction,
  onReplyToItem,
  onResolvePermission,
  onResolveWorkflowGate,
  onDismissItem,
}: CaptainFocusTriageDeckProps) {
  const { t } = useTranslation(["captain", "common", "inbox"]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [userMinimized, setUserMinimized] = useState<boolean | null>(
    () => minimizedBySession.get(sessionId) ?? null,
  );
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    prefersMinimizedOnNarrowViewport(),
  );
  const [showClearedPill, setShowClearedPill] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const [gateNoteDraft, setGateNoteDraft] = useState("");
  const [gateAbortConfirming, setGateAbortConfirming] = useState(false);
  const [optimisticallyDismissedIds, setOptimisticallyDismissedIds] = useState<
    Set<string>
  >(() => new Set());

  const visibleItems = useMemo(
    () =>
      optimisticallyDismissedIds.size === 0
        ? items
        : items.filter((item) => !optimisticallyDismissedIds.has(item.id)),
    [items, optimisticallyDismissedIds],
  );

  const prevCountRef = useRef(visibleItems.length);
  const clearedTimerRef = useRef<number | null>(null);
  const actedItemIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const replyInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (clearedTimerRef.current !== null) {
        window.clearTimeout(clearedTimerRef.current);
        clearedTimerRef.current = null;
      }
    };
  }, []);

  // Track narrow viewports so the deck collapses to its compact chip on mobile.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia("(max-width: 639px)");
    const update = () => setIsNarrowViewport(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    return undefined;
  }, []);

  // Sync minimized state when switching sessions
  useEffect(() => {
    if (clearedTimerRef.current !== null) {
      window.clearTimeout(clearedTimerRef.current);
      clearedTimerRef.current = null;
    }
    setUserMinimized(minimizedBySession.get(sessionId) ?? null);
    setActiveIndex(0);
    setReplyOpen(false);
    setReplyDraft("");
    setGateNoteDraft("");
    setGateAbortConfirming(false);
    setShowClearedPill(false);
    actedItemIdsRef.current.clear();
    setOptimisticallyDismissedIds(new Set());
    prevCountRef.current = items.length;
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Prune optimistically dismissed IDs once the parent removes them from `items`
  useEffect(() => {
    if (actedItemIdsRef.current.size === 0) return;
    const activeIds = new Set(items.map((item) => item.id));
    let changed = false;
    for (const id of Array.from(actedItemIdsRef.current)) {
      if (!activeIds.has(id)) {
        actedItemIdsRef.current.delete(id);
        changed = true;
      }
    }
    if (changed) {
      setOptimisticallyDismissedIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set<string>();
        for (const id of prev) {
          if (activeIds.has(id)) next.add(id);
        }
        return next.size === prev.size ? prev : next;
      });
    }
  }, [items]);

  // Track count transitions for auto-hide & "All caught up ✓" pill
  useEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = visibleItems.length;

    if (visibleItems.length > 0) {
      if (clearedTimerRef.current !== null) {
        window.clearTimeout(clearedTimerRef.current);
        clearedTimerRef.current = null;
      }
      setShowClearedPill(false);
      setActiveIndex((idx) => Math.min(idx, visibleItems.length - 1));
      return;
    }

    // Queue reached 0: clear persisted minimized state
    minimizedBySession.delete(sessionId);
    setUserMinimized(null);
    setReplyOpen(false);
    setReplyDraft("");

    if (prev > 0) {
      setShowClearedPill(true);
      if (clearedTimerRef.current !== null) {
        window.clearTimeout(clearedTimerRef.current);
      }
      clearedTimerRef.current = window.setTimeout(() => {
        clearedTimerRef.current = null;
        if (mountedRef.current) {
          setShowClearedPill(false);
        }
      }, ALL_CAUGHT_UP_MS);
    }
  }, [visibleItems.length, sessionId]);

  const setMinimizedPersisted = useCallback(
    (next: boolean) => {
      setUserMinimized(next);
      if (visibleItems.length > 0) {
        minimizedBySession.set(sessionId, next);
      }
    },
    [sessionId, visibleItems.length],
  );

  const clampedIndex =
    visibleItems.length > 0
      ? Math.min(activeIndex, visibleItems.length - 1)
      : 0;
  const currentItem = visibleItems[clampedIndex] ?? null;

  // Auto-collapse the docked deck when the active card duplicates a workflow
  // gate already rendered inline in the chat stream; an explicit user toggle
  // (expand or collapse) always wins for this session.
  const inlineGateIdentityKey = (inlineVisibleGateIdentities ?? []).join("|");
  const inlineGateIdentities = useMemo(
    () => new Set(inlineGateIdentityKey ? inlineGateIdentityKey.split("|") : []),
    [inlineGateIdentityKey],
  );
  const currentGateIdentity = pendingItemGateIdentity(currentItem);
  const duplicatesInlineGate = Boolean(
    currentGateIdentity && inlineGateIdentities.has(currentGateIdentity),
  );
  const minimized =
    userMinimized ?? (isNarrowViewport || duplicatesInlineGate);

  // Reset inline reply draft when active card changes
  const currentItemId = currentItem?.id ?? null;
  useEffect(() => {
    setReplyOpen(false);
    setReplyDraft("");
    setGateNoteDraft("");
    setGateAbortConfirming(false);
  }, [currentItemId]);

  useEffect(() => {
    if (replyOpen) {
      replyInputRef.current?.focus();
    }
  }, [replyOpen]);

  /**
   * Optimistically dismiss the acted card and dispatch its callback non-blocking
   * so the deck immediately advances to the next card with all actions enabled
   * (supporting rapid-fire clicks & keyboard triage while Captain is busy).
   * Rolls back the optimistic dismissal if the callback throws or rejects so
   * failed actions (e.g. permission RPC failures) reappear cleanly for retry.
   */
  const triggerItemAction = useCallback(
    (itemId: string, fn: () => Promise<void> | void) => {
      if (actedItemIdsRef.current.has(itemId)) return;
      actedItemIdsRef.current.add(itemId);
      setOptimisticallyDismissedIds((prev) => {
        if (prev.has(itemId)) return prev;
        const next = new Set(prev);
        next.add(itemId);
        return next;
      });
      const rollback = () => {
        actedItemIdsRef.current.delete(itemId);
        if (!mountedRef.current) return;
        setOptimisticallyDismissedIds((prev) => {
          if (!prev.has(itemId)) return prev;
          const next = new Set(prev);
          next.delete(itemId);
          return next;
        });
      };
      try {
        const result = fn();
        if (result && typeof (result as Promise<void>).catch === "function") {
          void (result as Promise<void>).catch(() => {
            rollback();
          });
        }
      } catch {
        rollback();
      }
    },
    [],
  );

  const stepCard = useCallback(
    (delta: number) => {
      if (visibleItems.length <= 1) return;
      setActiveIndex((prev) => {
        const len = visibleItems.length;
        return ((prev + delta) % len + len) % len;
      });
    },
    [visibleItems.length],
  );

  const currentGatePayload: WorkflowApprovalGateActionPayload | null = useMemo(() => {
    if (!currentItem || currentItem.kind !== "workflow_gate") return null;
    if (currentItem.workflowGatePayload) return currentItem.workflowGatePayload;
    if (currentItem.actionNeededItem?.kind === "workflow_approval_gate") {
      return currentItem.actionNeededItem
        .payload as WorkflowApprovalGateActionPayload;
    }
    return null;
  }, [currentItem]);

  const actionButtons = useMemo<DeckActionButton[]>(() => {
    if (!currentItem) return [];

    if (currentItem.kind === "workflow_gate" && onResolveWorkflowGate) {
      const actions = currentGatePayload?.availableActions;
      const buttons: DeckActionButton[] = [];
      if (actions?.approve?.enabled !== false) {
        buttons.push({
          id: "gate-approve",
          label:
            actions?.approve?.label?.trim() ||
            t("inbox:card.workflowGate.approve"),
          primary: true,
          run: () => {
            const note = gateNoteDraft.trim() || undefined;
            return onResolveWorkflowGate(currentItem, "approve", note);
          },
        });
      }
      if (actions?.requestChanges?.enabled) {
        const routeTo = actions.requestChanges.routeTo ?? undefined;
        buttons.push({
          id: "gate-rework",
          label:
            actions.requestChanges.label?.trim() ||
            t("inbox:card.workflowGate.requestChanges"),
          run: () => {
            const note = gateNoteDraft.trim() || undefined;
            return onResolveWorkflowGate(
              currentItem,
              "request_changes",
              note,
              routeTo,
            );
          },
        });
      }
      return buttons;
    }

    if (currentItem.kind === "permission" && onResolvePermission) {
      return [
        {
          id: "allow_once",
          label: t("captain:focusDeck.actions.allowOnce"),
          primary: true,
          run: () => onResolvePermission(currentItem, "allow_once"),
        },
        {
          id: "allow_session",
          label: t("captain:focusDeck.actions.allowSession"),
          run: () => onResolvePermission(currentItem, "allow_session"),
        },
        {
          id: "deny",
          label: t("captain:focusDeck.actions.deny"),
          destructive: true,
          run: () => onResolvePermission(currentItem, "deny"),
        },
      ];
    }

    if (currentItem.suggestedActions.length > 0 && onTriggerSuggestedAction) {
      return currentItem.suggestedActions.slice(0, 4).map((action, idx) => ({
        id: `suggested-${idx}`,
        label: action.label,
        title: action.prompt,
        primary: idx === 0,
        run: () =>
          onTriggerSuggestedAction(currentItem, action.prompt, action.label),
      }));
    }

    if (
      (currentItem.kind === "fyi" ||
        currentItem.kind === "milestone" ||
        currentItem.kind === "alert") &&
      onDismissItem
    ) {
      return [
        {
          id: "acknowledge",
          label: t("captain:messageCard.acknowledge"),
          primary: true,
          run: () => onDismissItem(currentItem),
        },
      ];
    }

    return [];
  }, [
    currentItem,
    currentGatePayload,
    gateNoteDraft,
    onResolveWorkflowGate,
    onResolvePermission,
    onTriggerSuggestedAction,
    onDismissItem,
    t,
  ]);

  const canReply =
    Boolean(currentItem) &&
    currentItem?.kind !== "permission" &&
    currentItem?.kind !== "workflow_gate" &&
    Boolean(onReplyToItem);

  const showInlineReplyForm =
    canReply &&
    (replyOpen ||
      (currentItem?.kind === "question" && actionButtons.length === 0));

  const handleJump = useCallback(() => {
    if (!currentItem || !onJumpToMessage) return;
    onJumpToMessage(currentItem.messageId, currentItem.notificationId);
  }, [currentItem, onJumpToMessage]);

  // Strictly guarded keyboard shortcuts for Focus Triage Deck
  useEffect(() => {
    if (!currentItem || minimized) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (isComposingEvent(e)) return;
      if (
        isEditableElement(e.target) ||
        isEditableElement(document.activeElement)
      ) {
        return;
      }
      if (isTerminalFocused(e.target)) return;
      if (isShortcutRecorderActive()) return;
      if (hasOpenModalDialog()) return;

      // Alt+[ / Alt+] -> previous / next card
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === "[" || e.code === "BracketLeft") {
          e.preventDefault();
          stepCard(-1);
          return;
        }
        if (e.key === "]" || e.code === "BracketRight") {
          e.preventDefault();
          stepCard(1);
          return;
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // 1-4 -> trigger suggested action 1-4 on active card
      if (!e.shiftKey && ["1", "2", "3", "4"].includes(e.key)) {
        const idx = Number(e.key) - 1;
        const btn = actionButtons[idx];
        if (btn) {
          e.preventDefault();
          triggerItemAction(currentItem.id, btn.run);
        }
        return;
      }

      // J -> jump to active card in thread
      if (e.key.toLowerCase() === "j" && onJumpToMessage) {
        e.preventDefault();
        handleJump();
        return;
      }

      // Esc -> minimize deck to slim chip
      if (e.key === "Escape") {
        e.preventDefault();
        setMinimizedPersisted(true);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    currentItem,
    minimized,
    actionButtons,
    stepCard,
    triggerItemAction,
    handleJump,
    onJumpToMessage,
    setMinimizedPersisted,
  ]);

  if (visibleItems.length === 0) {
    if (!showClearedPill) return null;
    return (
      <div
        data-testid="focus-deck-all-caught-up"
        role="status"
        className="inline-flex items-center gap-1.5 h-7 px-3 rounded-full border border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-xs font-medium"
      >
        <Check className="h-3.5 w-3.5 shrink-0" />
        <span>{t("captain:focusDeck.allCaughtUp")}</span>
      </div>
    );
  }

  const optimisticallyHiddenCount = items.length - visibleItems.length;
  const effectiveAllCount = Math.max(
    (totalPendingCount ?? items.length) - optimisticallyHiddenCount,
    visibleItems.length,
  );
  const chipItem = visibleItems[clampedIndex] ?? visibleItems[0];
  const chipAccent = getUrgencyAccent(chipItem.kind);
  const chipText = formatTriageCardText(chipItem.title, chipItem.summary, {
    preserveSummaryRaw: chipItem.kind === "permission",
  });
  const chipPreview = chipText.title || chipText.summary;

  // Minimized slim 1-line chip
  if (minimized || !currentItem) {
    return (
      <div
        data-testid="focus-deck-minimized-chip"
        role="region"
        aria-label={t("captain:focusDeck.ariaLabel")}
        className="flex items-center justify-between gap-1.5 sm:gap-2 h-8 px-2 sm:px-2.5 rounded-lg border border-primary/35 bg-primary/8 text-xs min-w-0 max-w-full overflow-hidden"
      >
        <button
          type="button"
          data-testid="focus-deck-expand"
          onClick={() => setMinimizedPersisted(false)}
          className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1 text-left cursor-pointer group"
        >
          <span
            className={cn("h-2 w-2 rounded-full shrink-0", chipAccent.dot)}
          />
          <span className="font-semibold text-foreground tabular-nums shrink-0">
            {t("captain:focusDeck.needActionCount", { count: visibleItems.length })}
          </span>
          {chipPreview && (
            <>
              <span className="text-muted-foreground/70 shrink-0">·</span>
              <span
                data-testid="focus-deck-minimized-title"
                title={chipPreview}
                className="truncate font-medium text-foreground/90 group-hover:text-foreground transition-colors"
              >
                {chipPreview}
              </span>
            </>
          )}
        </button>
        <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
          <button
            type="button"
            data-testid="focus-deck-expand-btn"
            onClick={() => setMinimizedPersisted(false)}
            className="inline-flex items-center gap-1 h-6 px-1.5 sm:px-2 rounded-md text-[11px] font-medium text-primary hover:bg-primary/15 transition-colors cursor-pointer"
          >
            <span>{t("captain:focusDeck.expand")}</span>
            <ChevronUp className="h-3 w-3" />
          </button>
          {onOpenAllDrawer && (
            <button
              type="button"
              data-testid="focus-deck-chip-open-all"
              onClick={onOpenAllDrawer}
              className="inline-flex items-center gap-1 h-6 px-1.5 sm:px-2 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <span>
                {t("captain:focusDeck.allCount", { count: effectiveAllCount })}
              </span>
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    );
  }

  const accent = getUrgencyAccent(currentItem.kind);
  const kindLabel = t(`captain:focusDeck.kinds.${currentItem.kind}`, {
    defaultValue: currentItem.kind,
  });
  const { title: displayTitle, summary: displaySummary } = formatTriageCardText(
    currentItem.title,
    currentItem.summary,
    { preserveSummaryRaw: currentItem.kind === "permission" },
  );

  return (
    <div
      data-testid="captain-focus-triage-deck"
      role="region"
      aria-label={t("captain:focusDeck.ariaLabel")}
      className={cn(
        "rounded-xl border bg-card text-card-foreground shadow-md overflow-hidden min-w-0 max-w-full",
        accent.border,
      )}
    >
      {/* Header Row */}
      <div className="px-2.5 sm:px-3 py-1.5 bg-muted/45 border-b border-border/70 flex items-center justify-between gap-1.5 sm:gap-2 min-h-[34px] min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={cn("h-2 w-2 rounded-full shrink-0", accent.dot)}
            aria-hidden="true"
          />
          <span
            data-testid="focus-deck-kind-badge"
            className={cn(
              "inline-flex items-center gap-1 px-1.5 py-0.25 rounded-full text-[10.5px] font-semibold truncate max-w-full",
              accent.badge,
            )}
          >
            {currentItem.kind === "workflow_gate" && (
              <Shield className="h-3 w-3 shrink-0" />
            )}
            <span>{kindLabel}</span>
          </span>
          {currentGatePayload &&
            (currentGatePayload.workflowName || currentGatePayload.stageName) && (
              <span
                data-testid="focus-deck-gate-stage"
                className="hidden sm:inline-flex items-center px-1.5 py-0.25 rounded-full border border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300 text-[10px] font-medium truncate max-w-[180px]"
              >
                {[
                  currentGatePayload.workflowName,
                  currentGatePayload.stageName,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
        </div>

        <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
          {visibleItems.length > 1 && (
            <div className="inline-flex items-center gap-0.5 mr-0.5">
              <span
                data-testid="focus-deck-stepper"
                className="text-[11px] font-medium tabular-nums text-muted-foreground px-1 whitespace-nowrap"
              >
                {t("captain:focusDeck.stepper", {
                  current: clampedIndex + 1,
                  total: visibleItems.length,
                })}
              </span>
              <button
                type="button"
                data-testid="focus-deck-prev"
                aria-label={t("captain:focusDeck.previousAria")}
                title={t("captain:focusDeck.previousTooltip")}
                onClick={() => stepCard(-1)}
                className="inline-flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-testid="focus-deck-next"
                aria-label={t("captain:focusDeck.nextAria")}
                title={t("captain:focusDeck.nextTooltip")}
                onClick={() => stepCard(1)}
                className="inline-flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {onJumpToMessage && (
            <button
              type="button"
              data-testid="focus-deck-jump"
              title={t("captain:focusDeck.jumpTooltip")}
              onClick={handleJump}
              className="inline-flex items-center gap-0.5 sm:gap-1 h-6 px-1.5 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer whitespace-nowrap"
            >
              <span>{t("captain:focusDeck.jump")}</span>
              <ArrowUpRight className="h-3 w-3 shrink-0" />
              <kbd className="hidden sm:inline-block text-[9.5px] px-1 rounded border border-border/80 bg-background/70 text-muted-foreground font-mono">
                J
              </kbd>
            </button>
          )}

          {onOpenAllDrawer && (
            <button
              type="button"
              data-testid="focus-deck-open-all"
              title={t("captain:focusDeck.openAllTooltip")}
              onClick={onOpenAllDrawer}
              className="inline-flex items-center gap-0.5 sm:gap-1 h-6 px-1.5 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer whitespace-nowrap"
            >
              <span className="tabular-nums">
                {t("captain:focusDeck.allCount", { count: effectiveAllCount })}
              </span>
              <ArrowUpRight className="h-3 w-3 shrink-0" />
            </button>
          )}

          <button
            type="button"
            data-testid="focus-deck-minimize"
            aria-label={t("captain:focusDeck.minimizeAria")}
            title={t("captain:focusDeck.minimizeTooltip")}
            onClick={() => setMinimizedPersisted(true)}
            className="inline-flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Compact Body */}
      <div
        className={cn(
          "px-3 py-2 space-y-2 overflow-y-auto min-w-0",
          currentItem.kind === "workflow_gate"
            ? "max-h-[260px]"
            : "max-h-[200px]",
        )}
      >
        {(displayTitle || displaySummary) && (
          <div className="space-y-1 min-w-0">
            {displayTitle && (
              <h4
                data-testid="focus-deck-title"
                title={displayTitle}
                className="text-[13px] font-semibold text-foreground leading-snug line-clamp-2 break-words"
              >
                {displayTitle}
              </h4>
            )}
            {displaySummary && (
              <p
                data-testid="focus-deck-summary"
                className={cn(
                  "text-xs line-clamp-2 leading-relaxed break-words",
                  displayTitle
                    ? "text-muted-foreground"
                    : "text-foreground/90 font-medium",
                )}
              >
                {displaySummary}
              </p>
            )}
          </div>
        )}

        {/* Workflow Gate Summary Pills & Steering Note */}
        {currentGatePayload && (
          <div className="space-y-1.5 min-w-0">
            {Array.isArray(currentGatePayload.summaryPills) &&
              currentGatePayload.summaryPills.length > 0 && (
                <div
                  data-testid="focus-deck-gate-pills"
                  className="flex flex-wrap items-center gap-1.5 min-w-0"
                >
                  {currentGatePayload.summaryPills.slice(0, 4).map((pill, idx) => {
                    const isFailed = pill.tone === "failed";
                    const isWarning = pill.tone === "warning";
                    const isReview =
                      pill.kind === "review" || pill.kind === "loop";
                    return (
                      <span
                        key={`${pill.stepId}-${idx}`}
                        data-testid={`focus-deck-gate-pill-${pill.stepId}`}
                        className={cn(
                          "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10.5px] font-medium max-w-full truncate",
                          isFailed
                            ? "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                            : isWarning
                              ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                              : isReview
                                ? "border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300"
                                : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                        )}
                      >
                        {pill.kind === "check" ? (
                          <Terminal className="h-2.5 w-2.5 shrink-0" />
                        ) : isFailed ? (
                          <XCircle className="h-2.5 w-2.5 shrink-0" />
                        ) : (
                          <CheckCircle2 className="h-2.5 w-2.5 shrink-0" />
                        )}
                        <span className="truncate">{pill.label}</span>
                      </span>
                    );
                  })}
                </div>
              )}

            {onResolveWorkflowGate && (
              <input
                type="text"
                data-testid="focus-deck-gate-note"
                value={gateNoteDraft}
                onChange={(e) => setGateNoteDraft(e.target.value)}
                placeholder={t("inbox:card.workflowGate.notePlaceholder")}
                aria-label={t("inbox:card.workflowGate.noteAriaLabel", {
                  title: displayTitle || currentGatePayload.title,
                })}
                className="w-full h-7 rounded-md border border-border/85 bg-background/85 dark:bg-slate-950/70 px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-500/70"
              />
            )}
          </div>
        )}

        {/* Action Pills Row */}
        <div
          data-testid={
            currentItem.kind === "workflow_gate"
              ? "focus-deck-gate-actions"
              : undefined
          }
          className="flex flex-wrap items-center gap-1.5 min-w-0"
        >
          {actionButtons.map((btn, idx) => (
            <button
              key={btn.id}
              type="button"
              data-testid={`focus-deck-action-${idx}`}
              title={btn.title}
              onClick={() => triggerItemAction(currentItem.id, btn.run)}
              className={cn(
                "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed max-w-full min-w-0",
                btn.destructive
                  ? "border-destructive/35 bg-destructive/10 hover:bg-destructive/20 text-destructive"
                  : btn.primary
                    ? accent.primaryBtn
                    : btn.id === "gate-rework"
                      ? "border-amber-500/45 bg-amber-500/12 hover:bg-amber-500/22 text-amber-800 dark:text-amber-300"
                      : "border-border bg-background/80 hover:bg-accent text-foreground",
              )}
            >
              <kbd className="text-[10px] px-1 rounded border border-current/25 bg-background/50 font-mono leading-tight opacity-80 shrink-0">
                {idx + 1}
              </kbd>
              {btn.id === "gate-rework" && (
                <Pencil className="h-3 w-3 shrink-0" />
              )}
              <span className="truncate max-w-[200px] sm:max-w-[240px]">
                {btn.label}
              </span>
            </button>
          ))}

          {currentItem.kind === "workflow_gate" &&
            onResolveWorkflowGate &&
            currentGatePayload?.availableActions?.abort?.enabled !== false &&
            (!gateAbortConfirming ? (
              <button
                type="button"
                data-testid="focus-deck-gate-abort"
                onClick={() => setGateAbortConfirming(true)}
                className="inline-flex items-center gap-1 h-7 px-2 rounded-lg border border-border/80 bg-background/70 hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive text-xs font-medium text-muted-foreground transition-colors cursor-pointer"
              >
                <X className="h-3 w-3 shrink-0" />
                <span>
                  {currentGatePayload?.availableActions?.abort?.label?.trim() ||
                    t("inbox:card.workflowGate.abort")}
                </span>
              </button>
            ) : (
              <div
                data-testid="focus-deck-gate-abort-confirm-bar"
                className="inline-flex items-center gap-1 rounded-lg border border-destructive/45 bg-destructive/10 px-1.5 py-0.5"
              >
                <button
                  type="button"
                  data-testid="focus-deck-gate-abort-confirm"
                  onClick={() => {
                    const note = gateNoteDraft.trim() || undefined;
                    setGateAbortConfirming(false);
                    triggerItemAction(currentItem.id, () =>
                      onResolveWorkflowGate(currentItem, "abort", note),
                    );
                  }}
                  className="inline-flex items-center h-6 px-2 rounded-md bg-destructive hover:bg-destructive/90 text-destructive-foreground text-[11px] font-semibold cursor-pointer"
                >
                  {t("inbox:card.workflowGate.confirmAbort")}
                </button>
                <button
                  type="button"
                  data-testid="focus-deck-gate-abort-cancel"
                  onClick={() => setGateAbortConfirming(false)}
                  className="inline-flex items-center h-6 px-1.5 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  {t("inbox:card.workflowGate.cancelAbort")}
                </button>
              </div>
            ))}

          {canReply && !showInlineReplyForm && (
            <button
              type="button"
              data-testid="focus-deck-reply-toggle"
              onClick={() => setReplyOpen(true)}
              className="inline-flex items-center gap-1 h-7 px-2 rounded-lg border border-border/80 bg-muted/35 hover:bg-accent text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              <MessageSquare className="h-3 w-3" />
              <span>{t("captain:focusDeck.reply")}</span>
            </button>
          )}

          {onDismissItem &&
            currentItem.kind !== "permission" &&
            currentItem.kind !== "workflow_gate" && (
            <button
              type="button"
              data-testid="focus-deck-dismiss"
              aria-label={t("captain:focusDeck.dismissAria")}
              title={t("captain:focusDeck.dismissTooltip")}
              onClick={() =>
                triggerItemAction(currentItem.id, () =>
                  onDismissItem(currentItem),
                )
              }
              className="inline-flex items-center justify-center h-7 w-7 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer ml-auto"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Optional Compact Inline Quick Reply */}
        {showInlineReplyForm && onReplyToItem && (
          <form
            data-testid="focus-deck-reply-form"
            onSubmit={(e) => {
              e.preventDefault();
              const text = replyDraft.trim();
              if (!text) return;
              const targetItem = currentItem;
              setReplyDraft("");
              setReplyOpen(false);
              triggerItemAction(targetItem.id, () =>
                onReplyToItem(targetItem, text),
              );
            }}
            className="flex items-center gap-1.5"
          >
            <input
              ref={replyInputRef}
              type="text"
              data-testid="focus-deck-reply-input"
              value={replyDraft}
              onChange={(e) => setReplyDraft(e.target.value)}
              placeholder={t("captain:focusDeck.replyPlaceholder")}
              aria-label={t("captain:focusDeck.replyAria")}
              className="h-7 flex-1 min-w-0 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <button
              type="submit"
              data-testid="focus-deck-reply-send"
              disabled={!replyDraft.trim()}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
            >
              <Send className="h-3 w-3" />
              <span>{t("captain:focusDeck.send")}</span>
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
