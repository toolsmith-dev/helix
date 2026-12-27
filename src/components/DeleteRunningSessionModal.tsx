import { useEffect } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Trash2, X } from "lucide-react";
import type { ProjectActivitySummary, Session } from "../types";
import { Button } from "./ui/button";

export interface SessionActivitySnapshot {
  isLoading?: boolean;
  isPromptLoading?: boolean;
  isTeamworkRunning?: boolean;
  hasPendingPermission?: boolean;
}

export interface RunningSessionDeleteContext {
  session: Session;
  reason: string;
  linkedTaskTitle?: string | null;
}

export function getRunningSessionDeleteContext(
  session: Session,
  sessionActivityById: Record<string, SessionActivitySnapshot | undefined>,
  projectActivityById: Record<string, ProjectActivitySummary | undefined>,
): RunningSessionDeleteContext | null {
  const activity = sessionActivityById[session.id];
  const projectSummary = session.project_id
    ? projectActivityById[session.project_id]
    : undefined;

  const linkedTask =
    projectSummary?.runningTasks.find((t) => t.sessionId === session.id) ?? null;
  const activeSessionRef =
    projectSummary?.activeSessions.find((s) => s.sessionId === session.id) ??
    null;

  const isTeamwork = Boolean(
    activity?.isTeamworkRunning || activeSessionRef?.isTeamwork,
  );
  const isPrompting = Boolean(
    activity?.isLoading ||
      activity?.isPromptLoading ||
      (activeSessionRef && !activeSessionRef.isTeamwork && !activeSessionRef.hasPendingPermission),
  );
  const hasPermission = Boolean(
    activity?.hasPendingPermission || activeSessionRef?.hasPendingPermission,
  );

  if (!linkedTask && !isTeamwork && !isPrompting && !hasPermission) {
    return null;
  }

  let reason = "an active agent response is in progress";
  if (linkedTask && isTeamwork) {
    reason = "a Teamwork task queue run is still in progress";
  } else if (linkedTask) {
    reason = "a queued task is still running";
  } else if (isTeamwork) {
    reason = "a Teamwork run is still in progress";
  } else if (hasPermission) {
    reason = "it is waiting on a permission request";
  }

  return {
    session,
    reason,
    linkedTaskTitle: linkedTask?.title ?? null,
  };
}

interface DeleteRunningSessionModalProps {
  context: RunningSessionDeleteContext | null;
  isDeleting?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function DeleteRunningSessionModal({
  context,
  isDeleting = false,
  onCancel,
  onConfirm,
}: DeleteRunningSessionModalProps) {
  const { t } = useTranslation("modals");

  useEffect(() => {
    if (!context) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isDeleting) {
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [context, isDeleting, onCancel]);

  if (!context || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-running-session-title"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-4"
      onClick={() => {
        if (!isDeleting) onCancel();
      }}
    >
      <div
        className="w-full max-w-md rounded-xl border border-border bg-card text-card-foreground shadow-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-lg bg-destructive/15 text-destructive flex items-center justify-center shrink-0">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="delete-running-session-title"
                className="text-sm font-semibold text-foreground"
              >
                {t("deleteRunningSession.title")}
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5 truncate max-w-[280px]">
                {context.session.title}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label={t("deleteRunningSession.closeAria")}
            disabled={isDeleting}
            onClick={onCancel}
            className="rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="text-xs text-muted-foreground space-y-2 leading-relaxed">
          <p>
            {context.linkedTaskTitle
              ? t("deleteRunningSession.warningWithTask", {
                  reason: context.reason,
                  taskTitle: context.linkedTaskTitle,
                })
              : t("deleteRunningSession.warning", {
                  reason: context.reason,
                })}
          </p>
          <p className="text-[11px] text-muted-foreground/80">
            {t("deleteRunningSession.cannotBeUndone")}
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isDeleting}
            onClick={onCancel}
          >
            {t("deleteRunningSession.keepRunning")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={isDeleting}
            onClick={onConfirm}
          >
            <Trash2 className="h-3.5 w-3.5 mr-1.5" />
            {isDeleting
              ? t("deleteRunningSession.deleting")
              : t("deleteRunningSession.stopAndDelete")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
