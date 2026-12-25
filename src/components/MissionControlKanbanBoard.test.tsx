import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import MissionControlView from "./MissionControlView";
import MissionControlKanbanBoard, {
  classifyWorkstreamColumn,
  formatPrLabel,
  matchesLandedTimeframe,
} from "./MissionControlKanbanBoard";
import * as api from "../api";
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
  onProjectActivityUpdated: vi.fn().mockResolvedValue(() => {}),
  onGlobalTaskQueueStateUpdated: vi.fn().mockResolvedValue(() => {}),
  onInboxUpdated: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../backend", () => ({
  backendListen: vi.fn().mockResolvedValue(() => {}),
}));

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
        makeWorkstream({ state: "ready", dismissedAt: hoursAgo(1) }),
      ),
    ).toBe("landed");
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

  it("filters Landed column by project (via SearchableConfigSelect) and timeframe (24h / 7d / All)", async () => {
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
        name: "Filter landed workstreams by project",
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
});

describe("MissionControlView List | Board toggle & persistence", () => {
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
  });

  it("toggles between List and Board, persists selection in localStorage, and invokes Dismiss/Restore APIs", async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    // Defaults to List mode
    const listBtn = screen.getByTestId("mc-layout-toggle-list");
    const boardBtn = screen.getByTestId("mc-layout-toggle-board");
    expect(listBtn).toHaveAttribute("aria-pressed", "true");
    expect(boardBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("mc-kanban-board")).not.toBeInTheDocument();

    // Switch to Board mode
    await user.click(boardBtn);
    expect(boardBtn).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("helix_mc_layout_mode")).toBe("board");

    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-board")).toBeInTheDocument();
      expect(
        screen.getByTestId("mc-kanban-card-ws-ready-pr"),
      ).toBeInTheDocument();
    });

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

    // Unmount and remount — should restore Board mode from localStorage
    unmount();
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
});
