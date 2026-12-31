import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaptainWakeupsPill, {
  deriveWakeupShortTitle,
  MAX_WAKEUP_TITLE_CHARS,
  formatCheckProgress,
  formatIntervalCompact,
  formatRelativeCountdown,
  formatRelativeCountdownCompact,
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

  it("renders a compact pill with a chevron and no doubled tooltips for a single wakeup", () => {
    const wakeup = makeWakeup({
      fireAt: new Date(fixedNowMs + 2 * 60 * 1000 + 30 * 1000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />);

    const pill = screen.getByTestId("captain-wakeups-pill");
    expect(pill).toBeTruthy();
    expect(pill.getAttribute("title")).toBeNull();
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("captain-wakeups-count")).toBeNull();
    expect(screen.getByTestId("captain-wakeups-chevron")).toBeTruthy();
    expect(screen.getByTestId("captain-wakeups-countdown").textContent).toBe(
      "in 2m 30s",
    );
    expect(
      screen.getByTestId("captain-wakeups-countdown-compact").textContent,
    ).toBe("2m");
  });

  it("sorts wakeups by soonest fireAt, shows scannable collapsed rows, and reveals details on expand", () => {
    const later = makeWakeup({
      id: "wk-later",
      reason:
        "Poll staging health. Wake when the staging version changes so Captain can verify the rollout.",
      fireAt: new Date(fixedNowMs + 15 * 60 * 1000).toISOString(),
      intervalSeconds: 300,
      maxFires: 5,
      fireCount: 1,
      dedupeKey: "staging-health",
    });
    const sooner = makeWakeup({
      id: "wk-sooner",
      reason:
        "Verify PR #96 auto-merge. Watch pipeline checks and report when green.",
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

    // Collapsed rows show a short first-sentence title, not the full reason
    expect(screen.getByTestId("captain-wakeup-title-wk-sooner").textContent).toBe(
      "Verify PR #96 auto-merge",
    );
    expect(screen.getByTestId("captain-wakeup-title-wk-later").textContent).toBe(
      "Poll staging health",
    );
    expect(
      screen.queryByTestId("captain-wakeup-details-wk-later"),
    ).toBeNull();
    expect(
      screen.queryByText(/Watch pipeline checks and report when green/),
    ).toBeNull();

    const laterToggle = screen.getByTestId("captain-wakeup-toggle-wk-later");
    expect(laterToggle.getAttribute("aria-expanded")).toBe("false");
    expect(laterToggle.getAttribute("aria-label")).toBe(
      "Show details for Poll staging health",
    );

    // Collapsed metadata: countdown, local time, compact cadence
    expect(
      screen.getByTestId("captain-wakeup-countdown-wk-later").textContent,
    ).toBe("in 15m");
    expect(
      screen.getByTestId("captain-wakeup-recurrence-wk-later").textContent,
    ).toContain("Every 5m");

    // Cancel aria-label uses the concise short title, not the full reason
    const cancelBtn = screen.getByTestId("captain-wakeup-cancel-wk-sooner");
    expect(cancelBtn.getAttribute("aria-label")).toBe(
      "Cancel wakeup: Verify PR #96 auto-merge",
    );
    expect(cancelBtn.getAttribute("title")).toBeNull();

    // Expanding via keyboard reveals full reason, interval/fire count, dedupe key
    fireEvent.keyDown(laterToggle, { key: "Enter" });
    expect(laterToggle.getAttribute("aria-expanded")).toBe("true");
    expect(laterToggle.getAttribute("aria-label")).toBe(
      "Hide details for Poll staging health",
    );
    const details = screen.getByTestId("captain-wakeup-details-wk-later");
    expect(details.textContent).toContain(
      "Wake when the staging version changes so Captain can verify the rollout.",
    );
    expect(
      screen.getByTestId("captain-wakeup-schedule-wk-later").textContent,
    ).toBe("Every 5m · 1/5");
    expect(screen.getByTestId("captain-wakeup-dedupe-wk-later").textContent).toBe(
      "staging-health",
    );
    expect(
      screen.getByTestId("captain-wakeup-fire-time-wk-later").textContent,
    ).toContain("(in 15m)");

    // Collapsing via Space hides the details again
    fireEvent.keyDown(laterToggle, { key: " " });
    expect(laterToggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.queryByTestId("captain-wakeup-details-wk-later"),
    ).toBeNull();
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

  it("shows inline error feedback and keeps the wakeup when cancel fails", async () => {
    vi.useRealTimers();
    const onCancel = vi.fn().mockRejectedValue(new Error("network down"));
    const wakeup = makeWakeup({
      id: "wk-cancel-fail",
      fireAt: new Date(Date.now() + 90_000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={onCancel} />);

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    const cancelBtn = screen.getByTestId(
      "captain-wakeup-cancel-wk-cancel-fail",
    ) as HTMLButtonElement;
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-wakeup-cancel-error-wk-cancel-fail"),
      ).toBeTruthy();
    });
    expect(
      screen.getByTestId("captain-wakeup-cancel-error-wk-cancel-fail")
        .textContent,
    ).toContain("Could not cancel wakeup");
    expect(
      screen.getByTestId("captain-wakeup-item-wk-cancel-fail"),
    ).toBeTruthy();
    await waitFor(() => {
      expect(cancelBtn.disabled).toBe(false);
    });
  });

  it("closes popover on Escape key and outside click, restoring focus on Escape", () => {
    const wakeup = makeWakeup();
    render(
      <div>
        <div data-testid="outside">Outside</div>
        <CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />
      </div>,
    );

    const pill = screen.getByTestId("captain-wakeups-pill");
    fireEvent.click(pill);
    expect(screen.getByTestId("captain-wakeups-popover")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("captain-wakeups-popover")).toBeNull();
    expect(document.activeElement).toBe(pill);

    fireEvent.click(pill);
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

    expect(
      formatRelativeCountdownCompact(
        new Date(fixedNowMs + 2 * 60_000 + 30_000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("2m");
    expect(
      formatRelativeCountdownCompact(
        new Date(fixedNowMs + 45_000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("45s");
    expect(
      formatRelativeCountdownCompact(
        new Date(fixedNowMs + 95 * 60_000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("1h 35m");
    expect(
      formatRelativeCountdownCompact(
        new Date(fixedNowMs - 1000).toISOString(),
        fixedNowMs,
      ),
    ).toBe("0s");
  });

  it("derives short wakeup titles from the first sentence or clause", () => {
    expect(
      deriveWakeupShortTitle(
        "Check whether PR #59 CI checks have turned green. Run `gh pr view 59` every minute and report back.",
      ),
    ).toBe("Check whether PR #59 CI checks have turned green");
    expect(
      deriveWakeupShortTitle(
        "Poll staging build version; wake when it differs from the recorded hash.",
      ),
    ).toBe("Poll staging build version");
    expect(
      deriveWakeupShortTitle("   "),
    ).toBe("");
    // Short prefixes before a preposition are not treated as complete clauses.
    expect(
      deriveWakeupShortTitle("Wait for PR #59 CI checks to pass"),
    ).toBe("Wait for PR #59 CI checks to pass");
    const longSingleSentence =
      "Monitor every child workstream session for silent failures and stale heartbeats so Captain can intervene before a run stalls";
    const defaultDerived = deriveWakeupShortTitle(longSingleSentence);
    expect(defaultDerived.length).toBeLessThanOrEqual(MAX_WAKEUP_TITLE_CHARS);
    expect(defaultDerived).toBe("Monitor every child workstream session");
    const tight = deriveWakeupShortTitle(longSingleSentence, 20);
    expect(tight.length).toBeLessThanOrEqual(20);
    expect(tight.endsWith("…")).toBe(true);

    // Long Captain instructions collapse to a complete clause that fits the
    // desktop row instead of ending mid-phrase with an ellipsis.
    expect(
      deriveWakeupShortTitle(
        "Poll the staging build version and wake when the reported version changes from the stored hash. Run the check command every two minutes.",
      ),
    ).toBe("Poll the staging build version");
    expect(
      deriveWakeupShortTitle(
        "Monitor the OAuth PKCE teamwork run for silent child sessions. Every five minutes, check whether any child session has stopped producing updates.",
      ),
    ).toBe("Monitor the OAuth PKCE teamwork run");
    expect(
      deriveWakeupShortTitle(
        "Verify that the staging deployment is healthy after the auth migration completes. Re-check the public health endpoint.",
      ),
    ).toBe("Verify that the staging deployment is healthy");
  });

  it("renders conditional pre-check badges in the collapsed row and full details on expand with zero native title attributes", () => {
    const conditionalExit0 = makeWakeup({
      id: "wk-cond-1",
      reason: "Wake when PR #59 CI turns green. Then summarize the failing jobs.",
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

    // Collapsed rows expose compact check-progress metadata without the command
    expect(
      screen.getByTestId("captain-wakeup-checks-wk-cond-1").textContent,
    ).toContain("4/60");
    expect(
      screen.queryByTestId("captain-wakeup-command-wk-cond-1"),
    ).toBeNull();
    expect(
      screen.queryByTestId("captain-wakeup-condition-wk-std"),
    ).toBeNull();

    // Expand the first conditional wakeup: parity badges are not repeated
    // inside the expanded body; Wake on moves into the metadata grid.
    fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-cond-1"));
    expect(
      screen.queryByTestId("captain-wakeup-precheck-wk-cond-1"),
    ).toBeNull();
    expect(
      screen.getByTestId("captain-wakeup-wakeon-wk-cond-1").textContent,
    ).toBe("exit 0");
    expect(
      screen.getByTestId("captain-wakeup-command-wk-cond-1").textContent,
    ).toBe("$ gh pr checks 59 --watch=false");
    expect(
      screen.getByTestId("captain-wakeup-reason-wk-cond-1").textContent,
    ).toBe("Wake when PR #59 CI turns green. Then summarize the failing jobs.");
    expect(
      screen.getByTestId("captain-wakeup-copy-command-wk-cond-1"),
    ).toBeTruthy();

    // Expand the second conditional wakeup
    fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-cond-2"));
    expect(
      screen.queryByTestId("captain-wakeup-precheck-wk-cond-2"),
    ).toBeNull();
    expect(
      screen.getByTestId("captain-wakeup-wakeon-wk-cond-2").textContent,
    ).toBe("output changed");
    expect(
      screen.getByTestId("captain-wakeup-command-wk-cond-2").textContent,
    ).toBe("$ curl -sf https://staging.helix.internal/version");

    // Expand the standard wakeup: still no pre-check condition section
    fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-std"));
    expect(
      screen.queryByTestId("captain-wakeup-condition-wk-std"),
    ).toBeNull();
    expect(
      screen.getByTestId("captain-wakeup-reason-wk-std").textContent,
    ).toBe("Plain timer wakeup");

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

  it("surfaces failing exit codes collapsed and reveals full multi-line stderr on expand", () => {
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
    const longStderr = `PowerShell parser error: ${"detail ".repeat(25)}\nsecond line end`;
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

    // Pill surfaces a warning cue whenever any conditional wakeup is failing
    const pill = screen.getByTestId("captain-wakeups-pill");
    expect(screen.getByTestId("captain-wakeups-warning")).toBeTruthy();
    expect(pill.className).toContain("border-warning/45");
    expect(pill.getAttribute("aria-label")).toContain("pre-check failing");

    fireEvent.click(pill);

    // Collapsed rows immediately show the failing exit badges, never buried below the fold
    expect(
      screen.getByTestId("captain-wakeup-last-exit-wk-short-err").textContent,
    ).toContain("exit 1");
    expect(
      screen.getByTestId("captain-wakeup-last-exit-wk-long-err").textContent,
    ).toContain("exit 2");
    expect(
      screen.queryByTestId("captain-wakeup-last-exit-wk-ok"),
    ).toBeNull();
    expect(
      screen.queryByTestId("captain-wakeup-last-stderr-wk-long-err"),
    ).toBeNull();

    // Expand all three wakeups
    fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-short-err"));
    fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-long-err"));
    fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-ok"));

    // Short error: full stderr text, no native title
    const shortStderrEl = screen.getByTestId(
      "captain-wakeup-last-stderr-wk-short-err",
    );
    expect(shortStderrEl.textContent).toContain("gh: pull request not found");
    expect(shortStderrEl.getAttribute("title")).toBeNull();

    // Long error: complete multi-line stderr rendered inline, no truncation or title-only fallback
    const longStderrEl = screen.getByTestId(
      "captain-wakeup-last-stderr-wk-long-err",
    );
    expect(longStderrEl.textContent).toBe(longStderr);
    expect(longStderrEl.textContent).toContain("second line end");
    expect(longStderrEl.textContent).not.toContain("…");
    expect(longStderrEl.getAttribute("title")).toBeNull();
    expect(longStderrEl.className).toContain("border-warning/30");
    // Failing exit code stays in the summary row only; the expanded body does
    // not duplicate the badge, while the check command wraps on word boundaries.
    expect(
      screen.queryByTestId("captain-wakeup-exit-wk-long-err"),
    ).toBeNull();
    expect(
      screen.getByTestId("captain-wakeup-last-exit-wk-long-err").textContent,
    ).toContain("exit 2");
    const commandEl = screen.getByTestId("captain-wakeup-command-wk-long-err");
    expect(commandEl.className).toContain("[overflow-wrap:anywhere]");
    expect(commandEl.className).not.toContain("break-all");

    // Passing exit 0 is shown neutral in details and has no stderr warning
    expect(
      screen.getByTestId("captain-wakeup-exit-wk-ok").textContent,
    ).toContain("exit 0");
    expect(
      screen.queryByTestId("captain-wakeup-last-stderr-wk-ok"),
    ).toBeNull();
  });

  it("keeps full countdown on sm+ and shows a compact countdown unit on mobile", () => {
    const wakeup = makeWakeup({
      fireAt: new Date(fixedNowMs + 2 * 60 * 1000 + 30 * 1000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />);

    const pill = screen.getByTestId("captain-wakeups-pill");
    expect(pill.className).toContain("px-1.5");
    expect(pill.className).toContain("sm:px-2");

    const countdown = screen.getByTestId("captain-wakeups-countdown");
    expect(countdown.className).toContain("hidden");
    expect(countdown.className).toContain("sm:inline");

    const compactCountdown = screen.getByTestId(
      "captain-wakeups-countdown-compact",
    );
    expect(compactCountdown.className).toContain("sm:hidden");
    expect(compactCountdown.textContent).toBe("2m");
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

  it("renders a wider popover in a document.body portal with fixed positioning clamped to viewport and updates on resize/scroll", () => {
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
        <div data-testid="clipped-header" className="h-10 overflow-hidden">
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
      expect(popover.style.width).toBe("440px");
      expect(popover.style.left).toBe("580px"); // right (1020) - width (440)
      expect(popover.className).toContain("max-w-[calc(100vw-16px)]");
      const list = screen.getByTestId("captain-wakeups-list");
      expect(list.className).toContain("max-h-[min(520px,70vh)]");
      expect(list.style.maxHeight).toBe("");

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

  it("moves focus into the dialog on open, traps Tab/Shift+Tab, toggles rows with Enter/Space, and restores focus on close", () => {
    const sooner = makeWakeup({
      id: "wk-sooner",
      reason: "Check CI. Run the pipeline query until checks turn green.",
      fireAt: new Date(fixedNowMs + 45 * 1000).toISOString(),
    });
    const later = makeWakeup({
      id: "wk-later",
      reason: "Check staging",
      fireAt: new Date(fixedNowMs + 5 * 60 * 1000).toISOString(),
    });
    render(
      <CaptainWakeupsPill wakeups={[later, sooner]} onCancel={vi.fn()} />,
    );

    const pill = screen.getByTestId("captain-wakeups-pill");
    pill.focus();
    fireEvent.keyDown(pill, { key: "Enter" });
    fireEvent.click(pill);

    const firstToggle = screen.getByTestId("captain-wakeup-toggle-wk-sooner");
    expect(document.activeElement).toBe(firstToggle);

    // Enter/Space toggle the collapsed row
    fireEvent.keyDown(firstToggle, { key: "Enter" });
    expect(firstToggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen.getByTestId("captain-wakeup-details-wk-sooner"),
    ).toBeTruthy();
    fireEvent.keyDown(firstToggle, { key: " " });
    expect(firstToggle.getAttribute("aria-expanded")).toBe("false");

    // Tab from the last focusable wraps to the Close button
    const lastCancel = screen.getByTestId("captain-wakeup-cancel-wk-later");
    lastCancel.focus();
    fireEvent.keyDown(lastCancel, { key: "Tab" });
    const closeBtn = screen.getByTestId("captain-wakeups-close");
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from the first focusable wraps back to the last
    fireEvent.keyDown(closeBtn, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastCancel);

    // Escape closes the dialog and restores focus to the trigger pill
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("captain-wakeups-popover")).toBeNull();
    expect(document.activeElement).toBe(pill);

    // Close button click also restores focus to the trigger pill
    fireEvent.click(pill);
    fireEvent.click(screen.getByTestId("captain-wakeups-close"));
    expect(screen.queryByTestId("captain-wakeups-popover")).toBeNull();
    expect(document.activeElement).toBe(pill);
  });

  it("keeps the focus ring off rows when opened by pointer/touch and traps Tab from the dialog", () => {
    const wakeup = makeWakeup({
      id: "wk-pointer",
      reason: "Check CI. Run until green.",
      fireAt: new Date(fixedNowMs + 45 * 1000).toISOString(),
    });
    render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />);

    const pill = screen.getByTestId("captain-wakeups-pill");
    fireEvent.pointerDown(pill);
    fireEvent.click(pill);

    const popover = screen.getByTestId("captain-wakeups-popover");
    const firstToggle = screen.getByTestId("captain-wakeup-toggle-wk-pointer");
    // Pointer open focuses the dialog container (outline-none), not the row.
    expect(document.activeElement).toBe(popover);
    expect(document.activeElement).not.toBe(firstToggle);

    // Tab from the focused dialog moves to the first focusable control (Close).
    fireEvent.keyDown(popover, { key: "Tab" });
    expect(document.activeElement).toBe(
      screen.getByTestId("captain-wakeups-close"),
    );
    // Shift+Tab from the focused dialog wraps to the last control.
    popover.focus();
    fireEvent.keyDown(popover, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(
      screen.getByTestId("captain-wakeup-cancel-wk-pointer"),
    );

    // Keyboard open still lands on the first wakeup toggle for immediate scanning.
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.keyDown(pill, { key: "Enter" });
    fireEvent.click(pill);
    expect(document.activeElement).toBe(
      screen.getByTestId("captain-wakeup-toggle-wk-pointer"),
    );
  });

  it("shows a hover preview with the next wakeup summary and hides it while the popover is open", () => {
    const sooner = makeWakeup({
      id: "wk-sooner",
      reason: "Verify PR #96 auto-merge. Watch checks until green.",
      fireAt: new Date(fixedNowMs + 45 * 1000).toISOString(),
      checkCommand: "gh pr checks 96",
      wakeOn: "exit_0",
      checkCount: 4,
      maxChecks: 60,
    });
    const later = makeWakeup({
      id: "wk-later",
      reason: "Check staging",
      fireAt: new Date(fixedNowMs + 5 * 60 * 1000).toISOString(),
    });
    render(
      <CaptainWakeupsPill wakeups={[later, sooner]} onCancel={vi.fn()} />,
    );

    const pill = screen.getByTestId("captain-wakeups-pill");
    fireEvent.mouseEnter(pill);
    const preview = screen.getByTestId("captain-wakeups-preview");
    expect(preview.getAttribute("role")).toBe("tooltip");
    expect(preview.textContent).toContain("Next up");
    expect(preview.textContent).toContain("Verify PR #96 auto-merge");
    expect(preview.textContent).toContain("Pre-check 4/60");
    expect(
      screen.getByTestId("captain-wakeups-preview-countdown").textContent,
    ).toBe("in 45s");

    // Opening the popover hides the hover preview
    fireEvent.click(pill);
    expect(screen.queryByTestId("captain-wakeups-preview")).toBeNull();

    // Closing and leaving the pill hides the preview
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.mouseEnter(pill);
    expect(screen.getByTestId("captain-wakeups-preview")).toBeTruthy();
    fireEvent.mouseLeave(pill);
    expect(screen.queryByTestId("captain-wakeups-preview")).toBeNull();
  });

  it("copies the full un-truncated check command", async () => {
    vi.useRealTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      const longCommand = `gh pr view 59 --repo toolsmith-dev/helix-acp --json statusCheckRollup,mergeable,reviewDecision --jq '.statusCheckRollup[] | select(.conclusion != "SUCCESS")'`;
      const wakeup = makeWakeup({
        id: "wk-copy",
        reason: "Check PR #59 via the long CLI query. Report failing checks.",
        fireAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        checkCommand: longCommand,
        wakeOn: "exit_0",
        checkCount: 3,
        maxChecks: 60,
      });
      render(<CaptainWakeupsPill wakeups={[wakeup]} onCancel={vi.fn()} />);

      fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
      fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-copy"));

      const commandEl = screen.getByTestId("captain-wakeup-command-wk-copy");
      expect(commandEl.textContent).toBe(`$ ${longCommand}`);
      expect(commandEl.className).toContain("[overflow-wrap:anywhere]");

      const copyBtn = screen.getByTestId("captain-wakeup-copy-command-wk-copy");
      expect(copyBtn.getAttribute("aria-label")).toBe("Copy check command");
      fireEvent.click(copyBtn);

      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(longCommand);
      });
      await waitFor(() => {
        expect(
          screen.getByTestId("captain-wakeup-copy-command-wk-copy").textContent,
        ).toContain("Copied");
      });
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }
  });

  it("renders nothing for an empty wakeup list and recovers when wakeups arrive without hook-order drift", () => {
    const later = makeWakeup({
      id: "wk-late",
      reason: "Arrives after the initial empty render",
      fireAt: new Date(fixedNowMs + 2 * 60 * 1000).toISOString(),
    });
    const { container, rerender } = render(
      <CaptainWakeupsPill wakeups={[]} onCancel={vi.fn()} />,
    );
    expect(container.textContent).toBe("");
    expect(screen.queryByTestId("captain-wakeups-pill")).toBeNull();

    rerender(<CaptainWakeupsPill wakeups={[later]} onCancel={vi.fn()} />);
    expect(screen.getByTestId("captain-wakeups-pill")).toBeTruthy();

    fireEvent.click(screen.getByTestId("captain-wakeups-pill"));
    expect(screen.getByTestId("captain-wakeups-popover")).toBeTruthy();
    expect(
      screen.getByTestId("captain-wakeup-title-wk-late").textContent,
    ).toBe("Arrives after the initial empty render");
  });

  it("renders a child liveness heartbeat badge without pre-check command UI", () => {
    const heartbeat = makeWakeup({
      id: "wk-hb",
      reason: "Watch child sessions for silent failures",
      intervalSeconds: 300,
      maxFires: 10,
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
    fireEvent.click(screen.getByTestId("captain-wakeup-toggle-wk-hb"));
    expect(screen.queryByTestId("captain-wakeup-condition-wk-hb")).toBeNull();
    expect(
      screen.getByTestId("captain-wakeup-schedule-wk-hb").textContent,
    ).toBe("Every 5m · 0/10");
  });
});
