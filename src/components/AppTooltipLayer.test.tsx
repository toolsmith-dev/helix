import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import AppTooltipLayer from "./AppTooltipLayer";

describe("AppTooltipLayer", () => {
  it("replaces native title attributes with unified dark tooltips on hover and restores title on leave", () => {
    vi.useFakeTimers();
    try {
      render(
        <div>
          <AppTooltipLayer />
          <span title="Response time: 7.5s">7.5s</span>
        </div>,
      );

      const trigger = screen.getByText("7.5s");
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
        left: 100,
        right: 140,
        top: 100,
        bottom: 120,
        width: 40,
        height: 20,
        x: 100,
        y: 100,
        toJSON: () => {},
      });

      fireEvent.mouseOver(trigger);
      // Native title is immediately suppressed so the OS white tooltip never appears
      expect(trigger).not.toHaveAttribute("title");

      act(() => {
        vi.advanceTimersByTime(160);
      });

      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toHaveTextContent("Response time: 7.5s");
      // Portaled to body so it escapes #root's stacking context and stays above modals.
      expect(tooltip.parentElement).toBe(document.body);
      expect(tooltip.className).toContain("bg-popover");
      expect(tooltip.className).toContain("border-border");

      fireEvent.mouseOut(trigger);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      expect(trigger).toHaveAttribute("title", "Response time: 7.5s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("right-aligns tooltips near the right viewport edge so they do not wrap into narrow columns", () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 1024,
      });

      render(
        <div>
          <AppTooltipLayer />
          <button type="button" title="All open tabs (32)">
            32
          </button>
        </div>,
      );

      const trigger = screen.getByRole("button", { name: "32" });
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
        left: 980,
        right: 1020,
        top: 10,
        bottom: 36,
        width: 40,
        height: 26,
        x: 980,
        y: 10,
        toJSON: () => {},
      });

      fireEvent.mouseOver(trigger);
      act(() => {
        vi.advanceTimersByTime(160);
      });

      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toHaveTextContent("All open tabs (32)");
      expect(tooltip.className).toContain("w-max");
      expect(tooltip.style.right).toBe("8px");
      expect(tooltip.style.left).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});
