import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import CaptainWorkstreamsDrawer, {
  isActiveNonMergedWorkstream,
  resolveWorkstreamFilterKey,
  resolveWorkstreamState,
  WORKSTREAM_FILTERS_STORAGE_KEY,
} from "./CaptainWorkstreamsDrawer";
import type { CaptainWorkstreamSummary } from "../../types";

function makeWorkstream(
  overrides: Partial<CaptainWorkstreamSummary> = {},
): CaptainWorkstreamSummary {
  return {
    sessionId: "ws-1",
    title: "Release v0.1.139",
    projectId: "proj-1",
    projectName: "Helix",
    agentConnectionId: "agent-1",
    worktreePath: null,
    worktreeBranch: "helix/5f255881",
    isRunning: false,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    state: "merged",
    workstreamStatus: "merged",
    lastMessagePreview: null,
    startedAt: new Date(2026, 2, 20, 10, 17, 22).toISOString(),
    completedAt: new Date(2026, 2, 20, 10, 35, 12).toISOString(),
    createdAt: new Date(2026, 2, 20, 10, 17, 22).toISOString(),
    updatedAt: new Date(2026, 2, 20, 10, 35, 12).toISOString(),
    ...overrides,
  };
}

describe("CaptainWorkstreamsDrawer watching / armed wakeup indicator", () => {
  const baseNow = new Date(2026, 2, 20, 10, 49, 12);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseNow);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.removeItem(WORKSTREAM_FILTERS_STORAGE_KEY);
  });

  it("renders Watching + live tabular-nums countdown alongside Merged badge, ticks every 1s, and shows watching header pill", () => {
    const runningWs = makeWorkstream({
      sessionId: "ws-running",
      title: "Fix mobile modal spacing",
      worktreeBranch: "fix/mobile-modal",
      isRunning: true,
      state: "running",
      workstreamStatus: null,
      startedAt: new Date(baseNow.getTime() - 95_000).toISOString(),
      completedAt: null,
    });

    const watchingMergedWs = makeWorkstream({
      sessionId: "ws-release",
      title: "Release v0.1.139",
      state: "merged",
      workstreamStatus: "merged",
      activeWakeupCount: 1,
      nextWakeupAt: new Date(baseNow.getTime() + 42_000).toISOString(),
      nextWakeupLabel: "release-v0-1-139-ci",
    });

    const onClearCompleted = vi.fn();

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[runningWs, watchingMergedWs]}
        onOpenSession={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onClearCompleted={onClearCompleted}
      />,
    );

    // Both running and watching-merged are counted in active badge (2) and surfaced by default
    expect(
      screen.getByTestId("captain-workstreams-active-count").textContent,
    ).toBe("2");
    expect(isActiveNonMergedWorkstream(watchingMergedWs)).toBe(true);
    expect(resolveWorkstreamFilterKey(watchingMergedWs)).toBe("watching");

    // Header shows both "1 running" and "1 watching" pills
    expect(
      screen.getByTestId("captain-workstreams-filter-running"),
    ).toHaveTextContent("1 running");
    expect(
      screen.getByTestId("captain-workstreams-filter-watching"),
    ).toHaveTextContent("1 watching");

    // Neither running nor watching-merged is clearable by "Archive completed"
    expect(
      screen.queryByTestId("captain-workstreams-clear-completed"),
    ).toBeNull();

    // Watching row preserves green merged dot, Line 2 metadata/timing, Merged outcome pill, label, and live countdown
    const card = screen.getByTestId("captain-workstream-ws-release");
    expect(card.getAttribute("data-watching")).toBe("true");
    expect(card.getAttribute("data-workstream-state")).toBe("merged");

    const badge = screen.getByTestId("captain-workstream-watching-ws-release");
    expect(badge.className).toContain("tabular-nums");
    expect(badge).toHaveTextContent("Watching · in 42s");

    expect(
      screen.getByTestId("captain-workstream-outcome-ws-release"),
    ).toHaveTextContent("Merged");
    expect(
      screen.getByTestId("captain-workstream-watching-label-ws-release"),
    ).toHaveTextContent("release-v0-1-139-ci");

    // Line 2 keeps left metadata and right timing cleanly separated
    expect(
      screen.getByTestId("captain-workstream-meta-left-ws-release").textContent,
    ).toContain("Helix");
    expect(
      screen.getByTestId("captain-workstream-meta-left-ws-release").textContent,
    ).toContain("helix/5f255881");
    expect(
      screen.getByTestId("captain-workstream-timing-ws-release").textContent,
    ).toContain("17m");
    expect(
      screen.getByTestId("captain-workstream-timing-ws-release").textContent,
    ).toContain("14m ago");

    // Overflow menu hides Dismiss while watching
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-release"),
    );
    const menu = screen.getByTestId("captain-workstream-menu-ws-release");
    expect(
      within(menu).queryByTestId("captain-workstream-dismiss-ws-release"),
    ).toBeNull();

    // Ticks down every 1s
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen.getByTestId("captain-workstream-watching-ws-release"),
    ).toHaveTextContent("Watching · in 41s");

    // Falls back to Checking… when countdown reaches due time
    act(() => {
      vi.advanceTimersByTime(41_000);
    });
    expect(
      screen.getByTestId("captain-workstream-watching-ws-release"),
    ).toHaveTextContent("Watching · Checking…");
  });

  it("keeps watching workstreams out of Completed even if dismissedAt is present, and excludes them from Archive completed", () => {
    const watchingWs = makeWorkstream({
      sessionId: "ws-watch-only",
      title: "Watch release workflow",
      state: "merged",
      dismissedAt: new Date(baseNow.getTime() - 60_000).toISOString(),
      activeWakeupCount: 2,
      nextWakeupAt: new Date(baseNow.getTime() + 125_000).toISOString(),
      nextWakeupLabel: "release-ci",
    });

    const plainMergedWs = makeWorkstream({
      sessionId: "ws-plain-merged",
      title: "Already merged PR",
      state: "merged",
      dismissedAt: null,
    });

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[watchingWs, plainMergedWs]}
        onOpenSession={vi.fn()}
        onClearCompleted={vi.fn()}
      />,
    );

    // Active list contains the watching row (not in Completed)
    const activeList = screen.getByTestId("captain-workstreams-active-list");
    expect(
      within(activeList).getByTestId("captain-workstream-ws-watch-only"),
    ).toBeTruthy();
    expect(
      screen.queryByTestId("captain-workstreams-completed-toggle"),
    ).toBeNull();

    // Multiple wakeups show +1 indicator and mm ss formatting under 5m
    expect(
      screen.getByTestId("captain-workstream-watching-ws-watch-only"),
    ).toHaveTextContent("Watching · in 2m 5s");
    expect(
      screen.getByTestId("captain-workstream-watching-extra-ws-watch-only"),
    ).toHaveTextContent("+1");

    // Plain merged is counted under merged filter & clearable, while watching is under watching filter
    expect(
      screen.getByTestId("captain-workstreams-active-count").textContent,
    ).toBe("1");
    expect(
      screen.getByTestId("captain-workstreams-filter-watching"),
    ).toHaveTextContent("1 watching");
    expect(
      screen.getByTestId("captain-workstreams-filter-merged"),
    ).toHaveTextContent("1 merged");
    expect(
      screen.getByTestId("captain-workstreams-clear-completed"),
    ).toBeTruthy();
  });

  it("only runs 1s countdown ticker when a visible watching workstream has nextWakeupAt, and cleans up when hidden or unmounted", () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");

    const watchingNoTs = makeWorkstream({
      sessionId: "ws-no-ts",
      title: "Watching without timestamp",
      state: "idle",
      workstreamStatus: null,
      activeWakeupCount: 1,
      nextWakeupAt: null,
    });

    const { rerender, unmount } = render(
      <CaptainWorkstreamsDrawer
        workstreams={[watchingNoTs]}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      screen.getByTestId("captain-workstream-watching-ws-no-ts"),
    ).toHaveTextContent("Watching");
    expect(
      setIntervalSpy.mock.calls.some(([, ms]) => ms === 1000),
    ).toBe(false);

    // Providing nextWakeupAt starts the 1s ticker
    const watchingWithTs = makeWorkstream({
      sessionId: "ws-with-ts",
      title: "Watching with countdown",
      state: "merged",
      activeWakeupCount: 1,
      nextWakeupAt: new Date(baseNow.getTime() + 30_000).toISOString(),
    });
    rerender(
      <CaptainWorkstreamsDrawer
        workstreams={[watchingWithTs]}
        onOpenSession={vi.fn()}
      />,
    );
    expect(
      setIntervalSpy.mock.calls.some(([, ms]) => ms === 1000),
    ).toBe(true);

    // Hiding the watching filter clears the 1s ticker immediately
    const clearsBeforeToggle = clearIntervalSpy.mock.calls.length;
    fireEvent.click(screen.getByTestId("captain-workstreams-filter-watching"));
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(
      clearsBeforeToggle,
    );

    // Re-enabling starts it again, and unmounting clears it
    fireEvent.click(screen.getByTestId("captain-workstreams-filter-watching"));
    const clearsBeforeUnmount = clearIntervalSpy.mock.calls.length;
    unmount();
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(
      clearsBeforeUnmount,
    );
  });

  it("gives explicit merged status priority over derived needs_you/running/failed when filtering", () => {
    const needsYouMerged = makeWorkstream({
      state: "needs_you",
      workstreamStatus: "merged",
      hasPendingPermission: true,
      hasPendingQuestion: false,
      isRunning: false,
    });
    const runningMerged = makeWorkstream({
      state: "running",
      workstreamStatus: "merged",
      isRunning: true,
      hasPendingPermission: false,
      hasPendingQuestion: false,
    });
    const failedMerged = makeWorkstream({
      state: "failed",
      workstreamStatus: "merged",
      teamworkStatus: "failed",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
    });

    for (const ws of [needsYouMerged, runningMerged, failedMerged]) {
      expect(resolveWorkstreamState(ws)).toBe("merged");
      expect(resolveWorkstreamFilterKey(ws)).toBe("merged");
    }

    // Non-merged statuses keep derived precedence.
    expect(
      resolveWorkstreamFilterKey({ ...needsYouMerged, workstreamStatus: null }),
    ).toBe("needs_you");
    expect(
      resolveWorkstreamFilterKey({ ...runningMerged, workstreamStatus: null }),
    ).toBe("running");
    expect(
      resolveWorkstreamFilterKey({ ...failedMerged, workstreamStatus: "failed" }),
    ).toBe("failed");
  });

  it("keeps a running helper in Active with elapsed timing and stop action when dismissedAt is stale", () => {
    const runningHelper = makeWorkstream({
      sessionId: "ws-helper-running",
      title: "Triage failing build",
      state: "running",
      workstreamStatus: null,
      isRunning: true,
      isHelper: true,
      dismissedAt: new Date(baseNow.getTime() - 60_000).toISOString(),
      startedAt: new Date(baseNow.getTime() - 134_000).toISOString(),
      updatedAt: new Date(baseNow.getTime() - 180_000).toISOString(),
      completedAt: new Date(baseNow.getTime() - 180_000).toISOString(),
    });
    const activeReady = makeWorkstream({
      sessionId: "ws-ready-active",
      title: "Review pull request",
      state: "ready",
      workstreamStatus: "ready",
      dismissedAt: null,
    });

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[runningHelper, activeReady]}
        onOpenSession={vi.fn()}
        onCancelWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
      />,
    );

    const activeList = screen.getByTestId("captain-workstreams-active-list");
    const card = within(activeList).getByTestId(
      "captain-workstream-ws-helper-running",
    );
    expect(card.getAttribute("data-dismissed")).toBeNull();
    expect(card.getAttribute("data-workstream-state")).toBe("running");
    expect(card.getAttribute("data-helper")).toBe("true");
    expect(
      screen.getByTestId("captain-workstreams-active-count").textContent,
    ).toBe("2");
    expect(
      screen.getByTestId("captain-workstreams-filter-running"),
    ).toHaveTextContent("1 running");
    expect(
      screen.queryByTestId("captain-workstreams-completed-toggle"),
    ).toBeNull();
    expect(isActiveNonMergedWorkstream(runningHelper)).toBe(true);

    const timing = screen.getByTestId(
      "captain-workstream-timing-ws-helper-running",
    );
    expect(timing.textContent).toBe("2m 14s");
    expect(timing.textContent).not.toContain("ago");

    expect(
      screen.getByTestId("captain-workstream-stop-ws-helper-running"),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-helper-running"),
    );
    const menu = screen.getByTestId(
      "captain-workstream-menu-ws-helper-running",
    );
    expect(
      within(menu).getByTestId(
        "captain-workstream-menu-stop-ws-helper-running",
      ),
    ).toBeTruthy();
    expect(
      within(menu).queryByTestId(
        "captain-workstream-restore-ws-helper-running",
      ),
    ).toBeNull();
  });
});

describe("CaptainWorkstreamsDrawer teamwork and workflow labels", () => {
  it("labels workflow runs as Workflow and keeps plain Teamwork runs labeled Teamwork", () => {
    const workflowRunning = makeWorkstream({
      sessionId: "ws-workflow-running",
      title: "Workflow running",
      state: "running",
      workstreamStatus: null,
      isRunning: true,
      completedAt: null,
      teamworkStatus: "running",
      teamworkCompletedTasks: 4,
      teamworkTotalTasks: 6,
      teamworkWorkflowSlug: "feature-ship",
    });
    const workflowPlanning = makeWorkstream({
      sessionId: "ws-workflow-planning",
      title: "Workflow planning",
      state: "running",
      workstreamStatus: null,
      isRunning: true,
      completedAt: null,
      teamworkStatus: "planning",
      teamworkWorkflowSlug: "loop-roundtrip",
    });
    const teamworkRunning = makeWorkstream({
      sessionId: "ws-teamwork-running",
      title: "Teamwork running",
      state: "running",
      workstreamStatus: null,
      isRunning: true,
      completedAt: null,
      teamworkStatus: "running",
      teamworkCompletedTasks: 4,
      teamworkTotalTasks: 6,
      teamworkWorkflowSlug: null,
    });

    render(
      <CaptainWorkstreamsDrawer
        workstreams={[workflowRunning, workflowPlanning, teamworkRunning]}
        onOpenSession={vi.fn()}
      />,
    );

    const workflowBadge = screen.getByTestId(
      "captain-workstream-teamwork-ws-workflow-running",
    );
    expect(workflowBadge).toHaveTextContent("Workflow 4/6");
    expect(workflowBadge.getAttribute("title")).toBe(
      "Workflow (running) · 4/6 tasks completed",
    );

    const workflowPlanningBadge = screen.getByTestId(
      "captain-workstream-teamwork-ws-workflow-planning",
    );
    expect(workflowPlanningBadge).toHaveTextContent("Workflow planning");
    expect(workflowPlanningBadge.getAttribute("title")).toBe(
      "Workflow (planning)",
    );

    const teamworkBadge = screen.getByTestId(
      "captain-workstream-teamwork-ws-teamwork-running",
    );
    expect(teamworkBadge).toHaveTextContent("Teamwork 4/6");
    expect(teamworkBadge.getAttribute("title")).toContain(
      "Teamwork (running)",
    );
  });
});
