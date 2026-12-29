import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowRight, Bell, CheckCircle2, X } from "lucide-react";
import type { ActionNeededItem } from "../types";
import { cn } from "../lib/utils";
import { isComposingEvent } from "../utils/keyboard";
import {
  filterPendingActionsByKind,
  type PendingActionFilterKind,
  type PendingActionItem,
} from "../hooks/usePendingActions";
import ActionNeededCard, {
  dismissActionItemAndSync,
  type OpenSessionTargetOptions,
} from "./ActionNeededCard";

export type NeedsAttentionDrawerScope = "current" | "all";

export interface NeedsAttentionDrawerProps {
  open: boolean;
  onClose: () => void;
  allItems: PendingActionItem[];
  sessionItems: PendingActionItem[];
  activeSessionId?: string | null;
  activeSessionTitle?: string | null;
  activeSessionIsCaptain?: boolean;
  onOpenSession: (
    sessionId: string,
    projectId?: string | null,
    options?: OpenSessionTargetOptions,
  ) => void;
  onOpenFullInbox?: () => void;
  onOpenTaskReview?: (taskId: string, projectId?: string | null) => void;
  onResolved?: () => Promise<void> | void;
  onCaptainCardAction?: (args: {
    sessionId: string;
    messageId: string;
    notificationId: string;
    prompt: string;
    label?: string;
    title?: string | null;
    kind?: string | null;
  }) => Promise<void> | void;
}

function toActionNeededItem(item: PendingActionItem): ActionNeededItem | null {
  if (item.actionNeededItem) return item.actionNeededItem;
  if (item.permissionEvent && item.permissionRequestId) {
    return {
      id: item.id,
      kind: "pending_permission",
      projectId: item.projectId,
      projectName: item.projectName,
      projectAccentColor: item.projectAccentColor,
      sessionId: item.sessionId,
      sessionTitle: item.sessionTitle,
      title: item.title,
      subtitle: item.summary || null,
      createdAt: item.createdAt,
      payload: {
        requestId: item.permissionRequestId,
        sessionId: item.sessionId ?? "",
        toolName: item.permissionEvent.toolName ?? item.title,
        eventPayload: item.permissionEvent,
      },
    };
  }
  if (item.notificationId) {
    return {
      id: item.id,
      kind: "agent_notification",
      projectId: item.projectId,
      projectName: item.projectName,
      projectAccentColor: item.projectAccentColor,
      sessionId: item.sessionId,
      sessionTitle: item.sessionTitle,
      title: item.title,
      subtitle: item.summary || null,
      createdAt: item.createdAt,
      payload: {
        notificationId: item.notificationId,
        kind:
          item.captainMessageKind === "question"
            ? "captain_question"
            : item.captainMessageKind === "alert"
              ? "captain_alert"
              : "captain_milestone",
        urgency: item.kind === "fyi" ? "info" : "action_needed",
        title: item.title,
        body: item.summary,
        actionPayloadJson: JSON.stringify({
          captainSessionId: item.sessionId,
          messageId: item.messageId,
          suggestedActions: item.suggestedActions,
        }),
      },
    };
  }
  return null;
}

export default function NeedsAttentionDrawer({
  open,
  onClose,
  allItems,
  sessionItems,
  activeSessionId = null,
  activeSessionTitle = null,
  activeSessionIsCaptain = false,
  onOpenSession,
  onOpenFullInbox,
  onOpenTaskReview,
  onResolved,
  onCaptainCardAction,
}: NeedsAttentionDrawerProps) {
  const { t } = useTranslation(["inbox", "common"]);
  const hasActiveSession = Boolean(activeSessionId);
  const [scope, setScope] = useState<NeedsAttentionDrawerScope>(() =>
    hasActiveSession && sessionItems.length > 0 ? "current" : "all",
  );
  const [kindFilter, setKindFilter] = useState<PendingActionFilterKind>("all");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  // Choose smart default scope whenever drawer transitions from closed -> open
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setScope(hasActiveSession && sessionItems.length > 0 ? "current" : "all");
      setKindFilter("all");
      setErrorMessage(null);
    }
    wasOpenRef.current = open;
  }, [open, hasActiveSession, sessionItems.length]);

  // If active session disappears while scoped to current, switch to all
  useEffect(() => {
    if (!hasActiveSession && scope === "current") {
      setScope("all");
    }
  }, [hasActiveSession, scope]);

  // Escape key closes the drawer
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isComposingEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const effectiveScope: NeedsAttentionDrawerScope = hasActiveSession
    ? scope
    : "all";

  const scopedItems = useMemo(
    () => (effectiveScope === "current" ? sessionItems : allItems),
    [effectiveScope, sessionItems, allItems],
  );

  const showKindFilters = scopedItems.length >= 5;

  const filteredItems = useMemo(
    () =>
      showKindFilters
        ? filterPendingActionsByKind(scopedItems, kindFilter)
        : scopedItems,
    [showKindFilters, scopedItems, kindFilter],
  );

  // Reset kind filter if count drops below threshold
  useEffect(() => {
    if (!showKindFilters && kindFilter !== "all") {
      setKindFilter("all");
    }
  }, [showKindFilters, kindFilter]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const currentScopeLabel = activeSessionIsCaptain
    ? t("inbox:drawer.scopeThisCaptain")
    : t("inbox:drawer.scopeCurrentChat");

  const kindFilterOptions: Array<{
    id: PendingActionFilterKind;
    label: string;
  }> = [
    { id: "all", label: t("inbox:drawer.filters.all") },
    { id: "questions", label: t("inbox:drawer.filters.questions") },
    { id: "permissions", label: t("inbox:drawer.filters.permissions") },
    { id: "milestones", label: t("inbox:drawer.filters.milestones") },
  ];

  const handleJump = (
    sessionId: string,
    projectId?: string | null,
    options?: OpenSessionTargetOptions,
  ) => {
    onClose();
    onOpenSession(sessionId, projectId, options);
  };

  const handleDismiss = (item: ActionNeededItem) => {
    dismissActionItemAndSync(item.id);
    void onResolved?.();
  };

  return createPortal(
    <div
      data-testid="needs-attention-drawer-portal"
      className="fixed inset-0 z-[60] flex justify-end"
    >
      {/* Backdrop */}
      <div
        data-testid="needs-attention-drawer-backdrop"
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-background/60 dark:bg-black/55 backdrop-blur-[2px] transition-opacity"
      />

      {/* Slide-over panel */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={t("inbox:drawer.ariaLabel")}
        data-testid="needs-attention-drawer"
        data-needs-attention-drawer="true"
        className="relative z-10 w-full sm:w-[460px] sm:max-w-[92vw] h-dvh bg-card text-card-foreground border-l border-border shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 border-b border-border bg-card space-y-2.5 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Bell className="h-4 w-4 text-amber-500 shrink-0" />
              <h2 className="text-sm font-semibold text-foreground truncate">
                {t("inbox:drawer.title")}
              </h2>
              <span
                data-testid="needs-attention-drawer-count"
                className={cn(
                  "tabular-nums text-[11px] px-1.5 py-0.25 rounded-full font-semibold shrink-0",
                  scopedItems.length > 0
                    ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {scopedItems.length}
              </span>
              {activeSessionTitle && effectiveScope === "current" && (
                <span className="text-[11px] text-muted-foreground truncate hidden sm:inline">
                  · {activeSessionTitle}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <kbd className="hidden sm:inline-block text-[10px] px-1.5 py-0.5 rounded border border-border bg-muted/60 text-muted-foreground font-mono">
                Alt+A
              </kbd>
              <button
                type="button"
                data-testid="needs-attention-drawer-close"
                aria-label={t("common:actions.close")}
                title={t("inbox:drawer.closeTooltip")}
                onClick={onClose}
                className="inline-flex items-center justify-center h-9 w-9 sm:h-7 sm:w-7 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Scope toggle & Kind filters */}
          {(hasActiveSession || showKindFilters) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              {hasActiveSession && (
                <div
                  role="tablist"
                  aria-label={t("inbox:drawer.scopeAriaLabel")}
                  data-testid="needs-attention-scope-toggle"
                  className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-muted/60 border border-border/80"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveScope === "current"}
                    data-testid="needs-attention-scope-current"
                    onClick={() => setScope("current")}
                    className={cn(
                      "inline-flex items-center gap-1.5 h-6 px-2.5 rounded-md text-[11.5px] font-medium transition-colors cursor-pointer whitespace-nowrap",
                      effectiveScope === "current"
                        ? "bg-background text-foreground shadow-xs font-semibold"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span>{currentScopeLabel}</span>
                    <span
                      className={cn(
                        "tabular-nums text-[10px] px-1.25 rounded-full font-semibold",
                        effectiveScope === "current" && sessionItems.length > 0
                          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {sessionItems.length}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveScope === "all"}
                    data-testid="needs-attention-scope-all"
                    onClick={() => setScope("all")}
                    className={cn(
                      "inline-flex items-center gap-1.5 h-6 px-2.5 rounded-md text-[11.5px] font-medium transition-colors cursor-pointer whitespace-nowrap",
                      effectiveScope === "all"
                        ? "bg-background text-foreground shadow-xs font-semibold"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span>{t("inbox:drawer.scopeAllProjects")}</span>
                    <span
                      className={cn(
                        "tabular-nums text-[10px] px-1.25 rounded-full font-semibold",
                        effectiveScope === "all" && allItems.length > 0
                          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {allItems.length}
                    </span>
                  </button>
                </div>
              )}

              {showKindFilters && (
                <div
                  role="group"
                  aria-label={t("inbox:drawer.filtersAriaLabel")}
                  data-testid="needs-attention-kind-filters"
                  className="flex flex-wrap items-center gap-1"
                >
                  {kindFilterOptions.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`needs-attention-filter-${opt.id}`}
                      aria-pressed={kindFilter === opt.id}
                      onClick={() => setKindFilter(opt.id)}
                      className={cn(
                        "h-6 px-2 rounded-full text-[11px] font-medium border transition-colors cursor-pointer",
                        kindFilter === opt.id
                          ? "border-primary/40 bg-primary/15 text-primary"
                          : "border-border/70 bg-muted/30 text-muted-foreground hover:text-foreground hover:bg-accent",
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Error banner */}
        {errorMessage && (
          <div
            role="alert"
            className="mx-4 mt-3 px-3 py-2 rounded-lg border border-destructive/30 bg-destructive/10 text-xs text-destructive flex items-center justify-between gap-2"
          >
            <span className="truncate">{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              aria-label={t("inbox:errors.dismissAriaLabel")}
              className="shrink-0 hover:opacity-75 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Body */}
        <div
          data-testid="needs-attention-drawer-body"
          className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-2.5"
        >
          {filteredItems.length === 0 ? (
            <div
              data-testid="needs-attention-drawer-empty"
              className="py-10 px-5 text-center rounded-xl border border-dashed border-border bg-background/50 flex flex-col items-center gap-2"
            >
              <div className="h-9 w-9 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                <CheckCircle2 className="h-5 w-5" />
              </div>
              <p className="text-sm font-semibold text-foreground">
                {t("inbox:drawer.emptyTitle")}
              </p>
              <p className="text-xs text-muted-foreground max-w-[300px]">
                {effectiveScope === "current" && allItems.length > 0
                  ? t("inbox:drawer.emptyCurrentHasOther", {
                      count: allItems.length,
                    })
                  : t("inbox:drawer.emptyDescription")}
              </p>
              {effectiveScope === "current" && allItems.length > 0 && (
                <button
                  type="button"
                  data-testid="needs-attention-switch-to-all"
                  onClick={() => setScope("all")}
                  className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline cursor-pointer"
                >
                  <span>
                    {t("inbox:drawer.viewAllProjects", {
                      count: allItems.length,
                    })}
                  </span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          ) : (
            filteredItems.map((pendingItem) => {
              const cardItem = toActionNeededItem(pendingItem);
              if (!cardItem) return null;
              const canRouteThroughActiveCaptain =
                Boolean(onCaptainCardAction) &&
                activeSessionIsCaptain &&
                Boolean(activeSessionId) &&
                pendingItem.sessionId === activeSessionId;
              return (
                <ActionNeededCard
                  key={pendingItem.id}
                  item={cardItem}
                  compact={false}
                  testId={`needs-attention-card-${pendingItem.id}`}
                  onOpenSession={handleJump}
                  onOpenTaskReview={
                    onOpenTaskReview
                      ? (taskId, projectId) => {
                          onClose();
                          onOpenTaskReview(taskId, projectId);
                        }
                      : undefined
                  }
                  onDismissItem={handleDismiss}
                  onResolved={onResolved}
                  onError={setErrorMessage}
                  onCaptainCardAction={
                    canRouteThroughActiveCaptain
                      ? onCaptainCardAction
                      : undefined
                  }
                />
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] border-t border-border bg-background/60 flex items-center justify-between gap-2 text-xs text-muted-foreground shrink-0">
          <span className="truncate">{t("inbox:drawer.footerHint")}</span>
          {onOpenFullInbox && (
            <button
              type="button"
              data-testid="needs-attention-open-full-inbox"
              onClick={() => {
                onClose();
                onOpenFullInbox();
              }}
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline shrink-0 cursor-pointer"
            >
              <span>{t("inbox:drawer.openFullInbox")}</span>
              <ArrowRight className="h-3 w-3" />
            </button>
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
