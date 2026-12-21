import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import TeamworkDagGraph, { computeDagStages } from "./TeamworkDagGraph";
import type {
  TeamworkRun,
  TeamworkRunStats,
  TeamworkTask,
} from "../../types";

const run: TeamworkRun = {
  id: "run-1",
  session_id: "s1",
  preset_id: null,
  goal_prompt: "Build mdnotes",
  status: "running",
  config_json: "{}",
  error: null,
  created_at: "",
  updated_at: "",
};

const makeTask = (
  id: string,
  key: string,
  role: string,
  deps: string[],
  status = "completed",
): TeamworkTask => ({
  id,
  run_id: "run-1",
  task_key: key,
  title: `Task ${key}`,
  description: "Implement module cleanly",
  acceptance_criteria: "",
  assigned_role: role,
  agent_connection_id: null,
  depends_on_json: JSON.stringify(deps),
  status,
  use_worktree: false,
  worker_session_id: `ws-${key}`,
  worktree_branch: null,
  worktree_merged: false,
  retry_count: 0,
  max_retries: 2,
  result_summary: null,
  rework_feedback: null,
  position: 0,
  created_at: "",
  updated_at: "",
});

describe("TeamworkDagGraph", () => {
  it("groups parallel tasks into topological stages and allows inspecting workers", () => {
    const tasks = [
      makeTask("1", "T1", "implementer", []),
      makeTask("2", "T2", "implementer", ["T1"], "in_progress"),
      makeTask("3", "T3", "implementer", ["T1"], "in_progress"),
      makeTask("4", "T4", "tester", ["T2", "T3"], "pending"),
    ];

    const stages = computeDagStages(tasks);
    expect(stages).toHaveLength(3);
    expect(stages[0].map((t) => t.task_key)).toEqual(["T1"]);
    expect(stages[1].map((t) => t.task_key)).toEqual(["T2", "T3"]);
    expect(stages[2].map((t) => t.task_key)).toEqual(["T4"]);

    const onInspect = vi.fn();
    render(
      <TeamworkDagGraph
        run={run}
        tasks={tasks}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={onInspect}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("2 parallel tasks")).toBeInTheDocument();
    const watchBtns = screen.getAllByRole("button", { name: "Watch Live" });
    expect(watchBtns).toHaveLength(2);
    fireEvent.click(watchBtns[0]);
    expect(onInspect).toHaveBeenCalledWith("2");
  });

  it("shows synthesizing banner when run status is synthesizing", () => {
    render(
      <TeamworkDagGraph
        run={{ ...run, status: "synthesizing" }}
        tasks={[makeTask("1", "T1", "implementer", [], "completed")]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/planner is synthesizing the final report/i),
    ).toBeInTheDocument();
  });

  it("opens Task Inspector Modal on DAG card click without inline Details/Less toggle", () => {
    const onInspectWorker = vi.fn();
    const onOpenWorkerSession = vi.fn();
    const onOpenWorkspaceFile = vi.fn();

    const t1: TeamworkTask = {
      ...makeTask("1", "T1", "ui_logic_implementer", [], "completed"),
      title: "Scaffold Vite + TypeScript + Vitest project",
      description:
        "Initialize the Vite project. Key details: - Configure `package.json` and `vite.config.ts`. - Keep timer logic in `src/timer.ts`.",
      acceptance_criteria: "- All tests pass with `npm test`",
      result_summary: "Verified 38/38 tests in src/timer.test.ts.",
    };
    const t2 = makeTask("2", "T2", "qa_reviewer", ["T1"], "completed");

    render(
      <TeamworkDagGraph
        run={{ ...run, status: "completed" }}
        tasks={[t1, t2]}
        notes={[
          {
            id: "n1",
            run_id: "run-1",
            task_id: "1",
            author_role: "ui_logic_implementer",
            author_label: "ui_logic_implementer (T1)",
            kind: "handoff",
            content: "Created vite.config.ts",
            created_at: "",
          },
        ]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={onInspectWorker}
        onOpenWorkerSession={onOpenWorkerSession}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /^details$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^less$/i })).not.toBeInTheDocument();

    // View Output button on card calls onInspectWorker without opening modal
    const viewOutputBtns = screen.getAllByRole("button", {
      name: "View Output",
    });
    fireEvent.click(viewOutputBtns[0]);
    expect(onInspectWorker).toHaveBeenCalledWith("1");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Clicking DAG card opens Task Inspector Modal
    fireEvent.click(screen.getByText("Scaffold Vite + TypeScript + Vitest project"));
    const dialog = screen.getByRole("dialog", { name: "T1 task details" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Stage 1 · Blocks T2");
    expect(dialog).toHaveTextContent("Acceptance Criteria");
    expect(dialog).toHaveTextContent("Files (2)");

    // Open Worker Session inside modal
    fireEvent.click(screen.getByRole("button", { name: /open in chat/i }));
    expect(onOpenWorkerSession).toHaveBeenCalledWith("ws-T1");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Re-open and click View Output inside modal
    fireEvent.click(screen.getByText("Scaffold Vite + TypeScript + Vitest project"));
    const modalDialog = screen.getByRole("dialog", { name: "T1 task details" });
    const modalViewOutput = Array.from(
      modalDialog.querySelectorAll("button"),
    ).find((b) => /view output/i.test(b.textContent ?? ""))!;
    fireEvent.click(modalViewOutput);
    expect(onInspectWorker).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("displays Reworked and Retry badges on DAG cards when tasks have retry_count > 0", () => {
    const reworkedDone: TeamworkTask = {
      ...makeTask("1", "T1", "implementer", [], "completed"),
      retry_count: 1,
      max_retries: 2,
    };
    const retryingNow: TeamworkTask = {
      ...makeTask("2", "T2", "tester", ["T1"], "rework"),
      retry_count: 1,
      max_retries: 2,
      rework_feedback: "Missing test coverage for reset",
    };

    render(
      <TeamworkDagGraph
        run={{ ...run, status: "running" }}
        tasks={[reworkedDone, retryingNow]}
        notes={[]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("Reworked ×1")).toBeInTheDocument();
    expect(screen.getByText("Retry 1/2")).toBeInTheDocument();
    expect(screen.getByText("Missing test coverage for reset")).toBeInTheDocument();
  });

  it("opens the Task Inspector from a DAG task card via keyboard Enter", () => {
    render(
      <TeamworkDagGraph
        run={run}
        tasks={[makeTask("1", "T1", "implementer", [], "in_progress")]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const card = screen.getByRole("button", { name: /Task T1/i });
    fireEvent.keyDown(card, { key: "Enter" });
    expect(
      screen.getByRole("dialog", { name: "T1 task details" }),
    ).toBeInTheDocument();
  });

  it("places Watch Live / View Output in the telemetry footer, even without stats", () => {
    const onInspectWorker = vi.fn();
    const stats: TeamworkRunStats = {
      runId: "run-1",
      totalTurns: 1,
      totalSteps: 1,
      inputTokens: 10,
      outputTokens: 5,
      cachedReadTokens: 0,
      totalTokens: 15,
      totalLlmMs: 1200,
      totalToolMs: 300,
      plannerTokens: 0,
      byTask: {
        "1": {
          taskId: "1",
          turns: 1,
          steps: 1,
          inputTokens: 10,
          outputTokens: 5,
          cachedReadTokens: 0,
          totalTokens: 15,
          llmMs: 1200,
          toolMs: 300,
        },
      },
    };

    const { unmount } = render(
      <TeamworkDagGraph
        run={run}
        tasks={[makeTask("1", "T1", "implementer", [], "completed")]}
        stats={stats}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={onInspectWorker}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const viewBtn = screen.getByRole("button", { name: "View Output" });
    const footer = viewBtn.closest("div.justify-between")!;
    // Action sits in the telemetry footer, opposite the tok/duration readout...
    expect(footer.querySelector("span.tabular-nums")).toHaveTextContent(/tok/);
    // ...and not in the wrapping metadata badges row.
    const badgeRow = screen.getByText("Implementer").closest("div.flex-wrap")!;
    expect(badgeRow.className).toContain("flex-wrap");
    expect(badgeRow).not.toContainElement(viewBtn);

    fireEvent.click(viewBtn);
    expect(onInspectWorker).toHaveBeenCalledWith("1");

    // Footer (and its action) renders whenever a worker session exists, stats or not.
    unmount();
    render(
      <TeamworkDagGraph
        run={run}
        tasks={[makeTask("1", "T1", "implementer", [], "in_progress")]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Watch Live" }),
    ).toBeInTheDocument();
  });

  it("offers Merge only for completed worktree tasks and marks in_progress branches active", () => {
    const onMerge = vi.fn();
    const inProgress = {
      ...makeTask("1", "T1", "implementer", [], "in_progress"),
      title: "Implement API",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
    };
    const completed = {
      ...makeTask("2", "T2", "tester", ["T1"], "completed"),
      title: "Review docs",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t2",
    };
    render(
      <TeamworkDagGraph
        run={run}
        tasks={[inProgress, completed]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    const t1Card = screen.getByText("Implement API").closest(
      "[data-stage]",
    ) as HTMLElement;
    const t2Card = screen.getByText("Review docs").closest(
      "[data-stage]",
    ) as HTMLElement;
    expect(
      within(t1Card).queryByRole("button", { name: /^merge$/i }),
    ).toBeNull();
    expect(within(t1Card).getByText("active branch")).toBeInTheDocument();

    const mergeBtn = within(t2Card).getByRole("button", {
      name: /^merge$/i,
    });
    fireEvent.click(mergeBtn);
    expect(onMerge).toHaveBeenCalledWith("2");
  });

  it("shows agent & model tooltip, Switch configurator, Retry X/∞, and mid-run Settings", () => {
    const onRetryTask = vi.fn();
    const onUpdateRunConfig = vi.fn();
    const agents = [
      {
        id: "agent-ag",
        name: "Antigravity",
        transport: "stdio" as const,
        config: "{}",
        is_default: true,
        default_config_options: JSON.stringify({ model: "gemini-4-neon" }),
        created_at: "",
      },
      {
        id: "agent-devin",
        name: "Devin Desktop",
        transport: "stdio" as const,
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "",
      },
    ];
    const runWithRoles: TeamworkRun = {
      ...run,
      status: "running",
      config_json: JSON.stringify({
        roles: [
          {
            role: "implementer",
            label: "Implementer",
            agentConnectionId: "agent-ag",
            configOptions: { model: "gemini-4-hydrogen" },
          },
        ],
        maxRetries: 10,
        maxParallelWorkers: 3,
      }),
    };
    const activeTask: TeamworkTask = {
      ...makeTask("1", "T1", "implementer", [], "in_progress"),
      retry_count: 2,
      max_retries: -1,
    };

    render(
      <TeamworkDagGraph
        run={runWithRoles}
        tasks={[activeTask]}
        agents={agents}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={onRetryTask}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onUpdateRunConfig={onUpdateRunConfig}
      />,
    );

    expect(screen.getByText("Retry 2/∞")).toBeInTheDocument();
    expect(screen.getByText("Antigravity")).toBeInTheDocument();
    expect(screen.getByText(/Model: gemini-4-hydrogen/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Configure T1" }));
    const modelInput = screen.getByLabelText("Model override for T1");
    fireEvent.change(modelInput, { target: { value: "gemini-4-neon" } });
    fireEvent.click(screen.getByRole("button", { name: /^restart & run$/i }));
    expect(onRetryTask).toHaveBeenCalledWith("1", null, "agent-ag", {
      model: "gemini-4-neon",
    });

    fireEvent.click(screen.getByRole("button", { name: "Run settings" }));
    fireEvent.click(screen.getByRole("button", { name: /∞ Unlimited/i }));
    fireEvent.click(screen.getByRole("button", { name: /^apply$/i }));
    expect(onUpdateRunConfig).toHaveBeenCalledWith("run-1", {
      maxRetries: -1,
      maxParallelWorkers: 3,
    });
  });

  it("allows switching model on pending (Save) and completed (Save or Save & Re-run) tasks", () => {
    const onRetryTask = vi.fn();
    const onUpdateTask = vi.fn();
    const agents = [
      {
        id: "agent-ag",
        name: "Antigravity",
        transport: "stdio" as const,
        config: "{}",
        is_default: true,
        default_config_options: JSON.stringify({ model: "gemini-4-neon" }),
        created_at: "",
      },
    ];
    const runWithRoles: TeamworkRun = {
      ...run,
      status: "running",
      config_json: JSON.stringify({
        roles: [
          {
            role: "implementer",
            label: "Implementer",
            agentConnectionId: "agent-ag",
            configOptions: { model: "gemini-4-hydrogen" },
          },
        ],
      }),
    };
    const completedTask = makeTask("1", "T1", "implementer", [], "completed");
    const pendingTask = makeTask("2", "T2", "implementer", ["T1"], "pending");

    render(
      <TeamworkDagGraph
        run={runWithRoles}
        tasks={[completedTask, pendingTask]}
        agents={agents}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={onRetryTask}
        onUpdateTask={onUpdateTask}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    // Pending task T2: Save updates agent/model without calling onRetryTask
    fireEvent.click(screen.getByRole("button", { name: "Configure T2" }));
    expect(screen.queryByRole("button", { name: /^restart & run$/i })).toBeNull();
    fireEvent.change(screen.getByLabelText("Model override for T2"), {
      target: { value: "gemini-4-neon" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(onUpdateTask).toHaveBeenCalledWith("2", {
      agentConnectionId: "agent-ag",
      configOptions: { model: "gemini-4-neon" },
    });
    expect(onRetryTask).not.toHaveBeenCalled();

    // Completed task T1: offers both Save and Save & Re-run
    fireEvent.click(screen.getByRole("button", { name: "Configure T1" }));
    fireEvent.change(screen.getByLabelText("Model override for T1"), {
      target: { value: "gemini-4-pro" },
    });
    expect(screen.getByRole("button", { name: /^save$/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^save & re-run$/i }));
    expect(onRetryTask).toHaveBeenCalledWith("1", null, "agent-ag", {
      model: "gemini-4-pro",
    });
  });

  it("renders OS/Node badges on remote tasks and updates targetNodeId from task configurator", () => {
    const onUpdateTask = vi.fn();
    const remoteTask: TeamworkTask = {
      ...makeTask("1", "T1", "tester", [], "pending"),
      target_node_id: "node-linux",
      resolved_os: "linux",
    };

    render(
      <TeamworkDagGraph
        run={run}
        tasks={[remoteTask]}
        agents={[]}
        workerNodes={[
          {
            id: "node-linux",
            name: "Ubuntu Runner",
            kind: "remote_helix",
            url: "http://192.168.1.189:7878",
            hasToken: true,
            os: "linux",
            arch: "x86_64",
            version: "0.1.60",
            labels: ["linux"],
            defaultAgentConnectionId: null,
            configJson: "{}",
            enabled: true,
            createdAt: "",
            updatedAt: "",
          },
          {
            id: "node-mac",
            name: "Mac Mini",
            kind: "remote_helix",
            url: "http://192.168.1.200:7420",
            hasToken: true,
            os: "macos",
            arch: "aarch64",
            version: "0.1.60",
            labels: ["macos"],
            defaultAgentConnectionId: null,
            configJson: "{}",
            enabled: true,
            createdAt: "",
            updatedAt: "",
          },
        ]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onUpdateTask={onUpdateTask}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByTestId("task-target-badge")).toHaveTextContent(
      /Ubuntu Runner · Linux/i,
    );

    fireEvent.click(screen.getByRole("button", { name: "Configure T1" }));
    fireEvent.click(screen.getByLabelText("Select execution target for T1"));
    fireEvent.click(
      screen.getByRole("option", { name: "Mac Mini (macos/aarch64)" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    expect(onUpdateTask).toHaveBeenCalledWith(
      "1",
      expect.objectContaining({
        targetNodeId: "node-mac",
      }),
    );
  });

  it("renders curved SVG Bezier dependency edges with active, completed, pending, and failed states", () => {
    const tasks = [
      makeTask("1", "T1", "planner", [], "completed"),
      makeTask("2", "T2", "implementer", ["T1"], "completed"),
      makeTask("3", "T3", "implementer", ["T1"], "in_progress"),
      makeTask("4", "T4", "tester", ["T3"], "pending"),
      makeTask("5", "T5", "reviewer", ["T2"], "failed"),
    ];

    const { container } = render(
      <TeamworkDagGraph
        run={run}
        tasks={tasks}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const svg = container.querySelector('svg[aria-hidden="true"]');
    expect(svg).not.toBeNull();

    const completedEdge = svg!.querySelector(
      'path[data-edge-from="T1"][data-edge-to="T2"]',
    );
    expect(completedEdge).not.toBeNull();
    expect(completedEdge).toHaveAttribute("data-edge-state", "completed");
    expect(completedEdge?.getAttribute("d")).toMatch(/^M .+ C .+/);

    const activeEdge = svg!.querySelector(
      'path[data-edge-from="T1"][data-edge-to="T3"]',
    );
    expect(activeEdge).not.toBeNull();
    expect(activeEdge).toHaveAttribute("data-edge-state", "active");
    expect(activeEdge?.getAttribute("class")).toContain("helix-dag-edge-flow");

    const pendingEdge = svg!.querySelector(
      'path[data-edge-from="T3"][data-edge-to="T4"]',
    );
    expect(pendingEdge).not.toBeNull();
    expect(pendingEdge).toHaveAttribute("data-edge-state", "pending");

    const failedEdge = svg!.querySelector(
      'path[data-edge-from="T2"][data-edge-to="T5"]',
    );
    expect(failedEdge).not.toBeNull();
    expect(failedEdge).toHaveAttribute("data-edge-state", "failed");
  });

  it("renders an orbiting border beam only on active cards and omits bottom progress bars", () => {
    const tasks = [
      makeTask("1", "T1", "planner", [], "completed"),
      makeTask("2", "T2", "implementer", ["T1"], "in_progress"),
      makeTask("3", "T3", "tester", ["T2"], "pending"),
      makeTask("4", "T4", "reviewer", ["T1"], "failed"),
    ];

    const { container } = render(
      <TeamworkDagGraph
        run={run}
        tasks={tasks}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(
      container.querySelectorAll('[data-testid="task-progress-bar"]'),
    ).toHaveLength(0);

    const cardFor = (key: string) =>
      container.querySelector(`[data-task-key="${key}"]`)!;

    expect(
      cardFor("T1").querySelector('[data-testid="task-active-border-beam"]'),
    ).toBeNull();
    expect(cardFor("T1").className).toContain("border-emerald-500/45");

    const t2Beam = cardFor("T2").querySelector(
      '[data-testid="task-active-border-beam"]',
    ) as HTMLElement | null;
    expect(t2Beam).not.toBeNull();
    expect(t2Beam?.className).toContain("helix-dag-border-beam");
    expect(t2Beam?.style.getPropertyValue("--helix-beam-color")).toBe(
      "#38bdf8",
    );

    expect(
      cardFor("T3").querySelector('[data-testid="task-active-border-beam"]'),
    ).toBeNull();
    expect(cardFor("T3").className).toContain("border-border/55");

    expect(
      cardFor("T4").querySelector('[data-testid="task-active-border-beam"]'),
    ).toBeNull();
    expect(cardFor("T4").className).toContain("border-red-500/55");
  });

  it("renders solid task-key chips and monospace agent/model readouts on task cards", () => {
    const agents = [
      {
        id: "agent-ag",
        name: "Antigravity",
        transport: "stdio" as const,
        config: "{}",
        is_default: true,
        default_config_options: JSON.stringify({ model: "gemini-4-neon" }),
        created_at: "",
      },
    ];
    const runWithRoles: TeamworkRun = {
      ...run,
      config_json: JSON.stringify({
        roles: [
          {
            role: "implementer",
            label: "Implementer",
            agentConnectionId: "agent-ag",
            configOptions: { model: "gemini-4-hydrogen" },
          },
        ],
      }),
    };

    const { container } = render(
      <TeamworkDagGraph
        run={runWithRoles}
        tasks={[makeTask("1", "T1", "implementer", [], "in_progress")]}
        agents={agents}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const card = container.querySelector('[data-task-key="T1"]') as HTMLElement;
    const chip = within(card).getByTestId("task-key-chip");
    expect(chip).toHaveTextContent("T1");
    expect(chip.className).toContain("bg-sky-400");
    expect(chip.className).toContain("text-slate-950");

    const readout = within(card).getByTestId("task-agent-readout");
    expect(readout).toHaveTextContent("Antigravity · gemini-4-hydrogen");
    expect(readout.className).toContain("font-mono");
  });

  it("renders local OS inline with agent readout, unboxed telemetry, actionable rework banner, and wide parallel stage dividers", () => {
    const onInspectWorker = vi.fn();
    const agents = [
      {
        id: "agent-ag",
        name: "Antigravity",
        transport: "stdio" as const,
        config: "{}",
        is_default: true,
        default_config_options: JSON.stringify({ model: "gemini-4-neon" }),
        created_at: "",
      },
    ];
    const t1: TeamworkTask = {
      ...makeTask("1", "T1", "implementer", [], "rework"),
      retry_count: 1,
      max_retries: 10,
      resolved_os: "windows",
      rework_feedback: "Previous attempt failed",
    };
    const t2 = makeTask("2", "T2", "implementer", ["T1"], "pending");
    const t3 = makeTask("3", "T3", "tester", ["T1"], "pending");
    const stats: TeamworkRunStats = {
      runId: "run-1",
      totalTurns: 1,
      totalSteps: 1,
      inputTokens: 10000,
      outputTokens: 4000,
      cachedReadTokens: 0,
      totalTokens: 14000,
      totalLlmMs: 5000,
      totalToolMs: 500,
      plannerTokens: 0,
      byTask: {
        "1": {
          taskId: "1",
          turns: 1,
          steps: 1,
          inputTokens: 10000,
          outputTokens: 4000,
          cachedReadTokens: 0,
          totalTokens: 14000,
          llmMs: 5000,
          toolMs: 500,
        },
      },
    };

    const { container } = render(
      <TeamworkDagGraph
        run={run}
        tasks={[t1, t2, t3]}
        stats={stats}
        agents={agents}
        onApprove={vi.fn()}
        onInspectWorker={onInspectWorker}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const t1Card = container.querySelector('[data-task-key="T1"]') as HTMLElement;
    const readout = within(t1Card).getByTestId("task-agent-readout");
    expect(readout).toHaveTextContent("Antigravity · gemini-4-neon · Windows");
    const localOsBadge = within(readout).getByTestId("task-target-badge");
    expect(localOsBadge.className).not.toContain("rounded-full");

    // Telemetry text is unboxed plain monospace
    const telemetry = t1Card.querySelector("span.tabular-nums") as HTMLElement;
    expect(telemetry).toHaveTextContent(/14.*tok/);
    expect(telemetry.className).not.toContain("bg-muted");

    // Rework callout has actionable "See log ›" button that calls onInspectWorker without opening modal
    const seeLogBtn = within(t1Card).getByRole("button", { name: /see log/i });
    fireEvent.click(seeLogBtn);
    expect(onInspectWorker).toHaveBeenCalledWith("1");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Stage dividers widen for parallel stages & bottom fade renders
    const dividers = screen.getAllByTestId("stage-divider");
    expect(dividers[0].className).toContain("max-w-[420px]");
    expect(dividers[1].className).toContain("max-w-[780px]");
    expect(screen.getByTestId("dag-bottom-fade")).toBeInTheDocument();
  });

  it("renders Resume button and interruption banner for paused and failed runs", () => {
    const onResume = vi.fn();
    const { rerender } = render(
      <TeamworkDagGraph
        run={{
          ...run,
          status: "paused",
          error: "Interrupted by app close or restart. Click Resume to continue.",
        }}
        tasks={[makeTask("1", "T1", "implementer", [], "pending")]}
        agents={[]}
        onApprove={vi.fn()}
        onResume={onResume}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        "Interrupted by app close or restart. Click Resume to continue.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^resume$/i }));
    expect(onResume).toHaveBeenCalledWith("run-1");

    rerender(
      <TeamworkDagGraph
        run={{
          ...run,
          status: "failed",
          error: "Worker T1 failed",
        }}
        tasks={[makeTask("1", "T1", "implementer", [], "failed")]}
        agents={[]}
        onApprove={vi.fn()}
        onResume={onResume}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("Worker T1 failed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^resume$/i }));
    expect(onResume).toHaveBeenCalledTimes(2);
  });

  it("renders dashed amber rework target arrows and badge when runtime tasks define rework_target_task_key", () => {
    const t1 = makeTask("1", "T1", "implementer", [], "completed");
    const t2: TeamworkTask = {
      ...makeTask("2", "T2", "tester", ["T1"], "in_progress"),
      rework_target_task_key: "T1",
    };

    const { container } = render(
      <TeamworkDagGraph
        run={run}
        tasks={[t1, t2]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const reworkBadge = screen.getByTestId("task-rework-target-badge");
    expect(reworkBadge).toHaveTextContent("Rework → T1");

    const reworkPath = container.querySelector(
      'path[data-edge-type="rework"][data-edge-from="T2"][data-edge-to="T1"]',
    );
    expect(reworkPath).not.toBeNull();
    expect(reworkPath?.getAttribute("stroke")).toBe("#f59e0b");
    expect(reworkPath?.getAttribute("stroke-dasharray")).toBe("5 4");
  });
});
