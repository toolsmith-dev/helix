import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import AppTooltipLayer from "./AppTooltipLayer";
import WorkingStatusBar, {
  type WorkingStatusBarProps,
} from "./WorkingStatusBar";

function baseProps(
  overrides: Partial<WorkingStatusBarProps> = {},
): WorkingStatusBarProps {
  return {
    isCaptainSession: false,
    startedAt: Date.now() - 5_000,
    liveState: null,
    displayedActivityPhase: "thinking",
    seed: 1,
    isStopping: false,
    stopShortcut: "Escape",
    onStop: vi.fn(),
    ...overrides,
  };
}

describe("WorkingStatusBar", () => {
  it("renders a single shortcut tooltip on the stop button without a duplicate native title", () => {
    vi.useFakeTimers();
    try {
      render(
        <>
          <WorkingStatusBar {...baseProps()} />
          <AppTooltipLayer />
        </>,
      );

      const stopBtn = screen.getByTestId("composer-stop-btn");
      expect(stopBtn).not.toHaveAttribute("title");
      expect(stopBtn).toHaveAttribute("aria-label", "Stop generation");
      expect(stopBtn).toBeEnabled();

      fireEvent.mouseEnter(stopBtn);
      fireEvent.mouseOver(stopBtn);
      act(() => {
        vi.advanceTimersByTime(200);
      });

      let tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent("Stop generation");
      expect(tooltips[0].querySelector("kbd")).toHaveTextContent("Esc");

      fireEvent.focus(stopBtn);
      fireEvent.focusIn(stopBtn);
      act(() => {
        vi.advanceTimersByTime(200);
      });

      tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent("Stop generation");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a label-only single tooltip when no stop shortcut is configured", () => {
    vi.useFakeTimers();
    try {
      render(
        <>
          <WorkingStatusBar {...baseProps({ stopShortcut: undefined })} />
          <AppTooltipLayer />
        </>,
      );

      const stopBtn = screen.getByTestId("composer-stop-btn");
      expect(stopBtn).not.toHaveAttribute("title");

      fireEvent.mouseEnter(stopBtn);
      fireEvent.mouseOver(stopBtn);
      act(() => {
        vi.advanceTimersByTime(200);
      });

      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent("Stop generation");
      expect(tooltips[0].querySelector("kbd")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("calls onStop on click and renders the disabled stopping state without a duplicate title", () => {
    const onStop = vi.fn();
    const { rerender } = render(
      <>
        <WorkingStatusBar {...baseProps({ onStop })} />
        <AppTooltipLayer />
      </>,
    );

    const stopBtn = screen.getByTestId("composer-stop-btn");
    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);

    rerender(
      <>
        <WorkingStatusBar {...baseProps({ onStop, isStopping: true })} />
        <AppTooltipLayer />
      </>,
    );

    const stoppingBtn = screen.getByTestId("composer-stop-btn");
    expect(stoppingBtn).toBeDisabled();
    expect(stoppingBtn).toHaveAttribute("aria-label", "Stopping generation");
    expect(stoppingBtn).toHaveTextContent("Stopping…");
    expect(stoppingBtn).not.toHaveAttribute("title");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Stopping…");
  });
});
