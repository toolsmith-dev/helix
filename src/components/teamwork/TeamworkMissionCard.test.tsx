import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as api from "../../api";
import TeamworkMissionCard, {
  computeTeamworkCardInsertIndex,
  DEFAULT_VISIBLE_ARTIFACTS,
} from "./TeamworkMissionCard";
import type { TeamworkRun, TeamworkTask, WorkflowSummary } from "../../types";

const baseRun: TeamworkRun = {
  id: "run-1",
  session_id: "s1",
  preset_id: null,
  goal_prompt: "Build teamwork mode",
  status: "awaiting_approval",
  config_json: "{}",
  error: null,
  created_at: "",
  updated_at: "",
};

const baseTasks: TeamworkTask[] = [
  {
    id: "t1",
    run_id: "run-1",
    task_key: "T1",
    title: "Implement backend",
    description: "",
    acceptance_criteria: "",
    assigned_role: "implementer",
    agent_connection_id: null,
    depends_on_json: "[]",
    status: "completed",
    use_worktree: true,
    worker_session_id: "ws1",
    worktree_branch: "helix-tw-run1-t1",
    worktree_merged: false,
    retry_count: 0,
    max_retries: 2,
    result_summary: "Done",
    rework_feedback: null,
    position: 0,
    created_at: "",
    updated_at: "",
  },
];

describe("TeamworkMissionCard", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it("renders Plan Approval actions and Merge Branch for worktree tasks", () => {
    const onApprove = vi.fn();
    const onOpenBoard = vi.fn();
    const onMerge = vi.fn();

    render(
      <TeamworkMissionCard
        run={baseRun}
        tasks={baseTasks}
        onOpenBoard={onOpenBoard}
        onApprove={onApprove}
        onCancel={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /approve & run/i }));
    expect(onApprove).toHaveBeenCalledWith("run-1");

    fireEvent.click(screen.getByRole("button", { name: /open board/i }));
    expect(onOpenBoard).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /merge branch/i }));
    expect(onMerge).toHaveBeenCalledWith("t1");
  });

  it("calls onInspectWorker when clicking an active worker pill", () => {
    const onInspectWorker = vi.fn();
    const runningRun: TeamworkRun = { ...baseRun, status: "running" };
    const runningTasks: TeamworkTask[] = [
      { ...baseTasks[0], status: "in_progress" },
    ];

    render(
      <TeamworkMissionCard
        run={runningRun}
        tasks={runningTasks}
        isBoardOpen={true}
        stats={{
          runId: "run-1",
          totalTurns: 2,
          totalSteps: 4,
          inputTokens: 10000,
          outputTokens: 2500,
          cachedReadTokens: 0,
          totalTokens: 12500,
          totalLlmMs: 4200,
          totalToolMs: 800,
          plannerTokens: 2500,
          byTask: {},
        }}
        onOpenBoard={vi.fn()}
        onInspectWorker={onInspectWorker}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: /close board/i })).toBeInTheDocument();
    expect(screen.getByText(/12\.5K tok/i)).toBeInTheDocument();
    expect(screen.getByText(/5\.0s/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTitle(/click to watch live worker activity/i));
    expect(onInspectWorker).toHaveBeenCalledWith("t1");
  });

  it("renders live planning preview and supports Refine Plan feedback submission", async () => {
    const onRefinePlan = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "planning" }}
        tasks={[]}
        plannerLivePreview={{
          streamingText: "Reading project files to design the game DAG...",
          streamingThought: "",
          activeToolTitle: "Reading package.json",
        }}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onRefinePlan={onRefinePlan}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("Reading package.json")).toBeInTheDocument();
    expect(
      screen.getByText(/Reading project files to design the game DAG/i),
    ).toBeInTheDocument();

    rerender(
      <TeamworkMissionCard
        run={baseRun}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onRefinePlan={onRefinePlan}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /refine plan/i }));
    const textarea = screen.getByLabelText(/refine plan feedback/i);
    fireEvent.change(textarea, {
      target: { value: "Split T1 into scaffold and types" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));

    expect(onRefinePlan).toHaveBeenCalledWith(
      "run-1",
      "Split T1 into scaffold and types",
    );
  });

  it("shows rework count pill when tasks have retry_count > 0", () => {
    render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "running" }}
        tasks={[
          { ...baseTasks[0], retry_count: 1 },
          { ...baseTasks[1], retry_count: 0 },
        ]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("1 rework")).toBeInTheDocument();
  });

  it("renders a single clock: live elapsed while active, total stats as fallback", () => {
    const createdAgo = new Date(Date.now() - 65_200).toISOString();
    render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "running", created_at: createdAgo }}
        tasks={[]}
        stats={{
          runId: "run-1",
          totalTurns: 1,
          totalSteps: 1,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          totalTokens: 0,
          totalLlmMs: 5000,
          totalToolMs: 0,
          plannerTokens: 0,
          byTask: {},
        }}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    // Live elapsed wins; the total-duration clock must not render alongside it
    expect(screen.getByText("1m 05s")).toBeInTheDocument();
    expect(screen.queryByText("5.0s")).not.toBeInTheDocument();
  });

  it("wraps the awaiting-approval action row for narrow panes", () => {
    render(
      <TeamworkMissionCard
        run={baseRun}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const row = screen.getByText(/plan ready for review/i).parentElement!;
    expect(row).toHaveClass(
      "flex",
      "flex-wrap",
      "items-center",
      "justify-between",
      "gap-2",
    );
  });

  it("uses high-contrast red tokens for the failed badge, error banner, and progress bar", () => {
    const { container } = render(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          status: "failed",
          error: "Worker T2 exceeded max retries",
        }}
        tasks={[{ ...baseTasks[0], status: "failed" }]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("failed").className).toContain("text-red-400");
    expect(
      screen.getByText("Worker T2 exceeded max retries").parentElement!
        .className,
    ).toContain("text-red-400");

    const fill = Array.from(
      container.querySelectorAll<HTMLDivElement>("div[style]"),
    ).find((d) => d.style.width === "0%");
    expect(fill?.className).toContain("bg-red-500");
  });

  it("renders the active-run Cancel button in high-contrast red", () => {
    render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "running" }}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: /cancel/i }).className,
    ).toContain("text-red-400");
  });

  it("formats role labels with acronym casing and configured run labels", () => {
    const { rerender } = render(
      <TeamworkMissionCard
        run={baseRun}
        tasks={[{ ...baseTasks[0], assigned_role: "qa" }]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );
    expect(screen.getByText("QA")).toBeInTheDocument();
    expect(screen.queryByText("Qa")).toBeNull();

    rerender(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          status: "running",
          config_json: JSON.stringify({
            roles: [{ role: "qa", label: "QA Verifier" }],
          }),
        }}
        tasks={[
          { ...baseTasks[0], assigned_role: "qa", status: "in_progress" },
        ]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );
    expect(screen.getByText("QA Verifier")).toBeInTheDocument();
  });

  it("renders deliverable artifact buttons and calls onOpenArtifact when clicked", () => {
    const onOpenArtifact = vi.fn();

    render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "completed" }}
        tasks={baseTasks}
        artifacts={[
          {
            name: "T2-helix-inventory.md",
            path: "C:\\temp\\helix-teamwork\\run-1\\T2-helix-inventory.md",
            sizeBytes: 4096,
          },
          {
            name: "T3-gap-analysis.md",
            path: "C:\\temp\\helix-teamwork\\run-1\\T3-gap-analysis.md",
            sizeBytes: 2048,
          },
        ]}
        onOpenBoard={vi.fn()}
        onOpenArtifact={onOpenArtifact}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("Deliverables")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "T2-helix-inventory.md" }),
    );
    expect(onOpenArtifact).toHaveBeenCalledWith(
      "C:\\temp\\helix-teamwork\\run-1\\T2-helix-inventory.md",
    );
  });

  it("caps deliverables to 4 by default and toggles expand/collapse", () => {
    const manyArtifacts = Array.from({ length: 6 }, (_, i) => ({
      name: `deliverable-${i + 1}.md`,
      path: `C:\\temp\\helix-teamwork\\run-1\\deliverable-${i + 1}.md`,
      sizeBytes: 1024 * (i + 1),
    }));

    render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "completed" }}
        tasks={baseTasks}
        artifacts={manyArtifacts}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(DEFAULT_VISIBLE_ARTIFACTS).toBe(4);
    expect(screen.getByText("(6)")).toBeInTheDocument();
    expect(screen.getByText("deliverable-1.md")).toBeInTheDocument();
    expect(screen.getByText("deliverable-4.md")).toBeInTheDocument();
    expect(screen.queryByText("deliverable-5.md")).not.toBeInTheDocument();

    const expandBtn = screen.getByRole("button", { name: "+2 more" });
    fireEvent.click(expandBtn);

    expect(screen.getByText("deliverable-5.md")).toBeInTheDocument();
    expect(screen.getByText("deliverable-6.md")).toBeInTheDocument();

    const collapseBtn = screen.getByRole("button", { name: "Show less" });
    fireEvent.click(collapseBtn);

    expect(screen.queryByText("deliverable-5.md")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+2 more" })).toBeInTheDocument();
  });

  it("renders Open DAG button when onOpenDag is provided, invokes it on click, and applies cohesive header button chrome", () => {
    const onOpenDag = vi.fn();
    const { rerender } = render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "running" }}
        tasks={baseTasks}
        isBoardOpen={false}
        onOpenBoard={vi.fn()}
        onOpenDag={onOpenDag}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const openDagBtn = screen.getByRole("button", { name: /open dag/i });
    expect(openDagBtn).toBeInTheDocument();
    expect(openDagBtn.className).toContain("rounded-lg");
    expect(openDagBtn.className).toContain("border-violet-500/35");
    expect(openDagBtn.className).toContain("text-violet-300");

    fireEvent.click(openDagBtn);
    expect(onOpenDag).toHaveBeenCalledTimes(1);

    const openBoardBtn = screen.getByRole("button", { name: /open board/i });
    expect(openBoardBtn.className).toContain("rounded-lg");
    expect(openBoardBtn.className).toContain("border-border/80");

    const cancelBtn = screen.getByRole("button", { name: /cancel/i });
    expect(cancelBtn.className).toContain("rounded-lg");
    expect(cancelBtn.className).toContain("border-red-500/30");
    expect(cancelBtn.className).toContain("text-red-400");

    // When board is open and onOpenDag is omitted
    rerender(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "running" }}
        tasks={baseTasks}
        isBoardOpen={true}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /open dag/i })).toBeNull();
    const closeBoardBtn = screen.getByRole("button", { name: /close board/i });
    expect(closeBoardBtn.className).toContain("border-primary/40");
    expect(closeBoardBtn.className).toContain("text-primary");
  });

  it("renders interrupted restart banner with Resume and Cancel actions for paused runs", () => {
    const onResume = vi.fn();
    const onCancel = vi.fn();

    render(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          status: "paused",
          error: "Interrupted by app close or restart. Click Resume to continue.",
        }}
        tasks={[{ ...baseTasks[0], status: "pending" }]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onResume={onResume}
        onCancel={onCancel}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("Teamwork session interrupted")).toBeInTheDocument();
    expect(
      screen.getAllByText(
        "Interrupted by app close or restart. Click Resume to continue.",
      ),
    ).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /^resume$/i }));
    expect(onResume).toHaveBeenCalledWith("run-1");

    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(onCancel).toHaveBeenCalledWith("run-1");
  });

  it("renders Resume action for failed runs alongside the error banner", () => {
    const onResume = vi.fn();

    render(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          status: "failed",
          error: "Worker T1 failed",
        }}
        tasks={[{ ...baseTasks[0], status: "failed" }]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onResume={onResume}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("Worker T1 failed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^resume$/i }));
    expect(onResume).toHaveBeenCalledWith("run-1");
  });

  it("wraps and caps long unbreakable failure output in the failed-run error banner", () => {
    const longToken =
      "workflows_webhooks_http_tests::http_inbound_webhook_enforces_body_limit_rate_limit_401_cap_and_project_isolation";
    const longError = `Shell Check failed on check_rust_core_server (onFail.action=fail).\n\nFAIL [14.823s] ${longToken}\n\nFailing workflow run per onFail.action=fail.`;

    render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "failed", error: longError }}
        tasks={[{ ...baseTasks[0], status: "failed" }]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const errorEl = screen.getByText(
      /Shell Check failed on check_rust_core_server/,
    );
    expect(errorEl.textContent).toBe(longError);
    expect(errorEl.className).toContain("min-w-0");
    expect(errorEl.className).toContain("flex-1");
    expect(errorEl.className).toContain("whitespace-pre-wrap");
    expect(errorEl.className).toContain("break-words");
    expect(errorEl.className).toContain("[overflow-wrap:anywhere]");
    expect(errorEl.className).toContain("max-h-48");
    expect(errorEl.className).toContain("overflow-y-auto");
  });

  it("hides all merge buttons and shows a subtle Merged badge when all worktree branches are merged", () => {
    render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "completed" }}
        tasks={[
          {
            ...baseTasks[0],
            id: "t1",
            task_key: "T1",
            worktree_branch: "helix-tw-run1-t1",
            worktree_merged: true,
          },
          {
            ...baseTasks[0],
            id: "t2",
            task_key: "T2",
            worktree_branch: "helix-tw-run1-t2",
            worktree_merged: true,
          },
        ]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /merge/i })).toBeNull();
    expect(screen.getByTestId("worktree-all-merged-badge")).toHaveTextContent(
      /2 branches merged/i,
    );
  });

  it("renders merge conflict alert with Resolve / Merge alongside unmerged and merged branches", () => {
    const onMerge = vi.fn();
    render(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          status: "paused",
          error:
            "Paused due to worktree merge conflict on T2. Resolve conflicts and merge, then click Resume.",
        }}
        tasks={[
          {
            ...baseTasks[0],
            id: "t1",
            task_key: "T1",
            worktree_branch: "helix-tw-run1-t1",
            worktree_merged: true,
          },
          {
            ...baseTasks[0],
            id: "t2",
            task_key: "T2",
            worktree_branch: "helix-tw-run1-t2",
            worktree_merged: false,
            worktree_merge_error: "Conflict in src/types.ts",
          },
          {
            ...baseTasks[0],
            id: "t3",
            task_key: "T3",
            worktree_branch: "helix-tw-run1-t3",
            worktree_merged: false,
            worktree_merge_error: null,
          },
        ]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    expect(screen.getByText("Worktree merge conflict")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Conflict in src\/types\.ts/i,
    );
    expect(screen.getByTestId("worktree-merged-badge")).toHaveTextContent(
      "Merged",
    );

    fireEvent.click(screen.getByRole("button", { name: /resolve \/ merge/i }));
    expect(onMerge).toHaveBeenCalledWith("t2");

    fireEvent.click(screen.getByRole("button", { name: /merge branch/i }));
    expect(onMerge).toHaveBeenCalledWith("t3");
  });

  it("ticks wall-clock duration live from started_at while active and freezes at completed_at when finished", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T10:01:05Z"));

    const activeRun: TeamworkRun = {
      ...baseRun,
      status: "running",
      created_at: "2026-12-23T09:59:00Z",
      started_at: "2026-12-23T10:00:00Z",
      completed_at: null,
      updated_at: "2026-12-23T10:00:30Z",
    };

    const { rerender } = render(
      <TeamworkMissionCard
        run={activeRun}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const liveEl = screen.getByTestId("mission-run-duration");
    expect(liveEl).toHaveAttribute("data-live", "true");
    expect(liveEl).toHaveTextContent("1m 05s");

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
      "1m 08s",
    );

    // Transition to completed with persisted completed_at -> freezes
    rerender(
      <TeamworkMissionCard
        run={{
          ...activeRun,
          status: "completed",
          completed_at: "2026-12-23T10:02:15Z",
          updated_at: "2026-12-23T10:02:15Z",
        }}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const frozenEl = screen.getByTestId("mission-run-duration");
    expect(frozenEl).toHaveAttribute("data-live", "false");
    expect(frozenEl).toHaveTextContent("2m 15s");

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
      "2m 15s",
    );
  });

  it("displays final frozen wall-clock duration for failed and cancelled runs and handles legacy rows without started_at", () => {
    const { rerender } = render(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          status: "failed",
          started_at: "2026-12-23T10:00:00Z",
          completed_at: "2026-12-23T10:00:42Z",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:00:42Z",
        }}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByTestId("mission-run-duration")).toHaveAttribute(
      "data-live",
      "false",
    );
    expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
      "42s",
    );

    // Legacy cancelled row without started_at / completed_at falls back to created_at -> updated_at
    rerender(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          status: "cancelled",
          started_at: null,
          completed_at: null,
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:01:30Z",
        }}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByTestId("mission-run-duration")).toHaveAttribute(
      "data-live",
      "false",
    );
    expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
      "1m 30s",
    );
  });

  it("renders a collapsible initial prompt preview that expands to full text", () => {
    render(
      <TeamworkMissionCard
        run={{
          ...baseRun,
          goal_prompt: "Build teamwork mode\nwith initial prompt viewer",
        }}
        tasks={baseTasks}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByTestId("teamwork-goal-prompt-preview")).toHaveTextContent(
      "Build teamwork mode with initial prompt viewer",
    );
    expect(
      screen.queryByTestId("teamwork-goal-prompt-body"),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /expand initial prompt/i }),
    );
    expect(screen.getByTestId("teamwork-goal-prompt-body").textContent).toBe(
      "Build teamwork mode\nwith initial prompt viewer",
    );
  });

  it("shows Resolving.../Merging... loading states, inline errors on failure, and Merged badge on success", async () => {
    let rejectConflict!: (err: Error) => void;
    let rejectClean!: (err: Error) => void;
    const onMerge = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectConflict = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectClean = reject;
          }),
      );

    const conflictedTask: TeamworkTask = {
      ...baseTasks[0],
      id: "t-conflict",
      task_key: "T1",
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: "Conflict in src/types.ts",
    };
    const cleanTask: TeamworkTask = {
      ...baseTasks[0],
      id: "t-clean",
      task_key: "T2",
      worktree_branch: "helix-tw-run1-t2",
      worktree_merged: false,
      worktree_merge_error: null,
    };

    const { rerender } = render(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "paused" }}
        tasks={[conflictedTask, cleanTask]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /resolve \/ merge/i }));
    const resolvingBtn = screen.getByRole("button", { name: /resolving\.\.\./i });
    expect(resolvingBtn).toBeDisabled();
    expect(resolvingBtn.querySelector(".animate-spin")).toBeTruthy();

    fireEvent.click(resolvingBtn);
    expect(onMerge).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectConflict(new Error("Resolver agent timed out"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("worktree-merge-error")).toHaveTextContent(
        "Resolver agent timed out",
      );
    });
    expect(
      screen.getByRole("button", { name: /resolve \/ merge/i }),
    ).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /merge branch/i }));
    const mergingBtn = screen.getByRole("button", { name: /merging\.\.\./i });
    expect(mergingBtn).toBeDisabled();
    expect(mergingBtn.querySelector(".animate-spin")).toBeTruthy();

    await act(async () => {
      rejectClean(new Error("Branch helix-tw-run1-t2 not found"));
    });
    await waitFor(() => {
      expect(
        screen.getByText(/Branch helix-tw-run1-t2 not found/i),
      ).toBeInTheDocument();
    });

    rerender(
      <TeamworkMissionCard
        run={{ ...baseRun, status: "running" }}
        tasks={[
          {
            ...conflictedTask,
            worktree_merged: true,
            worktree_merge_error: null,
          },
          {
            ...cleanTask,
            worktree_merged: true,
            worktree_merge_error: null,
          },
        ]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    expect(screen.getByTestId("worktree-all-merged-badge")).toHaveTextContent(
      "2 branches merged",
    );
    expect(screen.queryByTestId("worktree-merge-error")).toBeNull();
  });

  it("renders workflow badge, compact Human Gate card wired to resolveWorkflowGate, and Save as Workflow on completed runs", async () => {
    const resolveSpy = vi.spyOn(api, "resolveWorkflowGate").mockResolvedValue({
      runId: "wf-run-1",
      taskId: "t-gate",
      taskKey: "merge_gate",
      decision: "approve",
      note: null,
      routedToTaskKey: null,
      resetTaskKeys: [],
      alreadyResolved: false,
      taskStatus: "completed",
      runStatus: "running",
      run: { ...baseRun, id: "wf-run-1", status: "running" },
      task: { ...baseTasks[0], id: "t-gate", status: "completed" },
    });
    const onGateResolved = vi.fn();
    const onSaveAsWorkflow = vi.fn();

    const gateRun: TeamworkRun = {
      ...baseRun,
      id: "wf-run-1",
      status: "awaiting_gate",
      workflow_id: "repo:feature-ship",
      workflow_slug: "feature-ship",
      integration_branch: "helix/wf-368",
      workflow_inputs_json: JSON.stringify({ issue: "#364" }),
    };

    const gateTask: TeamworkTask = {
      ...baseTasks[0],
      id: "t-gate",
      run_id: "wf-run-1",
      task_key: "merge_gate",
      title: "Ready to Merge PR #368?",
      status: "awaiting_gate",
      node_kind: "human_gate",
      gate_payload_json: JSON.stringify({
        runId: "wf-run-1",
        taskId: "t-gate",
        taskKey: "merge_gate",
        title: "Ready to Merge PR #368?",
        prompt: "Review checks before merge.",
        previewArtifacts: [],
        upstreamOutputs: {},
        summaryPills: [],
        availableActions: {
          approve: { enabled: true, label: "Approve & Merge" },
          requestChanges: { enabled: true, label: "Request Changes" },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-30T00:00:00Z",
      }),
    };

    const { rerender } = render(
      <TeamworkMissionCard
        run={gateRun}
        tasks={[gateTask]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
        onGateResolved={onGateResolved}
        onSaveAsWorkflow={onSaveAsWorkflow}
      />,
    );

    expect(screen.getByTestId("mission-card-workflow-badge")).toBeInTheDocument();
    expect(screen.getByTestId("mission-card-workflow-meta")).toHaveTextContent(
      "Issue: #364",
    );
    expect(screen.getByTestId("workflow-human-gate-compact-card")).toBeInTheDocument();
    // Save as Workflow only shows on completed runs in mission card
    expect(screen.queryByTestId("mission-card-save-as-workflow-btn")).toBeNull();

    fireEvent.click(screen.getByTestId("gate-approve-btn"));
    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith({
        runId: "wf-run-1",
        taskId: "t-gate",
        decision: "approve",
        note: undefined,
        routeTo: undefined,
      });
    });
    expect(onGateResolved).toHaveBeenCalled();

    // Rerender as completed run -> Save as Workflow button appears
    const completedRun: TeamworkRun = { ...gateRun, status: "completed" };
    const completedTasks: TeamworkTask[] = [{ ...gateTask, status: "completed" }];
    rerender(
      <TeamworkMissionCard
        run={completedRun}
        tasks={completedTasks}
        notes={[]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
        onSaveAsWorkflow={onSaveAsWorkflow}
      />,
    );

    fireEvent.click(screen.getByTestId("mission-card-save-as-workflow-btn"));
    expect(onSaveAsWorkflow).toHaveBeenCalledWith(completedRun, completedTasks, []);

    resolveSpy.mockRestore();
  });
});

describe("computeTeamworkCardInsertIndex", () => {
  const msgs = [
    { created_at: "2026-12-15T10:00:00Z" },
    { created_at: "2026-12-15T10:05:00Z" },
    { created_at: "2026-12-15T10:10:00Z" },
  ];

  it("returns null when run is null", () => {
    expect(computeTeamworkCardInsertIndex(msgs, null)).toBeNull();
  });

  it("keeps non-terminal runs at the end even if messages have later timestamps", () => {
    for (const status of [
      "running",
      "planning",
      "awaiting_approval",
      "synthesizing",
    ]) {
      expect(
        computeTeamworkCardInsertIndex(msgs, {
          status,
          updated_at: "2026-12-15T10:01:00Z",
        }),
      ).toBe(msgs.length);
    }
  });

  it("returns messages.length for completed runs when no follow-up messages exist", () => {
    expect(
      computeTeamworkCardInsertIndex(msgs, {
        status: "completed",
        updated_at: "2026-12-15T10:10:00Z",
      }),
    ).toBe(msgs.length);
  });

  it("anchors terminal runs before the first follow-up message after updated_at", () => {
    for (const status of ["completed", "failed", "cancelled"]) {
      expect(
        computeTeamworkCardInsertIndex(msgs, {
          status,
          updated_at: "2026-12-15T10:05:00Z",
        }),
      ).toBe(2);
    }
  });

  it("renders humanized workflow input chips and omits empty values", () => {
    const workflow = {
      workflowId: "repo:feature-ship",
      slug: "feature-ship",
      name: "Feature Ship Pipeline",
      description: "",
      category: "shipping",
      version: 1,
      mode: "strict",
      sourceKind: "repo",
      format: "yaml",
      isReadOnly: false,
      hasUncommittedChanges: false,
      stageCount: 1,
      stepCount: 1,
      agentCount: 1,
      checkCount: 0,
      gateCount: 0,
      loopCount: 0,
      valid: true,
      inputs: {
        issue: { type: "string" as const, label: "issue" },
        include_ui: { type: "boolean" as const, label: "UI Changes" },
        notes: { type: "text" as const, label: "Notes" },
      },
    } satisfies WorkflowSummary;
    const run: TeamworkRun = {
      ...baseRun,
      status: "running",
      workflow_id: "repo:feature-ship",
      workflow_slug: "feature-ship",
      workflow_inputs_json: JSON.stringify({
        issue: "#364",
        include_ui: true,
        notes: "",
      }),
    };

    render(
      <TeamworkMissionCard
        run={run}
        tasks={[]}
        workflows={[workflow]}
        onOpenBoard={vi.fn()}
        onApprove={vi.fn()}
        onCancel={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(
      screen.getByTestId("mission-card-workflow-input-issue"),
    ).toHaveTextContent("Issue: #364");
    expect(
      screen.getByTestId("mission-card-workflow-input-include_ui"),
    ).toHaveTextContent("UI Changes: On");
    expect(
      screen.queryByTestId("mission-card-workflow-input-notes"),
    ).not.toBeInTheDocument();
  });
});
