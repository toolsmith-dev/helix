import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SessionWakeupBar, {
  formatCompactDuration,
  resolveEffectiveIntervalSeconds,
  resolveLastCheckedAt,
} from "./SessionWakeupBar";
import type { CaptainWakeup } from "../types";
import enChat from "../locales/en/chat.json";
import deChat from "../locales/de/chat.json";
import esChat from "../locales/es/chat.json";
import frChat from "../locales/fr/chat.json";
import zhChat from "../locales/zh-CN/chat.json";

const FIXED_NOW_MS = Date.parse("2026-12-29T15:28:23.000Z");

function makeWakeup(
  overrides: Partial<CaptainWakeup> = {},
  baseNowMs: number = Date.now(),
): CaptainWakeup {
  return {
    id: "wk-1",
    sessionId: "sess-normal-1",
    dedupeKey: "pr-ci",
    reason: "Wait for PR #272 CI checks to pass",
    fireAt: new Date(baseNowMs + 42_000).toISOString(),
    intervalSeconds: 30,
    maxFires: null,
    fireCount: 0,
    status: "pending",
    createdAt: new Date(baseNowMs - 120_000).toISOString(),
    updatedAt: new Date(baseNowMs - 18_000).toISOString(),
    lastFiredAt: null,
    checkCommand: "gh pr checks 272",
    checkCwd: null,
    wakeOn: "exit_0",
    lastCheckOutputHash: null,
    checkCount: 2,
    maxChecks: 60,
    checkTimeoutSeconds: 15,
    ...overrides,
  };
}

describe("SessionWakeupBar", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders nothing when there are no pending wakeups and does not start an interval", () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const { container } = render(
      <SessionWakeupBar wakeups={[]} onCancel={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it("renders always-visible non-shrinking countdown badge on mobile & desktop, ticks live every 1s, and transitions to checking… / due now at <= 0s", () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);

    const conditionalWakeup = makeWakeup(
      {
        id: "wk-cond",
        fireAt: new Date(FIXED_NOW_MS + 3_000).toISOString(),
      },
      FIXED_NOW_MS,
    );

    const { rerender, unmount } = render(
      <SessionWakeupBar wakeups={[conditionalWakeup]} onCancel={vi.fn()} />,
    );

    const countdown = screen.getByTestId("session-wakeup-countdown");
    expect(countdown).toBeInTheDocument();
    expect(countdown.className).toContain("shrink-0");
    expect(countdown.className).toContain("tabular-nums");
    expect(countdown.className).not.toContain("hidden");
    expect(countdown).toHaveTextContent("in 3s");

    const reason = screen.getByTestId("session-wakeup-reason");
    expect(reason.className).toContain("min-w-0");
    expect(reason.className).toContain("truncate");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(countdown).toHaveTextContent("in 2s");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(countdown).toHaveTextContent("in 1s");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(countdown).toHaveTextContent("checking…");

    // Plain one-shot timer transitions to "due now" when <= 0s
    const timerWakeup = makeWakeup(
      {
        id: "wk-timer",
        fireAt: new Date(Date.now() + 2_000).toISOString(),
        intervalSeconds: null,
        checkCommand: null,
        wakeOn: null,
        checkCount: 0,
        maxChecks: null,
      },
      Date.now(),
    );
    rerender(<SessionWakeupBar wakeups={[timerWakeup]} onCancel={vi.fn()} />);
    expect(screen.getByTestId("session-wakeup-countdown")).toHaveTextContent(
      "in 2s",
    );

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByTestId("session-wakeup-countdown")).toHaveTextContent(
      "due now",
    );

    // Clearing wakeups clears the active 1s interval
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    rerender(<SessionWakeupBar wakeups={[]} onCancel={vi.fn()} />);
    expect(clearIntervalSpy).toHaveBeenCalled();

    unmount();
  });

  it("expands a single recurring conditional wakeup to show next trigger, local time, schedule cadence, trigger mode, last checked, task, command, and diagnostics", () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);

    const wakeup = makeWakeup(
      {
        id: "wk-single",
        dedupeKey: "release-v0-1-139-ci",
        reason: "Monitor release-v0-1-139 workflow until all build jobs succeed",
        fireAt: new Date(FIXED_NOW_MS + 42_000).toISOString(),
        intervalSeconds: 60,
        updatedAt: new Date(FIXED_NOW_MS - 18_000).toISOString(),
        checkCommand:
          "gh run list --branch main --workflow release.yml --limit 1 --json status,conclusion",
        wakeOn: "output_changed",
        checkCount: 4,
        maxChecks: 60,
        lastCheckExitCode: 1,
        lastCheckStderr: "transient API warning",
        expiresAt: new Date(FIXED_NOW_MS + 3_600_000).toISOString(),
      },
      FIXED_NOW_MS,
    );

    render(<SessionWakeupBar wakeups={[wakeup]} onCancel={vi.fn()} />);

    expect(screen.queryByTestId("session-wakeup-details")).toBeNull();

    const expandBtn = screen.getByTestId("session-wakeup-expand");
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(expandBtn);
    expect(expandBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("session-wakeup-details")).toBeInTheDocument();

    // Next trigger shows live countdown + local clock time in parentheses
    const nextTrigger = screen.getByTestId(
      "session-wakeup-primary-next-trigger",
    );
    expect(nextTrigger.textContent).toMatch(/^in 42s \(.+\)$/);

    // Schedule / cadence
    expect(
      screen.getByTestId("session-wakeup-primary-schedule"),
    ).toHaveTextContent("Every 1m");

    // Trigger mode
    expect(
      screen.getByTestId("session-wakeup-primary-trigger"),
    ).toHaveTextContent("On output change");

    // Last checked + check progress
    expect(
      screen.getByTestId("session-wakeup-primary-last-checked"),
    ).toHaveTextContent("18s ago · 4/60 checks");

    // Expiry when provided
    expect(
      screen.getByTestId("session-wakeup-primary-expires").textContent,
    ).toMatch(/^in 1h \(.+\)$/);

    // Full task + command + diagnostics
    expect(screen.getByTestId("session-wakeup-primary-task")).toHaveTextContent(
      "Monitor release-v0-1-139 workflow until all build jobs succeed",
    );
    const cmdEl = screen.getByTestId("session-wakeup-primary-command");
    expect(cmdEl).toHaveTextContent(
      "$ gh run list --branch main --workflow release.yml --limit 1 --json status,conclusion",
    );
    expect(cmdEl.className).toContain("break-all");
    expect(
      screen.getByTestId("session-wakeup-primary-exit-code"),
    ).toHaveTextContent("exit 1");
    expect(
      screen.getByTestId("session-wakeup-primary-stderr"),
    ).toHaveTextContent("transient API warning");

    // Advancing 1s updates both next trigger and last checked live
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(nextTrigger.textContent).toMatch(/^in 41s \(.+\)$/);
    expect(
      screen.getByTestId("session-wakeup-primary-last-checked"),
    ).toHaveTextContent("19s ago · 4/60 checks");
  });

  it("handles one-shot timer wakeups and missing optional fields gracefully", () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);

    const oneShot = makeWakeup(
      {
        id: "wk-oneshot",
        dedupeKey: null,
        reason: "Follow up on deployment rollout",
        fireAt: new Date(FIXED_NOW_MS + 130_000).toISOString(),
        intervalSeconds: null,
        maxFires: null,
        fireCount: 0,
        lastFiredAt: null,
        lastCheckedAt: null,
        expiresAt: null,
        checkCommand: null,
        wakeOn: null,
        checkCount: 0,
        maxChecks: null,
        lastCheckExitCode: null,
        lastCheckStderr: null,
        lastCheckOutputHash: null,
      },
      FIXED_NOW_MS,
    );

    render(<SessionWakeupBar wakeups={[oneShot]} onCancel={vi.fn()} />);

    expect(screen.getByTestId("session-wakeup-countdown")).toHaveTextContent(
      "in 2m 10s",
    );
    expect(
      screen.queryByTestId("session-wakeup-conditional-badge"),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("session-wakeup-expand"));

    expect(
      screen.getByTestId("session-wakeup-primary-next-trigger").textContent,
    ).toMatch(/^in 2m 10s \(.+\)$/);
    expect(
      screen.getByTestId("session-wakeup-primary-schedule"),
    ).toHaveTextContent("One-shot timer");
    expect(
      screen.getByTestId("session-wakeup-primary-trigger"),
    ).toHaveTextContent("Timer");
    expect(
      screen.queryByTestId("session-wakeup-primary-last-checked"),
    ).toBeNull();
    expect(
      screen.queryByTestId("session-wakeup-primary-command"),
    ).toBeNull();
    expect(
      screen.queryByTestId("session-wakeup-primary-expires"),
    ).toBeNull();
  });

  it("renders waiting indicator with reason, countdown, conditional badge, and working cancel button", async () => {
    const onCancel = vi.fn().mockResolvedValue(undefined);
    const wakeup = makeWakeup();
    render(<SessionWakeupBar wakeups={[wakeup]} onCancel={onCancel} />);

    expect(screen.getByTestId("session-wakeup-bar")).toBeInTheDocument();
    expect(screen.getByText("Waiting on wakeup:")).toBeInTheDocument();
    expect(screen.getByTestId("session-wakeup-reason")).toHaveTextContent(
      "Wait for PR #272 CI checks to pass",
    );
    expect(
      screen.getByTestId("session-wakeup-conditional-badge"),
    ).toHaveTextContent("2/60");
    expect(screen.getByTestId("session-wakeup-countdown")).toBeInTheDocument();

    const cancelBtn = screen.getByTestId("session-wakeup-cancel-wk-1");
    fireEvent.click(cancelBtn);

    // Clicking Cancel should NOT toggle expansion
    expect(screen.queryByTestId("session-wakeup-details")).toBeNull();

    await waitFor(() => {
      expect(onCancel).toHaveBeenCalledWith("wk-1");
    });
  });

  it("sorts soonest-first and lets users expand and cancel additional wakeups with full schedule details", async () => {
    const now = Date.now();
    const later = makeWakeup(
      {
        id: "wk-later",
        reason: "Check deploy health",
        fireAt: new Date(now + 300_000).toISOString(),
        intervalSeconds: 300,
        maxFires: 5,
        fireCount: 1,
        lastFiredAt: new Date(now - 60_000).toISOString(),
        checkCommand: null,
        wakeOn: null,
        checkCount: 0,
        maxChecks: null,
      },
      now,
    );
    const sooner = makeWakeup(
      {
        id: "wk-sooner",
        reason: "Wait for unit tests",
        fireAt: new Date(now + 20_000).toISOString(),
      },
      now,
    );
    const onCancel = vi.fn().mockResolvedValue(undefined);

    render(<SessionWakeupBar wakeups={[later, sooner]} onCancel={onCancel} />);

    expect(screen.getByTestId("session-wakeup-reason")).toHaveTextContent(
      "Wait for unit tests",
    );
    const expandBtn = screen.getByTestId("session-wakeup-expand");
    expect(expandBtn).toHaveTextContent("+1 more");

    fireEvent.click(expandBtn);
    expect(screen.getByTestId("session-wakeup-list")).toBeInTheDocument();
    const laterItem = screen.getByTestId("session-wakeup-item-wk-later");
    expect(laterItem).toHaveTextContent("Check deploy health");
    expect(
      screen.getByTestId("session-wakeup-item-wk-later-schedule"),
    ).toHaveTextContent("Every 5m (1/5)");
    expect(
      screen.getByTestId("session-wakeup-item-wk-later-last-fired"),
    ).toHaveTextContent("1m ago");

    fireEvent.click(screen.getByTestId("session-wakeup-cancel-wk-later"));
    await waitFor(() => {
      expect(onCancel).toHaveBeenCalledWith("wk-later");
    });
  });

  it("resolves helper calculations cleanly for durations, lastCheckedAt, and inferred intervals", () => {
    expect(formatCompactDuration(42)).toBe("42s");
    expect(formatCompactDuration(130)).toBe("2m 10s");
    expect(formatCompactDuration(360)).toBe("6m");
    expect(formatCompactDuration(5400)).toBe("1h 30m");

    // Explicit lastCheckedAt takes precedence
    const explicitIso = "2026-12-29T15:28:00.000Z";
    expect(
      resolveLastCheckedAt(
        makeWakeup({ lastCheckedAt: explicitIso }, FIXED_NOW_MS),
      ),
    ).toBe(explicitIso);

    // Falls back to updatedAt when checkCount > 0
    const checked = makeWakeup(
      { checkCount: 1, updatedAt: "2026-12-29T15:28:05.000Z" },
      FIXED_NOW_MS,
    );
    expect(resolveLastCheckedAt(checked)).toBe("2026-12-29T15:28:05.000Z");

    // Returns null when never checked
    const unchecked = makeWakeup(
      {
        checkCount: 0,
        lastCheckExitCode: null,
        lastCheckOutputHash: null,
      },
      FIXED_NOW_MS,
    );
    expect(resolveLastCheckedAt(unchecked)).toBeNull();

    // Infers conditional poll interval when intervalSeconds is null
    const inferredCond = makeWakeup(
      {
        intervalSeconds: null,
        updatedAt: new Date(FIXED_NOW_MS - 15_000).toISOString(),
        fireAt: new Date(FIXED_NOW_MS + 30_000).toISOString(),
      },
      FIXED_NOW_MS,
    );
    expect(resolveEffectiveIntervalSeconds(inferredCond)).toBe(45);

    // Returns null for one-shot timer
    const oneShot = makeWakeup(
      { intervalSeconds: null, checkCommand: null, wakeOn: null },
      FIXED_NOW_MS,
    );
    expect(resolveEffectiveIntervalSeconds(oneShot)).toBeNull();
  });

  it("defines all wakeup i18n keys across all 5 locales", () => {
    const requiredKeys = Object.keys(
      (enChat as { wakeup: Record<string, string> }).wakeup,
    );
    expect(requiredKeys.length).toBeGreaterThan(20);

    const locales = {
      en: enChat,
      de: deChat,
      es: esChat,
      fr: frChat,
      "zh-CN": zhChat,
    };

    for (const [locale, bundle] of Object.entries(locales)) {
      const wakeupDict = (bundle as { wakeup?: Record<string, string> }).wakeup;
      expect(wakeupDict, `missing wakeup section in ${locale}`).toBeDefined();
      for (const key of requiredKeys) {
        expect(
          wakeupDict?.[key]?.trim(),
          `missing chat.wakeup.${key} in ${locale}`,
        ).toBeTruthy();
      }
    }
  });
});
