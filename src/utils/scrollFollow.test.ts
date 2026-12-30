import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useLoadEarlierScrollRestore, useScrollFollow } from "./scrollFollow";

function createScrollElement(
  scrollHeight: number,
  clientHeight: number,
  scrollTop = 0,
) {
  const state = { scrollHeight, clientHeight, scrollTop };
  return { el: state as unknown as HTMLElement, state };
}

describe("useScrollFollow", () => {
  it("scrolls to the bottom on initial mount when auto-scroll is enabled", () => {
    const { el, state } = createScrollElement(1000, 400, 0);
    const containerRef = { current: el };

    const { result } = renderHook(() =>
      useScrollFollow({
        containerRef,
        enabled: true,
        contentKey: ["initial"],
        hasContent: true,
      }),
    );

    expect(state.scrollTop).toBe(1000);
    expect(result.current.isNearBottomRef.current).toBe(true);
    expect(result.current.showJumpToLatest).toBe(false);
  });

  it("treats first content arriving after an empty mount as the initial load", () => {
    const { el, state } = createScrollElement(1800, 500, 0);
    const containerRef = { current: el };

    const { rerender } = renderHook(
      ({ contentKey, hasContent }) =>
        useScrollFollow({
          containerRef,
          enabled: true,
          contentKey,
          hasContent,
        }),
      {
        initialProps: {
          contentKey: [] as string[],
          hasContent: false,
        },
      },
    );
    expect(state.scrollTop).toBe(0);

    rerender({ contentKey: ["loaded"], hasContent: true });
    expect(state.scrollTop).toBe(1800);
  });

  it("does not auto-follow when autoScrollChat is disabled", () => {
    const { el, state } = createScrollElement(1000, 400, 300);
    const containerRef = { current: el };

    const { rerender } = renderHook(
      ({ contentKey }) =>
        useScrollFollow({
          containerRef,
          enabled: false,
          contentKey,
          hasContent: true,
        }),
      { initialProps: { contentKey: ["a"] } },
    );
    // Disabled on initial mount: no forced jump.
    expect(state.scrollTop).toBe(300);

    rerender({ contentKey: ["a", "b"] });
    expect(state.scrollTop).toBe(300);
  });

  it("pauses follow when scrollTop decreases without a scroll event before content updates", () => {
    const { el, state } = createScrollElement(2000, 500, 0);
    const containerRef = { current: el };

    const { result, rerender } = renderHook(
      ({ contentKey }) =>
        useScrollFollow({
          containerRef,
          enabled: true,
          contentKey,
          hasContent: true,
        }),
      { initialProps: { contentKey: ["a"] } },
    );
    expect(state.scrollTop).toBe(2000);

    state.scrollTop = 900;
    rerender({ contentKey: ["a", "b"] });
    expect(state.scrollTop).toBe(900);
    expect(result.current.isNearBottomRef.current).toBe(false);
    expect(result.current.hasUnreadBelow).toBe(true);
    expect(result.current.showJumpToLatest).toBe(true);

    state.scrollTop = 2000;
    act(() => result.current.handleScroll());
    expect(result.current.isNearBottomRef.current).toBe(true);
    rerender({ contentKey: ["a", "b", "c"] });
    expect(state.scrollTop).toBe(2000);
  });

  it("keeps following when content shrinks and the browser clamps scrollTop at bottom", () => {
    const { el, state } = createScrollElement(2000, 500, 0);
    const containerRef = { current: el };

    const { result, rerender } = renderHook(
      ({ contentKey }) =>
        useScrollFollow({
          containerRef,
          enabled: true,
          contentKey,
          hasContent: true,
        }),
      { initialProps: { contentKey: ["a"] } },
    );
    expect(state.scrollTop).toBe(2000);

    // Capped content list shrinks; browser clamps scrollTop to the new max.
    state.scrollHeight = 1900;
    state.scrollTop = 1400;
    rerender({ contentKey: ["a", "b"] });
    expect(state.scrollTop).toBe(1900);
    expect(result.current.isNearBottomRef.current).toBe(true);
    expect(result.current.hasUnreadBelow).toBe(false);
    expect(result.current.showJumpToLatest).toBe(false);
  });

  it("resets its last known scroll position when resetKey changes while auto-scroll is off", () => {
    const { el, state } = createScrollElement(2000, 500, 0);
    const containerRef = { current: el };

    const { result, rerender } = renderHook(
      ({ enabled, contentKey, resetKey }) =>
        useScrollFollow({
          containerRef,
          enabled,
          contentKey,
          resetKey,
          hasContent: true,
        }),
      {
        initialProps: {
          enabled: true,
          contentKey: ["a"],
          resetKey: "r1",
        },
      },
    );
    expect(state.scrollTop).toBe(2000);

    state.scrollTop = 0;
    rerender({ enabled: false, contentKey: ["a"], resetKey: "r2" });
    expect(state.scrollTop).toBe(0);
    expect(result.current.isNearBottomRef.current).toBe(true);

    rerender({ enabled: true, contentKey: ["a"], resetKey: "r2" });
    expect(state.scrollTop).toBe(2000);
    expect(result.current.isNearBottomRef.current).toBe(true);
    expect(result.current.showJumpToLatest).toBe(false);
  });

  it("stops following when scrolled up, marks unread, and jump re-enables follow", () => {
    const { el, state } = createScrollElement(2000, 500, 0);
    const containerRef = { current: el };

    const { result, rerender } = renderHook(
      ({ contentKey }) =>
        useScrollFollow({
          containerRef,
          enabled: true,
          contentKey,
          hasContent: true,
        }),
      { initialProps: { contentKey: ["a"] } },
    );
    expect(state.scrollTop).toBe(2000);

    state.scrollTop = 100;
    act(() => result.current.handleScroll());
    expect(result.current.isNearBottomRef.current).toBe(false);
    expect(result.current.showJumpToLatest).toBe(true);
    expect(result.current.hasUnreadBelow).toBe(false);

    rerender({ contentKey: ["a", "b"] });
    // Scrolled up: new content must not yank the viewport.
    expect(state.scrollTop).toBe(100);
    expect(result.current.hasUnreadBelow).toBe(true);
    expect(result.current.showJumpToLatest).toBe(true);

    act(() => result.current.jumpToLatest());
    expect(state.scrollTop).toBe(2000);
    expect(result.current.isNearBottomRef.current).toBe(true);
    expect(result.current.hasUnreadBelow).toBe(false);
    expect(result.current.showJumpToLatest).toBe(false);

    rerender({ contentKey: ["a", "b", "c"] });
    expect(state.scrollTop).toBe(2000);
  });
});

describe("useLoadEarlierScrollRestore", () => {
  it("compensates scrollTop by the height prepended after capture", () => {
    const { el, state } = createScrollElement(3000, 500, 500);
    const containerRef = { current: el };

    const { result, rerender } = renderHook(
      ({ visibleCount }) =>
        useLoadEarlierScrollRestore(containerRef, visibleCount),
      { initialProps: { visibleCount: 30 } },
    );

    act(() => result.current());
    state.scrollHeight = 6000;
    rerender({ visibleCount: 60 });
    expect(state.scrollTop).toBe(500 + 3000);
  });
});
