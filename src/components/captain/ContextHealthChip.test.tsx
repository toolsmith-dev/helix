import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { SessionStats } from "../../utils/sessionStats";
import {
  computeContextPercent,
  computeDerivedStats,
} from "../../utils/sessionStats";
import ContextHealthChip, {
  CONTEXT_AMBER_THRESHOLD,
  CONTEXT_RED_THRESHOLD,
  getContextHealthState,
} from "./ContextHealthChip";
afterEach(() => cleanup());

const baseStats = (overrides: Partial<SessionStats> = {}) => ({
  turns: 575,
  steps: 0,
  llmMs: 0,
  toolMs: 0,
  ttftSumMs: 0,
  ttftCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  totalTokens: 0,
  contextUsed: null,
  contextSize: null,
  lastCompactedAt: null,
  ...overrides,
});

describe("ContextHealthChip", () => {
  it("transitions ok → amber at 60% → red at 80%", () => {
    const size = 100000;
    expect(
      getContextHealthState(computeContextPercent(59499, size)),
    ).toBe("ok"); // 59% → ok
    expect(
      getContextHealthState(computeContextPercent(59500, size)),
    ).toBe("amber"); // 60% → amber (rounds up)
    expect(
      getContextHealthState(computeContextPercent(79499, size)),
    ).toBe("amber"); // 79% → amber
    expect(
      getContextHealthState(computeContextPercent(79500, size)),
    ).toBe("red"); // 80% → red (rounds up)
    expect(
      getContextHealthState(computeContextPercent(100000, size)),
    ).toBe("red");
    expect(getContextHealthState(null)).toBe("ok");
    expect(getContextHealthState(computeContextPercent(null, null))).toBe(
      "ok",
    );
  });

  it("clamps thresholds", () => {
    expect(CONTEXT_AMBER_THRESHOLD).toBe(60);
    expect(CONTEXT_RED_THRESHOLD).toBe(80);
  });

  it("renders nothing when not a captain session", () => {
    render(
      <ContextHealthChip
        sessionStats={baseStats({ turns: 575 })}
        isCaptainSession={false}
      />,
    );
    expect(screen.queryByTestId("context-health-chip")).toBeNull();
  });

  it("renders nothing when no usable data", () => {
    render(
      <ContextHealthChip sessionStats={baseStats({ turns: 0 })} isCaptainSession />
    );
    expect(screen.queryByTestId("context-health-chip")).toBeNull();
  });

  it("renders ok chip for captain session with turns", () => {
    render(
      <ContextHealthChip
        sessionStats={baseStats({ turns: 575 })}
        messageCount={120}
        isCaptainSession
      />,
    );
    const chip = screen.getByTestId("context-health-chip");
    expect(chip).toHaveAttribute("data-health", "ok");
    expect(chip).toHaveTextContent("575 turns");
    expect(chip).toHaveTextContent(/context OK/i);
  });

  it("renders amber chip at 60% and red at 80%", () => {
    const amberStats = baseStats({
      turns: 575,
      contextUsed: 60000,
      contextSize: 100000,
    });
    const { container: amberContainer } = render(
      <ContextHealthChip sessionStats={amberStats} isCaptainSession />
    );
    expect(
      amberContainer.querySelector('[data-testid="context-health-chip"]'),
    ).toHaveAttribute("data-health", "amber");
    expect(
      amberContainer.querySelector('[data-testid="context-health-chip"]'),
    ).toHaveTextContent(/context pressure/i);

    const redStats = baseStats({
      turns: 575,
      contextUsed: 80000,
      contextSize: 100000,
    });
    const { container: redContainer } = render(
      <ContextHealthChip sessionStats={redStats} isCaptainSession />
    );
    expect(
      redContainer.querySelector('[data-testid="context-health-chip"]'),
    ).toHaveAttribute("data-health", "red");
    expect(
      redContainer.querySelector('[data-testid="context-health-chip"]'),
    ).toHaveTextContent(/context critical/i);
  });

  it("shows tooltip breakdown on open", async () => {
    render(
      <ContextHealthChip
        sessionStats={baseStats({
          turns: 575,
          contextUsed: 70000,
          contextSize: 100000,
          inputTokens: 70000,
          lastCompactedAt: "2026-01-01T12:00:00",
        })}
        messageCount={120}
        isCaptainSession
      />,
    );
    const chip = screen.getByTestId("context-health-chip");
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    const tooltip = screen.getByTestId("context-health-tooltip");
    expect(tooltip).toBeInTheDocument();
    expect(tooltip).toHaveAttribute("role", "dialog");
    expect(tooltip).toHaveAttribute("aria-label", "Context health");
    const t = within(tooltip);
    expect(
      t.getByRole("button", { name: /Close context health details/i }),
    ).toBeInTheDocument();
    expect(t.getByText("Turns", { exact: true })).toBeInTheDocument();
    expect(t.getByText("120", { exact: true })).toBeInTheDocument();
    expect(t.getByText(/Estimated input tokens/)).toBeInTheDocument();
    expect(t.getByText(/\(estimate\)/)).toBeInTheDocument();
    expect(t.getByText(/Of context window/)).toBeInTheDocument();
    expect(t.getByText(/70%/)).toBeInTheDocument();
    expect(t.getByText(/Last compacted/)).toBeInTheDocument();
    expect(
      screen.getByTestId("context-health-last-compacted"),
    ).toHaveTextContent(/12:00/);
  });

  it("opens on mouse hover, opens on touch tap, and closes on Escape or outside pointerdown", () => {
    render(
      <ContextHealthChip
        sessionStats={baseStats({ turns: 10 })}
        isCaptainSession
      />,
    );
    const chip = screen.getByTestId("context-health-chip");

    fireEvent.pointerEnter(chip, { pointerType: "touch" });
    expect(screen.queryByTestId("context-health-tooltip")).toBeNull();
    fireEvent.click(chip);
    expect(screen.getByTestId("context-health-tooltip")).toBeInTheDocument();
    fireEvent.pointerLeave(chip, { pointerType: "touch" });
    expect(screen.getByTestId("context-health-tooltip")).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("context-health-tooltip")).toBeNull();

    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    expect(screen.getByTestId("context-health-tooltip")).toBeInTheDocument();
    const closeButton = screen.getByRole("button", {
      name: /Close context health details/i,
    });
    closeButton.focus();
    fireEvent.keyDown(closeButton, { key: "Escape" });
    expect(screen.queryByTestId("context-health-tooltip")).toBeNull();

    fireEvent.click(chip);
    fireEvent.click(
      screen.getByRole("button", {
        name: /Close context health details/i,
      }),
    );
    expect(screen.queryByTestId("context-health-tooltip")).toBeNull();

    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerLeave(chip, { pointerType: "mouse" });
    expect(screen.queryByTestId("context-health-tooltip")).toBeNull();
  });
});

describe("computeDerivedStats context percent", () => {
  it("delegates to computeContextPercent for the production path and clamps edge inputs", () => {
    const cases: Array<[number | null, number | null, number | null]> = [
      [50000, 100000, 50],
      [100000, 100000, 100],
      [150000, 100000, 100],
      [-5000, 100000, 0],
      [null, null, null],
      [50000, null, null],
      [null, 100000, null],
      [50000, 0, null],
      [50000, -1, null],
      [Number.NaN, 100000, null],
      [50000, Number.POSITIVE_INFINITY, null],
    ];

    for (const [contextUsed, contextSize, expected] of cases) {
      expect(computeContextPercent(contextUsed, contextSize)).toBe(expected);
      expect(
        computeDerivedStats({
          ...baseStats(),
          contextUsed,
          contextSize,
        }).contextPercent,
      ).toBe(expected);
    }
  });
});
