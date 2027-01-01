import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import MissionControlView from "./MissionControlView";
import MissionControlKanbanBoard, {
  classifyWorkstreamColumn,
  formatPrLabel,
  formatPrTooltip,
  isWorkstreamMergedPr,
  matchesLandedTimeframe,
} from "./MissionControlKanbanBoard";
import * as api from "../api";
import * as backend from "../backend";
import type {
  CaptainWorkstreamSummary,
  CrossProjectQueuedTask,
  Project,
} from "../types";

vi.mock("../api", () => ({
  getProjectActivityRollup: vi.fn(),
  listAllQueuedTasks: vi.fn(),
  listAllWorkstreams: vi.fn(),
  dismissCaptainWorkstream: vi.fn(),
  restoreCaptainWorkstream: vi.fn(),
  setCaptainWorkstreamStatus: vi.fn(),
  getGlobalTaskQueueState: vi.fn(),
  pauseAllTaskQueues: vi.fn(),
  resumeAllTaskQueues: vi.fn(),
  respondPermission: vi.fn(),
  resolvePermissionAction: vi.fn(),
  listActionNeededItems: vi.fn(),
  answerSessionQuestion: vi.fn(),
  replyToNotification: vi.fn(),
  dismissNotification: vi.fn(),
  snoozeSession: vi.fn(),
  retryTeamworkTask: vi.fn(),
  resumeTeamworkRun: vi.fn(),
  approveQueuedTask: vi.fn(),
  cancelQueuedTask: vi.fn(),
  retryQueuedTask: vi.fn(),
  getQueuedTaskDiff: vi.fn(),
  updateProjectTaskQueueConfig: vi.fn(),
  processTaskQueueNow: vi.fn(),
  createQueuedTask: vi.fn(),
  openExternalBrowserUrl: vi.fn().mockResolvedValue(undefined),
  onProjectActivityUpdated: vi.fn().mockResolvedValue(() => {}),
  onGlobalTaskQueueStateUpdated: vi.fn().mockResolvedValue(() => {}),
  onInboxUpdated: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../backend", () => ({
  backendListen: vi.fn().mockResolvedValue(() => {}),
  isTauriEnv: vi.fn(() => false),
}));

type WithResolvers = <T>() => {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>() {
  return (
    Promise as typeof Promise & { withResolvers: WithResolvers }
  ).withResolvers<T>();
}

const NOW_MS = Date.now();
const hoursAgo = (h: number) => new Date(NOW_MS - h * 60 * 60 * 1000).toISOString();
const daysAgo = (d: number) =>
  new Date(NOW_MS - d * 24 * 60 * 60 * 1000).toISOString();

const sampleProjects: Project[] = [
  {
    id: "proj-alpha",
    name: "Alpha Core",
    description: "Core runtime",
    instructions: "",
    working_dir: "C:\\alpha",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "active",
    accent_color: "#6366f1",
    pinned: true,
    group_name: "Core",
    sort_order: 0,
    created_at: daysAgo(30),
    updated_at: hoursAgo(1),
  },
  {
    id: "proj-beta",
    name: "Beta Workers",
    description: "Worker fleet",
    instructions: "",
    working_dir: "C:\\beta",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "active",
    accent_color: "#10b981",
    pinned: false,
    group_name: "Infra",
    sort_order: 1,
    created_at: daysAgo(30),
    updated_at: hoursAgo(2),
  },
];

function makeWorkstream(
  overrides: Partial<CaptainWorkstreamSummary>,
): CaptainWorkstreamSummary {
  return {
    sessionId: "ws-default",
    title: "Default workstream",
    projectId: "proj-alpha",
    projectName: "Alpha Core",
    projectAccentColor: "#6366f1",
    parentSessionId: "cap-1",
    agentConnectionId: "agent-1",
    worktreePath: "C:\\alpha\\.wt\\default",
    worktreeBranch: "feat/default",
    isRunning: false,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    state: "idle",
    workstreamStatus: null,
    dismissedAt: null,
    lastMessagePreview: "Sample preview",
    createdAt: hoursAgo(4),
    updatedAt: hoursAgo(1),
    ...overrides,
  };
}

const sampleWorkstreams: CaptainWorkstreamSummary[] = [
  makeWorkstream({
    sessionId: "ws-queued",
    title: "Queued telemetry workstream",
    projectId: "proj-beta",
    projectName: "Beta Workers",
    state: "idle",
    worktreeBranch: "feat/telemetry-queue",
  }),
  makeWorkstream({
    sessionId: "ws-running-tw",
    title: "Build Kanban UI with Teamwork",
    projectId: "proj-alpha",
    projectName: "Alpha Core",
    isRunning: true,
    state: "running",
    teamworkRunId: "tw-1",
    teamworkRunStatus: "running",
    teamworkCompletedTasks: 2,
    teamworkTotalTasks: 4,
    worktreeBranch: "feat/kanban-board",
  }),
  makeWorkstream({
    sessionId: "ws-needs-you",
    title: "Approve database migration",
    projectId: "proj-beta",
    projectName: "Beta Workers",
    hasPendingPermission: true,
    state: "needs_you",
    worktreeBranch: "chore/db-mig",
  }),
  makeWorkstream({
    sessionId: "ws-ready-pr",
    title: "Add cross-project API",
    projectId: "proj-alpha",
    projectName: "Alpha Core",
    state: "ready",
    workstreamStatus: "ready",
    prUrl: "https://github.com/toolsmith-dev/helix/pull/183",
    worktreeBranch: "feat/cross-project-api",
  }),
  makeWorkstream({
    sessionId: "ws-landed-24h",
    title: "Merged recent hotfix",
    projectId: "proj-alpha",
    projectName: "Alpha Core",
    state: "merged",
    workstreamStatus: "merged",
    prUrl: "https://github.com/toolsmith-dev/helix/pull/179",
    updatedAt: hoursAgo(3),
  }),
  makeWorkstream({
    sessionId: "ws-landed-3d-dismissed",
    title: "Dismissed docs update",
    projectId: "proj-beta",
    projectName: "Beta Workers",
    state: "ready",
    workstreamStatus: "ready",
    dismissedAt: daysAgo(3),
    updatedAt: daysAgo(3),
  }),
  makeWorkstream({
    sessionId: "ws-landed-14d",
    title: "Legacy transport refactor",
    projectId: "proj-alpha",
    projectName: "Alpha Core",
    state: "merged",
    workstreamStatus: "merged",
    updatedAt: daysAgo(14),
  }),
];

const sampleQueuedTasks: CrossProjectQueuedTask[] = [
  {
    id: "task-q-1",
    projectId: "proj-alpha",
    projectName: "Alpha Core",
    projectLifecycleStatus: "active",
    projectAccentColor: "#6366f1",
    title: "Standalone queued benchmark",
    description: "",
    prompt: "Run benchmark",
    status: "queued",
    priority: 0,
    position: 0,
    executionMode: "prompt",
    configOptionsJson: "{}",
    useWorktree: false,
    sessionId: null,
    attemptCount: 0,
    maxRetries: 1,
    createdAt: hoursAgo(2),
    updatedAt: hoursAgo(2),
  },
  {
    id: "task-dup-1",
    projectId: "proj-alpha",
    projectName: "Alpha Core",
    projectLifecycleStatus: "active",
    projectAccentColor: "#6366f1",
    title: "Duplicate task linked to running workstream",
    description: "",
    prompt: "Should be deduplicated",
    status: "running",
    priority: 0,
    position: 1,
    executionMode: "prompt",
    configOptionsJson: "{}",
    useWorktree: false,
    sessionId: "ws-running-tw",
    attemptCount: 1,
    maxRetries: 1,
    createdAt: hoursAgo(1),
    updatedAt: hoursAgo(1),
  },
];

describe("MissionControlKanbanBoard helpers", () => {
  it("classifies workstreams into the 4 lifecycle columns", () => {
    expect(classifyWorkstreamColumn(makeWorkstream({ state: "idle" }))).toBe(
      "queued",
    );
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({ state: "running", isRunning: true }),
      ),
    ).toBe("in_progress");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "running",
          isRunning: true,
          dismissedAt: hoursAgo(1),
        }),
      ),
    ).toBe("in_progress");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "ready",
          completionState: "running",
          dismissedAt: hoursAgo(1),
        }),
      ),
    ).toBe("in_progress");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({ state: "idle", teamworkRunStatus: "planning" }),
      ),
    ).toBe("in_progress");
    expect(
      classifyWorkstreamColumn(makeWorkstream({ state: "needs_you" })),
    ).toBe("ready");
    expect(classifyWorkstreamColumn(makeWorkstream({ state: "ready" }))).toBe(
      "ready",
    );
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "idle",
          prUrl: "https://github.com/org/repo/pull/42",
        }),
      ),
    ).toBe("ready");
    expect(classifyWorkstreamColumn(makeWorkstream({ state: "merged" }))).toBe(
      "landed",
    );
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({ state: "ready", prState: "merged" }),
      ),
    ).toBe("landed");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({ state: "ready", dismissedAt: hoursAgo(1) }),
      ),
    ).toBe("landed");

    // Explicit merged status wins over derived needs_you/running/failed states.
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "needs_you",
          hasPendingPermission: true,
          workstreamStatus: "merged",
        }),
      ),
    ).toBe("landed");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "running",
          isRunning: true,
          workstreamStatus: "merged",
        }),
      ),
    ).toBe("landed");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "failed",
          teamworkStatus: "failed",
          workstreamStatus: "merged",
        }),
      ),
    ).toBe("landed");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "needs_you",
          hasPendingPermission: true,
          workstreamStatus: null,
        }),
      ),
    ).toBe("ready");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "running",
          isRunning: true,
          workstreamStatus: null,
        }),
      ),
    ).toBe("in_progress");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "failed",
          teamworkStatus: "failed",
          workstreamStatus: "failed",
        }),
      ),
    ).toBe("ready");
    expect(
      classifyWorkstreamColumn(
        makeWorkstream({
          state: "needs_you",
          workstreamStatus: "merged",
          dismissedAt: hoursAgo(1),
        }),
      ),
    ).toBe("landed");
  });

  it("distinguishes merged PR workstreams from non-git/non-PR done tasks", () => {
    expect(
      isWorkstreamMergedPr(
        makeWorkstream({
          state: "ready",
          prState: "merged",
          worktreeBranch: null,
          prUrl: null,
        }),
      ),
    ).toBe(true);
    expect(
      isWorkstreamMergedPr(
        makeWorkstream({
          state: "merged",
          workstreamStatus: "merged",
          prUrl: "https://github.com/toolsmith-dev/helix/pull/179",
          worktreeBranch: null,
        }),
      ),
    ).toBe(true);
    expect(
      isWorkstreamMergedPr(
        makeWorkstream({
          state: "merged",
          workstreamStatus: "merged",
          worktreeBranch: "feat/legacy-refactor",
          prUrl: null,
        }),
      ),
    ).toBe(true);
    expect(
      isWorkstreamMergedPr(
        makeWorkstream({
          state: "merged",
          workstreamStatus: "merged",
          worktreeBranch: null,
          prUrl: null,
        }),
      ),
    ).toBe(false);
  });

  it("evaluates landed timeframe windows accurately", () => {
    expect(matchesLandedTimeframe(hoursAgo(5), "24h", NOW_MS)).toBe(true);
    expect(matchesLandedTimeframe(daysAgo(2), "24h", NOW_MS)).toBe(false);
    expect(matchesLandedTimeframe(daysAgo(5), "7d", NOW_MS)).toBe(true);
    expect(matchesLandedTimeframe(daysAgo(10), "7d", NOW_MS)).toBe(false);
    expect(matchesLandedTimeframe(daysAgo(30), "all", NOW_MS)).toBe(true);
  });

  it("formats PR labels cleanly", () => {
    expect(
      formatPrLabel("https://github.com/toolsmith-dev/helix/pull/83"),
    ).toBe("PR #83");
    expect(
      formatPrLabel("https://gitlab.com/org/repo/-/merge_requests/19"),
    ).toBe("PR #19");
    expect(formatPrLabel("https://example.com/review")).toBe("Open PR");
  });
});

describe("MissionControlKanbanBoard component", () => {
  it("maps workstreams & queued tasks into 4 columns with Teamwork progress, PR links, and zero native <select>", () => {
    const onOpenSession = vi.fn();
    const onOpenProject = vi.fn();
    const onDismissWorkstream = vi.fn();
    const onRestoreWorkstream = vi.fn();

    const { container } = render(
      <MissionControlKanbanBoard
        workstreams={sampleWorkstreams}
        queuedTasks={sampleQueuedTasks}
        projects={sampleProjects}
        onOpenSession={onOpenSession}
        onOpenProject={onOpenProject}
        onDismissWorkstream={onDismissWorkstream}
        onRestoreWorkstream={onRestoreWorkstream}
      />,
    );

    // Zero native <select> elements (must use SearchableConfigSelect)
    expect(container.querySelectorAll("select").length).toBe(0);

    const queuedCol = screen.getByTestId("mc-kanban-col-queued");
    const inProgressCol = screen.getByTestId("mc-kanban-col-in_progress");
    const readyCol = screen.getByTestId("mc-kanban-col-ready");
    const landedCol = screen.getByTestId("mc-kanban-col-landed");

    // Universal column headings: Queued -> In Progress -> Ready -> Done
    expect(
      within(queuedCol).getByRole("heading", { name: "Queued" }),
    ).toBeInTheDocument();
    expect(
      within(inProgressCol).getByRole("heading", { name: "In Progress" }),
    ).toBeInTheDocument();
    expect(
      within(readyCol).getByRole("heading", { name: "Ready" }),
    ).toBeInTheDocument();
    expect(
      within(landedCol).getByRole("heading", { name: "Done" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Ready / In Review")).not.toBeInTheDocument();
    expect(screen.queryByText("Landed")).not.toBeInTheDocument();

    // Queued: idle workstream + standalone queued task
    expect(
      within(queuedCol).getByTestId("mc-kanban-card-ws-queued"),
    ).toBeInTheDocument();
    expect(
      within(queuedCol).getByTestId("mc-kanban-task-task-q-1"),
    ).toBeInTheDocument();

    // In Progress: running Teamwork workstream with 2/4 progress badge, deduplicated task not rendered twice
    expect(
      within(inProgressCol).getByTestId("mc-kanban-card-ws-running-tw"),
    ).toBeInTheDocument();
    expect(
      within(inProgressCol).getByTestId(
        "mc-kanban-teamwork-progress-ws-running-tw",
      ),
    ).toHaveTextContent("2/4");
    expect(
      within(inProgressCol).queryByTestId("mc-kanban-task-task-dup-1"),
    ).not.toBeInTheDocument();

    // Ready / In Review: needs_you + ready with PR link
    expect(
      within(readyCol).getByTestId("mc-kanban-card-ws-needs-you"),
    ).toBeInTheDocument();
    expect(
      within(readyCol).getByTestId("mc-kanban-card-ws-ready-pr"),
    ).toBeInTheDocument();
    const prLink = within(readyCol).getByTestId("mc-kanban-pr-ws-ready-pr");
    expect(prLink).toHaveAttribute(
      "href",
      "https://github.com/toolsmith-dev/helix/pull/183",
    );
    expect(prLink).toHaveTextContent("PR #183");

    // Landed: merged + dismissed items
    expect(
      within(landedCol).getByTestId("mc-kanban-card-ws-landed-24h"),
    ).toBeInTheDocument();
    expect(
      within(landedCol).getByTestId("mc-kanban-card-ws-landed-3d-dismissed"),
    ).toBeInTheDocument();
    expect(
      within(landedCol).getByTestId("mc-kanban-card-ws-landed-14d"),
    ).toBeInTheDocument();
  });

  it("shows Merged badge for merged PR/git workstreams and Done badge for non-git/non-PR tasks in the Done column", () => {
    const doneWorkstreams: CaptainWorkstreamSummary[] = [
      makeWorkstream({
        sessionId: "ws-done-pr-merged",
        title: "Ship billing retry logic",
        state: "merged",
        workstreamStatus: "merged",
        prUrl: "https://github.com/toolsmith-dev/helix/pull/210",
        prState: "merged",
        worktreeBranch: "feat/billing-retry",
        updatedAt: hoursAgo(1),
      }),
      makeWorkstream({
        sessionId: "ws-done-non-git",
        title: "Draft Q3 launch memo",
        state: "merged",
        workstreamStatus: "merged",
        worktreePath: null,
        worktreeBranch: null,
        prUrl: null,
        updatedAt: hoursAgo(2),
      }),
      makeWorkstream({
        sessionId: "ws-done-dismissed",
        title: "Archive old notes",
        state: "ready",
        workstreamStatus: "ready",
        worktreePath: null,
        worktreeBranch: null,
        prUrl: null,
        dismissedAt: hoursAgo(3),
        updatedAt: hoursAgo(3),
      }),
    ];

    const doneTasks: CrossProjectQueuedTask[] = [
      {
        id: "task-done-non-git",
        projectId: "proj-alpha",
        projectName: "Alpha Core",
        projectLifecycleStatus: "active",
        projectAccentColor: "#6366f1",
        title: "Summarize customer interviews",
        description: "",
        prompt: "Summarize interviews",
        status: "done",
        priority: 0,
        position: 0,
        executionMode: "prompt",
        configOptionsJson: "{}",
        useWorktree: false,
        worktreeBranch: null,
        prUrl: null,
        sessionId: null,
        attemptCount: 1,
        maxRetries: 1,
        createdAt: hoursAgo(5),
        updatedAt: hoursAgo(1),
        completedAt: hoursAgo(1),
      },
    ];

    render(
      <MissionControlKanbanBoard
        workstreams={doneWorkstreams}
        queuedTasks={doneTasks}
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
      />,
    );

    const doneCol = screen.getByTestId("mc-kanban-col-landed");
    expect(within(doneCol).getByRole("heading", { name: "Done" })).toBeInTheDocument();

    expect(
      within(doneCol).getByTestId("mc-kanban-badge-ws-done-pr-merged"),
    ).toHaveTextContent("Merged");
    expect(
      within(doneCol).getByTestId("mc-kanban-badge-ws-done-non-git"),
    ).toHaveTextContent("Done");
    expect(
      within(doneCol).getByTestId("mc-kanban-badge-ws-done-dismissed"),
    ).toHaveTextContent("Dismissed");
    expect(
      within(doneCol).getByTestId("mc-kanban-task-badge-task-done-non-git"),
    ).toHaveTextContent("Done");
  });

  it("filters Done column by project (via SearchableConfigSelect) and timeframe (24h / 7d / All)", async () => {
    const user = userEvent.setup();
    render(
      <MissionControlKanbanBoard
        workstreams={sampleWorkstreams}
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
      />,
    );

    const landedCol = screen.getByTestId("mc-kanban-col-landed");
    expect(screen.getByTestId("mc-kanban-count-landed")).toHaveTextContent("3");

    // Filter timeframe -> 24h (only ws-landed-24h remains)
    await user.click(screen.getByTestId("mc-landed-timeframe-24h"));
    expect(screen.getByTestId("mc-kanban-count-landed")).toHaveTextContent("1");
    expect(
      within(landedCol).getByTestId("mc-kanban-card-ws-landed-24h"),
    ).toBeInTheDocument();
    expect(
      within(landedCol).queryByTestId("mc-kanban-card-ws-landed-3d-dismissed"),
    ).not.toBeInTheDocument();

    // Filter timeframe -> 7d (24h + 3d remain; 14d excluded)
    await user.click(screen.getByTestId("mc-landed-timeframe-7d"));
    expect(screen.getByTestId("mc-kanban-count-landed")).toHaveTextContent("2");
    expect(
      within(landedCol).getByTestId("mc-kanban-card-ws-landed-3d-dismissed"),
    ).toBeInTheDocument();
    expect(
      within(landedCol).queryByTestId("mc-kanban-card-ws-landed-14d"),
    ).not.toBeInTheDocument();

    // Filter timeframe -> All, then filter Project -> Beta Workers via SearchableConfigSelect
    await user.click(screen.getByTestId("mc-landed-timeframe-all"));
    expect(screen.getByTestId("mc-kanban-count-landed")).toHaveTextContent("3");

    await user.click(
      screen.getByRole("button", {
        name: "Filter done workstreams by project",
      }),
    );
    const popover = document.querySelector(
      '[data-searchable-select-popover="true"]',
    ) as HTMLElement;
    expect(popover).toBeTruthy();
    await user.click(within(popover).getByText("Beta Workers"));

    expect(screen.getByTestId("mc-kanban-count-landed")).toHaveTextContent("1");
    expect(
      within(landedCol).getByTestId("mc-kanban-card-ws-landed-3d-dismissed"),
    ).toBeInTheDocument();
    expect(
      within(landedCol).queryByTestId("mc-kanban-card-ws-landed-24h"),
    ).not.toBeInTheDocument();
  });

  it("supports Open session, Dismiss, and Restore quick actions on cards", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const onDismissWorkstream = vi.fn();
    const onRestoreWorkstream = vi.fn();

    render(
      <MissionControlKanbanBoard
        workstreams={sampleWorkstreams}
        projects={sampleProjects}
        onOpenSession={onOpenSession}
        onOpenProject={vi.fn()}
        onDismissWorkstream={onDismissWorkstream}
        onRestoreWorkstream={onRestoreWorkstream}
      />,
    );

    await user.click(screen.getByTestId("mc-kanban-open-ws-ready-pr"));
    expect(onOpenSession).toHaveBeenCalledWith("ws-ready-pr", "proj-alpha");

    await user.click(screen.getByTestId("mc-kanban-dismiss-ws-ready-pr"));
    expect(onDismissWorkstream).toHaveBeenCalledWith("ws-ready-pr");

    await user.click(
      screen.getByTestId("mc-kanban-restore-ws-landed-3d-dismissed"),
    );
    expect(onRestoreWorkstream).toHaveBeenCalledWith("ws-landed-3d-dismissed");
  });

  it("shows Mark done on Ready cards and Reopen on merged cards when handlers are provided", async () => {
    const user = userEvent.setup();
    const onMarkWorkstreamMerged = vi.fn();
    const onReopenWorkstream = vi.fn();

    render(
      <MissionControlKanbanBoard
        workstreams={sampleWorkstreams}
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
        onMarkWorkstreamMerged={onMarkWorkstreamMerged}
        onReopenWorkstream={onReopenWorkstream}
      />,
    );

    const readyCard = screen.getByTestId("mc-kanban-card-ws-ready-pr");
    const markDone = within(readyCard).getByTestId(
      "mc-kanban-mark-done-ws-ready-pr",
    );
    expect(markDone).toHaveTextContent("Mark done");
    expect(markDone).toHaveAttribute("title", "Mark as done (moves to Done)");
    expect(markDone).toHaveAttribute("aria-label", "Mark Add cross-project API as done");
    // Ready-column needs_you cards also offer Mark done; queued/running/landed do not.
    expect(screen.getByTestId("mc-kanban-mark-done-ws-needs-you")).toBeInTheDocument();
    expect(screen.queryByTestId("mc-kanban-mark-done-ws-running-tw")).toBeNull();
    expect(screen.queryByTestId("mc-kanban-mark-done-ws-queued")).toBeNull();
    expect(screen.queryByTestId("mc-kanban-mark-done-ws-landed-3d-dismissed")).toBeNull();

    await user.click(markDone);
    expect(onMarkWorkstreamMerged).toHaveBeenCalledWith("ws-ready-pr");

    const mergedCard = screen.getByTestId("mc-kanban-card-ws-landed-24h");
    const reopen = within(mergedCard).getByTestId("mc-kanban-reopen-ws-landed-24h");
    expect(reopen).toHaveTextContent("Reopen");
    expect(reopen).toHaveAttribute("title", "Reopen as active workstream");
    expect(reopen).toHaveAttribute("aria-label", "Reopen Merged recent hotfix");
    expect(within(mergedCard).queryByTestId("mc-kanban-dismiss-ws-landed-24h")).toBeNull();
    expect(within(mergedCard).queryByTestId("mc-kanban-restore-ws-landed-24h")).toBeNull();

    await user.click(reopen);
    expect(onReopenWorkstream).toHaveBeenCalledWith("ws-landed-24h");
  });

  it("omits Mark done and Reopen actions when handlers are not provided", () => {
    render(
      <MissionControlKanbanBoard
        workstreams={sampleWorkstreams}
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("mc-kanban-mark-done-ws-ready-pr")).toBeNull();
    expect(screen.queryByTestId("mc-kanban-reopen-ws-landed-24h")).toBeNull();
  });

  it("disables Mark done and Reopen with a spinner while the workstream mutation is busy", () => {
    render(
      <MissionControlKanbanBoard
        workstreams={[sampleWorkstreams[3], sampleWorkstreams[4]]}
        projects={sampleProjects}
        busyIds={{
          "ws:ws-ready-pr": true,
          "ws:ws-landed-24h": true,
        }}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
        onMarkWorkstreamMerged={vi.fn()}
        onReopenWorkstream={vi.fn()}
      />,
    );

    const markDone = screen.getByTestId("mc-kanban-mark-done-ws-ready-pr");
    expect(markDone).toBeDisabled();
    expect(markDone.querySelector("svg.animate-spin")).not.toBeNull();

    const reopen = screen.getByTestId("mc-kanban-reopen-ws-landed-24h");
    expect(reopen).toBeDisabled();
    expect(reopen.querySelector("svg.animate-spin")).not.toBeNull();
  });
});

describe("MissionControlView Board | List toggle & persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue([]);
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue(sampleQueuedTasks);
    vi.mocked(api.listAllWorkstreams).mockResolvedValue(sampleWorkstreams);
    vi.mocked(api.getGlobalTaskQueueState).mockResolvedValue({
      globalPaused: false,
    });
    vi.mocked(api.listActionNeededItems).mockResolvedValue([]);
    vi.mocked(api.dismissCaptainWorkstream).mockResolvedValue({
      id: "ws-ready-pr",
      project_id: "proj-alpha",
      title: "Add cross-project API",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: hoursAgo(4),
      updated_at: hoursAgo(1),
    });
    vi.mocked(api.restoreCaptainWorkstream).mockResolvedValue({
      id: "ws-landed-3d-dismissed",
      project_id: "proj-beta",
      title: "Dismissed docs update",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: daysAgo(3),
      updated_at: daysAgo(3),
    });
    vi.mocked(api.setCaptainWorkstreamStatus).mockResolvedValue({
      id: "ws-ready-pr",
      project_id: "proj-alpha",
      title: "Add cross-project API",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: hoursAgo(4),
      updated_at: hoursAgo(1),
    });
  });

  it("defaults to Board, toggles between Board and List, persists selection in localStorage, and invokes Dismiss/Restore APIs", async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    // Defaults to Board mode with Board ordered before List
    const toggleGroup = screen.getByTestId("mc-layout-toggle");
    const toggleButtons = within(toggleGroup).getAllByRole("button");
    expect(toggleButtons[0]).toHaveAttribute(
      "data-testid",
      "mc-layout-toggle-board",
    );
    expect(toggleButtons[1]).toHaveAttribute(
      "data-testid",
      "mc-layout-toggle-list",
    );

    const boardBtn = screen.getByTestId("mc-layout-toggle-board");
    const listBtn = screen.getByTestId("mc-layout-toggle-list");
    expect(boardBtn).toHaveAttribute("aria-pressed", "true");
    expect(listBtn).toHaveAttribute("aria-pressed", "false");

    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-board")).toBeInTheDocument();
      expect(
        screen.getByTestId("mc-kanban-card-ws-ready-pr"),
      ).toBeInTheDocument();
    });
    expect(
      within(screen.getByTestId("mc-kanban-col-ready")).getByRole("heading", {
        name: "Ready",
      }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("mc-kanban-col-landed")).getByRole("heading", {
        name: "Done",
      }),
    ).toBeInTheDocument();

    // Dismiss & Restore invoke the backend APIs without deleting sessions
    await user.click(screen.getByTestId("mc-kanban-dismiss-ws-ready-pr"));
    await waitFor(() => {
      expect(api.dismissCaptainWorkstream).toHaveBeenCalledWith("ws-ready-pr");
    });

    await user.click(
      screen.getByTestId("mc-kanban-restore-ws-landed-3d-dismissed"),
    );
    await waitFor(() => {
      expect(api.restoreCaptainWorkstream).toHaveBeenCalledWith(
        "ws-landed-3d-dismissed",
      );
    });

    // Switch to List mode and verify persistence
    await user.click(listBtn);
    expect(listBtn).toHaveAttribute("aria-pressed", "true");
    expect(boardBtn).toHaveAttribute("aria-pressed", "false");
    expect(localStorage.getItem("helix_mc_layout_mode")).toBe("list");
    expect(screen.queryByTestId("mc-kanban-board")).not.toBeInTheDocument();

    // Unmount and remount — should restore List mode from localStorage
    unmount();
    const remounted = render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );
    expect(screen.getByTestId("mc-layout-toggle-list")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByTestId("mc-kanban-board")).not.toBeInTheDocument();

    // Switch back to Board mode and verify persistence across remount
    await user.click(screen.getByTestId("mc-layout-toggle-board"));
    expect(localStorage.getItem("helix_mc_layout_mode")).toBe("board");
    remounted.unmount();

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );
    expect(screen.getByTestId("mc-layout-toggle-board")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("mc-kanban-board")).toBeInTheDocument();
  });

  it("optimistically moves workstreams between Ready and Done and calls setCaptainWorkstreamStatus", async () => {
    const user = userEvent.setup();
    const makeWorkstream = (
      overrides: Partial<CaptainWorkstreamSummary>,
    ): CaptainWorkstreamSummary => ({
      sessionId: "ws-base",
      title: "Base workstream",
      projectId: "proj-alpha",
      projectName: "Alpha Core",
      projectAccentColor: "#6366f1",
      parentSessionId: "cap-1",
      agentConnectionId: "agent-1",
      worktreePath: null,
      worktreeBranch: "feat/base",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "ready",
      workstreamStatus: "ready",
      dismissedAt: null,
      isQueued: false,
      isTeamwork: false,
      lastMessagePreview: "PR ready",
      teamworkStatus: null,
      teamworkRunId: null,
      teamworkRunStatus: null,
      teamworkCompletedTasks: null,
      teamworkTotalTasks: null,
      prUrl: "https://github.com/toolsmith-dev/helix/pull/301",
      prState: null,
      createdAt: hoursAgo(4),
      updatedAt: hoursAgo(1),
      ...overrides,
    });
    let serverWorkstreams: CaptainWorkstreamSummary[] = [
      makeWorkstream({ sessionId: "ws-done-1", title: "Done status workstream" }),
    ];
    vi.mocked(api.listAllWorkstreams).mockImplementation(async () =>
      serverWorkstreams.map((ws) => ({ ...ws })),
    );

    const markDeferred = deferred<never>();
    vi.mocked(api.setCaptainWorkstreamStatus).mockReturnValueOnce(markDeferred.promise);

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-kanban-card-ws-done-1");
    expect(screen.getByTestId("mc-kanban-card-ws-done-1")).toHaveAttribute(
      "data-kanban-column",
      "ready",
    );
    const callsBeforeMark = vi.mocked(api.listAllWorkstreams).mock.calls.length;

    await user.click(screen.getByTestId("mc-kanban-mark-done-ws-done-1"));
    await waitFor(() => {
      expect(api.setCaptainWorkstreamStatus).toHaveBeenCalledWith("ws-done-1", "merged");
    });
    // Optimistic update moves the card to Done and disables Reopen while the RPC is in flight.
    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-done-1")).toHaveAttribute(
        "data-kanban-column",
        "landed",
      );
    });
    const busyReopen = screen.getByTestId("mc-kanban-reopen-ws-done-1");
    expect(busyReopen).toBeDisabled();
    expect(busyReopen.querySelector("svg.animate-spin")).not.toBeNull();
    expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBe(callsBeforeMark);

    serverWorkstreams = [
      makeWorkstream({
        sessionId: "ws-done-1",
        title: "Done status workstream",
        state: "merged",
        workstreamStatus: "merged",
      }),
    ];
    markDeferred.resolve(undefined as never);
    await waitFor(() => {
      expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBeGreaterThan(
        callsBeforeMark,
      );
    });

    const reopenDeferred = deferred<never>();
    vi.mocked(api.setCaptainWorkstreamStatus).mockReturnValueOnce(reopenDeferred.promise);
    const callsBeforeReopen = vi.mocked(api.listAllWorkstreams).mock.calls.length;

    await user.click(screen.getByTestId("mc-kanban-reopen-ws-done-1"));
    await waitFor(() => {
      expect(api.setCaptainWorkstreamStatus).toHaveBeenCalledWith("ws-done-1", null);
    });
    // Optimistic update returns the card to Ready with Mark done disabled while busy.
    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-done-1")).toHaveAttribute(
        "data-kanban-column",
        "ready",
      );
    });
    const busyMarkDone = screen.getByTestId("mc-kanban-mark-done-ws-done-1");
    expect(busyMarkDone).toBeDisabled();
    expect(busyMarkDone.querySelector("svg.animate-spin")).not.toBeNull();
    expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBe(callsBeforeReopen);

    serverWorkstreams = [
      makeWorkstream({ sessionId: "ws-done-1", title: "Done status workstream" }),
    ];
    reopenDeferred.resolve(undefined as never);
    await waitFor(() => {
      expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBeGreaterThan(
        callsBeforeReopen,
      );
    });
    expect(screen.getByTestId("mc-kanban-card-ws-done-1")).toHaveAttribute(
      "data-kanban-column",
      "ready",
    );
  });

  it("moves a Ready needs_you card to Done on Mark done across optimistic update and reload", async () => {
    const user = userEvent.setup();
    const needsYouWorkstream = makeWorkstream({
      sessionId: "ws-needs-you-done",
      title: "Approve database migration",
      state: "needs_you",
      workstreamStatus: null,
      hasPendingPermission: true,
      hasPendingQuestion: false,
      isRunning: false,
      prUrl: "https://github.com/toolsmith-dev/helix/pull/404",
      worktreeBranch: "chore/db-mig",
    });
    let serverWorkstreams: CaptainWorkstreamSummary[] = [needsYouWorkstream];
    vi.mocked(api.listAllWorkstreams).mockImplementation(async () =>
      serverWorkstreams.map((ws) => ({ ...ws })),
    );
    const markDeferred = deferred<never>();
    vi.mocked(api.setCaptainWorkstreamStatus).mockReturnValueOnce(
      markDeferred.promise,
    );

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-kanban-card-ws-needs-you-done");
    expect(screen.getByTestId("mc-kanban-card-ws-needs-you-done")).toHaveAttribute(
      "data-kanban-column",
      "ready",
    );
    expect(
      screen.getByTestId("mc-kanban-badge-ws-needs-you-done"),
    ).toHaveTextContent("Needs you");
    const callsBeforeMark = vi.mocked(api.listAllWorkstreams).mock.calls.length;

    await user.click(screen.getByTestId("mc-kanban-mark-done-ws-needs-you-done"));
    await waitFor(() => {
      expect(api.setCaptainWorkstreamStatus).toHaveBeenCalledWith(
        "ws-needs-you-done",
        "merged",
      );
    });
    // Optimistic update moves even a needs_you Ready card into Done immediately.
    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-needs-you-done")).toHaveAttribute(
        "data-kanban-column",
        "landed",
      );
    });
    expect(
      screen.getByTestId("mc-kanban-badge-ws-needs-you-done").textContent,
    ).toMatch(/Merged|Done/);
    expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBe(
      callsBeforeMark,
    );

    // Reload can still carry a stale derived needs_you state; explicit merged wins.
    serverWorkstreams = [
      {
        ...needsYouWorkstream,
        state: "needs_you",
        workstreamStatus: "merged",
        hasPendingPermission: true,
      },
    ];
    markDeferred.resolve(undefined as never);
    await waitFor(() => {
      expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBeGreaterThan(
        callsBeforeMark,
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-needs-you-done")).toHaveAttribute(
        "data-kanban-column",
        "landed",
      );
    });
    expect(
      screen.getByTestId("mc-kanban-badge-ws-needs-you-done").textContent,
    ).toMatch(/Merged|Done/);
  });
});

describe("MissionControlKanbanBoard PR external URL opening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.openExternalBrowserUrl).mockResolvedValue(undefined);
  });

  it("opens workstream PR URL via Tauri opener and does not open the card session", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const onOpenProject = vi.fn();
    const windowOpenSpy = vi
      .spyOn(window, "open")
      .mockImplementation(() => null);

    try {
      render(
        <MissionControlKanbanBoard
          workstreams={sampleWorkstreams}
          projects={sampleProjects}
          onOpenSession={onOpenSession}
          onOpenProject={onOpenProject}
          onDismissWorkstream={vi.fn()}
          onRestoreWorkstream={vi.fn()}
        />,
      );

      const prLink = screen.getByTestId("mc-kanban-pr-ws-ready-pr");
      await user.click(prLink);

      expect(api.openExternalBrowserUrl).toHaveBeenCalledTimes(1);
      expect(api.openExternalBrowserUrl).toHaveBeenCalledWith(
        "https://github.com/toolsmith-dev/helix/pull/183",
      );
      expect(windowOpenSpy).not.toHaveBeenCalled();
      expect(onOpenSession).not.toHaveBeenCalled();
      expect(onOpenProject).not.toHaveBeenCalled();
    } finally {
      windowOpenSpy.mockRestore();
    }
  });

  it("opens workstream PR URL via window.open in Web/Mobile mode without opening card session", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const onOpenProject = vi.fn();
    const windowOpenSpy = vi
      .spyOn(window, "open")
      .mockImplementation(() => null);

    try {
      render(
        <MissionControlKanbanBoard
          workstreams={sampleWorkstreams}
          projects={sampleProjects}
          onOpenSession={onOpenSession}
          onOpenProject={onOpenProject}
          onDismissWorkstream={vi.fn()}
          onRestoreWorkstream={vi.fn()}
        />,
      );

      const prLink = screen.getByTestId("mc-kanban-pr-ws-ready-pr");
      await user.click(prLink);

      expect(api.openExternalBrowserUrl).not.toHaveBeenCalled();
      expect(windowOpenSpy).toHaveBeenCalledWith(
        "https://github.com/toolsmith-dev/helix/pull/183",
        "_blank",
        "noopener,noreferrer",
      );
      expect(onOpenSession).not.toHaveBeenCalled();
      expect(onOpenProject).not.toHaveBeenCalled();
    } finally {
      windowOpenSpy.mockRestore();
    }
  });

  it("opens standalone queued task PR URL via Tauri opener without triggering card actions", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const onOpenProject = vi.fn();
    const onOpenTaskQueue = vi.fn();

    const taskWithPr: CrossProjectQueuedTask = {
      id: "task-pr-1",
      projectId: "proj-alpha",
      projectName: "Alpha Core",
      projectLifecycleStatus: "active",
      projectAccentColor: "#6366f1",
      title: "Review PR from queued task",
      description: "",
      prompt: "Open the PR",
      status: "needs_review",
      priority: 1,
      position: 0,
      executionMode: "prompt",
      configOptionsJson: "{}",
      useWorktree: true,
      worktreeBranch: "fix/task-pr",
      prUrl: "https://github.com/toolsmith-dev/helix/pull/245",
      sessionId: null,
      attemptCount: 1,
      maxRetries: 2,
      createdAt: hoursAgo(2),
      updatedAt: hoursAgo(1),
    };

    render(
      <MissionControlKanbanBoard
        workstreams={[]}
        queuedTasks={[taskWithPr]}
        projects={sampleProjects}
        onOpenSession={onOpenSession}
        onOpenProject={onOpenProject}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
        onOpenTaskQueue={onOpenTaskQueue}
      />,
    );

    const taskPrLink = screen.getByTestId("mc-kanban-task-pr-task-pr-1");
    await user.click(taskPrLink);

    expect(api.openExternalBrowserUrl).toHaveBeenCalledTimes(1);
    expect(api.openExternalBrowserUrl).toHaveBeenCalledWith(
      "https://github.com/toolsmith-dev/helix/pull/245",
    );
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onOpenProject).not.toHaveBeenCalled();
    expect(onOpenTaskQueue).not.toHaveBeenCalled();
  });

  it("renders crisp single tooltips on workstream card action buttons", () => {
    expect(
      formatPrTooltip("https://github.com/toolsmith-dev/helix/pull/183"),
    ).toBe("Open Pull Request #183 in browser");
    expect(formatPrTooltip("https://example.com/review")).toBe(
      "Open Pull Request in browser",
    );

    render(
      <MissionControlKanbanBoard
        workstreams={sampleWorkstreams}
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
      />,
    );

    expect(screen.getByTestId("mc-kanban-pr-ws-ready-pr")).toHaveAttribute(
      "title",
      "Open Pull Request #183 in browser",
    );
    expect(screen.getByTestId("mc-kanban-open-ws-ready-pr")).toHaveAttribute(
      "title",
      "Open workstream session",
    );
    expect(screen.getByTestId("mc-kanban-dismiss-ws-ready-pr")).toHaveAttribute(
      "title",
      "Dismiss from active workstreams (keeps full chat history)",
    );
    expect(
      screen.getByTestId("mc-kanban-restore-ws-landed-3d-dismissed"),
    ).toHaveAttribute("title", "Restore back to active workstreams");
  });

  it("hides Restore on already-merged cards while keeping it on manually dismissed non-merged cards", () => {
    const mergedAndDismissed = makeWorkstream({
      sessionId: "ws-merged-dismissed",
      title: "Landed PR with auto-dismiss",
      state: "merged",
      workstreamStatus: "merged",
      prState: "merged",
      prUrl: "https://github.com/toolsmith-dev/helix/pull/222",
      dismissedAt: hoursAgo(2),
      updatedAt: hoursAgo(2),
    });
    const mergedOnlyStatus = makeWorkstream({
      sessionId: "ws-merged-status",
      title: "Merged status workstream",
      state: "idle",
      workstreamStatus: "merged",
      prUrl: "https://github.com/toolsmith-dev/helix/pull/223",
      dismissedAt: hoursAgo(1),
      updatedAt: hoursAgo(1),
    });
    const dismissedOpen = makeWorkstream({
      sessionId: "ws-dismissed-open",
      title: "Manually dismissed open workstream",
      state: "ready",
      workstreamStatus: "ready",
      prState: "open",
      prUrl: "https://github.com/toolsmith-dev/helix/pull/224",
      dismissedAt: hoursAgo(1),
      updatedAt: hoursAgo(1),
    });

    render(
      <MissionControlKanbanBoard
        workstreams={[mergedAndDismissed, mergedOnlyStatus, dismissedOpen]}
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
      />,
    );

    // Merged cards show PR + Open, but never Restore or Dismiss
    expect(
      screen.getByTestId("mc-kanban-pr-ws-merged-dismissed"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("mc-kanban-open-ws-merged-dismissed"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("mc-kanban-restore-ws-merged-dismissed"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mc-kanban-dismiss-ws-merged-dismissed"),
    ).not.toBeInTheDocument();

    expect(
      screen.queryByTestId("mc-kanban-restore-ws-merged-status"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mc-kanban-dismiss-ws-merged-status"),
    ).not.toBeInTheDocument();

    // Manually dismissed non-merged card still shows Restore
    expect(
      screen.getByTestId("mc-kanban-restore-ws-dismissed-open"),
    ).toBeInTheDocument();
  });

  it("renders a mobile (< md) column switcher that switches the active column while preserving desktop md:flex 4-column grid", async () => {
    const user = userEvent.setup();
    render(
      <MissionControlKanbanBoard
        workstreams={sampleWorkstreams}
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onOpenProject={vi.fn()}
        onDismissWorkstream={vi.fn()}
        onRestoreWorkstream={vi.fn()}
      />,
    );

    const mobileTabs = screen.getByTestId("mc-kanban-mobile-tabs");
    expect(mobileTabs.className).toContain("md:hidden");

    const inProgressTab = screen.getByTestId("mc-kanban-mobile-tab-in_progress");
    const readyTab = screen.getByTestId("mc-kanban-mobile-tab-ready");
    const landedTab = screen.getByTestId("mc-kanban-mobile-tab-landed");

    // Defaults to In Progress when it has active items
    expect(inProgressTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("mc-kanban-col-in_progress").className).toContain("flex");
    expect(screen.getByTestId("mc-kanban-col-ready").className).toContain("hidden");
    expect(screen.getByTestId("mc-kanban-col-ready").className).toContain("md:flex");

    // Switching mobile tab shows Ready column and hides In Progress on < md
    await user.click(readyTab);
    expect(readyTab).toHaveAttribute("aria-selected", "true");
    expect(inProgressTab).toHaveAttribute("aria-selected", "false");
    expect(screen.getByTestId("mc-kanban-col-ready").className).not.toContain("hidden");
    expect(screen.getByTestId("mc-kanban-col-in_progress").className).toContain("hidden");

    // Switching to Done column works too
    await user.click(landedTab);
    expect(landedTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("mc-kanban-col-landed").className).not.toContain("hidden");
  });
});
