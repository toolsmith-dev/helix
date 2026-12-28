import { useCallback, useMemo, useRef, useState } from "react";

export const INITIAL_CONSOLE_ENTRIES = 50;
export const CONSOLE_ENTRIES_CHUNK = 50;
export const INITIAL_ACP_LOG_ENTRIES = 30;
export const ACP_LOG_ENTRIES_CHUNK = 30;
export const INITIAL_TRANSCRIPT_UNITS = 30;
export const TRANSCRIPT_UNITS_CHUNK = 30;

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

export interface UseTailWindowOptions<T> {
  /** Number of trailing entries rendered initially. */
  initialCount: number;
  /** Number of additional entries revealed by each "Load earlier" click. */
  chunkSize: number;
  /** Resets the window (for example on session/worker change). */
  resetKey?: unknown;
  /**
   * Optional stable key used to track the pinned first visible entry across
   * list rebuilds. Defaults to entry object identity (`items.indexOf`).
   */
  getKey?: (item: T) => unknown;
}

export interface TailWindowResult<T> {
  visibleItems: T[];
  /** Number of entries before the visible window in the current backing list. */
  hiddenCount: number;
  totalCount: number;
  hasEarlier: boolean;
  /** Reveal one earlier chunk while keeping the currently visible range. */
  loadEarlier: () => void;
  /** Freeze the current first visible entry so appends don't drop it while scrolled up. */
  pinStart: () => void;
  /**
   * Drop the pinned anchor when follow returns to the bottom. Earlier entries
   * the user already loaded stay visible (windowSize stays expanded) until
   * `resetKey` changes, the backing list becomes empty, or the panel unmounts.
@@
   */
  releaseStart: () => void;
}

interface TailWindowState {
  resetKey: unknown;
  windowSize: number;
  anchored: boolean;
  anchorKey: unknown;
}

/**
 * Tail-only windowing for append-only lists (and grouped transcript units).
 *
 * Normally renders the trailing `initialCount` entries. When the user scrolls
 * away from the bottom, `pinStart()` anchors the first visible entry by
 * identity/key so live appends at the tail never drop the entry being read.
 * If the anchor is evicted from the front of a capped ring buffer, the window
 * falls back to the oldest surviving entries (`startIndex = 0`) instead of
 * snapping back to the tail. Clearing the backing list resets `windowSize` to
 * `initialCount`.
 */
export function useTailWindow<T>(
  items: T[],
  options: UseTailWindowOptions<T>,
): TailWindowResult<T> {
  const initial = Math.max(1, options.initialCount);
  const chunk = Math.max(1, options.chunkSize);
  const resetKey = options.resetKey;
  const getKey = options.getKey;

  const [state, setState] = useState<TailWindowState>(() => ({
    resetKey,
    windowSize: initial,
    anchored: false,
    anchorKey: null,
  }));

  let current = state;
  const listCleared = items.length === 0 &&
    (state.anchored || state.windowSize !== initial || state.anchorKey !== null);
  if (state.resetKey !== resetKey || listCleared) {
    current = {
      resetKey,
      windowSize: initial,
      anchored: false,
      anchorKey: null,
    };
    setState(current);
  }

  const anchorIndex = current.anchored
    ? items.findIndex((item) =>
        Object.is(getKey ? getKey(item) : item, current.anchorKey),
      )
    : -1;
  const tailStart = Math.max(0, items.length - current.windowSize);
  const anchorEvicted =
    current.anchored && anchorIndex < 0 && items.length > 0;
  const startIndex = anchorEvicted
    ? 0
    : anchorIndex >= 0
      ? anchorIndex
      : tailStart;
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
      const base: TailWindowState =
        prev.resetKey === resetKey
          ? prev
          : {
              resetKey,
              windowSize: initial,
              anchored: false,
              anchorKey: null,
            };
      const latestItems = itemsRef.current;
      const keyOf = (item: T): unknown => (getKey ? getKey(item) : item);
      const anchorIdx = base.anchored
        ? latestItems.findIndex((item) =>
            Object.is(keyOf(item), base.anchorKey),
          )
        : -1;
      const currentStart =
        base.anchored && anchorIdx < 0
          ? 0
          : anchorIdx >= 0
            ? anchorIdx
            : Math.max(0, latestItems.length - base.windowSize);
      if (currentStart <= 0) return base;
      const nextStart = Math.max(0, currentStart - chunk);
      return {
        resetKey,
        windowSize: Math.max(
          base.windowSize,
          latestItems.length - nextStart,
        ),
        anchored: true,
        anchorKey: keyOf(latestItems[nextStart]),
      };
    });
  }, [chunk, getKey, initial, resetKey]);

  const pinStart = useCallback(() => {
    const first = visibleItemsRef.current[0];
    if (first === undefined) return;
    setState((prev) => {
      const base: TailWindowState =
        prev.resetKey === resetKey
          ? prev
          : {
              resetKey,
              windowSize: initial,
              anchored: false,
              anchorKey: null,
            };
      const latestItems = itemsRef.current;
      const keyOf = (item: T): unknown => (getKey ? getKey(item) : item);
      const firstKey = keyOf(first);
      const firstIdx = latestItems.findIndex((item) =>
        Object.is(keyOf(item), firstKey),
      );
      if (firstIdx < 0) return base;
      if (base.anchored && Object.is(base.anchorKey, firstKey)) return base;
      return {
        resetKey,
        windowSize: Math.max(
          base.windowSize,
          latestItems.length - firstIdx,
        ),
        anchored: true,
        anchorKey: firstKey,
      };
    });
  }, [getKey, initial, resetKey]);

  const releaseStart = useCallback(() => {
    setState((prev) => {
      const base: TailWindowState =
        prev.resetKey === resetKey
          ? prev
          : {
              resetKey,
              windowSize: initial,
              anchored: false,
              anchorKey: null,
            };
      if (!base.anchored) return base;
      const latestItems = itemsRef.current;
      const keyOf = (item: T): unknown => (getKey ? getKey(item) : item);
      const anchorIdx = latestItems.findIndex((item) =>
        Object.is(keyOf(item), base.anchorKey),
      );
      return {
        resetKey,
        windowSize:
          anchorIdx >= 0
            ? Math.max(base.windowSize, latestItems.length - anchorIdx)
            : Math.max(base.windowSize, latestItems.length),
        anchored: false,
        anchorKey: null,
      };
    });
  }, [getKey, initial, resetKey]);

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
