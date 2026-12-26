import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import TaskQueueBoard from "./TaskQueueBoard";
import * as api from "../api";
import { backendListen } from "../backend";
import type { Project, ProjectTaskQueueConfig, QueuedTask, TaskDiffDetail } from "../types";

vi.mock("../backend", () => ({
  backendListen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../api", () => ({
  listQueuedTasks: vi.fn(),
  getProjectTaskQueueConfig: vi.fn(),
  updateProjectTaskQueueConfig: vi.fn(),
  listAgentConnections: vi.fn(),
  listTeamPresets: vi.fn(),
  listWorkerNodes: vi.fn(),
  createQueuedTask: vi.fn(),
  updateQueuedTask: vi.fn(),
  deleteQueuedTask: vi.fn(),
  retryQueuedTask: vi.fn(),
  cancelQueuedTask: vi.fn(),
  getQueuedTaskDiff: vi.fn(),
  approveQueuedTask: vi.fn(),
  linkQueuedTaskPr: vi.fn(),
  processTaskQueueNow: vi.fn(),
}));

const SAMPLE_PROJECT: Project = {
  id: "proj-1",
  name: "Helix",
  description: "Main repo",
  instructions: "",
  working_dir: "C:/dev/helix",
  default_agent_connection_id: "agent-1",
  default_config_options: "{}",
  permission_policy: "ask",
  created_at: "2026-12-20T00:00:00Z",
  updated_at: "2026-12-20T00:00:00Z",
};

const SAMPLE_CONFIG: ProjectTaskQueueConfig = {
  projectId: "proj-1",
  maxConcurrency: 2,
  autoStart: true,
  defaultAgentConnectionId: null,
  defaultTeamPresetId: null,
  defaultTargetNodeId: null,
  defaultUseWorktree: true,
  updatedAt: "2026-12-22T00:00:00Z",
};

const TASKS: QueuedTask[] = [
  {
    id: "t-queued",
    projectId: "proj-1",
    title: "Add health check",
    description: "Implement /healthz",
    prompt: "Add /healthz endpoint",
    status: "queued",
    priority: 1,
    position: 0,
    executionMode: "prompt",
    agentConnectionId: "agent-1",
    configOptionsJson: "{}",
    teamPresetId: null,
    targetNodeId: null,
    useWorktree: true,
    worktreePath: null,
    worktreeBranch: null,
    sessionId: null,
    teamworkRunId: null,
    remoteTaskId: null,
    sourceProvider: "github",
    sourceIssueKey: "#10",
    sourceIssueUrl: "https://github.com/org/repo/issues/10",
    sourceIssueTitle: "Add health check",
    claimedBy: null,
    claimedAt: null,
    attemptCount: 0,
    maxRetries: 1,
    resultSummary: null,
    error: null,
    diffSummaryJson: null,
    prUrl: null,
    startedAt: null,
    completedAt: null,
    createdAt: "2026-12-22T00:00:00Z",
    updatedAt: "2026-12-22T00:00:00Z",
  },
  {
    id: "t-review",
    projectId: "proj-1",
    title: "Refactor auth middleware",
    description: "Clean up token verification",
    prompt: "Refactor auth",
    status: "needs_review",
    priority: 2,
    position: 1,
    executionMode: "prompt",
    agentConnectionId: "agent-1",
    configOptionsJson: "{}",
    teamPresetId: null,
    targetNodeId: null,
    useWorktree: true,
    worktreePath: "C:/dev/helix/.helix-worktrees/helix-task-t-review",
    worktreeBranch: "helix/task-t-review-refactor-auth",
    sessionId: "sess-review",
    teamworkRunId: null,
    remoteTaskId: null,
    sourceProvider: null,
    sourceIssueKey: null,
    sourceIssueUrl: null,
    sourceIssueTitle: null,
    claimedBy: null,
    claimedAt: null,
    attemptCount: 1,
    maxRetries: 1,
    resultSummary: "Refactored middleware and added unit tests.",
    error: null,
    diffSummaryJson: JSON.stringify({
      filesChanged: 1,
      insertions: 14,
      deletions: 3,
      branch: "helix/task-t-review-refactor-auth",
    }),
    prUrl: null,
    startedAt: "2026-12-22T00:05:00Z",
    completedAt: "2026-12-22T00:09:00Z",
    createdAt: "2026-12-22T00:00:00Z",
    updatedAt: "2026-12-22T00:09:00Z",
  },
  {
    id: "t-failed",
    projectId: "proj-1",
    title: "Fix flaky integration test",
    description: "",
    prompt: "Fix test",
    status: "failed",
    priority: 0,
    position: 2,
    executionMode: "prompt",
    agentConnectionId: null,
    configOptionsJson: "{}",
    teamPresetId: null,
    targetNodeId: null,
    useWorktree: true,
    worktreePath: null,
    worktreeBranch: null,
    sessionId: null,
    teamworkRunId: null,
    remoteTaskId: null,
    sourceProvider: null,
    sourceIssueKey: null,
    sourceIssueUrl: null,
    sourceIssueTitle: null,
    claimedBy: null,
    claimedAt: null,
    attemptCount: 2,
    maxRetries: 1,
    resultSummary: null,
    error: "Agent timed out",
    diffSummaryJson: null,
    prUrl: null,
    startedAt: "2026-12-22T00:01:00Z",
    completedAt: "2026-12-22T00:04:00Z",
    createdAt: "2026-12-22T00:00:00Z",
    updatedAt: "2026-12-22T00:04:00Z",
  },
];

const SAMPLE_DIFF: TaskDiffDetail = {
  taskId: "t-review",
  branch: "helix/task-t-review-refactor-auth",
  worktreePath: "C:/dev/helix/.helix-worktrees/helix-task-t-review",
  summary: {
    filesChanged: 1,
    insertions: 14,
    deletions: 3,
    branch: "helix/task-t-review-refactor-auth",
    worktreePath: "C:/dev/helix/.helix-worktrees/helix-task-t-review",
  },
  files: [
    {
      path: "src/auth.rs",
      status: "modified",
      insertions: 14,
      deletions: 3,
      patch: "@@ -1,3 +1,5 @@\n+pub fn verify_token() -> bool { true }",
    },
  ],
};

describe("TaskQueueBoard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listQueuedTasks).mockResolvedValue(TASKS);
    vi.mocked(api.getProjectTaskQueueConfig).mockResolvedValue(SAMPLE_CONFIG);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "agent-1",
        name: "Claude Code",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-12-20T00:00:00Z",
      },
    ]);
    vi.mocked(api.listTeamPresets).mockResolvedValue([]);
    vi.mocked(api.listWorkerNodes).mockResolvedValue([]);
    vi.mocked(api.createQueuedTask).mockResolvedValue(TASKS[0]);
    vi.mocked(api.cancelQueuedTask).mockResolvedValue({ ...TASKS[0], status: "cancelled" });
    vi.mocked(api.retryQueuedTask).mockResolvedValue({ ...TASKS[2], status: "queued" });
    vi.mocked(api.getQueuedTaskDiff).mockResolvedValue(SAMPLE_DIFF);
    vi.mocked(api.approveQueuedTask).mockResolvedValue({ ...TASKS[1], status: "done" });
  });

  it("renders tasks across board columns and handles cancel, retry, diff review, and approval", async () => {
    render(<TaskQueueBoard project={SAMPLE_PROJECT} sourceControl={null} />);

    expect(await screen.findByText("Add health check")).toBeInTheDocument();
    expect(screen.getByText("Refactor auth middleware")).toBeInTheDocument();
    expect(screen.getByText("Fix flaky integration test")).toBeInTheDocument();
    expect(screen.getByText("#10")).toBeInTheDocument();

    // Cancel queued task
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(api.cancelQueuedTask).toHaveBeenCalledWith("t-queued");
    });

    // Retry failed task
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/i }));
    await waitFor(() => {
      expect(api.retryQueuedTask).toHaveBeenCalledWith("t-failed");
    });

    // Open Diff Review modal and approve with branch merge
    fireEvent.click(screen.getByRole("button", { name: /Review Diff/i }));
    expect(await screen.findByText(/Review Changes — Refactor auth middleware/i)).toBeInTheDocument();
    expect(await screen.findByText("src/auth.rs")).toBeInTheDocument();
    expect(screen.getByText(/\+pub fn verify_token/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Merge Branch & Done/i }));
    await waitFor(() => {
      expect(api.approveQueuedTask).toHaveBeenCalledWith("t-review", true);
    });
  });

  it("allows dismissing a needs_review task via cancelQueuedTask", async () => {
    vi.mocked(api.cancelQueuedTask).mockResolvedValue({
      ...TASKS[1],
      status: "cancelled",
    });

    render(<TaskQueueBoard project={SAMPLE_PROJECT} sourceControl={null} />);
    await screen.findByText("Refactor auth middleware");

    fireEvent.click(
      screen.getByRole("button", { name: /Dismiss Refactor auth middleware/i }),
    );
    await waitFor(() => {
      expect(api.cancelQueuedTask).toHaveBeenCalledWith("t-review");
    });
  });

  it("opens portaled Add Task modal with zero native selects and queues a new task", async () => {
    render(<TaskQueueBoard project={SAMPLE_PROJECT} sourceControl={null} />);
    await screen.findByText("Add health check");

    fireEvent.click(screen.getByRole("button", { name: /Add Task/i }));
    expect(await screen.findByText("Queue New Unattended Task")).toBeInTheDocument();
    expect(document.querySelectorAll("select").length).toBe(0);

    fireEvent.change(screen.getByPlaceholderText(/Add pagination to audit log/i), {
      target: { value: "Implement CSV export" },
    });
    fireEvent.change(screen.getByPlaceholderText(/Describe the implementation/i), {
      target: { value: "Export report table as CSV with tests" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Queue Task/i }));
    await waitFor(() => {
      expect(api.createQueuedTask).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-1",
          title: "Implement CSV export",
          prompt: "Export report table as CSV with tests",
          useWorktree: true,
        }),
      );
    });
  });

  it("lets the user select Local (this machine) and Current branch workspace when queueing a task", async () => {
    render(<TaskQueueBoard project={SAMPLE_PROJECT} sourceControl={null} />);
    await screen.findByText("Add health check");

    fireEvent.click(screen.getByRole("button", { name: /Add Task/i }));
    expect(await screen.findByText("Queue New Unattended Task")).toBeInTheDocument();

    const targetBtn = screen.getByRole("button", { name: /Task worker target/i });
    expect(targetBtn).toHaveTextContent("Local (this machine)");
    expect(screen.queryByText(/Local isolated worktree/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Task workspace/i }));
    fireEvent.click(
      await screen.findByRole("option", {
        name: "Current branch (working directory)",
      }),
    );

    fireEvent.change(screen.getByPlaceholderText(/Add pagination to audit log/i), {
      target: { value: "Quick branch fix" },
    });
    fireEvent.change(screen.getByPlaceholderText(/Describe the implementation/i), {
      target: { value: "Fix lint warning on current branch" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Queue Task/i }));
    await waitFor(() => {
      expect(api.createQueuedTask).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-1",
          title: "Quick branch fix",
          targetNodeId: null,
          useWorktree: false,
        }),
      );
    });
  });

  it("cleans up backendListen unlistener if unmounted before subscription resolves", async () => {
    let resolveListen: ((fn: () => void) => void) | null = null;
    vi.mocked(backendListen).mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          resolveListen = resolve;
        }),
    );

    const { unmount } = render(
      <TaskQueueBoard project={SAMPLE_PROJECT} sourceControl={null} />,
    );
    await screen.findByText("Add health check");

    unmount();

    const unlistenSpy = vi.fn();
    await act(async () => {
      resolveListen?.(unlistenSpy);
    });

    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it("closes stale Diff Review modal when task transitions externally on task-queue-updated and refreshes on ws-reconnected", async () => {
    const handlers: Record<string, (e?: { payload?: { projectId?: string } }) => void> = {};
    vi.mocked(backendListen).mockImplementation(async (eventName, cb) => {
      handlers[eventName] = cb as (e?: { payload?: { projectId?: string } }) => void;
      return () => {};
    });

    render(<TaskQueueBoard project={SAMPLE_PROJECT} sourceControl={null} />);
    await screen.findByText("Refactor auth middleware");

    fireEvent.click(screen.getByRole("button", { name: /Review Diff/i }));
    expect(
      await screen.findByText(/Review Changes — Refactor auth middleware/i),
    ).toBeInTheDocument();

    // External PR merge transitions t-review -> done
    vi.mocked(api.listQueuedTasks).mockResolvedValue([
      TASKS[0],
      { ...TASKS[1], status: "done" },
      TASKS[2],
    ]);

    await act(async () => {
      handlers["task-queue-updated"]?.({ payload: { projectId: "proj-1" } });
    });

    await waitFor(() => {
      expect(
        screen.queryByText(/Review Changes — Refactor auth middleware/i),
      ).not.toBeInTheDocument();
    });

    const callsBeforeReconnect = vi.mocked(api.listQueuedTasks).mock.calls.length;
    await act(async () => {
      handlers["ws-reconnected"]?.();
    });
    await waitFor(() => {
      expect(vi.mocked(api.listQueuedTasks).mock.calls.length).toBeGreaterThan(
        callsBeforeReconnect,
      );
    });
  });

  it("surfaces worktree removal errors cleanly in Diff Review modal without getting stuck", async () => {
    vi.mocked(api.getQueuedTaskDiff).mockRejectedValue(
      new Error("Worktree directory no longer exists"),
    );

    render(<TaskQueueBoard project={SAMPLE_PROJECT} sourceControl={null} />);
    await screen.findByText("Refactor auth middleware");

    fireEvent.click(screen.getByRole("button", { name: /Review Diff/i }));
    expect(
      await screen.findByText(/Worktree directory no longer exists/i),
    ).toBeInTheDocument();
  });

  it("renders Send to Planner action on queued task cards and emits structured prefill", async () => {
    const onSendToPlanner = vi.fn();
    render(
      <TaskQueueBoard
        project={SAMPLE_PROJECT}
        sourceControl={null}
        onSendToPlanner={onSendToPlanner}
      />,
    );

    const planBtn = await screen.findByTestId("task-send-to-planner-t-queued");
    expect(planBtn).toHaveAttribute("aria-label", "Send to Planner");
    // Only shown on queued cards, not needs_review/done cards
    expect(
      screen.queryByTestId("task-send-to-planner-t-review"),
    ).not.toBeInTheDocument();

    fireEvent.click(planBtn);

    expect(onSendToPlanner).toHaveBeenCalledTimes(1);
    const payload = onSendToPlanner.mock.calls[0][0];
    expect(payload.projectId).toBe("proj-1");
    expect(payload.starterMode).toBe("spec");
    expect(payload.topic).toContain("Add health check");
    expect(payload.topic).toContain("Priority: High");
    expect(payload.topic).toContain("Status: queued");
    expect(payload.topic).toContain("Add /healthz endpoint");
  });
});
