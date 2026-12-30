import React, { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils";

interface OverlayScrollAreaProps {
  children: React.ReactNode;
  className?: string;
  viewportClassName?: string;
  contentClassName?: string;
  viewportRef?: React.Ref<HTMLDivElement>;
  onScroll?: React.UIEventHandler<HTMLDivElement>;
  onMouseUp?: React.MouseEventHandler<HTMLDivElement>;
  onKeyUp?: React.KeyboardEventHandler<HTMLDivElement>;
  onWheel?: React.WheelEventHandler<HTMLDivElement>;
  onPointerDown?: React.PointerEventHandler<HTMLDivElement>;
  onTouchStart?: React.TouchEventHandler<HTMLDivElement>;
  onTouchMove?: React.TouchEventHandler<HTMLDivElement>;
  /** Fired when the user begins dragging the thumb or clicks the track. */
  onScrollbarInteractStart?: () => void;
  /** Fired when a thumb drag interaction finishes. */
  onScrollbarInteractEnd?: () => void;
}

interface ScrollMetrics {
  hasOverflow: boolean;
  thumbHeight: number;
  thumbTop: number;
}

const TRACK_PADDING = 4;
const MIN_THUMB_HEIGHT = 28;

export function OverlayScrollArea({
  children,
  className,
  viewportClassName,
  contentClassName,
  viewportRef: externalViewportRef,
  onScroll,
  onMouseUp,
  onKeyUp,
  onWheel,
  onPointerDown,
  onTouchStart,
  onTouchMove,
  onScrollbarInteractStart,
  onScrollbarInteractEnd,
}: OverlayScrollAreaProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const setViewportRef = useCallback(
    (node: HTMLDivElement | null) => {
      viewportRef.current = node;
      if (typeof externalViewportRef === "function") {
        externalViewportRef(node);
      } else if (externalViewportRef) {
        (externalViewportRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
    },
    [externalViewportRef]
  );
  const contentRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    startY: number;
    startScrollTop: number;
    maxScroll: number;
    availableTrack: number;
    previousUserSelect: string;
  } | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  const [isHovered, setIsHovered] = useState(false);
  const [isTrackHovered, setIsTrackHovered] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [metrics, setMetrics] = useState<ScrollMetrics>({
    hasOverflow: false,
    thumbHeight: 0,
    thumbTop: TRACK_PADDING,
  });

  const updateMetrics = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const { clientHeight, scrollHeight, scrollTop } = viewport;
    const maxScroll = scrollHeight - clientHeight;
    if (maxScroll <= 1 || clientHeight <= 0) {
      setMetrics((prev) =>
        prev.hasOverflow ? { hasOverflow: false, thumbHeight: 0, thumbTop: TRACK_PADDING } : prev
      );
      return;
    }

    const trackHeight = Math.max(0, clientHeight - TRACK_PADDING * 2);
    const thumbHeight = Math.min(
      trackHeight,
      Math.max(MIN_THUMB_HEIGHT, (clientHeight / scrollHeight) * trackHeight)
    );
    const availableTrack = Math.max(0, trackHeight - thumbHeight);
    const thumbTop =
      TRACK_PADDING + (availableTrack > 0 ? (scrollTop / maxScroll) * availableTrack : 0);

    setMetrics({
      hasOverflow: true,
      thumbHeight,
      thumbTop,
    });
  }, []);

  useEffect(() => {
    updateMetrics();

    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver(() => {
      updateMetrics();
    });
    if (viewportRef.current) {
      observer.observe(viewportRef.current);
    }
    if (contentRef.current) {
      observer.observe(contentRef.current);
    }

    return () => {
      observer.disconnect();
    };
  }, [updateMetrics]);

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
    };
  }, []);

  const handleThumbPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();

      const viewport = viewportRef.current;
      if (!viewport) return;

      const { clientHeight, scrollHeight, scrollTop } = viewport;
      const maxScroll = scrollHeight - clientHeight;
      if (maxScroll <= 1) return;

      const trackHeight = Math.max(0, clientHeight - TRACK_PADDING * 2);
      const thumbHeight = Math.min(
        trackHeight,
        Math.max(MIN_THUMB_HEIGHT, (clientHeight / scrollHeight) * trackHeight)
      );
      const availableTrack = Math.max(1, trackHeight - thumbHeight);

      cleanupDragRef.current?.();

      const previousUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = "none";

      dragStateRef.current = {
        startY: e.clientY,
        startScrollTop: scrollTop,
        maxScroll,
        availableTrack,
        previousUserSelect,
      };
      setIsDragging(true);
      onScrollbarInteractStart?.();

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const drag = dragStateRef.current;
        const el = viewportRef.current;
        if (!drag || !el) return;

        const deltaY = moveEvent.clientY - drag.startY;
        const deltaScroll = (deltaY / drag.availableTrack) * drag.maxScroll;
        const nextScrollTop = Math.min(drag.maxScroll, Math.max(0, drag.startScrollTop + deltaScroll));
        el.scrollTop = nextScrollTop;
        updateMetrics();
      };

      const finishDrag = () => {
        const drag = dragStateRef.current;
        if (drag) {
          document.body.style.userSelect = drag.previousUserSelect;
          dragStateRef.current = null;
        }
        setIsDragging(false);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", finishDrag);
        window.removeEventListener("pointercancel", finishDrag);
        cleanupDragRef.current = null;
        if (drag) {
          onScrollbarInteractEnd?.();
        }
      };

      cleanupDragRef.current = finishDrag;
      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", finishDrag);
      window.addEventListener("pointercancel", finishDrag);
    },
    [updateMetrics, onScrollbarInteractStart, onScrollbarInteractEnd]
  );

  const handleTrackPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;

      const viewport = viewportRef.current;
      if (!viewport) return;

      const rect = e.currentTarget.getBoundingClientRect();
      const { clientHeight, scrollHeight } = viewport;
      const maxScroll = scrollHeight - clientHeight;
      if (maxScroll <= 1 || rect.height <= 0) return;

      const clickY = e.clientY - rect.top - TRACK_PADDING;
      const trackHeight = Math.max(1, rect.height - TRACK_PADDING * 2);
      const ratio = Math.min(1, Math.max(0, clickY / trackHeight));
      onScrollbarInteractStart?.();
      viewport.scrollTop = ratio * maxScroll;
      updateMetrics();
      onScrollbarInteractEnd?.();
    },
    [updateMetrics, onScrollbarInteractStart, onScrollbarInteractEnd]
  );

  const isVisible = metrics.hasOverflow && (isHovered || isDragging);

  const thumbWidthAndColor = isDragging
    ? "w-2 bg-muted-foreground/75"
    : isTrackHovered
      ? "w-1.5 bg-muted-foreground/55"
      : "w-1 bg-muted-foreground/35";

  return (
    <div
      className={cn("relative min-h-0 overflow-hidden", className)}
      onMouseEnter={() => {
        updateMetrics();
        setIsHovered(true);
      }}
      onMouseLeave={() => setIsHovered(false)}
    >
      <div
        ref={setViewportRef}
        onScroll={(e) => {
          updateMetrics();
          onScroll?.(e);
        }}
        onMouseUp={onMouseUp}
        onKeyUp={onKeyUp}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        className={cn("h-full w-full overflow-y-auto overflow-x-hidden no-scrollbar", viewportClassName)}
      >
        <div ref={contentRef} className={contentClassName}>
          {children}
        </div>
      </div>

      <div
        data-testid="overlay-scrollbar-track"
        data-visible={isVisible ? "true" : "false"}
        onMouseEnter={() => setIsTrackHovered(true)}
        onMouseLeave={() => setIsTrackHovered(false)}
        onPointerDown={handleTrackPointerDown}
        className={cn(
          "absolute top-0 right-0 bottom-0 z-20 w-3 flex justify-end pr-0.5 transition-opacity duration-200",
          isVisible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
        )}
      >
        {metrics.hasOverflow && (
          <div
            data-testid="overlay-scrollbar-thumb"
            data-dragging={isDragging ? "true" : "false"}
            onPointerDown={handleThumbPointerDown}
            style={{
              height: `${metrics.thumbHeight}px`,
              transform: `translateY(${metrics.thumbTop}px)`,
            }}
            className={cn(
              "rounded-full transition-[width,background-color] duration-150 ease-out cursor-pointer",
              thumbWidthAndColor
            )}
          />
        )}
      </div>
    </div>
  );
}
