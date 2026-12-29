import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Quote, X } from "lucide-react";
import { cn } from "../lib/utils";
import { formatQuoteBadgePreview } from "../utils/chatMessageBadges";
import MarkdownMessage from "./MarkdownMessage";

export interface SentQuoteBadgeProps {
  text: string;
  className?: string;
}

interface PopoverPosition {
  left: number;
  top: number;
  placement: "top" | "bottom";
}

const HOVER_CLOSE_DELAY_MS = 120;
const VIEWPORT_MARGIN_PX = 8;
const MAX_POPOVER_WIDTH_PX = 360;
const FLIP_BELOW_THRESHOLD_PX = 180;

export default function SentQuoteBadge({ text, className }: SentQuoteBadgeProps) {
  const preview = formatQuoteBadgePreview(text);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);

  const [isPinned, setIsPinned] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [position, setPosition] = useState<PopoverPosition | null>(null);

  const isOpen = isPinned || isHovered;

  const clearHoverTimer = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth =
      typeof window !== "undefined" && window.innerWidth > 0
        ? window.innerWidth
        : 1024;
    const popoverWidth = Math.min(
      MAX_POPOVER_WIDTH_PX,
      Math.max(160, viewportWidth - VIEWPORT_MARGIN_PX * 2),
    );
    const maxLeft = Math.max(
      VIEWPORT_MARGIN_PX,
      viewportWidth - popoverWidth - VIEWPORT_MARGIN_PX,
    );
    const left = Math.min(Math.max(VIEWPORT_MARGIN_PX, rect.left), maxLeft);
    const placement: "top" | "bottom" =
      rect.top < FLIP_BELOW_THRESHOLD_PX ? "bottom" : "top";
    const top = placement === "top" ? rect.top - 8 : rect.bottom + 8;
    setPosition({ left, top, placement });
  }, []);

  const handleMouseEnter = useCallback(() => {
    clearHoverTimer();
    setIsHovered(true);
  }, [clearHoverTimer]);

  const handleMouseLeave = useCallback(() => {
    clearHoverTimer();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setIsHovered(false);
      hoverCloseTimerRef.current = null;
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearHoverTimer]);

  const handleTogglePin = useCallback(() => {
    clearHoverTimer();
    setIsPinned((prev) => {
      const next = !prev;
      if (!next) {
        setIsHovered(false);
      }
      return next;
    });
  }, [clearHoverTimer]);

  const handleClose = useCallback(() => {
    clearHoverTimer();
    setIsPinned(false);
    setIsHovered(false);
  }, [clearHoverTimer]);

  useEffect(() => {
    return () => {
      clearHoverTimer();
    };
  }, [clearHoverTimer]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        handleClose();
        triggerRef.current?.focus();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      handleClose();
    };

    const handleScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) {
        return;
      }
      if (!isPinned) {
        clearHoverTimer();
        setIsHovered(false);
        return;
      }
      updatePosition();
    };

    const handleResize = () => {
      updatePosition();
    };

    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [isOpen, isPinned, clearHoverTimer, handleClose, updatePosition]);

  if (!preview) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="sent-quote-badge"
        aria-expanded={isOpen}
        aria-controls={isOpen ? popoverId : undefined}
        aria-label={`View quoted text: ${preview}`}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onClick={handleTogglePin}
        className={cn(
          "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-cyan-500/35 bg-cyan-500/15 hover:bg-cyan-500/20 text-cyan-700 dark:text-cyan-300 text-xs font-medium transition-colors max-w-[min(240px,100%)] min-w-0 cursor-pointer",
          isPinned && "ring-1 ring-cyan-500/50 bg-cyan-500/20",
          className,
        )}
      >
        <Quote className="h-3 w-3 shrink-0 opacity-85" aria-hidden="true" />
        <span className="min-w-0 truncate">{preview}</span>
      </button>

      {isOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label="Quoted text"
            data-testid="sent-quote-popover"
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            style={{
              left: position?.left ?? VIEWPORT_MARGIN_PX,
              top: position?.top ?? VIEWPORT_MARGIN_PX,
              transform:
                position?.placement === "top" ? "translateY(-100%)" : undefined,
            }}
            className="fixed z-[80] w-[min(360px,calc(100vw-16px))] rounded-xl border border-border bg-popover text-popover-foreground shadow-xl p-2.5 text-left"
          >
            <div className="flex items-center justify-between gap-2 pb-1.5 mb-1.5 border-b border-border/60">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <Quote
                  className="h-3 w-3 shrink-0 text-cyan-600 dark:text-cyan-400"
                  aria-hidden="true"
                />
                <span>Quoted text</span>
              </div>
              {isPinned && (
                <button
                  type="button"
                  aria-label="Close quote preview"
                  onClick={handleClose}
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <div
              data-testid="sent-quote-popover-body"
              className="max-h-60 overflow-y-auto break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-foreground/90 select-text"
            >
              <MarkdownMessage
                content={text}
                variant="compact"
                preserveLineBreaks
                stopLinkPropagation
                className="text-xs leading-relaxed text-foreground/90"
              />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
