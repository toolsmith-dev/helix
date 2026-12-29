import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Loader2,
  MessageSquare,
  Send,
  X,
} from "lucide-react";
import { cn } from "../../lib/utils";
import {
  hasOpenModalDialog,
  isComposingEvent,
  isEditableElement,
  isShortcutRecorderActive,
  isTerminalFocused,
} from "../../utils/keyboard";
import type { PendingActionItem, PendingActionKind } from "../../hooks/usePendingActions";

const ALL_CAUGHT_UP_MS = 1800;

/** Persists collapsed state per session while pending items remain. */
const minimizedBySession = new Map<string, boolean>();

export function resetFocusTriageDeckSessionState(): void {
  minimizedBySession.clear();
}

export interface CaptainFocusTriageDeckProps {
  sessionId: string;
  items: PendingActionItem[];
  totalPendingCount?: number;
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
  onOpenAllDrawer,
  onJumpToMessage,
  onTriggerSuggestedAction,
  onReplyToItem,
  onResolvePermission,
  onDismissItem,
}: CaptainFocusTriageDeckProps) {
  const { t } = useTranslation(["captain", "common"]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [minimized, setMinimized] = useState<boolean>(
    () => minimizedBySession.get(sessionId) ?? false,
  );
  const [showClearedPill, setShowClearedPill] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  const prevCountRef = useRef(items.length);
  const clearedTimerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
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

  // Sync minimized state when switching sessions
  useEffect(() => {
    if (clearedTimerRef.current !== null) {
      window.clearTimeout(clearedTimerRef.current);
      clearedTimerRef.current = null;
    }
    setMinimized(minimizedBySession.get(sessionId) ?? false);
    setActiveIndex(0);
    setReplyOpen(false);
    setReplyDraft("");
    setShowClearedPill(false);
    prevCountRef.current = items.length;
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track count transitions for auto-hide & "All caught up ✓" pill
  useEffect(() => {
    const prev = prevCountRef.current;
    prevCountRef.current = items.length;

    if (items.length > 0) {
      if (clearedTimerRef.current !== null) {
        window.clearTimeout(clearedTimerRef.current);
        clearedTimerRef.current = null;
      }
      setShowClearedPill(false);
      setActiveIndex((idx) => Math.min(idx, items.length - 1));
      return;
    }

    // Queue reached 0: clear persisted minimized state
    minimizedBySession.delete(sessionId);
    setMinimized(false);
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
  }, [items.length, sessionId]);

  const setMinimizedPersisted = useCallback(
    (next: boolean) => {
      setMinimized(next);
      if (items.length > 0) {
        minimizedBySession.set(sessionId, next);
      }
    },
    [sessionId, items.length],
  );

  const clampedIndex =
    items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;
  const currentItem = items[clampedIndex] ?? null;

  // Reset inline reply draft when active card changes
  const currentItemId = currentItem?.id ?? null;
  useEffect(() => {
    setReplyOpen(false);
    setReplyDraft("");
  }, [currentItemId]);

  useEffect(() => {
    if (replyOpen) {
      replyInputRef.current?.focus();
    }
  }, [replyOpen]);

  const runGuardedAction = useCallback(
    async (actionId: string, fn: () => Promise<void> | void) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusyActionId(actionId);
      try {
        await fn();
      } finally {
        busyRef.current = false;
        if (mountedRef.current) {
          setBusyActionId(null);
        }
      }
    },
    [],
  );

  const stepCard = useCallback(
    (delta: number) => {
      if (items.length <= 1) return;
      setActiveIndex((prev) => {
        const len = items.length;
        return ((prev + delta) % len + len) % len;
      });
    },
    [items.length],
  );

  const actionButtons = useMemo<DeckActionButton[]>(() => {
    if (!currentItem) return [];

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
    onResolvePermission,
    onTriggerSuggestedAction,
    onDismissItem,
    t,
  ]);

  const canReply =
    Boolean(currentItem) &&
    currentItem?.kind !== "permission" &&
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
          void runGuardedAction(btn.id, btn.run);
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
    runGuardedAction,
    handleJump,
    onJumpToMessage,
    setMinimizedPersisted,
  ]);

  if (items.length === 0) {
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

  const effectiveAllCount = Math.max(totalPendingCount ?? items.length, items.length);
  const topItem = items[0];
  const topAccent = getUrgencyAccent(topItem.kind);

  // Minimized slim 1-line chip
  if (minimized || !currentItem) {
    return (
      <div
        data-testid="focus-deck-minimized-chip"
        role="region"
        aria-label={t("captain:focusDeck.ariaLabel")}
        className="flex items-center justify-between gap-2 h-8 px-2.5 rounded-lg border border-primary/35 bg-primary/8 text-xs"
      >
        <button
          type="button"
          data-testid="focus-deck-expand"
          onClick={() => setMinimizedPersisted(false)}
          className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer group"
        >
          <span
            className={cn("h-2 w-2 rounded-full shrink-0", topAccent.dot)}
          />
          <span className="font-semibold text-foreground tabular-nums shrink-0">
            {t("captain:focusDeck.needActionCount", { count: items.length })}
          </span>
          <span className="text-muted-foreground/70 shrink-0">·</span>
          <span className="truncate text-muted-foreground group-hover:text-foreground transition-colors">
            {topItem.title}
          </span>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="focus-deck-expand-btn"
            onClick={() => setMinimizedPersisted(false)}
            className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium text-primary hover:bg-primary/15 transition-colors cursor-pointer"
          >
            <span>{t("captain:focusDeck.expand")}</span>
            <ChevronUp className="h-3 w-3" />
          </button>
          {onOpenAllDrawer && (
            <button
              type="button"
              data-testid="focus-deck-chip-open-all"
              onClick={onOpenAllDrawer}
              className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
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
  const showSummary =
    Boolean(currentItem.summary.trim()) &&
    currentItem.summary.trim().toLowerCase() !==
      currentItem.title.trim().toLowerCase();

  return (
    <div
      data-testid="captain-focus-triage-deck"
      role="region"
      aria-label={t("captain:focusDeck.ariaLabel")}
      className={cn(
        "rounded-xl border bg-card text-card-foreground shadow-md overflow-hidden",
        accent.border,
      )}
    >
      {/* Header Row */}
      <div className="px-3 py-1.5 bg-muted/45 border-b border-border/70 flex items-center justify-between gap-2 min-h-[34px]">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={cn("h-2 w-2 rounded-full shrink-0", accent.dot)}
            aria-hidden="true"
          />
          <span
            data-testid="focus-deck-kind-badge"
            className={cn(
              "inline-flex items-center px-1.5 py-0.25 rounded-full text-[10.5px] font-semibold shrink-0",
              accent.badge,
            )}
          >
            {kindLabel}
          </span>
          <span
            data-testid="focus-deck-title"
            className="text-xs font-semibold text-foreground truncate"
            title={currentItem.title}
          >
            {currentItem.title}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {items.length > 1 && (
            <div className="inline-flex items-center gap-0.5 mr-0.5">
              <span
                data-testid="focus-deck-stepper"
                className="text-[11px] font-medium tabular-nums text-muted-foreground px-1"
              >
                {t("captain:focusDeck.stepper", {
                  current: clampedIndex + 1,
                  total: items.length,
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
              className="inline-flex items-center gap-1 h-6 px-1.5 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <span>{t("captain:focusDeck.jump")}</span>
              <ArrowUpRight className="h-3 w-3" />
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
              className="inline-flex items-center gap-1 h-6 px-1.5 rounded-md text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <span className="tabular-nums">
                {t("captain:focusDeck.allCount", { count: effectiveAllCount })}
              </span>
              <ArrowUpRight className="h-3 w-3" />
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
      <div className="px-3 py-2 space-y-2 max-h-[134px] overflow-y-auto">
        {showSummary && (
          <p
            data-testid="focus-deck-summary"
            className="text-xs text-muted-foreground line-clamp-2 leading-relaxed"
          >
            {currentItem.summary}
          </p>
        )}

        {/* Action Pills Row */}
        <div className="flex flex-wrap items-center gap-1.5">
          {actionButtons.map((btn, idx) => {
            const isRunningThis = busyActionId === btn.id;
            const isDisabled = busyActionId !== null;
            return (
              <button
                key={btn.id}
                type="button"
                data-testid={`focus-deck-action-${idx}`}
                disabled={isDisabled}
                title={btn.title}
                onClick={() => void runGuardedAction(btn.id, btn.run)}
                className={cn(
                  "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed",
                  btn.destructive
                    ? "border-destructive/35 bg-destructive/10 hover:bg-destructive/20 text-destructive"
                    : btn.primary
                      ? accent.primaryBtn
                      : "border-border bg-background/80 hover:bg-accent text-foreground",
                )}
              >
                {isRunningThis ? (
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                ) : (
                  <kbd className="text-[10px] px-1 rounded border border-current/25 bg-background/50 font-mono leading-tight opacity-80">
                    {idx + 1}
                  </kbd>
                )}
                <span className="truncate max-w-[200px]">{btn.label}</span>
              </button>
            );
          })}

          {canReply && !showInlineReplyForm && (
            <button
              type="button"
              data-testid="focus-deck-reply-toggle"
              disabled={busyActionId !== null}
              onClick={() => setReplyOpen(true)}
              className="inline-flex items-center gap-1 h-7 px-2 rounded-lg border border-border/80 bg-muted/35 hover:bg-accent text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              <MessageSquare className="h-3 w-3" />
              <span>{t("captain:focusDeck.reply")}</span>
            </button>
          )}

          {onDismissItem && currentItem.kind !== "permission" && (
            <button
              type="button"
              data-testid="focus-deck-dismiss"
              disabled={busyActionId !== null}
              aria-label={t("captain:focusDeck.dismissAria")}
              title={t("captain:focusDeck.dismissTooltip")}
              onClick={() =>
                void runGuardedAction("dismiss", () =>
                  onDismissItem(currentItem),
                )
              }
              className="inline-flex items-center justify-center h-7 w-7 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer ml-auto"
            >
              {busyActionId === "dismiss" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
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
              void runGuardedAction("reply", async () => {
                await onReplyToItem(currentItem, text);
                if (mountedRef.current) {
                  setReplyDraft("");
                  setReplyOpen(false);
                }
              });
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
              disabled={busyActionId !== null || !replyDraft.trim()}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
            >
              {busyActionId === "reply" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Send className="h-3 w-3" />
              )}
              <span>{t("captain:focusDeck.send")}</span>
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
