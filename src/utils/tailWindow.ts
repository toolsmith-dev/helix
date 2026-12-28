import { useCallback, useMemo, useRef, useState } from "react";

export const INITIAL_CONSOLE_ENTRIES = 50;
export const CONSOLE_ENTRIES_CHUNK = 50;
export const INITIAL_ACP_LOG_ENTRIES = 30;
export const ACP_LOG_ENTRIES_CHUNK = 30;

export function useStableEntryKey<T extends object>(): (item: T) => number {
  const idsRef = useRef(new WeakMap<T, number>());
  const nextIdRef = useRef(1);
  return useCallback((item: T) => {
    let id = idsRef.current.get(item);
    if (id === undefined) {
      id = nextIdRef.current++;
      idsRef.current.set(item, id);
    }
    return id;
  }, []);
}

export interface UseTailWindowOptions {
  /** Number of trailing entries rendered initially. */
  initialCount: number;
  /** Number of additional entries revealed by each "Load earlier" click. */
  chunkSize: number;
  /** Resets the window (for example on session/worker change). */
  resetKey?: unknown;
}

export interface TailWindowResult<T> {
  visibleItems: T[];
  /** Number of entries before the visible window. */
  hiddenCount: number;
  totalCount: number;
  hasEarlier: boolean;
  /** Reveal one earlier chunk while keeping the currently visible range. */
  loadEarlier: () => void;
  /** Freeze the current first visible entry so appends never drop it while scrolled up. */
  pinStart: () => void;
  /** Return to trailing-window mode when follow returns to the bottom. */
  releaseStart: () => void;
}

interface TailWindowState<T> {
  resetKey: unknown;
  windowSize: number;
  anchor: T | null;
}

/**
 * Tail-only windowing for append-only log lists.
 *
 * Normally renders the trailing `initialCount` entries. When the user scrolls
 * away from the bottom, `pinStart()` anchors the first visible entry by
 * identity so live appends at the tail never drop the entry being read (even
 * when the backing state array evicts its oldest entries at its cap).
 */
export function useTailWindow<T>(
  items: T[],
  options: UseTailWindowOptions,
): TailWindowResult<T> {
  const initial = Math.max(1, options.initialCount);
  const chunk = Math.max(1, options.chunkSize);
  const resetKey = options.resetKey;

  const [state, setState] = useState<TailWindowState<T>>(() => ({
    resetKey,
    windowSize: initial,
    anchor: null,
  }));

  let current = state;
  if (state.resetKey !== resetKey) {
    current = { resetKey, windowSize: initial, anchor: null };
    setState(current);
  }

  const anchorIndex =
    current.anchor !== null ? items.indexOf(current.anchor) : -1;
  const tailStart = Math.max(0, items.length - current.windowSize);
  const startIndex = anchorIndex >= 0 ? anchorIndex : tailStart;
  const visibleItems = useMemo(
    () => items.slice(startIndex),
    [items, startIndex],
  );

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;

  const loadEarlier = useCallback(() => {
    setState((prev) => {
      const base =
        prev.resetKey === resetKey
          ? prev
          : { resetKey, windowSize: initial, anchor: null };
      const latestItems = itemsRef.current;
      const anchorIdx =
        base.anchor !== null ? latestItems.indexOf(base.anchor) : -1;
      const currentStart =
        anchorIdx >= 0
          ? anchorIdx
          : Math.max(0, latestItems.length - base.windowSize);
      if (currentStart <= 0) return base;
      const nextStart = Math.max(0, currentStart - chunk);
      return {
        resetKey,
        windowSize: Math.max(base.windowSize, latestItems.length - nextStart),
        anchor: latestItems[nextStart] ?? null,
      };
    });
  }, [chunk, initial, resetKey]);

  const pinStart = useCallback(() => {
    const first = visibleItemsRef.current[0];
    if (first === undefined) return;
    setState((prev) => {
      const base =
        prev.resetKey === resetKey
          ? prev
          : { resetKey, windowSize: initial, anchor: null };
      if (base.anchor === first) return base;
      const latestItems = itemsRef.current;
      const firstIdx = latestItems.indexOf(first);
      if (firstIdx < 0) return base;
      return {
        resetKey,
        windowSize: Math.max(base.windowSize, latestItems.length - firstIdx),
        anchor: first,
      };
    });
  }, [initial, resetKey]);

  const releaseStart = useCallback(() => {
    setState((prev) => {
      if (prev.resetKey !== resetKey) {
        return { resetKey, windowSize: initial, anchor: null };
      }
      if (prev.anchor === null) return prev;
      const latestItems = itemsRef.current;
      const anchorIdx = latestItems.indexOf(prev.anchor);
      return {
        resetKey,
        windowSize:
          anchorIdx >= 0
            ? Math.max(prev.windowSize, latestItems.length - anchorIdx)
            : prev.windowSize,
        anchor: null,
      };
    });
  }, [initial, resetKey]);

  return {
    visibleItems,
    hiddenCount: startIndex,
    totalCount: items.length,
    hasEarlier: startIndex > 0,
    loadEarlier,
    pinStart,
    releaseStart,
  };
}
