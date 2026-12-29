import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Compass,
  FileText,
  GitBranch,
  Info,
  Loader2,
  MessageSquarePlus,
  PauseCircle,
  Play,
} from "lucide-react";
import type {
  CaptainMessageKind,
  CaptainMessageMetadata,
  CaptainSuggestedAction,
  CaptainWorkstreamSummary,
  Message,
} from "../../types";
import { cn } from "../../lib/utils";
import { stripMarkdownToPlainText } from "../../utils/stripMarkdown";
import MarkdownMessage from "../MarkdownMessage";

export function parseCaptainMessageMetadata(
  raw?: string | null,
): CaptainMessageMetadata | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const kind =
      typeof parsed.captainMessageKind === "string"
        ? (parsed.captainMessageKind as CaptainMessageKind)
        : undefined;
    const title =
      typeof parsed.title === "string" && parsed.title.trim()
        ? parsed.title.trim()
        : null;
    const relatedSessionIds = Array.isArray(parsed.relatedSessionIds)
      ? parsed.relatedSessionIds.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        )
      : undefined;
    const relatedSessionId =
      typeof parsed.relatedSessionId === "string" &&
      parsed.relatedSessionId.trim()
        ? parsed.relatedSessionId.trim()
        : null;
    const turnKind =
      parsed.turnKind === "user" ||
      parsed.turnKind === "wakeup" ||
      parsed.turnKind === "nudge"
        ? parsed.turnKind
        : undefined;
    const notificationId =
      typeof parsed.notificationId === "string" && parsed.notificationId.trim()
        ? parsed.notificationId.trim()
        : null;
    const rawSuggestedActions = Array.isArray(parsed.suggestedActions)
      ? parsed.suggestedActions
      : [];
    const suggestedActions: CaptainSuggestedAction[] = [];
    for (const entry of rawSuggestedActions) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const label = typeof obj.label === "string" ? obj.label.trim() : "";
      const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
      if (label && prompt) {
        suggestedActions.push({ label, prompt });
        if (suggestedActions.length >= 6) break;
      }
    }
    return {
      captainMessageKind: kind,
      title,
      relatedSessionIds,
      relatedSessionId,
      turnKind,
      notificationId,
      ...(suggestedActions.length > 0 ? { suggestedActions } : {}),
    };
  } catch {
    return null;
  }
}

interface CaptainMessageCardProps {
  message: Message;
  sessionId: string;
  workstreams?: CaptainWorkstreamSummary[];
  onOpenSession?: (sessionId: string) => void;
  onReferenceWorkstream?: (sessionId: string) => void;
  onOpenFile?: (path: string, range?: { startLine: number; endLine?: number }) => void;
  onDownloadFile?: (path: string) => void;
  onRevealFile?: (path: string) => void;
  knownFiles?: Array<{ name: string; path: string }>;
  contentOverride?: string;
  workstreamById?: Map<string, CaptainWorkstreamSummary>;
  notificationId?: string | null;
  notificationStatus?: "active" | "acknowledged" | null;
  captainNotificationsLoaded?: boolean;
  isActed?: boolean;
  selectedActionLabel?: string | null;
  onAcknowledgeNotification?: (notificationId: string) => void | Promise<void>;
  onAcknowledgeCard?: (messageId: string) => void | Promise<void>;
  onTriggerSuggestedAction?: (prompt: string, label?: string) => void | Promise<void>;
  onResumeMonitoring?: () => void | Promise<void>;
  loopGuardPaused?: boolean;
  isCaptainRunning?: boolean;
}

const KIND_STYLES: Record<
  CaptainMessageKind,
  {
    border: string;
    bg: string;
    badgeBg: string;
    badgeText: string;
    label: string;
    Icon: typeof Compass;
  }
> = {
  update: {
    border: "border-l-primary/70 border-border/70",
    bg: "bg-card/80",
    badgeBg: "bg-primary/10",
    badgeText: "text-primary",
    label: "Update",
    Icon: Compass,
  },
  milestone: {
    border: "border-l-emerald-500 border-emerald-500/25",
    bg: "bg-emerald-500/[0.04]",
    badgeBg: "bg-emerald-500/15",
    badgeText: "text-emerald-600 dark:text-emerald-400",
    label: "Milestone",
    Icon: CheckCircle2,
  },
  summary: {
    border: "border-l-indigo-500 border-indigo-500/25",
    bg: "bg-indigo-500/[0.04]",
    badgeBg: "bg-indigo-500/15",
    badgeText: "text-indigo-600 dark:text-indigo-400",
    label: "Summary",
    Icon: FileText,
  },
  alert: {
    border: "border-l-amber-500 border-amber-500/30",
    bg: "bg-amber-500/[0.05]",
    badgeBg: "bg-amber-500/15",
    badgeText: "text-amber-700 dark:text-amber-300",
    label: "Alert",
    Icon: AlertTriangle,
  },
  loop_guard: {
    border: "border-l-amber-500 border-amber-500/40",
    bg: "bg-amber-500/[0.08]",
    badgeBg: "bg-amber-500/20",
    badgeText: "text-amber-700 dark:text-amber-300",
    label: "Autonomous Updates Paused",
    Icon: PauseCircle,
  },
  fallback: {
    border: "border-l-muted-foreground/40 border-border/70",
    bg: "bg-muted/25",
    badgeBg: "bg-muted",
    badgeText: "text-muted-foreground",
    label: "Captain",
    Icon: Info,
  },
  question: {
    border: "border-l-sky-500 border-sky-500/25",
    bg: "bg-sky-500/[0.04]",
    badgeBg: "bg-sky-500/15",
    badgeText: "text-sky-600 dark:text-sky-400",
    label: "Question",
    Icon: Compass,
  },
};

  const KIND_ACTION_PILL_STYLES: Record<CaptainMessageKind, string> = {
    milestone:
      "border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 focus-visible:ring-emerald-500/50",
    alert:
      "border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-800 dark:text-amber-300 focus-visible:ring-amber-500/50",
    loop_guard:
      "border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-800 dark:text-amber-300 focus-visible:ring-amber-500/50",
    summary:
      "border-indigo-500/35 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 focus-visible:ring-indigo-500/50",
    update:
      "border-primary/35 bg-primary/10 hover:bg-primary/20 text-primary focus-visible:ring-primary/50",
    question:
      "border-sky-500/35 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 focus-visible:ring-sky-500/50",
    fallback:
      "border-border bg-background/80 hover:bg-accent text-foreground focus-visible:ring-primary/50",
  };

const CaptainMessageCard = memo(function CaptainMessageCard({
  message,
  sessionId,
  workstreams = [],
  workstreamById: workstreamByIdProp,
  contentOverride,
  onOpenSession,
  onReferenceWorkstream,
  onOpenFile,
  onDownloadFile,
  onRevealFile,
  knownFiles,
  notificationId,
  notificationStatus,
  captainNotificationsLoaded = true,
  isActed = false,
  selectedActionLabel = null,
  onAcknowledgeNotification,
  onAcknowledgeCard,
  onTriggerSuggestedAction,
  onResumeMonitoring,
  loopGuardPaused = false,
  isCaptainRunning = false,
}: CaptainMessageCardProps) {
  const { t } = useTranslation("captain");
  const metadata = useMemo(
    () => parseCaptainMessageMetadata(message.metadata_json),
    [message.metadata_json],
  );
  const [isAcknowledging, setIsAcknowledging] = useState(false);
  const [isResumingMonitoring, setIsResumingMonitoring] = useState(false);
  const [sendingActionIndex, setSendingActionIndex] = useState<number | null>(null);
  const sendingActionRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const kind: CaptainMessageKind = metadata?.captainMessageKind ?? "update";
  const style = KIND_STYLES[kind] ?? KIND_STYLES.update;
  const actionPillStyle =
    KIND_ACTION_PILL_STYLES[kind] ?? KIND_ACTION_PILL_STYLES.update;
  const KindIcon = style.Icon;
  const resolvedNotificationId = notificationId ?? metadata?.notificationId ?? null;
  const isAcknowledgeableKind = kind === "milestone" || kind === "alert";
  const suggestedActions = metadata?.suggestedActions ?? [];
  const isCardAcknowledged = notificationStatus === "acknowledged" || isActed;
  const isHydrationPending = !captainNotificationsLoaded;
  const canAcknowledgeViaNotification =
    notificationStatus === "active" && Boolean(resolvedNotificationId);
  const canAcknowledgeLocally =
    !resolvedNotificationId &&
    notificationStatus == null &&
    !isActed &&
    !isHydrationPending &&
    suggestedActions.length > 0 &&
    Boolean(onAcknowledgeCard);
  const showAckControl =
    isAcknowledgeableKind &&
    (canAcknowledgeViaNotification ||
      isCardAcknowledged ||
      canAcknowledgeLocally);
  const isNotificationPending =
    isHydrationPending ||
    (Boolean(resolvedNotificationId) && notificationStatus == null);
  const showSuggestedActions =
    suggestedActions.length > 0 &&
    !isCardAcknowledged &&
    !isNotificationPending;

  const handleSuggestedActionClick = async (
    e: React.MouseEvent<HTMLButtonElement>,
    idx: number,
    prompt: string,
    label: string,
  ) => {
    e.stopPropagation();
    if (!onTriggerSuggestedAction || sendingActionRef.current) {
      return;
    }
    sendingActionRef.current = true;
    setSendingActionIndex(idx);
    try {
      await onTriggerSuggestedAction(prompt, label);
    } finally {
      sendingActionRef.current = false;
      if (mountedRef.current) {
        setSendingActionIndex(null);
      }
    }
  };

  const handleResumeMonitoring = async () => {
    if (!onResumeMonitoring || isResumingMonitoring) return;
    setIsResumingMonitoring(true);
    try {
      await onResumeMonitoring();
    } finally {
      if (mountedRef.current) {
        setIsResumingMonitoring(false);
      }
    }
  };

  const handleAcknowledge = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (isAcknowledging) {
      return;
    }
    if (resolvedNotificationId && onAcknowledgeNotification) {
      setIsAcknowledging(true);
      try {
        await onAcknowledgeNotification(resolvedNotificationId);
      } finally {
        if (mountedRef.current) {
          setIsAcknowledging(false);
        }
      }
      return;
    }
    if (!resolvedNotificationId && onAcknowledgeCard) {
      setIsAcknowledging(true);
      try {
        await onAcknowledgeCard(message.id);
      } finally {
        if (mountedRef.current) {
          setIsAcknowledging(false);
        }
      }
    }
  };

  const relatedIds = useMemo(() => {
    const ids = new Set<string>();
    if (metadata?.relatedSessionIds) {
      for (const id of metadata.relatedSessionIds) ids.add(id);
    }
    if (metadata?.relatedSessionId) {
      ids.add(metadata.relatedSessionId);
    }
    return Array.from(ids);
  }, [metadata]);

  const workstreamById = useMemo(() => {
    if (workstreamByIdProp) return workstreamByIdProp;
    const map = new Map<string, CaptainWorkstreamSummary>();
    for (const ws of workstreams) {
      map.set(ws.sessionId, ws);
    }
    return map;
  }, [workstreamByIdProp, workstreams]);

  const showHeader =
    Boolean(metadata?.title) ||
    kind === "milestone" ||
    kind === "summary" ||
    kind === "alert" ||
    kind === "loop_guard";

  return (
    <div
      data-testid="captain-message-card"
      data-captain-kind={kind}
      className={cn(
        "rounded-xl border border-l-[3px] px-4 py-3 space-y-2 transition-colors",
        style.border,
        style.bg,
      )}
    >
      {showHeader && (
        <div className="space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center flex-wrap gap-2 min-w-0">
              <span
                className={cn(
                  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0",
                  style.badgeBg,
                  style.badgeText,
                )}
              >
                <KindIcon className="h-3 w-3 shrink-0" />
                {t(`messageCard.kinds.${kind}`, { defaultValue: style.label })}
              </span>
              {metadata?.title && !showAckControl && (
                <h4
                  data-testid="captain-message-title"
                  className="text-sm font-semibold text-foreground leading-snug break-words min-w-0"
                >
                  {metadata.title}
                </h4>
              )}
            </div>
            {showAckControl && (
              <div className="shrink-0">
                {!isCardAcknowledged &&
                (canAcknowledgeViaNotification || canAcknowledgeLocally) ? (
                  <button
                    type="button"
                    data-testid="captain-message-acknowledge-btn"
                    disabled={
                      isAcknowledging ||
                      (canAcknowledgeViaNotification
                        ? !onAcknowledgeNotification
                        : !onAcknowledgeCard)
                    }
                    onClick={handleAcknowledge}
                    title={t("messageCard.acknowledgeTooltip")}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium border shadow-sm transition-all cursor-pointer active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 disabled:opacity-60 disabled:cursor-wait",
                      kind === "alert"
                        ? "border-amber-600/80 bg-amber-500 text-amber-950 hover:bg-amber-400 active:bg-amber-600 focus-visible:ring-amber-500/50 dark:border-amber-400/70 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400 dark:active:bg-amber-600"
                        : "border-emerald-700/80 bg-emerald-600 text-white hover:bg-emerald-700 active:bg-emerald-800 focus-visible:ring-emerald-500/50 dark:border-emerald-400/60 dark:bg-emerald-600 dark:text-white dark:hover:bg-emerald-500 dark:active:bg-emerald-700",
                    )}
                  >
                    {isAcknowledging && (
                      <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                    )}
                    <span>
                      {isAcknowledging
                        ? t("messageCard.acknowledging")
                        : t("messageCard.acknowledge")}
                    </span>
                  </button>
                ) : (
                  <span
                    data-testid="captain-message-acknowledged-badge"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-medium text-muted-foreground/85 select-none"
                  >
                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{t("messageCard.acknowledged")}</span>
                  </span>
                )}
              </div>
            )}
          </div>
          {metadata?.title && showAckControl && (
            <h4
              data-testid="captain-message-title"
              className="text-sm font-semibold text-foreground leading-snug break-words"
            >
              {metadata.title}
            </h4>
          )}
        </div>
      )}

      <div className="min-w-0">
        <MarkdownMessage
          content={contentOverride ?? message.content}
          sessionId={sessionId}
          onOpenFile={onOpenFile}
          onDownloadFile={onDownloadFile}
          onRevealFile={onRevealFile}
          knownFiles={knownFiles}
        />
      </div>

      {kind === "loop_guard" && loopGuardPaused && onResumeMonitoring && (
        <div className="pt-1">
          <button
            type="button"
            data-testid="captain-resume-monitoring-btn"
            disabled={isResumingMonitoring}
            aria-busy={isResumingMonitoring || undefined}
            onClick={() => void handleResumeMonitoring()}
            className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 px-2.5 py-1 text-xs font-medium text-amber-800 dark:text-amber-300 transition-colors cursor-pointer active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-amber-500/50 disabled:opacity-60 disabled:cursor-wait"
          >
            {isResumingMonitoring ? (
              <Loader2 className="h-3 w-3 animate-spin shrink-0" />
            ) : (
              <Play className="h-3 w-3 shrink-0" />
            )}
            <span>
              {isResumingMonitoring
                ? t("loopGuard.resuming")
                : t("loopGuard.resumeMonitoring")}
            </span>
          </button>
        </div>
      )}

      {relatedIds.length > 0 && (
        <div
          data-testid="captain-related-workstreams"
          className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-border/50"
        >
          <span className="text-[11px] text-muted-foreground mr-0.5">
            {t("messageCard.workstreamsLabel")}
          </span>
          {relatedIds.map((wsId) => {
            const ws = workstreamById.get(wsId);
            const label =
              ws?.title ||
              t("messageCard.sessionFallback", { id: wsId.slice(0, 8) });
            return (
              <span
                key={wsId}
                data-testid={`captain-related-workstream-pill-${wsId}`}
                className="inline-flex items-stretch rounded-md border border-border/80 bg-background/80 overflow-hidden"
              >
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSession?.(wsId);
                  }}
                  disabled={!onOpenSession}
                  title={
                    ws?.worktreeBranch
                      ? `${label} (${ws.worktreeBranch})`
                      : label
                  }
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium hover:bg-accent hover:text-accent-foreground text-foreground transition-colors cursor-pointer disabled:cursor-default disabled:opacity-70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/50"
                >
                  {ws?.worktreeBranch && (
                    <GitBranch className="h-2.5 w-2.5 text-muted-foreground shrink-0" />
                  )}
                  <span className="max-w-[180px] truncate">{label}</span>
                  {onOpenSession && (
                    <ArrowUpRight className="h-2.5 w-2.5 text-muted-foreground shrink-0" />
                  )}
                </button>
                {onReferenceWorkstream && (
                  <button
                    type="button"
                    data-testid={`captain-related-workstream-ref-${wsId}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onReferenceWorkstream(wsId);
                    }}
                    aria-label={t("messageCard.referenceWorkstreamAria", {
                      title: label,
                    })}
                    title={t("messageCard.referenceWorkstreamTitle")}
                    className="inline-flex items-center justify-center px-1.5 py-0.5 border-l border-border/70 text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/50"
                  >
                    <MessageSquarePlus className="h-2.5 w-2.5 shrink-0" />
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}

      {showSuggestedActions && (
        <div
          data-testid="captain-suggested-actions"
          role="group"
          aria-label={t("messageCard.suggestedQuickReplies")}
          className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-border/50"
        >
          {suggestedActions.map((action, idx) => {
            const isSendingThis = sendingActionIndex === idx;
            const isActionDisabled =
              !onTriggerSuggestedAction || sendingActionIndex !== null;
            const plainPrompt = stripMarkdownToPlainText(action.prompt);
            const actionTitle = isCaptainRunning
              ? t("messageCard.queueActionTooltip", { prompt: plainPrompt })
              : plainPrompt;
            return (
              <button
                key={`${action.label}:${idx}`}
                type="button"
                data-testid={`captain-suggested-action-${idx}`}
                disabled={isActionDisabled}
                aria-busy={isSendingThis || undefined}
                title={actionTitle}
                onClick={(e) => {
                  void handleSuggestedActionClick(
                    e,
                    idx,
                    action.prompt,
                    action.label,
                  );
                }}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed",
                  actionPillStyle,
                )}
              >
                {isSendingThis && (
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                )}
                <span>{action.label}</span>
              </button>
            );
          })}
        </div>
      )}

      {isCardAcknowledged && selectedActionLabel && (
        <div
          data-testid="captain-selected-action"
          className="flex items-center gap-1.5 pt-2 border-t border-border/50 text-xs text-muted-foreground"
        >
          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span className="truncate font-medium text-foreground/85">
            {t("messageCard.selectedAction", { label: selectedActionLabel })}
          </span>
        </div>
      )}
    </div>
  );
});

export default CaptainMessageCard;
