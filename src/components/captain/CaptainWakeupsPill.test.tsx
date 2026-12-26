import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaptainWakeupsPill, {
  formatIntervalCompact,
  formatRelativeCountdown,
} from "./CaptainWakeupsPill";
import type { CaptainWakeup } from "../../types";

function makeWakeup(overrides: Partial<CaptainWakeup> = {}): CaptainWakeup {
  const baseMs = Date.parse("2026-12-26T08:00:00.000Z");
  return {
    id: "wk-1",
    sessionId: "cap-1",
    dedupeKey: null,
    reason: "Check PR #96 CI checks",
    fireAt: new Date(baseMs + 3 * 60 * 1000).toISOString(),
    intervalSeconds: null,
    maxFires: null,
    fireCount: 0,
    status: "pending",
    createdAt: new Date(baseMs).toISOString(),
    updatedAt: new Date(baseMs).toISOString(),
    lastFiredAt: null,
    ...overrides,
  };
}

describe("CaptainWakeupsPill", () => {
  const fixedNowMs = Date.parse("2026-12-26T08:00:00.000Z");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders nothing when there are no pending wakeups", () => {
    const { container } = render(
      <CaptainWakeupsPill wakeups={[]} onCancel={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders a compact pill for a single wakeup without doubled tooltips", () => {
    const wakeup = makeWakeup({
      fireAt: new Date(fixedNowMs + 2 * 60 * 1000 + 30 * 1000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />);

    const pill = screen.getByTestId("captain-wakeups-pill");
    expect(pill).toBeTruthy();
    expect(pill.getAttribute("title")).toBeNull();
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("captain-wakeups-count")).toBeNull();
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 2m 30s",
    );
  });

  it("sorts multiple wakeups by soonest fireAt and displays count, details, recurrence, and dedupeKey in popover", () => {
    const later = makeWakeup({
      id: "wk-later",
      reason: "Poll staging health",
      fireAt: new Date(fixedNowMs + 15 * 60 * 1000).toISOString(),
      intervalSeconds: 300,
      maxFires: 5,
      fireCount: 1,
      dedupeKey: "staging-health",
    });
    const sooner = makeWakeup({
      id: "wk-sooner",
      reason: "Verify PR #96 auto-merge",
      fireAt: new Date(fixedNowMs + 45 * 1000).toISOString(),
    });

    render(
      <CaptainWakeupsPill wakeups={[later, sooner]} onCancel={vi.fn()} />,
    );

    expect(screen.getByTestId("captain-wakeups-count").textContent).toBe("2");
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 45s",
    );

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    const popover = screen.getByTestId("captain-wakeups-popover");
    expect(popover).toBeTruthy();

    const items = popover.querySelectorAll("li");
    expect(items).toHaveLength(2);
    expect(items[0].getAttribute("data-testid")).toBe(
      "captain-wakeup-item-wk-sooner",
    );
    expect(items[1].getAttribute("data-testid")).toBe(
      "captain-wakeup-item-wk-later",
    );

    expect(screen.getByText("Verify PR #96 auto-merge")).toBeTruthy();
    expect(screen.getByText("Poll staging health")).toBeTruthy();
    expect(
      screen.getByTestId("captain-wakeup-recurrence-wk-later").textContent,
    ).toContain("Every 5m (1/5)");
    expect(screen.getByText("staging-health")).toBeTruthy();

    // Ensure no native title attributes on cancel buttons (zero doubled tooltips)
    const cancelBtn = screen.getByTestId("captain-wakeup-cancel-wk-sooner");
    expect(cancelBtn.getAttribute("title")).toBeNull();
  });

  it("invokes onCancel with wakeup id and shows cancelling state while pending", async () => {
    vi.useRealTimers();
    let resolveCancel!: () => void;
    const onCancel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );

    const wakeup = makeWakeup({
      id: "wk-cancel-me",
      fireAt: new Date(Date.now() + 90_000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={onCancel} />);

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    const cancelBtn = screen.getByTestId(
      "captain-wakeup-cancel-wk-cancel-me",
    ) as HTMLButtonElement;
    fireEvent.click(cancelBtn);

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith("wk-cancel-me");
    expect(cancelBtn.disabled).toBe(true);
    expect(cancelBtn.textContent).toContain("Cancelling");

    resolveCancel();
    await waitFor(() => {
      expect(cancelBtn.disabled).toBe(false);
    });
  });

  it("closes popover on Escape key and outside click", () => {
    const wakeup = makeWakeup();
    render(
      <div>
        <div data-testid="outside">Outside</div>
        <CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />
      </div>,
    );

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    expect(screen.getByTestId("captain-wakeups-popover")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("captain-wakeups-popover")).toBeNull();

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    expect(screen.getByTestId("captain-wakeups-popover")).toBeTruthy();

    fireEvent.mouseDown(screen.getByTestId("outside"));
    expect(screen.queryByTestId("captain-wakeups-popover")).toBeNull();
  });

  it("formats countdowns and intervals cleanly", () => {
    expect(
      formatRelativeCountdown(
        new Date(fixedNowMs - 5000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("due now");
    expect(
      formatRelativeCountdown(
        new Date(fixedNowMs + 30_000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("in 30s");
    expect(
      formatRelativeCountdown(
        new Date(fixedNowMs + 6 * 60_000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("in 6m");
    expect(
      formatRelativeCountdown(
        new Date(fixedNowMs + 95 * 60_000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("in 1h 35m");

    expect(formatIntervalCompact(45)).toBe("45s");
    expect(formatIntervalCompact(120)).toBe("2m");
    expect(formatIntervalCompact(90)).toBe("1m 30s");
    expect(formatIntervalCompact(3600)).toBe("1h");
  });
});
