import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface TooltipState {
  text: string;
  left?: number;
  right?: number;
  top: number;
  align: "left" | "center" | "right";
  placement: "top" | "bottom";
}

function findTooltipHost(target: EventTarget | null): HTMLElement | null {
  let node = target instanceof Element ? target : null;
  while (node) {
    if (node instanceof HTMLElement) {
      const title = node.getAttribute("title");
      const stashed = node.getAttribute("data-helix-title");
      if ((title && title.trim()) || (stashed && stashed.trim())) {
        return node;
      }
    }
    node = node.parentElement;
  }
  return null;
}

function restoreTitle(el: HTMLElement | null) {
  if (!el) return;
  const stashed = el.getAttribute("data-helix-title");
  if (stashed !== null) {
    if (!el.hasAttribute("title")) {
      el.setAttribute("title", stashed);
    }
    el.removeAttribute("data-helix-title");
  }
}

export default function AppTooltipLayer() {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const activeElRef = useRef<HTMLElement | null>(null);
  const suppressedAncestorsRef = useRef<HTMLElement[]>([]);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const restoreAllTitles = () => {
      restoreTitle(activeElRef.current);
      for (const ancestor of suppressedAncestorsRef.current) {
        restoreTitle(ancestor);
      }
      suppressedAncestorsRef.current = [];
    };

    const hideTooltip = () => {
      clearTimer();
      restoreAllTitles();
      activeElRef.current = null;
      setTooltip(null);
    };

    const showForHost = (host: HTMLElement, immediate: boolean) => {
      if (activeElRef.current && activeElRef.current !== host) {
        restoreAllTitles();
      }
      clearTimer();

      const rawTitle =
        host.getAttribute("title") ?? host.getAttribute("data-helix-title");
      if (!rawTitle || !rawTitle.trim()) {
        activeElRef.current = null;
        setTooltip(null);
        return;
      }

      if (host.hasAttribute("title")) {
        host.setAttribute("data-helix-title", rawTitle);
        host.removeAttribute("title");
      }

      // Suppress native browser tooltips on ancestors while this host is active
      // so nested titled elements (e.g., an <a> inside a titled card header)
      // never display a native browser tooltip alongside AppTooltipLayer.
      const suppressed: HTMLElement[] = [];
      let parent = host.parentElement;
      while (parent) {
        if (parent.hasAttribute("title")) {
          const parentTitle = parent.getAttribute("title");
          if (parentTitle !== null) {
            parent.setAttribute("data-helix-title", parentTitle);
            parent.removeAttribute("title");
            suppressed.push(parent);
          }
        }
        parent = parent.parentElement;
      }
      suppressedAncestorsRef.current = suppressed;
      activeElRef.current = host;

      const present = () => {
        if (activeElRef.current !== host || !host.isConnected) return;
        const rect = host.getBoundingClientRect();
        const viewportWidth =
          typeof window !== "undefined" ? window.innerWidth : 1024;
        const placement: "top" | "bottom" = rect.top < 44 ? "bottom" : "top";
        const centerX = rect.left + rect.width / 2;
        const top = placement === "top" ? rect.top - 8 : rect.bottom + 8;
        if (centerX > viewportWidth - 140) {
          setTooltip({
            text: rawTitle,
            right: Math.max(8, viewportWidth - rect.right),
            top,
            align: "right",
            placement,
          });
        } else if (centerX < 140) {
          setTooltip({
            text: rawTitle,
            left: Math.max(8, rect.left),
            top,
            align: "left",
            placement,
          });
        } else {
          setTooltip({
            text: rawTitle,
            left: centerX,
            top,
            align: "center",
            placement,
          });
        }
      };

      if (immediate) {
        present();
      } else {
        timerRef.current = window.setTimeout(present, 150);
      }
    };

    const handleMouseOver = (e: MouseEvent) => {
      const host = findTooltipHost(e.target);
      if (!host) {
        if (activeElRef.current) hideTooltip();
        return;
      }
      if (activeElRef.current === host) return;
      showForHost(host, false);
    };

    const handleMouseOut = (e: MouseEvent) => {
      const host = activeElRef.current;
      if (!host) return;
      const related = e.relatedTarget as Node | null;
      if (related && host.contains(related)) return;
      const nextHost = findTooltipHost(e.relatedTarget);
      if (nextHost && nextHost === host) return;
      hideTooltip();
    };

    const handleFocusIn = (e: FocusEvent) => {
      const host = findTooltipHost(e.target);
      if (!host) return;
      showForHost(host, true);
    };

    const handleFocusOut = (e: FocusEvent) => {
      const host = activeElRef.current;
      if (!host) return;
      const related = e.relatedTarget as Node | null;
      if (related && host.contains(related)) return;
      hideTooltip();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") hideTooltip();
    };

    document.addEventListener("mouseover", handleMouseOver, true);
    document.addEventListener("mouseout", handleMouseOut, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("focusout", handleFocusOut, true);
    document.addEventListener("pointerdown", hideTooltip, true);
    document.addEventListener("scroll", hideTooltip, true);
    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      hideTooltip();
      document.removeEventListener("mouseover", handleMouseOver, true);
      document.removeEventListener("mouseout", handleMouseOut, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("focusout", handleFocusOut, true);
      document.removeEventListener("pointerdown", hideTooltip, true);
      document.removeEventListener("scroll", hideTooltip, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, []);

  if (!tooltip) return null;

  const transform =
    tooltip.align === "center"
      ? tooltip.placement === "top"
        ? "translate(-50%, -100%)"
        : "translate(-50%, 0)"
      : tooltip.placement === "top"
        ? "translateY(-100%)"
        : undefined;

  const tooltipNode = (
    <div
      role="tooltip"
      style={{
        left: tooltip.left,
        right: tooltip.right,
        top: tooltip.top,
        transform,
      }}
      className="fixed z-[9999] pointer-events-none w-max max-w-[260px] rounded-lg bg-popover text-popover-foreground px-2.5 py-1 text-[11px] font-medium leading-snug shadow-xl border border-border break-words"
    >
      {tooltip.text}
    </div>
  );

  // Portal to document.body so the tooltip escapes `#root`'s stacking context
  // (z-index: 1) and stays visible above body-level portals such as the
  // workflow editor modal (z-[60]).
  return typeof document !== "undefined"
    ? createPortal(tooltipNode, document.body)
    : tooltipNode;
}
