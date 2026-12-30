import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Loader2,
  Play,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import { Button } from "./ui/button";
import { cn } from "../lib/utils";
import type {
  InterruptedSessionInfo,
  ResumeInterruptedSessionsResult,
} from "../types";

export interface InterruptedSessionsBannerProps {
  sessions: InterruptedSessionInfo[];
  onResume: (
    sessionIds?: string[],
  ) => Promise<ResumeInterruptedSessionsResult | void>;
  onDismiss: (sessionIds?: string[]) => Promise<number | void>;
  onOpenSession?: (sessionId: string, projectId: string | null) => void;
}

export default function InterruptedSessionsBanner({
  sessions,
  onResume,
  onDismiss,
  onOpenSession,
}: InterruptedSessionsBannerProps) {
  const { t } = useTranslation("common");
  const [expanded, setExpanded] = useState(false);
  const [deselectedIds, setDeselectedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [isResuming, setIsResuming] = useState(false);
  const [isDismissing, setIsDismissing] = useState(false);
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Prune stale deselected IDs whenever the interrupted sessions list updates.
  useEffect(() => {
    const validIds = new Set(sessions.map((s) => s.sessionId));
    setDeselectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [sessions]);

  const selectedIds = useMemo(
    () =>
      sessions
        .filter((s) => !deselectedIds.has(s.sessionId))
        .map((s) => s.sessionId),
    [sessions, deselectedIds],
  );

  if (sessions.length === 0) {
    return null;
  }

  const allSelected = selectedIds.length === sessions.length;
  const noneSelected = selectedIds.length === 0;
  const busy = isResuming || isDismissing || activeRowId !== null;
  const crashLoopCount = sessions.filter((s) => s.crashLoopBlocked).length;

  const toggleSelect = (sessionId: string) => {
    setDeselectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allSelected) {
      setDeselectedIds(new Set(sessions.map((s) => s.sessionId)));
    } else {
      setDeselectedIds(new Set());
    }
  };

  const handleResume = async (ids?: string[]) => {
    if (busy) return;
    const targetIds = ids ?? (allSelected ? undefined : selectedIds);
    if (targetIds && targetIds.length === 0) return;
    setErrorMessage(null);
    if (ids && ids.length === 1) {
      setActiveRowId(ids[0]);
    } else {
      setIsResuming(true);
    }
    try {
      await onResume(targetIds);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : t("recovery.resumeFailed"),
      );
    } finally {
      setIsResuming(false);
      setActiveRowId(null);
    }
  };

  const handleDismiss = async (ids?: string[]) => {
    if (busy) return;
    const targetIds = ids ?? (allSelected ? undefined : selectedIds);
    if (targetIds && targetIds.length === 0) return;
    setErrorMessage(null);
    if (ids && ids.length === 1) {
      setActiveRowId(ids[0]);
    } else {
      setIsDismissing(true);
    }
    try {
      await onDismiss(targetIds);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : t("recovery.dismissFailed"),
      );
    } finally {
      setIsDismissing(false);
      setActiveRowId(null);
    }
  };

  const titleText =
    sessions.length === 1
      ? t("recovery.bannerTitleOne")
      : t("recovery.bannerTitleMany", { count: sessions.length });

  const resumeLabel = isResuming
    ? t("recovery.resuming")
    : allSelected
      ? t("recovery.resumeAll")
      : t("recovery.resumeSelected", { count: selectedIds.length });

  return (
    <div
      role="status"
      data-testid="interrupted-sessions-banner"
      className="border-b border-amber-500/35 bg-amber-500/10 text-xs shrink-0"
    >
      <div className="px-3 py-2 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-3 min-w-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
          <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-semibold text-foreground truncate">
              {titleText}
            </span>
            <span className="text-muted-foreground hidden md:inline truncate">
              {t("recovery.bannerSubtitle")}
            </span>
            {crashLoopCount > 0 && (
              <span
                data-testid="interrupted-crash-loop-summary"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-destructive/15 text-destructive border border-destructive/30"
              >
                <ShieldAlert className="h-3 w-3 shrink-0" />
                {t("recovery.crashLoopSummary", { count: crashLoopCount })}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="interrupted-toggle-details"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="gap-1 border-amber-500/35 bg-background/60 hover:bg-background"
          >
            {expanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            {expanded ? t("recovery.hideDetails") : t("recovery.chooseSessions")}
          </Button>
          <Button
            type="button"
            size="xs"
            data-testid="interrupted-resume-button"
            disabled={busy || noneSelected}
            onClick={() => void handleResume()}
            className="gap-1"
          >
            {isResuming ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RotateCcw className="h-3 w-3" />
            )}
            {resumeLabel}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="interrupted-dismiss-button"
            disabled={busy || noneSelected}
            onClick={() => void handleDismiss()}
            className="text-muted-foreground hover:text-foreground"
          >
            {allSelected
              ? t("recovery.dismissAll")
              : t("recovery.dismissSelected", { count: selectedIds.length })}
          </Button>
          <button
            type="button"
            aria-label={t("recovery.dismissAria")}
            data-testid="interrupted-close-button"
            disabled={busy}
            onClick={() => void handleDismiss(sessions.map((s) => s.sessionId))}
            className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          data-testid="interrupted-banner-error"
          className="px-3 pb-2 text-[11px] text-destructive flex items-center gap-1.5"
        >
          <AlertTriangle className="h-3 w-3 shrink-0" />
          <span className="truncate">{errorMessage}</span>
        </div>
      )}

      {expanded && (
        <div
          data-testid="interrupted-sessions-list"
          className="border-t border-amber-500/25 bg-background/70 px-3 py-2 space-y-1.5"
        >
          <div className="flex items-center justify-between gap-2 pb-1 border-b border-border/50 text-[11px] text-muted-foreground">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                data-testid="interrupted-select-all"
                checked={allSelected}
                onChange={toggleSelectAll}
                disabled={busy}
                className="h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span>
                {t("recovery.selectedCount", {
                  selected: selectedIds.length,
                  total: sessions.length,
                })}
              </span>
            </label>
            <span className="text-[10px] text-muted-foreground">
              {t("recovery.nudgeHint")}
            </span>
          </div>

          <ul className="space-y-1 max-h-48 overflow-y-auto pr-0.5">
            {sessions.map((session) => {
              const checked = !deselectedIds.has(session.sessionId);
              const rowBusy = activeRowId === session.sessionId;
              return (
                <li
                  key={session.sessionId}
                  data-testid={`interrupted-session-row-${session.sessionId}`}
                  className={cn(
                    "flex items-center justify-between gap-2 rounded-md px-2 py-1.5 border transition-colors",
                    checked
                      ? "border-border/70 bg-card/70"
                      : "border-transparent bg-muted/30 opacity-75",
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      data-testid={`interrupted-select-${session.sessionId}`}
                      checked={checked}
                      onChange={() => toggleSelect(session.sessionId)}
                      disabled={busy}
                      aria-label={t("recovery.selectSessionAria", {
                        title: session.title,
                      })}
                      className="h-3.5 w-3.5 rounded border-border accent-primary shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        {onOpenSession ? (
                          <button
                            type="button"
                            onClick={() =>
                              onOpenSession(
                                session.sessionId,
                                session.projectId,
                              )
                            }
                            className="font-medium text-foreground hover:text-primary hover:underline truncate inline-flex items-center gap-1 text-left"
                          >
                            <span className="truncate">{session.title}</span>
                            <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-60" />
                          </button>
                        ) : (
                          <span className="font-medium text-foreground truncate">
                            {session.title}
                          </span>
                        )}
                        {session.projectName && (
                          <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] bg-muted text-muted-foreground border border-border/60 truncate max-w-[140px]">
                            {session.projectName}
                          </span>
                        )}
                        {session.worktreeBranch && (
                          <span className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-mono bg-muted/70 text-muted-foreground border border-border/60 truncate max-w-[160px]">
                            <GitBranch className="h-2.5 w-2.5 shrink-0" />
                            <span className="truncate">
                              {session.worktreeBranch}
                            </span>
                          </span>
                        )}
                        {session.crashLoopBlocked && (
                          <span
                            data-testid={`interrupted-crash-loop-badge-${session.sessionId}`}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-destructive/15 text-destructive border border-destructive/30"
                          >
                            <ShieldAlert className="h-2.5 w-2.5 shrink-0" />
                            {t("recovery.crashLoopBadge", {
                              count: session.interruptedTurnCount,
                            })}
                          </span>
                        )}
                      </div>
                      {session.completionError && (
                        <p className="text-[11px] text-muted-foreground truncate mt-0.5">
                          {session.completionError}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid={`interrupted-resume-one-${session.sessionId}`}
                      disabled={busy}
                      onClick={() => void handleResume([session.sessionId])}
                      className="h-6 px-2 text-[11px] gap-1"
                    >
                      {rowBusy ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Play className="h-2.5 w-2.5" />
                      )}
                      {t("recovery.resumeOne")}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid={`interrupted-dismiss-one-${session.sessionId}`}
                      disabled={busy}
                      onClick={() => void handleDismiss([session.sessionId])}
                      className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      {t("recovery.dismissOne")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
