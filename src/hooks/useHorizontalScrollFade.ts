import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

/**
 * Tracks whether a horizontally scrollable element has content hidden past
 * its right edge, so callers can render a right-edge fade affordance only
 * while overflow exists. Mirrors the CommandPalette bottom scroll-cue hook.
 */
export function useHorizontalScrollFade<T extends HTMLElement>(): [
  RefObject<T | null>,
  boolean,
] {
  const ref = useRef<T | null>(null);
  const [hasOverflow, setHasOverflow] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      setHasOverflow(el.scrollWidth - el.clientWidth - el.scrollLeft > 4);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    resizeObserver?.observe(el);
    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(update)
        : null;
    mutationObserver?.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", update);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, []);

  return [ref, hasOverflow];
}

export default useHorizontalScrollFade;