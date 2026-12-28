import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronUp, Copy, FileText } from "lucide-react";
import type { Message, TeamworkRun } from "../../types";
import { cn } from "../../lib/utils";

/**
 * Ensures the active Teamwork run's `goal_prompt` appears as a user message in
 * the Chat timeline even for historical runs persisted before backend user
 * message insertion (or while `loadMessages()` is in flight).
 */
export function buildTimelineMessagesWithTeamworkPrompt(
  messages: Message[],
  run: Pick<
    TeamworkRun,
    "id" | "session_id" | "goal_prompt" | "started_at" | "created_at"
  > | null,
): Message[] {
  if (!run) return messages;
  const trimmedGoal = run.goal_prompt?.trim();
  if (!trimmedGoal) return messages;

  const alreadyPersisted = messages.some(
    (m) => m.role === "user" && m.content.trim() === trimmedGoal,
  );
  if (alreadyPersisted) return messages;

  const timestamp = run.started_at || run.created_at;
  const syntheticMsg: Message = {
    id: `teamwork-goal-${run.id}`,
    session_id: run.session_id,
    role: "user",
    content: trimmedGoal,
    // Synthetic historical goals have no persisted origin metadata; keep them
    // plain rather than assuming they were agent-authored.
    created_at: timestamp,
  };

  const runStartMs = Date.parse(timestamp);
  if (Number.isNaN(runStartMs)) {
    return [syntheticMsg, ...messages];
  }

  let insertIdx = messages.length;
  for (let i = 0; i < messages.length; i += 1) {
    const msgMs = Date.parse(messages[i].created_at);
    if (!Number.isNaN(msgMs) && msgMs >= runStartMs) {
      insertIdx = i;
      break;
    }
  }

  const next = messages.slice();
  next.splice(insertIdx, 0, syntheticMsg);
  return next;
}

interface TeamworkGoalPromptProps {
  goalPrompt: string;
  runId?: string;
  className?: string;
}

export default function TeamworkGoalPrompt({
  goalPrompt,
  runId,
  className,
}: TeamworkGoalPromptProps) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setExpanded(false);
    setCopied(false);
  }, [runId]);

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current !== null) {
        clearTimeout(copyTimeoutRef.current);
      }
    };
  }, []);

  const trimmed = goalPrompt.trim();
  if (!trimmed) return null;

  const singleLinePreview = trimmed.replace(/\s+/g, " ");

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(trimmed);
      setCopied(true);
      if (copyTimeoutRef.current !== null) {
        clearTimeout(copyTimeoutRef.current);
      }
      copyTimeoutRef.current = setTimeout(() => {
        setCopied(false);
        copyTimeoutRef.current = null;
      }, 2000);
    } catch {
      // Ignore clipboard write failures in unsupported contexts
    }
  };

  return (
    <div
      data-testid="teamwork-goal-prompt"
      className={cn(
        "rounded-lg border border-border/70 bg-background/50 text-xs overflow-hidden",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5 min-w-0">
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={
            expanded ? "Collapse initial prompt" : "Expand initial prompt"
          }
          onClick={() => setExpanded((v) => !v)}
          className="flex flex-1 items-center gap-1.5 min-w-0 text-left hover:text-foreground transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50 rounded-sm"
        >
          <FileText
            className="h-3 w-3 text-violet-400/80 shrink-0"
            aria-hidden="true"
          />
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground shrink-0">
            Prompt
          </span>
          {!expanded && (
            <span
              data-testid="teamwork-goal-prompt-preview"
              className="truncate text-[11px] text-foreground/85 min-w-0"
            >
              {singleLinePreview}
            </span>
          )}
          <span className="ml-auto shrink-0 text-muted-foreground">
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </span>
        </button>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? "Copied initial prompt" : "Copy initial prompt"}
          title={copied ? "Copied" : "Copy initial prompt"}
          className="inline-flex items-center justify-center h-6 w-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/70 transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50"
        >
          {copied ? (
            <Check
              className="h-3 w-3 text-emerald-400"
              aria-hidden="true"
            />
          ) : (
            <Copy className="h-3 w-3" aria-hidden="true" />
          )}
        </button>
      </div>
      {expanded && (
        <div
          data-testid="teamwork-goal-prompt-body"
          className="border-t border-border/50 px-2.5 py-2 text-[11px] text-foreground/90 whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed max-h-60 overflow-y-auto select-text"
        >
          {trimmed}
        </div>
      )}
    </div>
  );
}
