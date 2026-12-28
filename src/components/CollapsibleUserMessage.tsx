import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "../lib/utils";
import MarkdownMessage, { type FileOpenRange } from "./MarkdownMessage";

/**
 * Default collapsed height threshold matching Tailwind `max-h-56` (14rem = 224px).
 */
export const COLLAPSED_MAX_HEIGHT_PX = 224;

/**
 * Fallback heuristic thresholds used when layout metrics are unavailable (e.g. JSDOM).
 */
export const LONG_MESSAGE_NEWLINE_THRESHOLD = 10;
export const LONG_MESSAGE_CHAR_THRESHOLD = 500;

export function isLongUserMessageText(text: string): boolean {
  if (text.length >= LONG_MESSAGE_CHAR_THRESHOLD) {
    return true;
  }
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      newlines += 1;
      if (newlines >= LONG_MESSAGE_NEWLINE_THRESHOLD) {
        return true;
      }
    }
  }
  return false;
}

export interface CollapsibleUserMessageProps {
  content: string;
  /**
   * When true (e.g. the message is highlighted/matched by search), automatically
   * expands the message so highlighted content is never hidden.
   */
  forceExpanded?: boolean;
  className?: string;
  /**
   * Render the message body as markdown (for agent-authored prompts). Defaults
   * to plain text so human-authored chat bubbles stay unchanged.
   */
  renderMarkdown?: boolean;
  sessionId?: string;
  onOpenFile?: (path: string, range?: FileOpenRange) => void;
  knownFiles?: Array<{ name: string; path: string }>;
}

export default function CollapsibleUserMessage({
  content,
  forceExpanded = false,
  className,
  renderMarkdown = false,
  sessionId,
  onOpenFile,
  knownFiles,
}: CollapsibleUserMessageProps) {
  const contentId = useId();
  const textRef = useRef<HTMLDivElement | null>(null);
  const measuredCollapsedLimitRef = useRef<number>(COLLAPSED_MAX_HEIGHT_PX);

  const [isExpanded, setIsExpanded] = useState<boolean>(forceExpanded);
  const [isOverflowing, setIsOverflowing] = useState<boolean>(() =>
    isLongUserMessageText(content),
  );

  // Auto-expand when externally forced (e.g. search jump / highlight).
  useEffect(() => {
    if (forceExpanded) {
      setIsExpanded(true);
    }
  }, [forceExpanded]);

  const measureOverflow = useCallback(() => {
    const el = textRef.current;
    if (!el) return;

    const { scrollHeight, clientHeight } = el;
    // When layout metrics aren't computed (e.g. JSDOM or display:none), fall back
    // to deterministic text length / newline heuristics.
    if (clientHeight === 0 && scrollHeight === 0) {
      setIsOverflowing(isLongUserMessageText(content));
      return;
    }

    if (!isExpanded) {
      if (clientHeight > 0) {
        measuredCollapsedLimitRef.current = clientHeight;
      }
      setIsOverflowing(scrollHeight > clientHeight + 2);
    } else {
      const limit = measuredCollapsedLimitRef.current || COLLAPSED_MAX_HEIGHT_PX;
      setIsOverflowing(scrollHeight > limit + 2);
    }
  }, [content, isExpanded]);

  useLayoutEffect(() => {
    measureOverflow();
  }, [measureOverflow]);

  useEffect(() => {
    const el = textRef.current;
    if (
      !el ||
      typeof ResizeObserver === "undefined" ||
      (el.clientHeight === 0 && el.scrollHeight === 0)
    ) {
      return;
    }

    const observer = new ResizeObserver(() => {
      measureOverflow();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureOverflow]);

  const isCollapsed = isOverflowing && !isExpanded;

  return (
    <>
      <div
        id={contentId}
        ref={textRef}
        data-testid="collapsible-user-message-content"
        className={cn(
          "relative min-w-0 break-words [overflow-wrap:anywhere]",
          !renderMarkdown && "whitespace-pre-wrap",
          isCollapsed && "max-h-56 overflow-hidden",
          className,
        )}
      >
        {renderMarkdown ? (
          <MarkdownMessage
            content={content}
            variant="compact"
            sessionId={sessionId}
            onOpenFile={onOpenFile}
            knownFiles={knownFiles}
          />
        ) : (
          content
        )}
        {isCollapsed && (
          <div
            aria-hidden="true"
            data-testid="collapsible-user-message-fade"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-secondary via-secondary/80 to-transparent"
          />
        )}
      </div>
      {isOverflowing && (
        <button
          type="button"
          aria-expanded={isExpanded}
          aria-controls={contentId}
          data-testid="collapsible-user-message-toggle"
          onClick={() => setIsExpanded((prev) => !prev)}
          className="!mt-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 -ml-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer select-none"
        >
          {isExpanded ? (
            <>
              <ChevronUp className="h-3.5 w-3.5 shrink-0" />
              <span>Show less</span>
            </>
          ) : (
            <>
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              <span>Show more</span>
            </>
          )}
        </button>
      )}
    </>
  );
}
