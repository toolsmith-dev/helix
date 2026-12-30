import type { RefObject } from "react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Same near-bottom threshold used by chat scroll-follow. */
export const NEAR_BOTTOM_THRESHOLD_PX = 96;
/** Minimum overflow before a "Jump to latest" affordance is shown (matches chat). */
export const JUMP_TO_LATEST_MIN_OVERFLOW_PX = 120;

export function distanceFromBottom(
  el: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export function isElementNearBottom(
  el: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight"> | null,
  threshold = NEAR_BOTTOM_THRESHOLD_PX,
): boolean {
  if (!el) return true;
  return distanceFromBottom(el) <= threshold;
}

export function hasScrollOverflow(
  el: Pick<HTMLElement, "scrollHeight" | "clientHeight"> | null,
  minOverflow = JUMP_TO_LATEST_MIN_OVERFLOW_PX,
): boolean {
  if (!el) return false;
  return el.scrollHeight - el.clientHeight > minOverflow;
}

/** Direct scrollTop assignment (no smooth scrollIntoView / layout thrash). */
export function scrollElementToBottom(el: HTMLElement | null): void {
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

/**
 * Preserves scroll position when an earlier chunk is prepended: capture before
 * calling loadEarlier(), then the layout effect restores the reading offset by
 * the height added above the viewport.
 */
export function useLoadEarlierScrollRestore(
  containerRef: RefObject<HTMLElement | null>,
  visibleCount: number,
): () => void {
  const pendingRestoreRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);

  const captureBeforeLoadEarlier = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    pendingRestoreRef.current = {
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending) return;
    pendingRestoreRef.current = null;
    const el = containerRef.current;
    if (!el) return;
    const addedHeight = Math.max(0, el.scrollHeight - pending.scrollHeight);
    el.scrollTop = pending.scrollTop + addedHeight;
  }, [containerRef, visibleCount]);

  return captureBeforeLoadEarlier;
}

export interface UseScrollFollowOptions {
  containerRef: RefObject<HTMLElement | null>;
  /** Mirrors `activeSettings.autoScrollChat`; when false, new content never auto-follows. */
  enabled: boolean;
  /** Identity of the rendered item list; changes trigger follow handling. */
  contentKey: unknown;
  /** Resets follow state (for example on session/worker change). */
  resetKey?: unknown;
  /** Whether the scroll surface is currently mounted/visible. */
  active?: boolean;
  /** Whether the list currently has any content (avoids marking empty hydration as unread). */
  hasContent?: boolean;
  /** Called when the user scrolls away from the bottom (pin tail window). */
  onScrollAway?: () => void;
  /** Called when follow returns to the bottom (release tail window anchor). */
  onReturnToBottom?: () => void;
}

export interface UseScrollFollowResult {
  isNearBottomRef: RefObject<boolean>;
  showJumpToLatest: boolean;
  hasUnreadBelow: boolean;
  handleScroll: () => void;
  jumpToLatest: () => void;
}

/**
 * Chat-style scroll follow shared by log panels and the worker stream:
 * - follows new content only while the viewport is near the bottom AND
 *   `enabled` (autoScrollChat) is on;
 * - never yanks a user who scrolled up; shows the new-items/jump affordance;
 * - jumping to latest scrolls to bottom and re-enables follow.
 */
export function useScrollFollow({
  containerRef,
  enabled,
  contentKey,
  resetKey,
  active = true,
  hasContent = true,
  onScrollAway,
  onReturnToBottom,
}: UseScrollFollowOptions): UseScrollFollowResult {
  const isNearBottomRef = useRef(true);
  const lastKnownScrollTopRef = useRef(0);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const initializedRef = useRef(false);
  const lastResetKeyRef = useRef(resetKey);
  const lastContentKeyRef = useRef(contentKey);
  const lastActiveRef = useRef(false);
  const hadContentRef = useRef(hasContent);
  const onReturnRef = useRef(onReturnToBottom);
  onReturnRef.current = onReturnToBottom;

  const scrollToBottom = useCallback(() => {
    const el = containerRef.current;
    scrollElementToBottom(el);
    if (el) {
      lastKnownScrollTopRef.current = el.scrollTop;
    }
  }, [containerRef]);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    lastKnownScrollTopRef.current = el.scrollTop;
    const nearBottom = isElementNearBottom(el);
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasUnreadBelow(false);
      setShowJumpToLatest(false);
      onReturnToBottom?.();
    } else {
      setShowJumpToLatest(hasScrollOverflow(el));
      onScrollAway?.();
    }
  }, [containerRef, onScrollAway, onReturnToBottom]);

  const jumpToLatest = useCallback(() => {
    isNearBottomRef.current = true;
    setShowJumpToLatest(false);
    setHasUnreadBelow(false);
    onReturnToBottom?.();
    scrollToBottom();
  }, [onReturnToBottom, scrollToBottom]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    const resetChanged = lastResetKeyRef.current !== resetKey;
    if (resetChanged) {
      lastResetKeyRef.current = resetKey;
      initializedRef.current = false;
      hadContentRef.current = hasContent;
      isNearBottomRef.current = true;
      lastKnownScrollTopRef.current = el?.scrollTop ?? 0;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
    }
    if (!active) {
      lastActiveRef.current = false;
      lastContentKeyRef.current = contentKey;
      hadContentRef.current = hasContent;
      return;
    }

    const becameActive = !lastActiveRef.current;
    lastActiveRef.current = true;
    const contentChanged = lastContentKeyRef.current !== contentKey;
    lastContentKeyRef.current = contentKey;
    const wasEmpty = !hadContentRef.current;
    hadContentRef.current = hasContent;

    if (becameActive || resetChanged || !initializedRef.current) {
      initializedRef.current = true;
      isNearBottomRef.current = true;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
      onReturnRef.current?.();
      if (el) {
        lastKnownScrollTopRef.current = el.scrollTop;
        if (enabled && hasContent) {
          scrollToBottom();
        }
      }
      return;
    }

    if (!el) return;

    if (!hasContent) {
      isNearBottomRef.current = true;
      lastKnownScrollTopRef.current = el.scrollTop;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
      onReturnRef.current?.();
      return;
    }

    // First content arriving after mount (for example hydration) behaves like
    // the initial load rather than an unread append while the user is at bottom.
    if (contentChanged && wasEmpty) {
      isNearBottomRef.current = true;
      lastKnownScrollTopRef.current = el.scrollTop;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
      if (enabled) {
        scrollToBottom();
      }
      return;
    }

    // Detect a manual scroll-up even if no scroll event landed between
    // content updates (native scrollbar drag, touch, or wheel race). Ignore
    // decreases caused by browser clamping when content shrinks at bottom.
    const scrolledUp =
      enabled &&
      el.scrollTop < lastKnownScrollTopRef.current - 2 &&
      distanceFromBottom(el) > 8;

    if (!contentChanged) {
      if (enabled && isNearBottomRef.current) {
        if (scrolledUp) {
          isNearBottomRef.current = false;
          lastKnownScrollTopRef.current = el.scrollTop;
          if (hasScrollOverflow(el)) {
            setShowJumpToLatest(true);
          }
          return;
        }
        scrollToBottom();
      }
      return;
    }

    if (enabled && isNearBottomRef.current && !scrolledUp) {
      scrollToBottom();
      return;
    }
    lastKnownScrollTopRef.current = el.scrollTop;

    // Scrolled up or auto-scroll disabled: never yank; surface the affordance.
    isNearBottomRef.current = false;
    setHasUnreadBelow(true);
    if (hasScrollOverflow(el)) {
      setShowJumpToLatest(true);
    }
  }, [
    active,
    enabled,
    contentKey,
    resetKey,
    hasContent,
    containerRef,
    scrollToBottom,
  ]);

  return {
    isNearBottomRef,
    showJumpToLatest,
    hasUnreadBelow,
    handleScroll,
    jumpToLatest,
  };
}
