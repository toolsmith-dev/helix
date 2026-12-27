import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import MissionControlView from "./MissionControlView";
import { projectMonogram } from "./ProjectSidebar";
import {
  DISMISSED_ACTION_ITEMS_KEY,
  loadDismissedActionItemIds,
  saveDismissedActionItemIds,
} from "./ActionNeededCard";
import * as api from "../api";
import { backendListen } from "../backend";
import type {
  ActionNeededItem,
  CrossProjectQueuedTask,
  Project,
  ProjectActivitySummary,
  TaskDiffDetail,
} from "../types";

vi.mock("../api", () => ({
  getProjectActivityRollup: vi.fn(),
  listAllQueuedTasks: vi.fn(),
  listAllWorkstreams: vi.fn().mockResolvedValue([]),
  dismissCaptainWorkstream: vi.fn(),
  restoreCaptainWorkstream: vi.fn(),
  getGlobalTaskQueueState: vi.fn(),
  pauseAllTaskQueues: vi.fn(),
  resumeAllTaskQueues: vi.fn(),
  respondPermission: vi.fn(),
  resolvePermissionAction: vi.fn(),
  listActionNeededItems: vi.fn(),
  listDismissedInboxActionItems: vi.fn(),
  dismissInboxActionItem: vi.fn(),
  answerSessionQuestion: vi.fn(),
  replyToNotification: vi.fn(),
  dismissNotification: vi.fn(),
  snoozeSession: vi.fn(),
  retryTeamworkTask: vi.fn(),
  resumeTeamworkRun: vi.fn(),
  approveQueuedTask: vi.fn(),
  cancelQueuedTask: vi.fn(),
  cancelQueuedWorkstream: vi.fn(),
  forceStartQueuedWorkstream: vi.fn(),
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

const sampleProjects: Project[] = [
  {
    id: "p-attn",
    name: "Payments",
    description: "Billing service",
    instructions: "",
    working_dir: "C:\\payments",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "active",
    pinned: true,
    group_name: "Work",
    sort_order: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-03T00:00:00Z",
  },
  {
    id: "p-busy",
    name: "Search",
    description: "Indexer",
    instructions: "",
    working_dir: "C:\\search",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "active",
    pinned: false,
    group_name: "Work",
    sort_order: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-03T00:00:00Z",
  },
  {
    id: "p-idle",
    name: "Docs",
    description: "Static docs",
    instructions: "",
    working_dir: "C:\\docs",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "active",
    pinned: false,
    group_name: "Side",
    sort_order: 2,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  },
  {
    id: "p-paused",
    name: "Legacy",
    description: "Paused service",
    instructions: "",
    working_dir: "C:\\legacy",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    lifecycle_status: "paused",
    pinned: false,
    group_name: null,
    sort_order: 3,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const sampleRollup: ProjectActivitySummary[] = [
  {
    projectId: "p-attn",
    lifecycleStatus: "active",
    pinned: true,
    groupName: "Work",
    sortOrder: 0,
    accentColor: null,
    runningSessionsCount: 1,
    runningTasksCount: 0,
    queuedTasksCount: 2,
    needsReviewTasksCount: 1,
    pendingPermissionsCount: 1,
    needsAttentionCount: 2,
    lastActivityAt: "2026-01-03T12:00:00Z",
    autoStart: true,
    maxConcurrency: 2,
    healthState: "needs_you",
    activeSessions: [
      {
        sessionId: "s-pay-1",
        title: "Fix Stripe webhook",
        isTeamwork: false,
        hasPendingPermission: true,
      },
    ],
    runningTasks: [],
    needsReviewTasks: [
      {
        taskId: "t-rev-1",
        title: "Add idempotency key",
        status: "needs_review",
        sessionId: "s-pay-2",
        worktreeBranch: "task/idempotency",
        prUrl: null,
      },
    ],
    pendingPermissions: [
      {
        requestId: "req-1",
        sessionId: "s-pay-1",
        projectId: "p-attn",
        toolName: "run_command",
        eventPayload: {
          options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
        },
      },
    ],
  },
  {
    projectId: "p-busy",
    lifecycleStatus: "active",
    pinned: false,
    groupName: "Work",
    sortOrder: 1,
    accentColor: null,
    runningSessionsCount: 1,
    runningTasksCount: 1,
    queuedTasksCount: 1,
    needsReviewTasksCount: 0,
    pendingPermissionsCount: 0,
    needsAttentionCount: 0,
    lastActivityAt: "2026-01-03T11:00:00Z",
    autoStart: false,
    maxConcurrency: 1,
    healthState: "busy",
    activeSessions: [],
    runningTasks: [
      {
        taskId: "t-run-1",
        title: "Rebuild inverted index",
        status: "running",
        sessionId: "s-search-1",
        worktreeBranch: null,
        prUrl: null,
      },
    ],
    needsReviewTasks: [],
    pendingPermissions: [],
  },
  {
    projectId: "p-idle",
    lifecycleStatus: "active",
    pinned: false,
    groupName: "Side",
    sortOrder: 2,
    accentColor: null,
    runningSessionsCount: 0,
    runningTasksCount: 0,
    queuedTasksCount: 0,
    needsReviewTasksCount: 0,
    pendingPermissionsCount: 0,
    needsAttentionCount: 0,
    lastActivityAt: "2026-01-02T09:00:00Z",
    autoStart: true,
    maxConcurrency: 1,
    healthState: "idle",
    activeSessions: [],
    runningTasks: [],
    needsReviewTasks: [],
    pendingPermissions: [],
  },
  {
    projectId: "p-paused",
    lifecycleStatus: "paused",
    pinned: false,
    groupName: null,
    sortOrder: 3,
    accentColor: null,
    runningSessionsCount: 0,
    runningTasksCount: 0,
    queuedTasksCount: 0,
    needsReviewTasksCount: 0,
    pendingPermissionsCount: 0,
    needsAttentionCount: 0,
    lastActivityAt: "2026-01-01T00:00:00Z",
    autoStart: true,
    maxConcurrency: 1,
    healthState: "paused",
    activeSessions: [],
    runningTasks: [],
    needsReviewTasks: [],
    pendingPermissions: [],
  },
];

const sampleTasks: CrossProjectQueuedTask[] = [
  {
    id: "t-rev-1",
    projectId: "p-attn",
    projectName: "Payments",
    projectLifecycleStatus: "active",
    projectAccentColor: null,
    title: "Add idempotency key",
    description: "",
    prompt: "Add idempotency keys to webhook handler",
    status: "needs_review",
    priority: 1,
    position: 0,
    executionMode: "prompt",
    configOptionsJson: "{}",
    useWorktree: true,
    worktreeBranch: "task/idempotency",
    sessionId: "s-pay-2",
    attemptCount: 1,
    maxRetries: 1,
    createdAt: "2026-01-03T10:00:00Z",
    updatedAt: "2026-01-03T11:30:00Z",
  },
  {
    id: "t-run-1",
    projectId: "p-busy",
    projectName: "Search",
    projectLifecycleStatus: "active",
    projectAccentColor: null,
    title: "Rebuild inverted index",
    description: "",
    prompt: "Rebuild index",
    status: "running",
    priority: 0,
    position: 1,
    executionMode: "prompt",
    configOptionsJson: "{}",
    useWorktree: false,
    sessionId: "s-search-1",
    attemptCount: 1,
    maxRetries: 1,
    createdAt: "2026-01-03T10:00:00Z",
    updatedAt: "2026-01-03T11:00:00Z",
  },
];

const sampleDiff: TaskDiffDetail = {
  taskId: "t-rev-1",
  branch: "task/idempotency",
  worktreePath: "C:\\payments\\.wt",
  summary: {
    filesChanged: 1,
    insertions: 12,
    deletions: 2,
    branch: "task/idempotency",
  },
  files: [
    {
      path: "src/webhook.ts",
      status: "modified",
      insertions: 12,
      deletions: 2,
      patch: "+const key = req.headers['idempotency-key'];",
    },
  ],
};

describe("MissionControlView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem("helix_mc_view_mode");
    localStorage.setItem("helix_mc_layout_mode", "list");
    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue(sampleRollup);
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue(sampleTasks);
    vi.mocked(api.getGlobalTaskQueueState).mockResolvedValue({
      globalPaused: false,
    });
    vi.mocked(api.pauseAllTaskQueues).mockResolvedValue({ globalPaused: true });
    vi.mocked(api.resumeAllTaskQueues).mockResolvedValue({
      globalPaused: false,
    });
    vi.mocked(api.respondPermission).mockResolvedValue(undefined);
    vi.mocked(api.resolvePermissionAction).mockResolvedValue(undefined);
    vi.mocked(api.listActionNeededItems).mockResolvedValue(null as never);
    vi.mocked(api.approveQueuedTask).mockResolvedValue(sampleTasks[0]);
    vi.mocked(api.getQueuedTaskDiff).mockResolvedValue(sampleDiff);
    vi.mocked(api.updateProjectTaskQueueConfig).mockResolvedValue({
      projectId: "p-busy",
      maxConcurrency: 1,
      autoStart: true,
      defaultUseWorktree: true,
      updatedAt: "2026-01-03T12:00:00Z",
    });
    vi.mocked(api.processTaskQueueNow).mockResolvedValue([]);
    vi.mocked(api.createQueuedTask).mockResolvedValue(sampleTasks[1]);
  });

  it("renders Needs You strip, groups projects by health state, and supports Quick Approve, Auto-run toggle, Quick Enqueue, and Table view", async () => {
    const user = userEvent.setup();
    const onOpenProject = vi.fn();
    const onOpenSession = vi.fn();
    const onCreateSession = vi.fn();

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={onOpenProject}
        onOpenSession={onOpenSession}
        onCreateSession={onCreateSession}
      />,
    );

    // Wait for Needs You strip to render
    const needsYou = await screen.findByTestId("mc-needs-you-strip");
    expect(within(needsYou).getByText("run_command")).toBeInTheDocument();
    expect(within(needsYou).getByText("Add idempotency key")).toBeInTheDocument();

    // Quick approve pending permission (via shared ActionNeededCard)
    const permCard = screen.getByTestId("mc-needs-you-perm-req-1");
    await user.click(within(permCard).getByRole("button", { name: /Quick Approve/i }));
    expect(api.resolvePermissionAction).toHaveBeenCalledWith("req-1", "allow_once");

    // Jump to active session from Needs You
    await user.click(within(permCard).getByRole("button", { name: "Jump" }));
    expect(onOpenSession).toHaveBeenCalledWith("s-pay-1", "p-attn");

    // Projects are grouped into Needs Attention -> Busy -> Idle -> Paused / Archived
    expect(screen.getByTestId("mc-section-needs-attention")).toHaveTextContent("Payments");
    expect(screen.getByTestId("mc-section-busy")).toHaveTextContent("Search");
    expect(screen.getByTestId("mc-section-idle")).toHaveTextContent("Docs");
    expect(screen.getByTestId("mc-section-paused-archived")).toHaveTextContent("Legacy");
    expect(screen.getByTestId("mc-project-card-p-busy")).toHaveAttribute(
      "data-mc-card-density",
      "rich",
    );
    expect(screen.getByTestId("mc-project-card-p-idle")).toHaveAttribute(
      "data-mc-card-density",
      "compact",
    );

    // Toggle Auto-run on Search project (visible because queuedTasksCount > 0)
    await user.click(
      screen.getByRole("switch", { name: "Auto-run queue for Search" }),
    );
    expect(api.updateProjectTaskQueueConfig).toHaveBeenCalledWith("p-busy", {
      autoStart: true,
    });

    // Quick enqueue input is hidden on compact idle cards until "+" is clicked
    expect(screen.queryByLabelText("Quick enqueue for Docs")).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Quick queue task in Docs" }),
    );
    const enqueueInput = screen.getByLabelText("Quick enqueue for Docs");
    await user.type(enqueueInput, "Update API reference docs");
    await user.click(screen.getByRole("button", { name: "Enqueue task in Docs" }));
    expect(api.createQueuedTask).toHaveBeenCalledWith({
      projectId: "p-idle",
      title: "Update API reference docs",
      prompt: "Update API reference docs",
    });

    // Toggle Cards -> Table view
    await user.click(screen.getByRole("button", { name: "Table view" }));
    expect(screen.getByTestId("mc-project-row-p-attn")).toBeInTheDocument();
    expect(localStorage.getItem("helix_mc_view_mode")).toBe("table");
  });

  it("renders cross-project Task Queue tab with global pause/resume and inline needs_review diff approval", async () => {
    const user = userEvent.setup();

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-needs-you-strip");

    // Switch to Task Queue sub-tab
    await user.click(screen.getByRole("tab", { name: /Task Queue/i }));
    expect(screen.getByTestId("mc-task-queue-tab")).toBeInTheDocument();
    expect(screen.getByTestId("mc-task-item-t-rev-1")).toHaveTextContent(
      "Add idempotency key",
    );
    expect(screen.getByTestId("mc-task-item-t-run-1")).toHaveTextContent(
      "Rebuild inverted index",
    );

    // Pause all queues globally
    vi.mocked(api.getGlobalTaskQueueState).mockResolvedValue({
      globalPaused: true,
    });
    await user.click(screen.getByRole("button", { name: /Pause All Queues/i }));
    expect(api.pauseAllTaskQueues).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByTestId("mc-global-paused-badge")).toBeInTheDocument();
    });

    // Inline diff review on needs_review task
    const revRow = screen.getByTestId("mc-task-item-t-rev-1");
    await user.click(within(revRow).getByRole("button", { name: /Review Diff/i }));
    expect(api.getQueuedTaskDiff).toHaveBeenCalledWith("t-rev-1");
    expect(await screen.findByText("src/webhook.ts")).toBeInTheDocument();

    // Approve needs_review task
    await user.click(within(revRow).getByRole("button", { name: /^Approve$/i }));
    expect(api.approveQueuedTask).toHaveBeenCalledWith("t-rev-1", false);

    // Dismiss needs_review task
    await user.click(
      within(revRow).getByRole("button", { name: /Dismiss Add idempotency key/i }),
    );
    expect(api.cancelQueuedTask).toHaveBeenCalledWith("t-rev-1");
  });

  it("exposes Issues / PRs in the card overflow menu on idle project cards and calls onOpenProjectIssues", async () => {
    const user = userEvent.setup();
    const onOpenProjectIssues = vi.fn();

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
        onOpenProjectIssues={onOpenProjectIssues}
      />,
    );

    const idleCard = await screen.findByTestId("mc-project-card-p-idle");
    await user.click(
      within(idleCard).getByRole("button", { name: "More actions for Docs" }),
    );
    const issuesMenuItem = within(idleCard).getByRole("menuitem", {
      name: /Issues \/ PRs/i,
    });
    await user.click(issuesMenuItem);
    expect(onOpenProjectIssues).toHaveBeenCalledWith("p-idle");
  });

  it("renders initialActionNeededItems immediately before listActionNeededItems resolves", () => {
    vi.mocked(api.listActionNeededItems).mockReturnValue(new Promise(() => {}));

    render(
      <MissionControlView
        projects={sampleProjects}
        initialActionNeededItems={[
          {
            id: "question:s-pay-1:m-1",
            kind: "pending_question",
            projectId: "p-attn",
            projectName: "Payments",
            projectAccentColor: null,
            sessionId: "s-pay-1",
            sessionTitle: "Fix Stripe webhook",
            title: "Cached question title",
            subtitle: "Waiting for your answer",
            createdAt: "2026-01-03T11:55:00Z",
            payload: { sessionId: "s-pay-1", messageId: "m-1", questions: {} },
          },
        ]}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    const needsYou = screen.getByTestId("mc-needs-you-strip");
    expect(within(needsYou).getByText("Cached question title")).toBeInTheDocument();
  });

  it("surfaces RPC errors in loadData without wiping previously loaded state", async () => {
    const user = userEvent.setup();
    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-needs-you-strip");
    expect(screen.getByTestId("mc-section-needs-attention")).toHaveTextContent(
      "Payments",
    );

    // Subsequent refresh fails on rollup RPC -> error alert appears, existing cards remain
    vi.mocked(api.getProjectActivityRollup).mockRejectedValueOnce(
      new Error("Backend unreachable"),
    );
    await user.click(
      screen.getByRole("button", { name: "Refresh Mission Control" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Backend unreachable",
    );
    expect(screen.getByTestId("mc-section-needs-attention")).toHaveTextContent(
      "Payments",
    );
  });

  it("disables Refresh button during subsequent manual refreshes and protects against out-of-order responses", async () => {
    const user = userEvent.setup();
    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-needs-you-strip");

    let resolveNext!: (v: ProjectActivitySummary[]) => void;
    vi.mocked(api.getProjectActivityRollup).mockReturnValueOnce(
      new Promise<ProjectActivitySummary[]>((r) => {
        resolveNext = r;
      }),
    );

    const refreshBtn = screen.getByRole("button", {
      name: "Refresh Mission Control",
    });
    await user.click(refreshBtn);
    expect(refreshBtn).toBeDisabled();

    await act(async () => {
      resolveNext(sampleRollup);
    });
    await waitFor(() => {
      expect(refreshBtn).not.toBeDisabled();
    });
  });

  it("syncs Needs You and rollup on inbox:updated and hides strip when last item is dismissed externally", async () => {
    let inboxHandler: (() => void) | null = null;
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () =>
        cb({ reason: "updated", projectId: "p-attn", sessionId: null });
      return () => {};
    });

    const onActionNeededChange = vi.fn();
    vi.mocked(api.listActionNeededItems).mockResolvedValue([
      {
        id: "perm:req-1",
        kind: "pending_permission",
        projectId: "p-attn",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-pay-1",
        sessionTitle: "Fix Stripe webhook",
        title: "run_command",
        subtitle: "Tool permission requested",
        createdAt: "2026-01-03T12:00:00Z",
        payload: {
          requestId: "req-1",
          sessionId: "s-pay-1",
          toolName: "run_command",
        },
      },
    ]);

    render(
      <MissionControlView
        projects={sampleProjects}
        onActionNeededChange={onActionNeededChange}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-needs-you-strip");
    expect(onActionNeededChange).toHaveBeenCalled();

    // External dismissal hides the last Needs You item and collapses the strip
    await act(async () => {
      saveDismissedActionItemIds(new Set(["perm:req-1"]));
    });
    expect(
      screen.queryByTestId("mc-needs-you-strip"),
    ).not.toBeInTheDocument();

    // inbox:updated refreshes both actionNeeded and rollup
    vi.mocked(api.listActionNeededItems).mockResolvedValueOnce([]);
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(api.getProjectActivityRollup).toHaveBeenCalledTimes(2);
    expect(onActionNeededChange).toHaveBeenLastCalledWith([]);
  });

  it("opens directly to filtered Task Queue when initialTab and initialTaskProjectFilter are provided", async () => {
    render(
      <MissionControlView
        projects={sampleProjects}
        initialTab="task_queue"
        initialTaskStatusFilter="needs_review"
        initialTaskProjectFilter="p-attn"
        navigationNonce={1}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("mc-task-queue-tab")).toBeInTheDocument();
    expect(await screen.findByTestId("mc-task-item-t-rev-1")).toBeInTheDocument();
    expect(screen.queryByTestId("mc-task-item-t-run-1")).not.toBeInTheDocument();
  });

  it("renders clickable question & teamwork rows on project cards and moves project to Idle when all items are dismissed", async () => {
    const onOpenSession = vi.fn();
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue([
      {
        projectId: "p-attn",
        lifecycleStatus: "active",
        pinned: false,
        groupName: null,
        sortOrder: 0,
        accentColor: null,
        runningSessionsCount: 0,
        runningTasksCount: 0,
        queuedTasksCount: 0,
        needsReviewTasksCount: 0,
        pendingPermissionsCount: 0,
        pendingQuestionsCount: 1,
        blockedTeamworkCount: 1,
        actionNotificationsCount: 0,
        needsAttentionCount: 2,
        lastActivityAt: "2026-01-03T12:00:00Z",
        autoStart: false,
        maxConcurrency: 1,
        healthState: "needs_you",
        activeSessions: [],
        runningTasks: [],
        needsReviewTasks: [],
        pendingPermissions: [],
      },
    ]);
    vi.mocked(api.listActionNeededItems).mockResolvedValue([
      {
        id: "question:s-q1:m-1",
        kind: "pending_question",
        projectId: "p-attn",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-q1",
        sessionTitle: "Grill Me Session",
        title: "Which transport?",
        subtitle: "Waiting for your answer",
        createdAt: "2026-01-03T12:00:00Z",
        payload: { sessionId: "s-q1", messageId: "m-1", questions: {} },
      },
      {
        id: "teamwork:run:r-1",
        kind: "teamwork_blocked",
        projectId: "p-attn",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-tw1",
        sessionTitle: "Teamwork Planning",
        title: "Teamwork failed",
        subtitle: "Planner produced no tasks",
        createdAt: "2026-01-02T12:00:00Z",
        payload: { runId: "r-1", sessionId: "s-tw1", runStatus: "failed" },
      },
    ]);

    render(
      <MissionControlView
        projects={[sampleProjects[0]]}
        onOpenProject={vi.fn()}
        onOpenSession={onOpenSession}
        onCreateSession={vi.fn()}
      />,
    );

    const questionBtn = await screen.findByTestId(
      "mc-card-attention-p-attn-pending_question",
    );
    const teamworkBtn = screen.getByTestId(
      "mc-card-attention-p-attn-teamwork_blocked",
    );
    expect(screen.getByTestId("mc-section-needs-attention")).toHaveTextContent(
      "Payments",
    );
    expect(screen.getByTestId("mc-project-card-p-attn")).toHaveAttribute(
      "data-mc-card-density",
      "rich",
    );

    fireEvent.click(questionBtn);
    expect(onOpenSession).toHaveBeenCalledWith("s-q1", "p-attn");

    fireEvent.click(teamworkBtn);
    expect(onOpenSession).toHaveBeenCalledWith("s-tw1", "p-attn");

    // Dismiss both items -> Needs You strip disappears AND project transitions to Idle compact tile
    await act(async () => {
      saveDismissedActionItemIds(
        new Set(["question:s-q1:m-1", "teamwork:run:r-1"]),
      );
    });

    expect(
      screen.queryByTestId("mc-needs-you-strip"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("mc-section-idle")).toHaveTextContent("Payments");
    expect(screen.getByTestId("mc-project-card-p-attn")).toHaveAttribute(
      "data-mc-card-density",
      "compact",
    );
    expect(
      screen.queryByTestId("mc-card-attention-p-attn-pending_question"),
    ).not.toBeInTheDocument();
  });

  it("shows active Teamwork runs under Busy (not Needs Attention) and nests child subtask sessions under their parent in Cards and Table views", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    const teamworkRollup: ProjectActivitySummary[] = [
      {
        projectId: "p-busy",
        lifecycleStatus: "active",
        pinned: false,
        groupName: "Work",
        sortOrder: 0,
        accentColor: null,
        runningSessionsCount: 3,
        runningTasksCount: 0,
        queuedTasksCount: 0,
        needsReviewTasksCount: 0,
        pendingPermissionsCount: 0,
        pendingQuestionsCount: 0,
        blockedTeamworkCount: 0,
        actionNotificationsCount: 0,
        needsAttentionCount: 0,
        lastActivityAt: "2026-01-03T12:00:00Z",
        autoStart: true,
        maxConcurrency: 2,
        healthState: "busy",
        activeSessions: [
          {
            sessionId: "s-tw-parent",
            title: "Ship Mission Control improvements",
            isTeamwork: true,
            hasPendingPermission: false,
            parentSessionId: null,
            teamworkRunId: "run-44",
            teamworkRunStatus: "running",
            teamworkTaskKey: null,
            teamworkRole: null,
            teamworkTaskStatus: null,
          },
          {
            sessionId: "s-tw-child-1",
            title: "Fix backend rollup",
            isTeamwork: true,
            hasPendingPermission: false,
            parentSessionId: "s-tw-parent",
            teamworkRunId: "run-44",
            teamworkRunStatus: "running",
            teamworkTaskKey: "T1",
            teamworkRole: "backend_engineer",
            teamworkTaskStatus: "in_progress",
          },
          {
            sessionId: "s-tw-child-2",
            title: "Update Mission Control UI",
            isTeamwork: true,
            hasPendingPermission: false,
            parentSessionId: "s-tw-parent",
            teamworkRunId: "run-44",
            teamworkRunStatus: "running",
            teamworkTaskKey: "T2",
            teamworkRole: "frontend_engineer",
            teamworkTaskStatus: "in_progress",
          },
        ],
        runningTasks: [],
        needsReviewTasks: [],
        pendingPermissions: [],
      },
    ];

    vi.mocked(api.getProjectActivityRollup).mockResolvedValue(teamworkRollup);
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([]);
    vi.mocked(api.listActionNeededItems).mockResolvedValue([]);

    render(
      <MissionControlView
        projects={[sampleProjects[1]]}
        onOpenProject={vi.fn()}
        onOpenSession={onOpenSession}
        onCreateSession={vi.fn()}
      />,
    );

    // Project is classified under Busy, NOT Needs Attention / Needs You
    const busySection = await screen.findByTestId("mc-section-busy");
    expect(within(busySection).getByText("Search")).toBeInTheDocument();
    expect(
      screen.queryByTestId("mc-section-needs-attention"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("mc-needs-you-strip")).not.toBeInTheDocument();
    expect(screen.getByTestId("mc-section-busy")).toHaveTextContent("Search");
    expect(screen.getByTestId("mc-project-card-p-busy")).toHaveAttribute(
      "data-mc-card-density",
      "rich",
    );
    expect(screen.queryByTestId("mc-status-pill-p-busy")).not.toBeInTheDocument();
    expect(
      screen.getByTestId("mc-teamwork-status-s-tw-parent"),
    ).toHaveTextContent("Running");

    // Child subtasks are nested inside the parent Teamwork session group, not flat siblings
    const parentGroup = screen.getByTestId("mc-session-group-s-tw-parent");
    expect(
      screen.queryByTestId("mc-session-group-s-tw-child-1"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("mc-session-group-s-tw-child-2"),
    ).not.toBeInTheDocument();

    const nestedChildren = within(parentGroup).getByTestId(
      "mc-session-children-s-tw-parent",
    );
    const child1Btn = within(nestedChildren).getByTestId(
      "mc-subtask-session-s-tw-child-1",
    );
    const child2Btn = within(nestedChildren).getByTestId(
      "mc-subtask-session-s-tw-child-2",
    );
    expect(child1Btn).toHaveTextContent("T1");
    expect(child1Btn).toHaveTextContent("Fix backend rollup");
    expect(child2Btn).toHaveTextContent("T2");
    expect(child2Btn).toHaveTextContent("Update Mission Control UI");

    // Clicking parent and nested child opens the respective sessions
    await user.click(
      within(parentGroup).getByTestId("mc-active-session-s-tw-parent"),
    );
    expect(onOpenSession).toHaveBeenCalledWith("s-tw-parent", "p-busy");

    await user.click(child1Btn);
    expect(onOpenSession).toHaveBeenCalledWith("s-tw-child-1", "p-busy");

    // Table view also visually nests subtasks under their parent Teamwork session
    await user.click(screen.getByRole("button", { name: "Table view" }));
    const tableRow = screen.getByTestId("mc-project-row-p-busy");
    expect(
      within(tableRow).getByTestId("mc-table-session-s-tw-parent"),
    ).toHaveTextContent("Ship Mission Control improvements");
    const tableChildren = within(tableRow).getByTestId(
      "mc-table-session-children-s-tw-parent",
    );
    const tableChild2 = within(tableChildren).getByTestId(
      "mc-table-subtask-s-tw-child-2",
    );
    expect(tableChild2).toHaveTextContent("T2");
    expect(tableChild2).toHaveTextContent("Update Mission Control UI");
    await user.click(tableChild2);
    expect(onOpenSession).toHaveBeenCalledWith("s-tw-child-2", "p-busy");
  });

  it("sorts idle cards by recency, disambiguates hyphenated monograms, and polishes Table view columns", async () => {
    const user = userEvent.setup();

    expect(projectMonogram("helix-acp").initials).toBe("HA");
    expect(projectMonogram("Health").initials).toBe("HE");
    expect(projectMonogram("SKYWARD SALVAGE").initials).toBe("SS");

    const idleProjects: Project[] = [
      {
        ...sampleProjects[2],
        id: "p-older",
        name: "SKYWARD SALVAGE",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        ...sampleProjects[2],
        id: "p-recent",
        name: "Health",
        updated_at: "2026-01-05T12:00:00Z",
      },
    ];
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue([
      {
        ...sampleRollup[2],
        projectId: "p-older",
        lastActivityAt: "2026-01-01T00:00:00Z",
        queuedTasksCount: 0,
        autoStart: false,
      },
      {
        ...sampleRollup[2],
        projectId: "p-recent",
        lastActivityAt: "2026-01-05T12:00:00Z",
        queuedTasksCount: 0,
        autoStart: false,
      },
    ]);

    render(
      <MissionControlView
        projects={idleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    const idleSection = await screen.findByTestId("mc-section-idle");
    const cards = within(idleSection).getAllByTestId(/^mc-project-card-/);
    expect(cards[0]).toHaveAttribute("data-testid", "mc-project-card-p-recent");
    expect(cards[1]).toHaveAttribute("data-testid", "mc-project-card-p-older");

    // Table view replaces redundant Status with Last Active and disables Start Queue when 0 queued
    await user.click(screen.getByRole("button", { name: "Table view" }));
    expect(screen.getByText("Last Active")).toBeInTheDocument();
    expect(screen.queryByText("Status")).not.toBeInTheDocument();
    const recentRow = screen.getByTestId("mc-project-row-p-recent");
    expect(
      within(recentRow).getByRole("button", { name: /Start Queue/i }),
    ).toBeDisabled();
  });

  it("does not drop getProjectActivityRollup when inbox:updated arrives within 25ms after project:activity_updated", async () => {
    let activityHandler: ((summary: ProjectActivitySummary) => void) | null =
      null;
    let inboxHandler: ((event?: never) => void) | null = null;
    vi.mocked(api.onProjectActivityUpdated).mockImplementation(async (cb) => {
      activityHandler = cb;
      return () => {};
    });
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () => cb({ reason: "test", projectId: null, sessionId: null });
      return () => {};
    });

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-project-card-p-attn");
    expect(api.getProjectActivityRollup).toHaveBeenCalledTimes(1);

    // First emit project:activity_updated (starts 25ms timer with includeRollup=false),
    // then immediately emit inbox:updated (requires includeRollup=true).
    await act(async () => {
      activityHandler?.(sampleRollup[1]);
      inboxHandler?.();
    });

    await waitFor(() => {
      expect(api.getProjectActivityRollup).toHaveBeenCalledTimes(2);
    });
  });

  it("reconciles Needs You strip and Task Queue tab on task-queue-updated (e.g. external PR merge)", async () => {
    let taskQueueHandler: (() => void) | null = null;
    vi.mocked(backendListen).mockImplementation(async (eventName, cb) => {
      if (eventName === "task-queue-updated") {
        taskQueueHandler = cb as () => void;
      }
      return () => {};
    });

    vi.mocked(api.listActionNeededItems).mockResolvedValue([
      {
        id: "task_review:t-rev-1",
        kind: "task_needs_review",
        projectId: "p-attn",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-rev-1",
        sessionTitle: "Fix invoice totals",
        title: "Fix invoice totals",
        subtitle: "task/invoice-fix · Needs review",
        createdAt: "2026-01-03T12:00:00Z",
        payload: {
          taskId: "t-rev-1",
          title: "Fix invoice totals",
          sessionId: "s-rev-1",
          worktreeBranch: "task/invoice-fix",
          prUrl: null,
        },
      },
    ]);

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    expect(
      await screen.findByTestId("mc-needs-you-review-t-rev-1"),
    ).toBeInTheDocument();

    // External PR merge reconciles t-rev-1 -> done and emits task-queue-updated
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([
      { ...sampleTasks[0], status: "done" },
      sampleTasks[1],
    ]);
    vi.mocked(api.listActionNeededItems).mockResolvedValue([]);
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue([
      {
        ...sampleRollup[0],
        needsReviewTasksCount: 0,
        pendingPermissionsCount: 0,
        needsAttentionCount: 0,
        needsReviewTasks: [],
        pendingPermissions: [],
        healthState: "idle",
      },
      sampleRollup[1],
      sampleRollup[2],
    ]);

    await act(async () => {
      taskQueueHandler?.();
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("mc-needs-you-review-t-rev-1"),
      ).not.toBeInTheDocument();
    });
  });

  it("provides accessible Cancel button on queued/running tasks in Task Queue tab and removes cancelled task", async () => {
    const user = userEvent.setup();
    vi.mocked(api.cancelQueuedTask).mockResolvedValue({
      ...sampleTasks[1],
      status: "cancelled",
    } as never);

    render(
      <MissionControlView
        projects={sampleProjects}
        initialTab="task_queue"
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-task-item-t-run-1");
    const cancelBtn = screen.getByRole("button", {
      name: "Cancel Rebuild inverted index",
    });

    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([
      sampleTasks[0],
      { ...sampleTasks[1], status: "cancelled" },
    ]);

    await user.click(cancelBtn);
    expect(api.cancelQueuedTask).toHaveBeenCalledWith("t-run-1");
    await waitFor(() => {
      expect(screen.queryByTestId("mc-task-item-t-run-1")).not.toBeInTheDocument();
    });
  });

  it("immediately moves a project to Paused / Archived when its lifecycle_status prop changes before project:activity_updated arrives", async () => {
    const { rerender } = render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    const attnSection = await screen.findByTestId("mc-section-needs-attention");
    expect(within(attnSection).getByText("Payments")).toBeInTheDocument();

    // Pause p-attn via prop update without emitting project:activity_updated
    const pausedProjects = sampleProjects.map((p) =>
      p.id === "p-attn" ? { ...p, lifecycle_status: "paused" as const } : p,
    );
    rerender(
      <MissionControlView
        projects={pausedProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    const pausedSection = await screen.findByTestId(
      "mc-section-paused-archived",
    );
    expect(within(pausedSection).getByText("Payments")).toBeInTheDocument();
    expect(
      screen.queryByTestId("mc-section-needs-attention"),
    ).not.toBeInTheDocument();

    // Archive p-attn
    const archivedProjects = sampleProjects.map((p) =>
      p.id === "p-attn" ? { ...p, lifecycle_status: "archived" as const } : p,
    );
    rerender(
      <MissionControlView
        projects={archivedProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );
    expect(
      within(screen.getByTestId("mc-section-paused-archived")).getByText(
        "Payments",
      ),
    ).toBeInTheDocument();
  });

  it("refreshes Mission Control data on ws-reconnected", async () => {
    let reconnectHandler: (() => void) | null = null;
    vi.mocked(backendListen).mockImplementation(async (eventName, cb) => {
      if (eventName === "ws-reconnected") {
        reconnectHandler = cb as () => void;
      }
      return () => {};
    });

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    await screen.findByTestId("mc-project-card-p-attn");
    expect(api.getProjectActivityRollup).toHaveBeenCalledTimes(1);
    expect(api.listAllQueuedTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      reconnectHandler?.();
    });

    await waitFor(() => {
      expect(api.getProjectActivityRollup).toHaveBeenCalledTimes(2);
      expect(api.listAllQueuedTasks).toHaveBeenCalledTimes(2);
    });
  });

  it("clears blocked Teamwork item from Needs You and transitions project from Needs Attention to Busy then Idle on live events", async () => {
    let activityHandler: ((summary: ProjectActivitySummary) => void) | null =
      null;
    let inboxHandler: ((event?: never) => void) | null = null;
    vi.mocked(api.onProjectActivityUpdated).mockImplementation(async (cb) => {
      activityHandler = cb;
      return () => {};
    });
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () => cb({ reason: "test", projectId: null, sessionId: null });
      return () => {};
    });

    vi.mocked(api.listActionNeededItems).mockResolvedValue([
      {
        id: "teamwork:t-tw-1",
        kind: "teamwork_blocked",
        projectId: "p-attn",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-tw-1",
        sessionTitle: "Ship Billing",
        title: "Worker T1 failed",
        subtitle: "Tests failed",
        createdAt: "2026-01-03T12:00:00Z",
        payload: {
          runId: "run-1",
          taskId: "t-tw-1",
          taskKey: "T1",
          role: "backend_engineer",
          taskStatus: "failed",
          runStatus: "paused",
          sessionId: "s-tw-1",
          canRetry: true,
          canResume: true,
        },
      },
    ]);

    render(
      <MissionControlView
        projects={[sampleProjects[0]]}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    expect(
      await screen.findByTestId("mc-needs-you-item-teamwork:t-tw-1"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("mc-section-needs-attention")).getByText(
        "Payments",
      ),
    ).toBeInTheDocument();

    // Teamwork task retried -> running (busy), Needs You clears
    const busySummary: ProjectActivitySummary = {
      ...sampleRollup[0],
      runningSessionsCount: 1,
      needsReviewTasksCount: 0,
      pendingPermissionsCount: 0,
      blockedTeamworkCount: 0,
      needsAttentionCount: 0,
      needsReviewTasks: [],
      pendingPermissions: [],
      healthState: "busy",
    };
    vi.mocked(api.listActionNeededItems).mockResolvedValue([]);
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue([busySummary]);

    await act(async () => {
      activityHandler?.(busySummary);
      inboxHandler?.();
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("mc-needs-you-item-teamwork:t-tw-1"),
      ).not.toBeInTheDocument();
      expect(
        within(screen.getByTestId("mc-section-busy")).getByText("Payments"),
      ).toBeInTheDocument();
    });

    // Teamwork run completes -> idle
    const idleSummary: ProjectActivitySummary = {
      ...busySummary,
      runningSessionsCount: 0,
      healthState: "idle",
    };
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue([idleSummary]);

    await act(async () => {
      activityHandler?.(idleSummary);
    });

    await waitFor(() => {
      expect(
        within(screen.getByTestId("mc-section-idle")).getByText("Payments"),
      ).toBeInTheDocument();
    });
  });

  it("shows green N ready pill next to Active now, compact Ready workstream rows, and NEEDS YOU elevation for Captain milestones", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    const milestoneItem: ActionNeededItem = {
      id: "notif:cap-ms-mc",
      kind: "agent_notification",
      projectId: "p-attn",
      projectName: "Payments",
      projectAccentColor: "#f59e0b",
      sessionId: "cap-sess-pay",
      sessionTitle: "Payments Captain",
      title: "Checkout PR ready to merge",
      subtitle: null,
      createdAt: "2026-12-25T12:00:00Z",
      payload: {
        notificationId: "cap-ms-mc",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "Checkout PR ready to merge",
        body: "All tests pass on feat/checkout-v2.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-sess-pay",
          needsAttention: true,
        }),
      },
    };

    const rollupWithReady: ProjectActivitySummary[] = [
      {
        ...sampleRollup[0],
        needsReviewTasksCount: 0,
        pendingPermissionsCount: 0,
        actionNotificationsCount: 1,
        needsAttentionCount: 1,
        needsReviewTasks: [],
        pendingPermissions: [],
        healthState: "needs_you",
        readyWorkstreamsCount: 1,
        readyWorkstreams: [
          {
            sessionId: "ws-ready-1",
            parentSessionId: "cap-sess-pay",
            title: "Checkout v2 migration",
            worktreeBranch: "feat/checkout-v2",
            worktreePath: "/repo/.worktrees/checkout-v2",
            updatedAt: "2026-12-25T11:55:00Z",
          },
        ],
      },
      {
        ...sampleRollup[1],
        readyWorkstreamsCount: 2,
        readyWorkstreams: [
          {
            sessionId: "ws-ready-2",
            parentSessionId: "cap-sess-search",
            title: "Vector index compaction",
            worktreeBranch: "feat/vector-compact",
            worktreePath: "/repo/.worktrees/vector-compact",
            updatedAt: "2026-12-25T11:50:00Z",
          },
          {
            sessionId: "ws-ready-3",
            parentSessionId: "cap-sess-search",
            title: "Query benchmark cleanup",
            worktreeBranch: null,
            worktreePath: null,
            updatedAt: "2026-12-25T11:40:00Z",
          },
        ],
      },
    ];

    vi.mocked(api.getProjectActivityRollup).mockResolvedValue(rollupWithReady);
    vi.mocked(api.listActionNeededItems).mockResolvedValue([milestoneItem]);

    render(
      <MissionControlView
        projects={[sampleProjects[0], sampleProjects[1]]}
        onOpenProject={vi.fn()}
        onOpenSession={onOpenSession}
        onCreateSession={vi.fn()}
      />,
    );

    // NEEDS YOU elevation renders the Captain milestone card with green Milestone badge
    const needsYouCard = await screen.findByTestId(
      "mc-needs-you-item-notif:cap-ms-mc",
    );
    expect(within(needsYouCard).getByText("Milestone")).toBeInTheDocument();
    expect(
      within(screen.getByTestId("mc-section-needs-attention")).getByText(
        "Payments",
      ),
    ).toBeInTheDocument();

    // Busy project shows green "2 ready" pill next to Active now and compact Ready workstream rows
    const busyCard = screen.getByTestId("mc-project-card-p-busy");
    expect(within(busyCard).getByTestId("mc-ready-pill-p-busy")).toHaveTextContent(
      "2 ready",
    );
    const readyRow = within(busyCard).getByTestId(
      "mc-ready-workstream-ws-ready-2",
    );
    expect(within(readyRow).getByText("Vector index compaction")).toBeInTheDocument();
    expect(within(readyRow).getByText("feat/vector-compact")).toBeInTheDocument();
    expect(within(readyRow).getByText("Ready")).toBeInTheDocument();

    // Clicking a Ready workstream row opens that session
    await user.click(readyRow);
    expect(onOpenSession).toHaveBeenCalledWith("ws-ready-2", "p-busy");
  });

  it("displays queued workstreams with Force Start and Cancel actions in Mission Control", async () => {
    const queuedRollup: ProjectActivitySummary[] = [
      {
        ...sampleRollup[1],
        queuedWorkstreamsCount: 1,
        activeSessions: [
          {
            sessionId: "s-queued-mc",
            title: "Build search index migration",
            isTeamwork: false,
            hasPendingPermission: false,
            isQueued: true,
            queueItemId: "q-mc-1",
            queuePosition: 2,
            queueReason: "ram_pressure",
            queueReasonDetail: "RAM usage 89% >= 85% guard",
          },
        ],
      },
    ];

    vi.mocked(api.getProjectActivityRollup).mockResolvedValue(queuedRollup);
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([]);
    vi.mocked(api.listActionNeededItems).mockResolvedValue([]);
    vi.mocked(api.getGlobalTaskQueueState).mockResolvedValue({
      globalPaused: false,
    });
    vi.mocked(api.forceStartQueuedWorkstream).mockResolvedValue({
      queueItemId: "q-mc-1",
      sessionId: "s-queued-mc",
      action: "force_started",
      ok: true,
    });
    vi.mocked(api.cancelQueuedWorkstream).mockResolvedValue({
      queueItemId: "q-mc-1",
      sessionId: "s-queued-mc",
      action: "cancelled",
      ok: true,
    });

    const user = userEvent.setup();
    render(
      <MissionControlView
        projects={[sampleProjects[1]]}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    expect(
      await screen.findByText(/Queued · waiting for resources/i),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("mc-queued-workstreams-count-p-busy"),
    ).toHaveTextContent("1 queued");

    await user.click(screen.getByTestId("mc-queued-force-start-s-queued-mc"));
    await waitFor(() => {
      expect(api.forceStartQueuedWorkstream).toHaveBeenCalledWith(
        "s-queued-mc",
      );
    });

    await user.click(screen.getByTestId("mc-queued-cancel-s-queued-mc"));
    await waitFor(() => {
      expect(api.cancelQueuedWorkstream).toHaveBeenCalledWith("s-queued-mc");
    });
  });

  it("uses mobile-safe wrapping headers, touch-visible idle card actions, and wrapping task queue actions", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue(sampleRollup);
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([
      {
        ...sampleTasks[0],
        id: "qt-mobile-1",
        title: "Add mobile responsive nav",
        worktreeBranch: "fix/mobile-nav",
      },
    ]);
    vi.mocked(api.listActionNeededItems).mockResolvedValue([]);
    vi.mocked(api.getGlobalTaskQueueState).mockResolvedValue({
      globalPaused: true,
    });

    const { container } = render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
        onOpenCreateProject={vi.fn()}
      />,
    );

    const projectsTab = await screen.findByRole("tab", { name: /Projects \(4\)/i });
    const taskQueueTab = screen.getByRole("tab", { name: /Task Queue/i });
    expect(projectsTab.className).toContain("whitespace-nowrap");
    expect(taskQueueTab.className).toContain("whitespace-nowrap");

    const header = container.querySelector("header");
    expect(header?.className).toContain("px-3");
    expect(header?.className).toContain("flex-wrap");

    // Idle compact card quick actions remain visible on mobile (hover-reveal only at sm+)
    const idleCard = screen.getByTestId("mc-project-card-p-idle");
    const newChatBtn = within(idleCard).getByRole("button", {
      name: "New chat in Docs",
    });
    expect(newChatBtn.parentElement?.className).toContain("opacity-100");
    expect(newChatBtn.parentElement?.className).toContain("sm:opacity-0");

    // Switch to Task Queue tab and verify multi-button action row wraps cleanly on narrow viewports
    await user.click(taskQueueTab);
    const taskItem = await screen.findByTestId("mc-task-item-qt-mobile-1");
    const approveBtn = within(taskItem).getByRole("button", {
      name: /^Approve$/i,
    });
    expect(approveBtn.parentElement?.className).toContain("flex-wrap");
  });

  it("persists Needs You dismissals via dismissInboxActionItem and hydrates backend dismissed IDs on inbox:updated", async () => {
    const user = userEvent.setup();
    let inboxHandler: (() => void) | null = null;
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () =>
        cb({
          reason: "action_item_dismissed",
          projectId: null,
          sessionId: null,
        });
      return () => {};
    });
    vi.mocked(api.listDismissedInboxActionItems).mockResolvedValue([]);
    vi.mocked(api.dismissInboxActionItem).mockResolvedValue(["perm:req-1"]);
    vi.mocked(api.listActionNeededItems).mockResolvedValue([
      {
        id: "perm:req-1",
        kind: "pending_permission",
        projectId: "p-attn",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-pay-1",
        sessionTitle: "Fix Stripe webhook",
        title: "run_command",
        subtitle: "Tool permission requested",
        createdAt: "2026-01-03T12:00:00Z",
        payload: {
          requestId: "req-1",
          sessionId: "s-pay-1",
          toolName: "run_command",
        },
      },
    ]);

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    const card = await screen.findByTestId("mc-needs-you-perm-req-1");
    await user.click(within(card).getByRole("button", { name: /^Dismiss /i }));

    // Optimistically hidden and persisted to backend
    expect(
      screen.queryByTestId("mc-needs-you-strip"),
    ).not.toBeInTheDocument();
    expect(api.dismissInboxActionItem).toHaveBeenCalledWith("perm:req-1");

    // On inbox:updated with backend restore, listDismissedInboxActionItems clears localStorage and item reappears
    vi.mocked(api.listDismissedInboxActionItems).mockResolvedValueOnce([]);
    vi.mocked(api.listActionNeededItems).mockResolvedValueOnce([
      {
        id: "perm:req-1",
        kind: "pending_permission",
        projectId: "p-attn",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-pay-1",
        sessionTitle: "Fix Stripe webhook",
        title: "run_command",
        subtitle: "Tool permission requested",
        createdAt: "2026-01-03T12:00:00Z",
        payload: {
          requestId: "req-1",
          sessionId: "s-pay-1",
          toolName: "run_command",
        },
      },
    ]);
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(
      await screen.findByTestId("mc-needs-you-perm-req-1"),
    ).toBeInTheDocument();
    expect(Array.from(loadDismissedActionItemIds())).toEqual([]);
  });

  it("defaults to Board view when no saved localStorage preference exists and respects saved List preference", async () => {
    const user = userEvent.setup();
    localStorage.removeItem("helix_mc_layout_mode");

    const { unmount } = render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    const toggleGroup = screen.getByTestId("mc-layout-toggle");
    const buttons = within(toggleGroup).getAllByRole("button");
    expect(buttons[0]).toHaveAttribute("data-testid", "mc-layout-toggle-board");
    expect(buttons[1]).toHaveAttribute("data-testid", "mc-layout-toggle-list");
    expect(buttons[0]).toHaveAttribute("aria-pressed", "true");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "false");
    expect(await screen.findByTestId("mc-kanban-board")).toBeInTheDocument();

    // Switching to List persists preference in localStorage
    await user.click(buttons[1]);
    expect(localStorage.getItem("helix_mc_layout_mode")).toBe("list");
    expect(screen.queryByTestId("mc-kanban-board")).not.toBeInTheDocument();
    expect(screen.getByTestId("mc-section-needs-attention")).toBeInTheDocument();

    // Remount respects persisted "list" preference
    unmount();
    render(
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
  });

  it("collapses project & task-queue filter toolbars behind the mobile toggle on < md while keeping desktop md:flex intact", async () => {
    const user = userEvent.setup();
    localStorage.setItem("helix_mc_layout_mode", "list");

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
        onOpenCreateProject={vi.fn()}
      />,
    );

    const filterBar = await screen.findByTestId("mc-projects-filter-bar");
    const toggleBtn = screen.getByTestId("mc-mobile-filter-toggle");
    const projectsCount = screen.getByTestId("mc-projects-tab-count");
    expect(projectsCount.className).toContain("hidden");
    expect(projectsCount.className).toContain("sm:inline");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(filterBar.className).toContain("hidden");
    expect(filterBar.className).toContain("md:flex");

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(filterBar.className).not.toContain("hidden");
    expect(filterBar.className).toContain("flex");

    // Switch to Task Queue and verify mobile controls toggle cleanly
    await user.click(screen.getByRole("tab", { name: /Task Queue/i }));
    const tqControls = await screen.findByTestId("mc-task-queue-mobile-controls");
    expect(tqControls.className).toContain("flex");

    await user.click(screen.getByTestId("mc-mobile-filter-toggle"));
    expect(tqControls.className).toContain("hidden");
    expect(tqControls.className).toContain("md:flex");
  });

  it("displays target remote worker badge on queued remote workstreams in Card and Table views", async () => {
    const user = userEvent.setup();
    localStorage.setItem("helix_mc_layout_mode", "list");
    vi.mocked(api.getProjectActivityRollup).mockResolvedValue([
      {
        ...sampleRollup[0],
        projectId: "p-attn",
        runningSessionsCount: 0,
        queuedWorkstreamsCount: 1,
        pendingPermissionsCount: 0,
        needsAttentionCount: 0,
        runningTasksCount: 0,
        queuedTasksCount: 0,
        needsReviewTasksCount: 0,
        activeSessions: [
          {
            sessionId: "sess-remote-q1",
            title: "Run Linux integration suite",
            isTeamwork: false,
            hasPendingPermission: false,
            isQueued: true,
            queueItemId: "q-remote-1",
            queuePosition: 1,
            queueReason: "ram_pressure",
            queueReasonDetail: "RAM usage 88% >= 85% guard on Linux VM",
            workerNodeId: "node-linux",
            workerNodeName: "Linux VM",
          },
        ],
        pendingPermissions: [],
        readyWorkstreams: [],
        lastActivityAt: "2026-12-27T14:55:00Z",
      },
    ]);

    render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    const cardBadge = await screen.findByTestId(
      "mc-queued-worker-badge-sess-remote-q1",
    );
    expect(cardBadge).toHaveTextContent("Linux VM");
    expect(
      screen.getByText(/Queued · waiting for Linux VM \(#1\)/i),
    ).toBeInTheDocument();

    // Switch to Table view and verify remote worker badge renders there too
    await user.click(screen.getByRole("button", { name: /table/i }));
    const tableBadge = await screen.findByTestId(
      "mc-table-queued-worker-badge-sess-remote-q1",
    );
    expect(tableBadge).toHaveTextContent("Linux VM");
  });

  it("live-refreshes the 4-column Workstream Board on lifecycle events without unmounting", async () => {
    localStorage.setItem("helix_mc_layout_mode", "board");
    const listeners = new Map<string, Array<(event: { payload: unknown }) => void>>();
    const unlistenSpies: Array<ReturnType<typeof vi.fn>> = [];

    vi.mocked(backendListen).mockImplementation(async (eventName, cb) => {
      const existing = listeners.get(eventName) ?? [];
      existing.push(cb as (event: { payload: unknown }) => void);
      listeners.set(eventName, existing);
      const unlisten = vi.fn();
      unlistenSpies.push(unlisten);
      return unlisten;
    });

    const emit = (eventName: string, payload: unknown = {}) => {
      for (const cb of listeners.get(eventName) ?? []) {
        cb({ payload });
      }
    };

    const baseWs = {
      sessionId: "ws-live-1",
      title: "Fix live board refresh",
      projectId: "p-attn",
      projectName: "Payments",
      projectAccentColor: "#3b82f6",
      parentSessionId: "cap-1",
      agentConnectionId: "agent-1",
      worktreePath: null,
      worktreeBranch: "fix/board-live",
      isRunning: false,
      hasPendingPermission: false,
      hasPendingQuestion: false,
      state: "idle" as const,
      workstreamStatus: null,
      dismissedAt: null,
      isQueued: true,
      isTeamwork: false,
      lastMessagePreview: null,
      teamworkStatus: null,
      teamworkRunId: null,
      teamworkRunStatus: null,
      teamworkCompletedTasks: null,
      teamworkTotalTasks: null,
      prUrl: null,
      prState: null,
      createdAt: "2026-12-27T15:00:00Z",
      updatedAt: "2026-12-27T15:00:00Z",
    };

    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([]);
    vi.mocked(api.listAllWorkstreams).mockResolvedValue([baseWs]);

    const { unmount } = render(
      <MissionControlView
        projects={sampleProjects}
        onOpenProject={vi.fn()}
        onOpenSession={vi.fn()}
        onCreateSession={vi.fn()}
      />,
    );

    // Initially in Queued column
    const queuedCard = await screen.findByTestId("mc-kanban-card-ws-live-1");
    expect(queuedCard).toHaveAttribute("data-kanban-column", "queued");
    expect(screen.getByTestId("mc-kanban-count-queued")).toHaveTextContent("1");
    expect(screen.getByTestId("mc-kanban-count-in_progress")).toHaveTextContent("0");

    // 1) Workstream starts running via prompt-update delta -> moves to In Progress
    vi.mocked(api.listAllWorkstreams).mockResolvedValue([
      {
        ...baseWs,
        isQueued: false,
        isRunning: true,
        state: "running",
        updatedAt: "2026-12-27T15:01:00Z",
      },
    ]);
    const callsBeforeBurst = vi.mocked(api.listAllWorkstreams).mock.calls.length;
    await act(async () => {
      // Rapid streaming deltas for the same session should only schedule one debounced refresh
      emit("prompt-update", { session_id: "ws-live-1", type: "delta" });
      emit("prompt-update", { session_id: "ws-live-1", type: "delta" });
      emit("prompt-update", { session_id: "ws-live-1", type: "delta" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-live-1")).toHaveAttribute(
        "data-kanban-column",
        "in_progress",
      );
    });
    expect(screen.getByTestId("mc-kanban-count-queued")).toHaveTextContent("0");
    expect(screen.getByTestId("mc-kanban-count-in_progress")).toHaveTextContent("1");
    expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBe(
      callsBeforeBurst + 1,
    );

    // 2) Turn completes via prompt-update stop -> moves to Ready
    vi.mocked(api.listAllWorkstreams).mockResolvedValue([
      {
        ...baseWs,
        isQueued: false,
        isRunning: false,
        state: "ready",
        workstreamStatus: "ready",
        prUrl: "https://github.com/toolsmith-dev/helix/pull/185",
        updatedAt: "2026-12-27T15:02:00Z",
      },
    ]);
    await act(async () => {
      emit("prompt-update", { session_id: "ws-live-1", type: "stop" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-live-1")).toHaveAttribute(
        "data-kanban-column",
        "ready",
      );
    });
    expect(screen.getByTestId("mc-kanban-count-in_progress")).toHaveTextContent("0");
    expect(screen.getByTestId("mc-kanban-count-ready")).toHaveTextContent("1");

    // 3) Workstream merged/dismissed via session-updated -> moves to Done
    vi.mocked(api.listAllWorkstreams).mockResolvedValue([
      {
        ...baseWs,
        isQueued: false,
        isRunning: false,
        state: "merged",
        workstreamStatus: "merged",
        prUrl: "https://github.com/toolsmith-dev/helix/pull/185",
        prState: "merged",
        updatedAt: "2026-12-27T15:03:00Z",
      },
    ]);
    await act(async () => {
      emit("session-updated", { id: "ws-live-1", workstream_status: "merged" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-live-1")).toHaveAttribute(
        "data-kanban-column",
        "landed",
      );
    });
    expect(screen.getByTestId("mc-kanban-count-ready")).toHaveTextContent("0");
    expect(screen.getByTestId("mc-kanban-count-landed")).toHaveTextContent("1");

    // 4) New Teamwork workstream spawned via captain-child-event + teamwork:run_updated (coalesced)
    vi.mocked(api.listAllWorkstreams).mockResolvedValue([
      {
        ...baseWs,
        isQueued: false,
        isRunning: false,
        state: "merged",
        workstreamStatus: "merged",
        prState: "merged",
        updatedAt: "2026-12-27T15:03:00Z",
      },
      {
        ...baseWs,
        sessionId: "ws-tw-2",
        title: "Teamwork parallel migration",
        isQueued: false,
        isRunning: false,
        state: "idle",
        isTeamwork: true,
        teamworkRunId: "tw-run-2",
        teamworkRunStatus: "running",
        teamworkCompletedTasks: 1,
        teamworkTotalTasks: 3,
        updatedAt: "2026-12-27T15:04:00Z",
      },
    ]);
    const callsBeforeCoalesce = vi.mocked(api.listAllWorkstreams).mock.calls.length;
    await act(async () => {
      emit("captain-child-event", { captainSessionId: "cap-1", childSessionId: "ws-tw-2" });
      emit("teamwork:run_updated", { id: "tw-run-2", session_id: "ws-tw-2", status: "running" });
      emit("teamwork:task_updated", { run_id: "tw-run-2", status: "completed" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("mc-kanban-card-ws-tw-2")).toHaveAttribute(
        "data-kanban-column",
        "in_progress",
      );
    });
    expect(screen.getByTestId("mc-kanban-count-in_progress")).toHaveTextContent("1");
    expect(vi.mocked(api.listAllWorkstreams).mock.calls.length).toBe(
      callsBeforeCoalesce + 1,
    );

    // 5) Unmount cleans up all event listeners and cancels pending refreshes
    unmount();
    expect(unlistenSpies.length).toBeGreaterThanOrEqual(8);
    for (const spy of unlistenSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });
});
