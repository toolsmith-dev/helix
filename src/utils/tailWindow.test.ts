import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useTailWindow } from "./tailWindow";

interface Item {
  id: number;
  text: string;
}

const makeItems = (from: number, toExclusive: number): Item[] =>
  Array.from({ length: Math.max(0, toExclusive - from) }, (_, i) => ({
    id: from + i,
    text: `item-${from + i}`,
  }));

const ids = (items: Item[]): number[] => items.map((item) => item.id);

describe("useTailWindow", () => {
  it("renders the tail, loads earlier chunks, preserves the anchor on append, and keeps expanded windows after release", () => {
    const initialItems = makeItems(0, 100);
    const { result, rerender } = renderHook(
      ({ items, resetKey }) =>
        useTailWindow(items, {
          initialCount: 10,
          chunkSize: 10,
          resetKey,
        }),
      {
        initialProps: { items: initialItems, resetKey: "s1" },
      },
    );

    expect(ids(result.current.visibleItems)).toEqual(
      ids(initialItems).slice(-10),
    );
    expect(result.current.hiddenCount).toBe(90);
    expect(result.current.totalCount).toBe(100);
    expect(result.current.hasEarlier).toBe(true);

    for (let i = 0; i < 5; i++) {
      act(() => result.current.loadEarlier());
    }
    expect(result.current.hiddenCount).toBe(40);
    expect(ids(result.current.visibleItems)).toEqual(
      ids(initialItems).slice(40),
    );

    act(() => result.current.pinStart());
    const appended = [...initialItems, ...makeItems(100, 105)];
    rerender({ items: appended, resetKey: "s1" });

    // The pinned first visible entry stays at the top of the window.
    expect(result.current.visibleItems[0].id).toBe(40);
    expect(result.current.visibleItems[result.current.visibleItems.length - 1].id).toBe(104);
    expect(result.current.visibleItems).toHaveLength(65);
    expect(result.current.hiddenCount).toBe(40);
    expect(result.current.hasEarlier).toBe(true);

    act(() => result.current.releaseStart());
    // Releasing the anchor keeps the already expanded window in trailing mode.
    expect(result.current.visibleItems[0].id).toBe(40);
    expect(result.current.hiddenCount).toBe(40);

    const more = [...appended, ...makeItems(105, 110)];
    rerender({ items: more, resetKey: "s1" });
    // With anchor released, trailing-window mode keeps the last 65 entries.
    expect(result.current.visibleItems[0].id).toBe(45);
    expect(result.current.visibleItems).toHaveLength(65);
    expect(result.current.hiddenCount).toBe(45);

    // resetKey resets back to the initial trailing window.
    rerender({ items: more, resetKey: "s2" });
    expect(result.current.visibleItems).toHaveLength(10);
    expect(result.current.visibleItems[0].id).toBe(100);
    expect(result.current.hiddenCount).toBe(100);
  });

  it("resets the expanded window when the backend list is cleared after load earlier and release", () => {
    const initialItems = makeItems(0, 100);
    const { result, rerender } = renderHook(
      ({ items }) =>
        useTailWindow(items, {
          initialCount: 10,
          chunkSize: 10,
          resetKey: "s-clear",
        }),
      { initialProps: { items: initialItems } },
    );

    for (let i = 0; i < 5; i++) {
      act(() => result.current.loadEarlier());
    }
    act(() => result.current.releaseStart());
    expect(result.current.visibleItems).toHaveLength(60);
    expect(result.current.hiddenCount).toBe(40);

    // Clear the list (e.g. logs cleared while not anchored).
    rerender({ items: [] });
    expect(result.current.visibleItems).toEqual([]);
    expect(result.current.hiddenCount).toBe(0);

    // New entries start from the initial tail size, not the old expanded size.
    const fresh = makeItems(200, 250);
    rerender({ items: fresh });
    expect(ids(result.current.visibleItems)).toEqual(ids(fresh).slice(-10));
    expect(result.current.hiddenCount).toBe(40);
  });

  it("resets a pinned anchor when the backing list is cleared", () => {
    const initialItems = makeItems(0, 50);
    const { result, rerender } = renderHook(
      ({ items }) =>
        useTailWindow(items, {
          initialCount: 5,
          chunkSize: 5,
          resetKey: "s1",
        }),
      { initialProps: { items: initialItems } },
    );
    act(() => result.current.loadEarlier());
    act(() => result.current.pinStart());
    expect(result.current.hiddenCount).toBe(40);

    rerender({ items: [] });
    expect(result.current.visibleItems).toEqual([]);

    const fresh = makeItems(100, 150);
    rerender({ items: fresh });
    expect(ids(result.current.visibleItems)).toEqual(ids(fresh).slice(-5));
    expect(result.current.hiddenCount).toBe(45);
    expect(result.current.hasEarlier).toBe(true);
  });

  it("tracks the anchor by stable key when item objects are rebuilt", () => {
    const initialItems = makeItems(0, 50);
    const { result, rerender } = renderHook(
      ({ items }) =>
        useTailWindow(items, {
          initialCount: 5,
          chunkSize: 5,
          getKey: (item) => item.id,
        }),
      { initialProps: { items: initialItems } },
    );

    act(() => result.current.loadEarlier());
    act(() => result.current.pinStart());
    expect(result.current.visibleItems[0].id).toBe(40);

    // Rebuilt objects (e.g. regrouped words/messages after a reload) match by id.
    const rebuilt = initialItems.map((item) => ({ ...item }));
    let appended = [...rebuilt, ...makeItems(50, 55)];
    rerender({ items: appended });
    expect(result.current.visibleItems[0].id).toBe(40);
    expect(result.current.hiddenCount).toBe(40);
    expect(result.current.visibleItems).toHaveLength(15);

    // Also verify append after rebuild with no load earlier stays pinned on append.
    const { result: tailResult, rerender: rerenderTail } = renderHook(
      ({ items }) =>
        useTailWindow(items, {
          initialCount: 5,
          chunkSize: 5,
          getKey: (item) => item.id,
        }),
      { initialProps: { items: initialItems } },
    );
    act(() => tailResult.current.pinStart());
    appended = [...initialItems, ...makeItems(50, 52)];
    rerenderTail({ items: appended });
    expect(ids(tailResult.current.visibleItems)).toEqual(
      ids(initialItems).slice(-5).concat([50, 51]),
    );
  });

  it.each([
    {
      name: "console ring (cap 500, initial 50, chunk 50)",
      cap: 500,
      initialCount: 50,
      chunkSize: 50,
      loadClicks: 7,
      anchorId: 100,
      preAppend: 100,
      totalAppend: 420,
      expectedOldestAfterEviction: 420,
    },
    {
      name: "ACP log ring (cap 200, initial 30, chunk 30)",
      cap: 200,
      initialCount: 30,
      chunkSize: 30,
      loadClicks: 3,
      anchorId: 80,
      preAppend: 50,
      totalAppend: 160,
      expectedOldestAfterEviction: 160,
    },
  ])(
    "handles ring-buffer anchor eviction gracefully: $name",
    ({
      cap,
      initialCount,
      chunkSize,
      loadClicks,
      anchorId,
      preAppend,
      totalAppend,
      expectedOldestAfterEviction,
    }) => {
      const initialItems = makeItems(0, cap);
      const { result, rerender } = renderHook(
        ({ items }) =>
          useTailWindow(items, {
            initialCount,
            chunkSize,
            resetKey: "ring",
          }),
        { initialProps: { items: initialItems } },
      );

      for (let i = 0; i < loadClicks; i++) {
        act(() => result.current.loadEarlier());
      }
      act(() => result.current.pinStart());
      expect(result.current.visibleItems[0].id).toBe(anchorId);
      expect(result.current.hiddenCount).toBe(anchorId);

      // Append while the anchor still survives at the front after ring eviction.
      const preAppended = [
        ...initialItems,
        ...makeItems(cap, cap + preAppend),
      ].slice(-cap);
      rerender({ items: preAppended });
      expect(result.current.visibleItems[0].id).toBe(anchorId);
      expect(result.current.visibleItems).toHaveLength(
        cap - (anchorId - preAppend),
      );

      // Append enough to evict the pinned anchor while older visible entries survive.
      const evicted = [
        ...initialItems,
        ...makeItems(cap, cap + totalAppend),
      ].slice(-cap);
      rerender({ items: evicted });
      expect(result.current.visibleItems[0].id).toBe(
        expectedOldestAfterEviction,
      );
      expect(result.current.visibleItems).toHaveLength(cap);
      expect(result.current.hiddenCount).toBe(0);
      expect(result.current.hasEarlier).toBe(false);

      // No earlier entries remain within the backing list; Load earlier is a no-op.
      act(() => result.current.loadEarlier());
      expect(result.current.visibleItems[0].id).toBe(
        expectedOldestAfterEviction,
      );
      expect(result.current.visibleItems).toHaveLength(cap);
      expect(result.current.hiddenCount).toBe(0);

      act(() => result.current.releaseStart());
      // Releasing after eviction keeps the currently visible surviving window.
      expect(result.current.visibleItems[0].id).toBe(
        expectedOldestAfterEviction,
      );
      expect(result.current.visibleItems).toHaveLength(cap);
    },
  );
});
