import { useEffect, useMemo, useRef, useState } from "react";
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
  PauseCircle,
} from "lucide-react";
import type {
  CaptainMessageKind,
  CaptainMessageMetadata,
  CaptainWorkstreamSummary,
  Message,
} from "../../types";
import { cn } from "../../lib/utils";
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
    return {
      captainMessageKind: kind,
      title,
      relatedSessionIds,
      relatedSessionId,
      turnKind,
      notificationId,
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
  onOpenFile?: (path: string, range?: { startLine: number; endLine?: number }) => void;
  onDownloadFile?: (path: string) => void;
  onRevealFile?: (path: string) => void;
  knownFiles?: Array<{ name: string; path: string }>;
  notificationId?: string | null;
  notificationStatus?: "active" | "acknowledged" | null;
  onAcknowledgeNotification?: (notificationId: string) => void | Promise<void>;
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

export default function CaptainMessageCard({
  message,
  sessionId,
  workstreams = [],
  onOpenSession,
  onOpenFile,
  onDownloadFile,
  onRevealFile,
  knownFiles,
  notificationId,
  notificationStatus,
  onAcknowledgeNotification,
}: CaptainMessageCardProps) {
  const metadata = useMemo(
    () => parseCaptainMessageMetadata(message.metadata_json),
    [message.metadata_json],
  );
  const [isAcknowledging, setIsAcknowledging] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const kind: CaptainMessageKind = metadata?.captainMessageKind ?? "update";
  const style = KIND_STYLES[kind] ?? KIND_STYLES.update;
  const KindIcon = style.Icon;
  const resolvedNotificationId = notificationId ?? metadata?.notificationId ?? null;
  const isAcknowledgeableKind = kind === "milestone" || kind === "alert";
  const showAckControl =
    isAcknowledgeableKind &&
    (notificationStatus === "active" || notificationStatus === "acknowledged");

  const handleAcknowledge = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!resolvedNotificationId || !onAcknowledgeNotification || isAcknowledging) {
      return;
    }
    setIsAcknowledging(true);
    try {
      await onAcknowledgeNotification(resolvedNotificationId);
    } finally {
      if (mountedRef.current) {
        setIsAcknowledging(false);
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
    const map = new Map<string, CaptainWorkstreamSummary>();
    for (const ws of workstreams) {
      map.set(ws.sessionId, ws);
    }
    return map;
  }, [workstreams]);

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
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center flex-wrap gap-2 min-w-0">
            <span
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium",
                style.badgeBg,
                style.badgeText,
              )}
            >
              <KindIcon className="h-3 w-3 shrink-0" />
              {style.label}
            </span>
            {metadata?.title && (
              <h4 className="text-sm font-semibold text-foreground leading-snug">
                {metadata.title}
              </h4>
            )}
          </div>
          {showAckControl && (
            <div className="shrink-0">
              {notificationStatus === "active" && resolvedNotificationId ? (
                <button
                  type="button"
                  data-testid="captain-message-acknowledge-btn"
                  disabled={isAcknowledging || !onAcknowledgeNotification}
                  onClick={handleAcknowledge}
                  title="Acknowledge and clear linked Inbox notification"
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
                  <span>{isAcknowledging ? "Acknowledging…" : "Acknowledge"}</span>
                </button>
              ) : (
                <span
                  data-testid="captain-message-acknowledged-badge"
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-medium text-muted-foreground/85 select-none"
                >
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <span>Acknowledged</span>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="min-w-0">
        <MarkdownMessage
          content={message.content}
          sessionId={sessionId}
          onOpenFile={onOpenFile}
          onDownloadFile={onDownloadFile}
          onRevealFile={onRevealFile}
          knownFiles={knownFiles}
        />
      </div>

      {relatedIds.length > 0 && (
        <div
          data-testid="captain-related-workstreams"
          className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-border/50"
        >
          <span className="text-[11px] text-muted-foreground mr-0.5">
            Workstreams:
          </span>
          {relatedIds.map((wsId) => {
            const ws = workstreamById.get(wsId);
            const label = ws?.title || `Session ${wsId.slice(0, 8)}`;
            return (
              <button
                key={wsId}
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
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium border border-border/80 bg-background/80 hover:bg-accent hover:text-accent-foreground text-foreground transition-colors cursor-pointer disabled:cursor-default disabled:opacity-70"
              >
                {ws?.worktreeBranch && (
                  <GitBranch className="h-2.5 w-2.5 text-muted-foreground shrink-0" />
                )}
                <span className="max-w-[180px] truncate">{label}</span>
                {onOpenSession && (
                  <ArrowUpRight className="h-2.5 w-2.5 text-muted-foreground shrink-0" />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
