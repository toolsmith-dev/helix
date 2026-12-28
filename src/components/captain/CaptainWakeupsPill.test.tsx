import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaptainWakeupsPill, {
  formatCheckProgress,
  formatIntervalCompact,
  formatRelativeCountdown,
  formatWakeOnLabel,
  isConditionalWakeup,
  isHeartbeatWakeup,
  truncateStderrSnippet,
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

  it("renders conditional pre-check badge, wakeOn trigger, command preview, and zero native title attributes", () => {
    const conditionalExit0 = makeWakeup({
      id: "wk-cond-1",
      reason: "Wake when PR #59 CI turns green",
      fireAt: new Date(fixedNowMs + 45 * 1000).toISOString(),
      intervalSeconds: 60,
      checkCommand: "gh pr checks 59 --watch=false",
      checkCwd: "C:\\dev\\helix-acp",
      wakeOn: "exit_0",
      checkCount: 4,
      maxChecks: 60,
      checkTimeoutSeconds: 15,
    });
    const conditionalOutputChanged = makeWakeup({
      id: "wk-cond-2",
      reason: "Wake when staging build version changes",
      fireAt: new Date(fixedNowMs + 5 * 60 * 1000).toISOString(),
      intervalSeconds: 120,
      checkCommand: "curl -sf https://staging.helix.internal/version",
      wakeOn: "output_changed",
      lastCheckOutputHash: "abc123",
      checkCount: 12,
      maxChecks: 30,
      checkTimeoutSeconds: 10,
    });
    const standardWakeup = makeWakeup({
      id: "wk-std",
      reason: "Plain timer wakeup",
      fireAt: new Date(fixedNowMs + 10 * 60 * 1000).toISOString(),
    });

    const { container } = render(
      <CaptainWakeupsPill
        wakeups={[standardWakeup, conditionalOutputChanged, conditionalExit0]}
        onCancel={vi.fn()}
      />,
    );

    // Pill shows compact check progress for soonest conditional wakeup
    expect(
      screen.getByTestId("captain-wakeups-conditional-badge").textContent,
    ).toContain("4/60");

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    const popover = screen.getByTestId("captain-wakeups-popover");
    expect(popover.textContent).toContain("Local pre-checks run at 0 tokens");

    // Conditional exit_0 item
    expect(
      screen.getByTestId("captain-wakeup-checks-wk-cond-1").textContent,
    ).toContain("Pre-check 4/60");
    expect(
      screen.getByTestId("captain-wakeup-wakeon-wk-cond-1").textContent,
    ).toContain("Wake on exit 0");
    expect(
      screen.getByTestId("captain-wakeup-command-wk-cond-1").textContent,
    ).toBe("$ gh pr checks 59 --watch=false");

    // Conditional output_changed item
    expect(
      screen.getByTestId("captain-wakeup-checks-wk-cond-2").textContent,
    ).toContain("Pre-check 12/30");
    expect(
      screen.getByTestId("captain-wakeup-wakeon-wk-cond-2").textContent,
    ).toContain("Wake on output changed");
    expect(
      screen.getByTestId("captain-wakeup-command-wk-cond-2").textContent,
    ).toBe("$ curl -sf https://staging.helix.internal/version");

    // Standard wakeup does not render conditional badges
    expect(screen.queryByTestId("captain-wakeup-condition-wk-std")).toBeNull();

    // Zero doubled tooltips: no element in the pill or portaled popover carries a native title attribute
    expect(container.querySelectorAll("[title]")).toHaveLength(0);
    expect(popover.querySelectorAll("[title]")).toHaveLength(0);
  });

  it("formats conditional wakeup helpers accurately", () => {
    expect(isConditionalWakeup(makeWakeup())).toBe(false);
    expect(isConditionalWakeup(makeWakeup({ checkCommand: "   " }))).toBe(false);
    expect(
      isConditionalWakeup(makeWakeup({ checkCommand: "gh pr view 1" })),
    ).toBe(true);

    expect(formatWakeOnLabel("exit_0")).toBe("exit 0");
    expect(formatWakeOnLabel("exit_nonzero")).toBe("exit ≠ 0");
    expect(formatWakeOnLabel("output_changed")).toBe("output changed");
    expect(formatWakeOnLabel(null)).toBe("exit 0");

    expect(formatCheckProgress(4, 60)).toBe("4/60");
    expect(formatCheckProgress(0, 60)).toBe("0/60");
    expect(formatCheckProgress(1, null)).toBe("1 check");
    expect(formatCheckProgress(3, undefined)).toBe("3 checks");
    expect(formatCheckProgress(undefined, 20)).toBe("0/20");

    expect(truncateStderrSnippet("  bad\ncommand  ", 96)).toEqual({
      text: "bad command",
      truncated: false,
    });
    const longInput = "X".repeat(120);
    const trunc = truncateStderrSnippet(longInput, 20);
    expect(trunc.truncated).toBe(true);
    expect(trunc.text.length).toBeLessThanOrEqual(20);
    expect(trunc.text.endsWith("…")).toBe(true);
  });

  it("displays failing exit code and truncated lastCheckStderr warning with hover tooltip when truncated", () => {
    const shortErrWakeup = makeWakeup({
      id: "wk-short-err",
      reason: "Watch CI with short error",
      fireAt: new Date(fixedNowMs + 30 * 1000).toISOString(),
      checkCommand: "gh pr checks 133",
      wakeOn: "exit_0",
      checkCount: 1,
      maxChecks: 20,
      lastCheckExitCode: 1,
      lastCheckStderr: "gh: pull request not found",
    });
    const longStderr = `PowerShell parser error: ${"detail ".repeat(25)}end`;
    const longErrWakeup = makeWakeup({
      id: "wk-long-err",
      reason: "Watch CI with long stderr",
      fireAt: new Date(fixedNowMs + 60 * 1000).toISOString(),
      checkCommand: "gh pr checks 133 && echo ok",
      wakeOn: "exit_0",
      checkCount: 2,
      maxChecks: 20,
      lastCheckExitCode: 2,
      lastCheckStderr: longStderr,
    });
    const okWakeup = makeWakeup({
      id: "wk-ok",
      reason: "Passing check without stderr",
      fireAt: new Date(fixedNowMs + 90 * 1000).toISOString(),
      checkCommand: "echo ok",
      wakeOn: "output_changed",
      checkCount: 1,
      maxChecks: 20,
      lastCheckExitCode: 0,
      lastCheckStderr: null,
    });

    render(
      <CaptainWakeupsPill
        wakeups={[shortErrWakeup, longErrWakeup, okWakeup]}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));

    // Short error: exit badge + stderr snippet without redundant title
    expect(
      screen.getByTestId("captain-wakeup-last-exit-wk-short-err").textContent,
    ).toBe("exit 1");
    const shortStderrEl = screen.getByTestId(
      "captain-wakeup-last-stderr-wk-short-err",
    );
    expect(shortStderrEl.textContent).toContain("gh: pull request not found");
    expect(shortStderrEl.getAttribute("title")).toBeNull();

    // Long error: exit badge + truncated snippet with full text in hover title tooltip
    expect(
      screen.getByTestId("captain-wakeup-last-exit-wk-long-err").textContent,
    ).toBe("exit 2");
    const longStderrEl = screen.getByTestId(
      "captain-wakeup-last-stderr-wk-long-err",
    );
    expect(longStderrEl.textContent).toContain("…");
    expect(longStderrEl.getAttribute("title")).toBe(longStderr);

    // Passing exit 0 with no stderr does not render warning elements
    expect(
      screen.queryByTestId("captain-wakeup-last-exit-wk-ok"),
    ).toBeNull();
    expect(
      screen.queryByTestId("captain-wakeup-last-stderr-wk-ok"),
    ).toBeNull();
  });

  it("uses compact icon+count mobile classes while keeping full countdown on sm+", () => {
    const wakeup = makeWakeup({
      fireAt: new Date(fixedNowMs + 45 * 1000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />);

    const pill = screen.getByTestId("captain-wakeups-pill");
    expect(pill.className).toContain("px-1.5");
    expect(pill.className).toContain("sm:px-2");

    const countdown = screen.getByTestId("captain-wakeups-countdown");
    expect(countdown.className).toContain("hidden");
    expect(countdown.className).toContain("sm:inline");
  });

  it("ticks every 1s when closed if next wakeup is under 5m, and transitions from 15s to 1s across the 5m boundary", () => {
    const shortWakeup = makeWakeup({
      id: "wk-short",
      fireAt: new Date(fixedNowMs + 2 * 60 * 1000 + 30 * 1000).toISOString(),
    });
    const { unmount } = render(
      <CaptainWakeupsPill wakeups={[shortWakeup]} onCancel={vi.fn()} />,
    );

    expect(
      screen.getByTestId("captain-wakeups-pill").getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 2m 30s",
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 2m 29s",
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 2m 28s",
    );

    unmount();

    // Reset clock and test a wakeup > 5m away (5m 10s)
    vi.setSystemTime(fixedNowMs);
    const longWakeup = makeWakeup({
      id: "wk-long",
      fireAt: new Date(fixedNowMs + 5 * 60 * 1000 + 10 * 1000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[longWakeup]} onCancel={vi.fn()} />);

    expect(
      screen.getByTestId("captain-wakeups-pill").getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 5m",
    );

    // Slower 15s cadence while >= 5m away: still "in 5m" after 14s
    act(() => {
      vi.advanceTimersByTime(14_000);
    });
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 5m",
    );

    // At 15s, the 15s interval fires, crossing under 5m (4m 55s left) and switching to 1s ticks
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 4m 55s",
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 4m 54s",
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 4m 53s",
    );
  });

  it("renders popover in a document.body portal with fixed positioning clamped to viewport and updates on resize/scroll", () => {
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      writable: true,
      value: 800,
    });

    try {
      const wakeup = makeWakeup();
      const { container } = render(
        <div
          data-testid="clipped-header"
          className="h-10 overflow-hidden"
        >
          <CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />
        </div>,
      );

      const pill = screen.getByTestId("captain-wakeups-pill");
      let mockRect = {
        top: 6,
        bottom: 34,
        left: 900,
        right: 1020,
        width: 120,
        height: 28,
        x: 900,
        y: 6,
        toJSON: () => ({}),
      };
      vi.spyOn(pill, "getBoundingClientRect").mockImplementation(() => mockRect);

      fireEvent.click(pill);

      const popover = screen.getByTestId("captain-wakeups-popover");
      // Must be portaled directly into document.body (outside the overflow-hidden header)
      expect(popover.parentElement).toBe(document.body);
      expect(container.contains(popover)).toBe(false);
      expect(popover.style.position).toBe("fixed");
      expect(popover.style.top).toBe("40px"); // bottom (34) + offset (6)
      expect(popover.style.width).toBe("352px");
      expect(popover.style.left).toBe("668px"); // right (1020) - width (352)

      // Clicking inside the portaled popover must NOT close it
      fireEvent.mouseDown(popover);
      expect(screen.getByTestId("captain-wakeups-popover")).toBeTruthy();

      // Narrow mobile viewport: clamps width and left within viewport bounds on resize
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: 360,
      });
      mockRect = {
        ...mockRect,
        left: 220,
        right: 300,
      };
      fireEvent(window, new Event("resize"));

      expect(popover.style.width).toBe("344px"); // 360 - 16 margin
      expect(popover.style.left).toBe("8px");

      // Scroll updates vertical anchor position
      mockRect = {
        ...mockRect,
        top: 20,
        bottom: 48,
      };
      fireEvent(window, new Event("scroll"));
      expect(popover.style.top).toBe("54px"); // 48 + 6

      // Outside click and Escape still dismiss the portaled popover
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId("captain-wakeups-popover")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("renders a child liveness heartbeat badge without pre-check command UI", () => {
    const heartbeat = makeWakeup({
      id: "wk-hb",
      reason: "Watch child sessions for silent failures",
      intervalSeconds: 300,
      wakeOn: "child_state_changed",
      staleAfterSeconds: 1800,
      cooldownSeconds: 1800,
    });
    expect(isConditionalWakeup(heartbeat)).toBe(false);
    expect(isHeartbeatWakeup(heartbeat)).toBe(true);
    expect(formatWakeOnLabel("child_state_changed")).toBe("child state changed");

    render(<CaptainWakeupsPill wakeups={[heartbeat]} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    expect(
      screen.getByTestId("captain-wakeup-heartbeat-wk-hb").textContent,
    ).toBe("Child liveness");
    expect(screen.queryByTestId("captain-wakeup-condition-wk-hb")).toBeNull();
  });
});
