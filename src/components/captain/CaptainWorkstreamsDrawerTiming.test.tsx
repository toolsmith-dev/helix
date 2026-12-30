import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import CaptainWorkstreamsDrawer, {
  WORKSTREAM_FILTERS_STORAGE_KEY,
} from "./CaptainWorkstreamsDrawer";
import type { CaptainWorkstreamSummary } from "../../types";

function makeWorkstream(
  overrides: Partial<CaptainWorkstreamSummary> = {},
): CaptainWorkstreamSummary {
  return {
    sessionId: "ws-1",
    title: "Implement timing",
    projectId: "proj-1",
    projectName: "Helix",
    agentConnectionId: "agent-1",
    worktreePath: null,
    worktreeBranch: "helix/3cfdb524",
    isRunning: false,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    state: "ready",
    lastMessagePreview: null,
    createdAt: new Date(2026, 2, 20, 10, 42, 0).toISOString(),
    updatedAt: new Date(2026, 2, 20, 10, 46, 12).toISOString(),
    ...overrides,
  };
}

describe("CaptainWorkstreamsDrawer timing, grouping, and pagination", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 20, 10, 49, 12));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.removeItem(WORKSTREAM_FILTERS_STORAGE_KEY);
  });

  it("ticks live elapsed time every 1s for active workstreams and cleans up timers on zero-active and unmount", () => {
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");
    const runningWs = makeWorkstream({
      sessionId: "ws-live",
      title: "Live helper",
      isRunning: true,
      state: "running",
      isHelper: true,
      worktreeBranch: null,
      startedAt: new Date(2026, 2, 20, 10, 46, 58).toISOString(), // 2m 14s ago
      createdAt: new Date(2026, 2, 20, 10, 46, 58).toISOString(),
      updatedAt: new Date(2026, 2, 20, 10, 46, 58).toISOString(),
    });

    const { rerender, unmount } = render(
      <CaptainWorkstreamsDrawer
        workstreams={[runningWs]}
        onOpenSession={vi.fn()}
      />,
    );

    const timingEl = screen.getByTestId("captain-workstream-timing-ws-live");
    expect(timingEl.textContent).toBe("2m 14s");
    expect(timingEl.getAttribute("title")).toMatch(
      /^Started: .+ · Elapsed: 2m 14s$/,
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen.getByTestId("captain-workstream-timing-ws-live").textContent,
    ).toBe("2m 15s");

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(
      screen.getByTestId("captain-workstream-timing-ws-live").textContent,
    ).toBe("2m 17s");

    // Dropping to zero active workstreams immediately clears the 1s timer.
    const clearsBeforeZero = clearIntervalSpy.mock.calls.length;
    rerender(
      <CaptainWorkstreamsDrawer workstreams={[]} onOpenSession={vi.fn()} />,
    );
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeZero);

    // Re-mounting an active workstream and unmounting clears the timer immediately.
    rerender(
      <CaptainWorkstreamsDrawer
        workstreams={[runningWs]}
        onOpenSession={vi.fn()}
      />,
    );
    const clearsBeforeUnmount = clearIntervalSpy.mock.calls.length;
    unmount();
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(
      clearsBeforeUnmount,
    );
  });

  it("renders completed duration + relative time, hover tooltip, and updates every 30s", () => {
    const completedWs = makeWorkstream({
      sessionId: "ws-done",
      title: "Finished task",
      state: "ready",
      startedAt: new Date(2026, 2, 20, 10, 42, 0).toISOString(),
      completedAt: new Date(2026, 2, 20, 10, 46, 12).toISOString(), // 4m 12s duration, 3m ago
      dismissedAt: new Date(2026, 2, 20, 10, 48, 0).toISOString(),
    });

    const zeroDurationWs = makeWorkstream({
      sessionId: "ws-zero",
      title: "Instant task",
      state: "ready",
      startedAt: new Date(2026, 2, 20, 10, 46, 12).toISOString(),
      completedAt: new Date(2026, 2, 20, 10, 46, 12).toISOString(),
      dismissedAt: new Date(2026, 2, 20, 10, 47, 0).toISOString(),
    });

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[completedWs, zeroDurationWs]}
        onOpenSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-workstreams-completed-toggle"));

    const doneTiming = screen.getByTestId("captain-workstream-timing-ws-done");
    expect(
      screen.getByTestId("captain-workstream-duration-ws-done").textContent,
    ).toBe("4m");
    expect(
      screen.getByTestId("captain-workstream-relative-time-ws-done")
        .textContent,
    ).toBe("3m ago");
    expect(doneTiming.getAttribute("title")).toMatch(
      /^Started: .+ · Finished: .+ · Duration: 4m 12s$/,
    );

    const zeroTiming = screen.getByTestId("captain-workstream-timing-ws-zero");
    expect(zeroTiming.textContent).toBe("3m ago");
    expect(
      screen.queryByTestId("captain-workstream-duration-ws-zero"),
    ).toBeNull();
    expect(
      screen.queryByTestId("captain-workstream-duration-icon-ws-zero"),
    ).toBeNull();
    expect(zeroTiming.getAttribute("title")).not.toContain("Duration:");

    // Advance 60s -> 30s interval refreshes relative time to 4m ago
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(
      screen.getByTestId("captain-workstream-duration-ws-done").textContent,
    ).toBe("4m");
    expect(
      screen.getByTestId("captain-workstream-relative-time-ws-done")
        .textContent,
    ).toBe("4m ago");
  });

  it("separates left metadata from right-aligned timing column, places 11px Timer icon strictly before duration, and applies contrast hierarchy", () => {
    const runningHelper = makeWorkstream({
      sessionId: "ws-active-helper",
      title: "Check PR comments",
      projectName: "Helix",
      isHelper: true,
      worktreeBranch: null,
      isRunning: true,
      state: "running",
      startedAt: new Date(2026, 2, 20, 10, 48, 9).toISOString(), // 1m 03s ago
    });

    const completedShort = makeWorkstream({
      sessionId: "ws-comp-short",
      title: "Quick lint fix",
      projectName: "Helix",
      worktreeBranch: "fix/lint",
      startedAt: new Date(2026, 2, 20, 10, 45, 47).toISOString(),
      completedAt: new Date(2026, 2, 20, 10, 46, 12).toISOString(), // 25s, 3m ago
      dismissedAt: new Date(2026, 2, 20, 10, 46, 15).toISOString(),
    });

    const completedMedium = makeWorkstream({
      sessionId: "ws-comp-med",
      title: "Refactor drawer layout",
      projectName: "Helix",
      worktreeBranch: "feat/drawer-polish",
      startedAt: new Date(2026, 2, 20, 10, 34, 2).toISOString(),
      completedAt: new Date(2026, 2, 20, 10, 46, 12).toISOString(), // 12m 10s, 3m ago
      dismissedAt: new Date(2026, 2, 20, 10, 46, 15).toISOString(),
    });

    const completedLong = makeWorkstream({
      sessionId: "ws-comp-long",
      title: "Full workspace migration",
      projectName: "Helix",
      worktreeBranch: "chore/migration",
      startedAt: new Date(2026, 2, 20, 9, 40, 42).toISOString(),
      completedAt: new Date(2026, 2, 20, 10, 46, 12).toISOString(), // 1h 05m 30s, 3m ago
      dismissedAt: new Date(2026, 2, 20, 10, 46, 15).toISOString(),
    });

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[
          runningHelper,
          completedShort,
          completedMedium,
          completedLong,
        ]}
        onOpenSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-workstreams-completed-toggle"));

    // 1. Active item: left metadata separated from right timing column; ticks with seconds (1m 03s)
    const activeRow = screen.getByTestId(
      "captain-workstream-meta-row-ws-active-helper",
    );
    expect(activeRow.className).toContain("justify-between");
    const activeLeft = screen.getByTestId(
      "captain-workstream-meta-left-ws-active-helper",
    );
    expect(activeLeft.className).toContain("min-w-0");
    expect(activeLeft.className).toContain("truncate");
    expect(activeLeft.textContent).toContain("Helix");
    expect(activeLeft.textContent).toContain("Helper");
    expect(activeLeft.textContent).not.toContain("1m 03s");

    const activeTiming = screen.getByTestId(
      "captain-workstream-timing-ws-active-helper",
    );
    expect(activeTiming.className).toContain("shrink-0");
    expect(activeTiming.className).toContain("tabular-nums");
    const activeDuration = screen.getByTestId(
      "captain-workstream-duration-ws-active-helper",
    );
    expect(activeDuration.textContent).toBe("1m 03s");
    expect(activeDuration.className).toContain("text-foreground/75");
    const activeIcon = screen.getByTestId(
      "captain-workstream-duration-icon-ws-active-helper",
    );
    expect(activeIcon.getAttribute("aria-hidden")).toBe("true");
    expect(activeIcon.getAttribute("class")).toContain("h-[11px]");
    expect(activeIcon.getAttribute("class")).toContain("w-[11px]");
    expect(activeDuration.firstElementChild).toBe(activeIcon);
    expect(
      screen.queryByTestId("captain-workstream-relative-time-ws-active-helper"),
    ).toBeNull();

    // 2. Completed <60s keeps seconds (25s)
    expect(
      screen.getByTestId("captain-workstream-duration-ws-comp-short")
        .textContent,
    ).toBe("25s");
    expect(
      screen.getByTestId("captain-workstream-relative-time-ws-comp-short")
        .textContent,
    ).toBe("3m ago");

    // 3. Completed >=60s drops seconds inline (12m) while preserving exact duration (12m 10s) in tooltip
    const medLeft = screen.getByTestId(
      "captain-workstream-meta-left-ws-comp-med",
    );
    expect(medLeft.textContent).toContain("Helix");
    expect(medLeft.textContent).toContain("feat/drawer-polish");
    expect(medLeft.textContent).not.toContain("12m");

    const medTiming = screen.getByTestId(
      "captain-workstream-timing-ws-comp-med",
    );
    expect(medTiming.getAttribute("title")).toContain("Duration: 12m 10s");

    const medDuration = screen.getByTestId(
      "captain-workstream-duration-ws-comp-med",
    );
    expect(medDuration.textContent).toBe("12m");
    expect(medDuration.className).toContain("text-foreground/75");
    const medIcon = screen.getByTestId(
      "captain-workstream-duration-icon-ws-comp-med",
    );
    expect(medDuration.firstElementChild).toBe(medIcon);

    const medSep = screen.getByTestId(
      "captain-workstream-timing-sep-ws-comp-med",
    );
    expect(medSep.className).toContain("text-muted-foreground/65");

    const medRelative = screen.getByTestId(
      "captain-workstream-relative-time-ws-comp-med",
    );
    expect(medRelative.textContent).toBe("3m ago");
    expect(medRelative.className).toContain("text-muted-foreground/65");
    expect(medRelative.querySelector("svg")).toBeNull();
    // Strictly one Timer icon in the entire timing slot (before duration only)
    expect(medTiming.querySelectorAll("svg")).toHaveLength(1);

    // 4. Completed >=1h keeps hours+minutes (1h 05m)
    expect(
      screen.getByTestId("captain-workstream-duration-ws-comp-long")
        .textContent,
    ).toBe("1h 05m");
    expect(
      screen
        .getByTestId("captain-workstream-timing-ws-comp-long")
        .getAttribute("title"),
    ).toContain("Duration: 1h 05m");
  });

  it("groups completed workstreams under Today, Yesterday, and Earlier and omits empty groups", () => {
    const todayWs = makeWorkstream({
      sessionId: "ws-today",
      title: "Today item",
      completedAt: new Date(2026, 2, 20, 10, 0, 0).toISOString(),
      dismissedAt: new Date(2026, 2, 20, 10, 5, 0).toISOString(),
    });
    const yesterdayWs = makeWorkstream({
      sessionId: "ws-yesterday",
      title: "Yesterday item",
      startedAt: new Date(2026, 2, 19, 15, 55, 0).toISOString(),
      createdAt: new Date(2026, 2, 19, 15, 55, 0).toISOString(),
      completedAt: new Date(2026, 2, 19, 16, 0, 0).toISOString(),
      dismissedAt: new Date(2026, 2, 19, 16, 5, 0).toISOString(),
    });
    const earlierWs = makeWorkstream({
      sessionId: "ws-earlier",
      title: "Earlier item",
      startedAt: new Date(2026, 2, 12, 9, 55, 0).toISOString(),
      createdAt: new Date(2026, 2, 12, 9, 55, 0).toISOString(),
      completedAt: new Date(2026, 2, 12, 10, 0, 0).toISOString(),
      dismissedAt: new Date(2026, 2, 12, 10, 5, 0).toISOString(),
    });

    const { rerender } = render(
      <CaptainWorkstreamsDrawer
        workstreams={[earlierWs, todayWs, yesterdayWs]}
        onOpenSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-workstreams-completed-toggle"));

    const todayGroup = screen.getByTestId(
      "captain-workstreams-completed-group-today",
    );
    const yesterdayGroup = screen.getByTestId(
      "captain-workstreams-completed-group-yesterday",
    );
    const earlierGroup = screen.getByTestId(
      "captain-workstreams-completed-group-earlier",
    );

    expect(within(todayGroup).getByText("Today")).toBeTruthy();
    expect(within(todayGroup).getByText("Today item")).toBeTruthy();
    expect(yesterdayGroup.firstElementChild?.textContent).toBe("Yesterday");
    expect(within(yesterdayGroup).getByText("Yesterday item")).toBeTruthy();
    expect(within(earlierGroup).getByText("Earlier")).toBeTruthy();
    expect(within(earlierGroup).getByText("Earlier item")).toBeTruthy();

    // Empty groups are omitted when not present
    rerender(
      <CaptainWorkstreamsDrawer
        workstreams={[todayWs]}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      screen.getByTestId("captain-workstreams-completed-group-today"),
    ).toBeTruthy();
    expect(
      screen.queryByTestId("captain-workstreams-completed-group-yesterday"),
    ).toBeNull();
    expect(
      screen.queryByTestId("captain-workstreams-completed-group-earlier"),
    ).toBeNull();
  });

  it("paginates completed workstreams 20 at a time with Show more (N remaining)", () => {
    const baseMs = new Date(2026, 2, 20, 10, 45, 0).getTime();
    const completedItems: CaptainWorkstreamSummary[] = Array.from(
      { length: 45 },
      (_, i) => {
        const finishedMs = baseMs - i * 60_000;
        const startedMs = finishedMs - 90_000;
        return makeWorkstream({
          sessionId: `ws-c-${i}`,
          title: `Completed #${i}`,
          startedAt: new Date(startedMs).toISOString(),
          completedAt: new Date(finishedMs).toISOString(),
          createdAt: new Date(startedMs).toISOString(),
          updatedAt: new Date(finishedMs).toISOString(),
          dismissedAt: new Date(finishedMs).toISOString(),
        });
      },
    );

    render(
      <CaptainWorkstreamsDrawer
        workstreams={completedItems}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      screen.getByTestId("captain-workstreams-completed-toggle").textContent,
    ).toContain("Completed (45)");

    fireEvent.click(screen.getByTestId("captain-workstreams-completed-toggle"));

    const list = screen.getByTestId("captain-workstreams-completed-list");
    expect(within(list).getAllByTestId(/^captain-workstream-ws-c-/)).toHaveLength(
      20,
    );
    const showMoreBtn = screen.getByTestId(
      "captain-workstreams-completed-show-more",
    );
    expect(showMoreBtn.textContent).toBe("Show more (25 remaining)");

    fireEvent.click(showMoreBtn);
    expect(within(list).getAllByTestId(/^captain-workstream-ws-c-/)).toHaveLength(
      40,
    );
    expect(
      screen.getByTestId("captain-workstreams-completed-show-more").textContent,
    ).toBe("Show more (5 remaining)");

    fireEvent.click(
      screen.getByTestId("captain-workstreams-completed-show-more"),
    );
    expect(within(list).getAllByTestId(/^captain-workstream-ws-c-/)).toHaveLength(
      45,
    );
    expect(
      screen.queryByTestId("captain-workstreams-completed-show-more"),
    ).toBeNull();
  });
});
