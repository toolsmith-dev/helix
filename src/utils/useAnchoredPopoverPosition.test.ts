import { describe, expect, it } from "vitest";
import { computeAnchoredPopoverPosition } from "./useAnchoredPopoverPosition";

describe("computeAnchoredPopoverPosition", () => {
  it("anchors below and right-aligned on desktop viewports", () => {
    const pos = computeAnchoredPopoverPosition({
      anchorRect: { top: 8, bottom: 36, left: 700, right: 860 },
      viewportWidth: 1280,
      viewportHeight: 800,
      preferredWidth: 352,
      align: "end",
      offset: 6,
      margin: 8,
    });

    expect(pos.width).toBe(352);
    expect(pos.left).toBe(860 - 352);
    expect(pos.top).toBe(42);
    expect(pos.bottom).toBeUndefined();
    expect(pos.maxHeight).toBe(800 - 42 - 8);
  });

  it("clamps width and horizontal offset on narrow mobile viewports", () => {
    const pos = computeAnchoredPopoverPosition({
      anchorRect: { top: 6, bottom: 34, left: 260, right: 320 },
      viewportWidth: 360,
      viewportHeight: 640,
      preferredWidth: 352,
      align: "end",
      offset: 6,
      margin: 8,
    });

    expect(pos.width).toBe(344);
    expect(pos.left).toBe(8);
    expect(pos.top).toBe(40);
  });

  it("clamps left edge when right-aligned trigger is near the left edge", () => {
    const pos = computeAnchoredPopoverPosition({
      anchorRect: { top: 10, bottom: 38, left: 12, right: 90 },
      viewportWidth: 1024,
      viewportHeight: 768,
      preferredWidth: 352,
      align: "end",
    });

    expect(pos.width).toBe(352);
    expect(pos.left).toBe(8);
  });

  it("flips above the anchor when space below is limited and space above is larger", () => {
    const pos = computeAnchoredPopoverPosition({
      anchorRect: { top: 680, bottom: 708, left: 600, right: 740 },
      viewportWidth: 1024,
      viewportHeight: 768,
      preferredWidth: 320,
      align: "end",
      offset: 6,
      margin: 8,
    });

    expect(pos.top).toBeUndefined();
    expect(pos.bottom).toBe(768 - 680 + 6);
    expect(pos.maxHeight).toBe(768 - (768 - 680 + 6) - 8);
  });
});
