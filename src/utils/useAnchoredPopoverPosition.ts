import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";

export interface AnchoredPopoverPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

export interface ComputeAnchoredPopoverPositionOptions {
  anchorRect: Pick<DOMRect, "top" | "bottom" | "left" | "right">;
  viewportWidth: number;
  viewportHeight: number;
  preferredWidth: number;
  align?: "start" | "end";
  offset?: number;
  margin?: number;
  minSpaceBelow?: number;
}

export function computeAnchoredPopoverPosition({
  anchorRect,
  viewportWidth,
  viewportHeight,
  preferredWidth,
  align = "end",
  offset = 6,
  margin = 8,
  minSpaceBelow = 220,
}: ComputeAnchoredPopoverPositionOptions): AnchoredPopoverPosition {
  const safeViewportWidth = viewportWidth > 0 ? viewportWidth : 1024;
  const safeViewportHeight = viewportHeight > 0 ? viewportHeight : 768;

  const maxAvailableWidth = Math.max(0, safeViewportWidth - margin * 2);
  const width = Math.min(preferredWidth, maxAvailableWidth);

  const idealLeft =
    align === "end" ? anchorRect.right - width : anchorRect.left;
  const maxLeft = Math.max(margin, safeViewportWidth - width - margin);
  const left = Math.min(Math.max(margin, idealLeft), maxLeft);

  const spaceBelow = safeViewportHeight - anchorRect.bottom - offset - margin;
  const spaceAbove = anchorRect.top - offset - margin;

  if (spaceBelow >= minSpaceBelow || spaceBelow >= spaceAbove) {
    const top = Math.max(margin, anchorRect.bottom + offset);
    const maxHeight = Math.max(120, safeViewportHeight - top - margin);
    return { left, width, top, maxHeight };
  }

  const bottom = Math.max(margin, safeViewportHeight - anchorRect.top + offset);
  const maxHeight = Math.max(120, safeViewportHeight - bottom - margin);
  return { left, width, bottom, maxHeight };
}

export interface UseAnchoredPopoverPositionOptions {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  popoverRef: RefObject<HTMLElement | null>;
  preferredWidth: number;
  align?: "start" | "end";
  offset?: number;
  margin?: number;
  minSpaceBelow?: number;
}

export function useAnchoredPopoverPosition({
  open,
  anchorRef,
  popoverRef,
  preferredWidth,
  align = "end",
  offset = 6,
  margin = 8,
  minSpaceBelow = 220,
}: UseAnchoredPopoverPositionOptions): AnchoredPopoverPosition | null {
  const [position, setPosition] = useState<AnchoredPopoverPosition | null>(
    null,
  );

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    setPosition(
      computeAnchoredPopoverPosition({
        anchorRect: rect,
        viewportWidth: window.innerWidth || 1024,
        viewportHeight: window.innerHeight || 768,
        preferredWidth,
        align,
        offset,
        margin,
        minSpaceBelow,
      }),
    );
  }, [anchorRef, preferredWidth, align, offset, margin, minSpaceBelow]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handleReposition = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) {
        return;
      }
      updatePosition();
    };
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);
    return () => {
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [open, popoverRef, updatePosition]);

  return position;
}
