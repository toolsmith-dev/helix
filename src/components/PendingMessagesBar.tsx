import {
  AlertTriangle,
  ArrowUp,
  Clock,
  FileDiff,
  Loader2,
  MessageSquare,
  Paperclip,
  Quote,
  Trash2,
  X,
} from "lucide-react";
import type { PendingMessage } from "../utils/pendingMessages";
import { cn } from "../lib/utils";

export interface PendingMessagesBarProps {
  messages: PendingMessage[];
  paused?: boolean;
  priorityId?: string | null;
  compact?: boolean;
  isBusy?: boolean;
  error?: string | null;
  statusHint?: string;
  onDismissError?: () => void;
  onSendNow: (id: string) => void;
  onRemove: (id: string) => void;
}

function getPreviewText(msg: PendingMessage): string {
  const collapsed = msg.text.replace(/\s+/g, " ").trim();
  if (collapsed) return collapsed;
  if (msg.attachments.length > 0) {
    return msg.attachments
      .map((a) => a.name || a.mimeType || "attachment")
      .join(", ");
  }
  if (msg.quotedSnippets.length > 0) {
    return msg.quotedSnippets[0].replace(/\s+/g, " ").trim();
  }
  if (msg.browserComments.length > 0) {
    const first = msg.browserComments[0];
    return first.comment || first.selector || "Browser comment";
  }
  if (msg.diffComments && msg.diffComments.length > 0) {
    const first = msg.diffComments[0];
    return first.comment || first.filePath || "Diff review note";
  }
  return "(Empty message)";
}

export default function PendingMessagesBar({
  messages,
  paused = false,
  priorityId = null,
  compact = false,
  isBusy = false,
  error = null,
  statusHint,
  onDismissError,
  onSendNow,
  onRemove,
}: PendingMessagesBarProps) {
  if (messages.length === 0) return null;

  return (
    <div
      data-testid="pending-messages-bar"
      aria-label="Pending messages"
      className={cn(
        "mb-2 rounded-xl border border-border/80 bg-muted/35 backdrop-blur-sm overflow-hidden",
        compact && "rounded-lg mb-1.5",
      )}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-border/60 bg-muted/40">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Clock className="h-3 w-3 shrink-0" />
          <span>
            {messages.length === 1
              ? "1 pending message"
              : `${messages.length} pending messages`}
          </span>
          {paused && (
            <span className="inline-flex items-center rounded-full bg-amber-500/15 text-amber-500 px-1.5 py-0.5 text-[10px] font-medium">
              Paused
            </span>
          )}
        </div>
        <span className="text-[10px] text-muted-foreground/80">
          {paused
            ? "Stopped — click Send now to resume"
            : (statusHint ?? "Queued — will send next when current turn finishes")}
        </span>
      </div>

      {error && (
        <div
          role="alert"
          data-testid="pending-cancel-error"
          className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-destructive/30 bg-destructive/10 text-[11px] text-destructive"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate" title={error}>
              {error}
            </span>
          </span>
          {onDismissError && (
            <button
              type="button"
              aria-label="Dismiss pending message error"
              onClick={onDismissError}
              className="p-0.5 rounded hover:bg-destructive/15 shrink-0"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      <ul className="divide-y divide-border/50 max-h-40 overflow-y-auto">
        {messages.map((msg) => {
          const preview = getPreviewText(msg);
          const isPromoting = priorityId === msg.id;
          return (
            <li
              key={msg.id}
              data-testid="pending-message-item"
              className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs hover:bg-accent/35 transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <span
                  className="truncate text-foreground/90"
                  title={msg.text || preview}
                >
                  {preview}
                </span>
                {msg.attachments.length > 0 && (
                  <span
                    className="inline-flex items-center gap-0.5 shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                    title={`${msg.attachments.length} attachment${msg.attachments.length === 1 ? "" : "s"}`}
                  >
                    <Paperclip className="h-2.5 w-2.5" />
                    {msg.attachments.length}
                  </span>
                )}
                {msg.quotedSnippets.length > 0 && (
                  <span
                    className="inline-flex items-center gap-0.5 shrink-0 rounded bg-primary/10 text-primary px-1.5 py-0.5 text-[10px]"
                    title={`${msg.quotedSnippets.length} quote${msg.quotedSnippets.length === 1 ? "" : "s"}`}
                  >
                    <Quote className="h-2.5 w-2.5" />
                    {msg.quotedSnippets.length}
                  </span>
                )}
                {msg.browserComments.length > 0 && (
                  <span
                    className="inline-flex items-center gap-0.5 shrink-0 rounded bg-sky-500/15 text-sky-400 px-1.5 py-0.5 text-[10px]"
                    title={`${msg.browserComments.length} comment${msg.browserComments.length === 1 ? "" : "s"}`}
                  >
                    <MessageSquare className="h-2.5 w-2.5" />
                    {msg.browserComments.length}
                  </span>
                )}
                {msg.diffComments && msg.diffComments.length > 0 && (
                  <span
                    className="inline-flex items-center gap-0.5 shrink-0 rounded bg-sky-500/15 text-sky-400 px-1.5 py-0.5 text-[10px]"
                    title={`${msg.diffComments.length} diff review note${msg.diffComments.length === 1 ? "" : "s"}`}
                  >
                    <FileDiff className="h-2.5 w-2.5" />
                    {msg.diffComments.length}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  data-testid="pending-send-now-btn"
                  disabled={isPromoting}
                  onClick={() => onSendNow(msg.id)}
                  title={
                    isBusy
                      ? "Interrupt current turn and send now"
                      : "Send now"
                  }
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                    isPromoting
                      ? "bg-primary/15 text-primary cursor-wait"
                      : "bg-secondary/80 text-secondary-foreground hover:bg-primary hover:text-primary-foreground",
                  )}
                >
                  {isPromoting ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>Sending…</span>
                    </>
                  ) : (
                    <>
                      <ArrowUp className="h-3 w-3" />
                      <span>Send now</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(msg.id)}
                  aria-label="Remove pending message"
                  title="Remove"
                  className="p-1 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
