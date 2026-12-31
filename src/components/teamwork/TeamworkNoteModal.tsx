import { useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import {
  CheckCircle2,
  Clock,
  Eye,
  FileCode2,
  ListChecks,
  RotateCcw,
  X,
} from "lucide-react";
import type { TeamworkNote, TeamworkTask } from "../../types";
import { cn } from "../../lib/utils";
import MarkdownMessage from "../MarkdownMessage";
import { Button } from "../ui/button";
import { resolveTaskTitle } from "../../utils/workflowTaskMeta";
import { getRoleVisualMeta } from "./roleVisualMeta";
import { formatTaskSpecificationMarkdown } from "./TeamworkTaskModal";

interface TeamworkNoteModalProps {
  note: TeamworkNote;
  linkedTask?: TeamworkTask | null;
  onClose: () => void;
  onOpenWorkspaceFile?: (path: string) => void;
  onInspectTask?: (taskId: string) => void;
  onViewWorkerOutput?: (taskId: string) => void;
}

export function extractHandoffHighlights(content: string): {
  badges: string[];
  files: string[];
} {
  const badges: string[] = [];
  const passMatches = content.match(
    /\b(\d+\/\d+\s+tests?|all\s+\d+\s+tests?\s+passed|passed\s+\d+\/\d+|approved)\b/gi,
  );
  if (passMatches) {
    for (const m of passMatches) {
      const clean = m.trim();
      if (!badges.some((b) => b.toLowerCase() === clean.toLowerCase())) {
        badges.push(clean);
      }
      if (badges.length >= 3) break;
    }
  }

  const files: string[] = [];
  const fileMatches = content.match(
    /\b[\w./-]+\.(?:py|ts|tsx|js|jsx|rs|sql|toml|json|md|css|html|yml|yaml)\b/g,
  );
  if (fileMatches) {
    for (const f of fileMatches) {
      if (!files.includes(f)) files.push(f);
      if (files.length >= 8) break;
    }
  }
  return { badges, files };
}

export function parseReworkSummary(content: string): {
  fromKey: string;
  toKey: string;
  retryLabel?: string;
} | null {
  const routeMatch = content.match(
    /^Auto-routing\s+([A-Za-z0-9_-]+)\s+back to\s+([A-Za-z0-9_-]+)\s*\((retry\s+\d+\/\d+)\)/i,
  );
  if (routeMatch) {
    return {
      fromKey: routeMatch[1],
      toKey: routeMatch[2],
      retryLabel: routeMatch[3],
    };
  }
  const retryMatch = content.match(
    /^Retrying\s+([A-Za-z0-9_-]+)\s*\((attempt\s+\d+\/\d+)\)/i,
  );
  if (retryMatch) {
    return {
      fromKey: retryMatch[1],
      toKey: retryMatch[1],
      retryLabel: retryMatch[2],
    };
  }
  return null;
}

export function formatFeedNotePreview(content: string): string {
  return content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/^\s*[-*•]\s+/, "")
        .trim(),
    )
    .filter(Boolean)
    .join(" · ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1");
}

function formatNoteTimestamp(raw: string): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function getNoteKindMeta(kind: string): {
  label: string;
  badgeClass: string;
} {
  switch (kind) {
    case "rework_request":
      return {
        label: "REWORK",
        badgeClass:
          "bg-amber-500/20 text-amber-300 border border-amber-500/30 font-semibold",
      };
    case "status":
      return {
        label: "UPDATE",
        badgeClass:
          "bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-500/25",
      };
    case "handoff":
      return {
        label: "HANDOFF",
        badgeClass:
          "bg-violet-500/15 text-violet-600 dark:text-violet-300 border border-violet-500/25",
      };
    case "finding":
      return {
        label: "FINDING",
        badgeClass:
          "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/25",
      };
    case "question":
      return {
        label: "QUESTION",
        badgeClass:
          "bg-orange-500/15 text-orange-600 dark:text-orange-300 border border-orange-500/25",
      };
    default:
      return {
        label: kind.replace(/_/g, " ").toUpperCase(),
        badgeClass: "bg-muted text-muted-foreground",
      };
  }
}

export default function TeamworkNoteModal({
  note,
  linkedTask,
  onClose,
  onOpenWorkspaceFile,
  onInspectTask,
  onViewWorkerOutput,
}: TeamworkNoteModalProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const roleMeta = getRoleVisualMeta(note.author_role);
  const { badges, files } = useMemo(
    () => extractHandoffHighlights(note.content),
    [note.content],
  );
  const formattedContent = useMemo(
    () => formatTaskSpecificationMarkdown(note.content),
    [note.content],
  );
  const timestamp = useMemo(
    () => formatNoteTimestamp(note.created_at),
    [note.created_at],
  );
  const isRework = note.kind === "rework_request";
  const kindMeta = getNoteKindMeta(note.kind);
  const reworkInfo = useMemo(
    () => (isRework ? parseReworkSummary(note.content) : null),
    [isRework, note.content],
  );

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${note.author_label} ${note.kind} note`}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[720px] max-h-[92dvh] sm:max-h-[85dvh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border bg-card/60 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-2.5 w-2.5 rounded-full shrink-0",
                    roleMeta.dotColorClass,
                  )}
                />
                <h2 className="text-sm font-semibold text-foreground leading-snug truncate">
                  {note.author_label}
                </h2>
              </div>
              {linkedTask && (
                <p className="text-xs text-muted-foreground truncate pl-4.5">
                  <span className="font-mono text-primary mr-1.5">
                    {linkedTask.task_key}
                  </span>
                  <span>{resolveTaskTitle(linkedTask)}</span>
                </p>
              )}
            </div>
            <button
              type="button"
              aria-label="Close note details"
              onClick={onClose}
              className="shrink-0 h-9 w-9 sm:h-7 sm:w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full uppercase font-medium",
                kindMeta.badgeClass,
              )}
            >
              {isRework && <RotateCcw className="h-3 w-3" />}
              {kindMeta.label}
            </span>

            {reworkInfo && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-300 border border-amber-500/30 font-mono">
                {reworkInfo.fromKey === reworkInfo.toKey
                  ? reworkInfo.toKey
                  : `${reworkInfo.fromKey} → ${reworkInfo.toKey}`}
                {reworkInfo.retryLabel ? ` · ${reworkInfo.retryLabel}` : ""}
              </span>
            )}

            <span
              className={cn(
                "px-2 py-0.5 rounded-full border capitalize font-medium",
                roleMeta.activePillClass,
              )}
            >
              {note.author_role}
            </span>

            {timestamp && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border text-muted-foreground">
                <Clock className="h-3 w-3 opacity-70" />
                {timestamp}
              </span>
            )}

            {badges.map((b) => (
              <span
                key={b}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-medium"
              >
                <CheckCircle2 className="h-3 w-3" />
                {b}
              </span>
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-sm">
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Note Content
            </h3>
            <div className="rounded-lg border border-border/70 bg-card/40 p-4 text-xs text-foreground leading-relaxed">
              <MarkdownMessage content={formattedContent} />
            </div>
          </section>

          {files.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Referenced Files ({files.length})
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {files.map((f) => (
                  <button
                    key={f}
                    type="button"
                    disabled={!onOpenWorkspaceFile}
                    onClick={() => {
                      onOpenWorkspaceFile?.(f);
                      onClose();
                    }}
                    className={cn(
                      "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border/80 bg-muted/40 font-mono text-[11px] text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                      onOpenWorkspaceFile
                        ? "hover:bg-accent hover:border-violet-500/40 cursor-pointer"
                        : "opacity-80 cursor-default",
                    )}
                  >
                    <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                    <span>{f}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 px-5 py-3 border-t border-border bg-card/40 flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            Close
          </Button>
          {linkedTask && onInspectTask && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onInspectTask(linkedTask.id)}
            >
              <ListChecks className="h-3.5 w-3.5 mr-1.5" />
              Open Task ({linkedTask.task_key})
            </Button>
          )}
          {linkedTask?.worker_session_id && onViewWorkerOutput && (
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => onViewWorkerOutput(linkedTask.id)}
            >
              <Eye className="h-3.5 w-3.5 mr-1.5" />
              View Output
            </Button>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
