import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import * as api from "../../api";
import { setLanguagePreference } from "../../i18n";
import TeamworkDagGraph, { computeDagStages } from "./TeamworkDagGraph";
import type {
  ResolveWorkflowGateResult,
  TeamworkNote,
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
  runId = "run-1",
): TeamworkTask => ({
  id,
  run_id: runId,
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
  afterEach(async () => {
    vi.useRealTimers();
    await setLanguagePreference("en");
  });


  it("only renders and inspects tasks belonging to the run", () => {
    const ownTasks = [
      makeTask("1", "T1", "implementer", [], "completed"),
      makeTask("2", "T2", "implementer", ["T1"], "in_progress"),
    ];
    const foreignTask: TeamworkTask = {
      ...makeTask("f1", "FOREIGN", "implementer", [], "pending"),
      run_id: "run-2",
      title: "Foreign run task",
    };
    render(
      <TeamworkDagGraph
        run={run}
        tasks={[...ownTasks, foreignTask]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByText("Task T1")).toBeInTheDocument();
    expect(screen.getByText("Task T2")).toBeInTheDocument();
    expect(screen.queryByText("Foreign run task")).not.toBeInTheDocument();
  });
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

  it("renders resolved workflow task titles while keeping raw templates off the DAG", () => {
    const gateTask: TeamworkTask = {
      ...makeTask("1", "approve_release", "reviewer", [], "pending"),
      title: "Approve Release ${{ inputs.release_version }}",
      resolved_title: "Approve Release v0.1.149",
      node_kind: "human_gate",
      node_config_json: "{}",
    };
    render(
      <TeamworkDagGraph
        run={run}
        tasks={[gateTask]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getAllByText("Approve Release v0.1.149").length).toBeGreaterThan(0);
    expect(screen.queryByText(/inputs\.release_version/)).toBeNull();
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

    // Output button on card calls onInspectWorker without opening modal
    const outputBtns = screen.getAllByRole("button", {
      name: "Output",
    });
    fireEvent.click(outputBtns[0]);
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

  it("places Watch Live / Output in the telemetry footer, even without stats", () => {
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

    const viewBtn = screen.getByRole("button", { name: "Output" });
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
      autoMergeWorktrees: true,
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

    const svg = container.querySelector('svg[data-testid="dag-edges-svg"][aria-hidden="true"]');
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
    expect(cardFor("T1").className).toContain("border-success/45");

    const t2Beam = cardFor("T2").querySelector(
      '[data-testid="task-active-border-beam"]',
    ) as HTMLElement | null;
    expect(t2Beam).not.toBeNull();
    expect(t2Beam?.className).toContain("helix-dag-border-beam");
    expect(t2Beam?.style.getPropertyValue("--helix-beam-color")).toBe(
      "hsl(var(--tone-info))",
    );

    expect(
      cardFor("T3").querySelector('[data-testid="task-active-border-beam"]'),
    ).toBeNull();
    expect(cardFor("T3").className).toContain("border-border/55");

    expect(
      cardFor("T4").querySelector('[data-testid="task-active-border-beam"]'),
    ).toBeNull();
    expect(cardFor("T4").className).toContain("border-danger/55");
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
    expect(chip.className).toContain("bg-info");
    expect(chip.className).toContain("text-info-foreground");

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

  it("wraps long unbreakable failure output in the failed-run banner and task failure blocks", () => {
    const longToken =
      "workflows_webhooks_http_tests::http_inbound_webhook_enforces_body_limit_rate_limit_401_cap_and_project_isolation";
    const failedTask: TeamworkTask = {
      ...makeTask("1", "T1", "implementer", [], "failed"),
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: `Merge conflict in src/app.ts: ${longToken}`,
      rework_feedback: `Shell Check \`T1\` failed.\n\n${longToken}`,
    };

    render(
      <TeamworkDagGraph
        run={{
          ...run,
          status: "failed",
          error: `Shell Check failed on check_rust_core_server (onFail.action=fail).\n\n${longToken}`,
        }}
        tasks={[failedTask]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const banner = screen.getByText(
      /Shell Check failed on check_rust_core_server/,
    );
    expect(banner.textContent).toContain(longToken);
    expect(banner.className).toContain("min-w-0");
    expect(banner.className).toContain("flex-1");
    expect(banner.className).toContain("whitespace-pre-wrap");
    expect(banner.className).toContain("break-words");
    expect(banner.className).toContain("[overflow-wrap:anywhere]");
    expect(banner.className).toContain("max-h-48");
    expect(banner.className).toContain("overflow-y-auto");

    const card = screen
      .getByText("Task T1")
      .closest("[data-task-key]") as HTMLElement;
    const mergeAlert = within(card).getByText(/Merge conflict in src\/app\.ts/);
    expect(mergeAlert.textContent).toContain(longToken);
    expect(mergeAlert.className).toContain("break-words");
    expect(mergeAlert.className).toContain("[overflow-wrap:anywhere]");
    expect(mergeAlert.className).toContain("line-clamp-3");

    const feedback = within(card).getByText(/Shell Check `T1` failed/);
    expect(feedback.textContent).toContain(longToken);
    expect(feedback.className).toContain("break-words");
    expect(feedback.className).toContain("[overflow-wrap:anywhere]");
    expect(feedback.className).toContain("line-clamp-2");
  });

  it("renders unmerged Merge button, subtle Merged badge, and conflicted Resolve / Merge alert in DAG cards", () => {
    const onMerge = vi.fn();
    const unmergedTask: TeamworkTask = {
      ...makeTask("1", "T1", "implementer", [], "completed"),
      title: "Unmerged branch task",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: null,
    };
    const mergedTask: TeamworkTask = {
      ...makeTask("2", "T2", "implementer", [], "completed"),
      title: "Merged branch task",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t2",
      worktree_merged: true,
      worktree_merge_error: null,
    };
    const conflictedTask: TeamworkTask = {
      ...makeTask("3", "T3", "implementer", [], "completed"),
      title: "Conflicted branch task",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t3",
      worktree_merged: false,
      worktree_merge_error:
        "Merge conflict in src/app.ts. Resolve conflicts and click Resolve / Merge.",
    };

    render(
      <TeamworkDagGraph
        run={run}
        tasks={[unmergedTask, mergedTask, conflictedTask]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    const t1Card = screen
      .getByText("Unmerged branch task")
      .closest("[data-task-key]") as HTMLElement;
    const t2Card = screen
      .getByText("Merged branch task")
      .closest("[data-task-key]") as HTMLElement;
    const t3Card = screen
      .getByText("Conflicted branch task")
      .closest("[data-task-key]") as HTMLElement;

    // T1: unmerged -> actionable Merge button
    fireEvent.click(within(t1Card).getByRole("button", { name: /^merge$/i }));
    expect(onMerge).toHaveBeenCalledWith("1");

    // T2: merged -> subtle Merged badge, no actionable Merge button
    expect(within(t2Card).getByTestId("worktree-merged-badge")).toHaveTextContent(
      "Merged",
    );
    expect(
      within(t2Card).queryByRole("button", { name: /^(resolve \/ )?merge$/i }),
    ).toBeNull();

    // T3: conflicted -> alert message + actionable Resolve / Merge button
    expect(within(t3Card).getByRole("alert")).toHaveTextContent(
      /Merge conflict in src\/app\.ts/i,
    );
    const resolveBtn = within(t3Card).getByRole("button", {
      name: /resolve \/ merge/i,
    });
    fireEvent.click(resolveBtn);
    expect(onMerge).toHaveBeenCalledWith("3");
    // Clicking Resolve / Merge should not open the task inspector modal
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("toggles autoMergeWorktrees in mid-run Run Settings popover", () => {
    const onUpdateRunConfig = vi.fn();
    render(
      <TeamworkDagGraph
        run={{
          ...run,
          status: "running",
          config_json: JSON.stringify({
            maxRetries: 10,
            maxParallelWorkers: 3,
            autoMergeWorktrees: true,
          }),
        }}
        tasks={[makeTask("1", "T1", "implementer", [], "in_progress")]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onUpdateRunConfig={onUpdateRunConfig}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run settings" }));
    const autoMergeSwitch = screen.getByRole("switch", {
      name: /auto-merge clean worktrees between stages/i,
    });
    expect(autoMergeSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(autoMergeSwitch);
    expect(autoMergeSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: /^apply$/i }));
    expect(onUpdateRunConfig).toHaveBeenCalledWith("run-1", {
      maxRetries: 10,
      maxParallelWorkers: 3,
      autoMergeWorktrees: false,
    });
  });

  it("displays live-ticking wall-clock durations for active run, parallel stage, and running task while freezing completed ones", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T00:02:00Z"));

    const timedRun: TeamworkRun = {
      ...run,
      status: "running",
      started_at: "2026-12-24T00:00:00Z",
      completed_at: null,
      created_at: "2026-12-24T00:00:00Z",
      updated_at: "2026-12-24T00:01:30Z",
    };

    const t1: TeamworkTask = {
      ...makeTask("1", "T1", "planner", [], "completed"),
      started_at: "2026-12-24T00:00:05Z",
      completed_at: "2026-12-24T00:00:35Z",
    };
    const t2: TeamworkTask = {
      ...makeTask("2", "T2", "implementer", ["T1"], "completed"),
      started_at: "2026-12-24T00:00:40Z",
      completed_at: "2026-12-24T00:01:25Z",
    };
    const t3: TeamworkTask = {
      ...makeTask("3", "T3", "implementer", ["T1"], "in_progress"),
      started_at: "2026-12-24T00:01:00Z",
      completed_at: null,
    };
    const t4: TeamworkTask = {
      ...makeTask("4", "T4", "tester", ["T2", "T3"], "pending"),
      started_at: null,
      completed_at: null,
    };

    const { container } = render(
      <TeamworkDagGraph
        run={timedRun}
        tasks={[t1, t2, t3, t4]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    // Overall run: 2m 00s live
    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("2m 00s");
    // Stage 1: T1 completed 30s (frozen)
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("30s");
    // Stage 2: earliest start 00:00:40 -> now 00:02:00 = 1m 20s (live)
    expect(screen.getByTestId("stage-duration-2")).toHaveTextContent("1m 20s");
    // Stage 3: unstarted pending task -> omitted
    expect(screen.queryByTestId("stage-duration-3")).toBeNull();

    const cardFor = (key: string) =>
      container.querySelector(`[data-task-key="${key}"]`) as HTMLElement;

    expect(
      within(cardFor("T1")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("30s");
    expect(
      within(cardFor("T2")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("45s");
    expect(
      within(cardFor("T3")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("1m 00s");
    expect(
      within(cardFor("T4")).queryByTestId("task-wall-duration"),
    ).toBeNull();

    // Advance 5 seconds: live timers advance, completed timers stay frozen
    act(() => {
      vi.advanceTimersByTime(5_000);
    });

    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("2m 05s");
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("30s");
    expect(screen.getByTestId("stage-duration-2")).toHaveTextContent("1m 25s");
    expect(
      within(cardFor("T1")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("30s");
    expect(
      within(cardFor("T2")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("45s");
    expect(
      within(cardFor("T3")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("1m 05s");
  });

  it("displays frozen wall-clock durations alongside compute stats for completed runs and handles legacy rows gracefully", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T01:00:00Z"));

    const completedRun: TeamworkRun = {
      ...run,
      status: "completed",
      started_at: "2026-12-24T00:00:00Z",
      completed_at: "2026-12-24T00:02:15Z",
      created_at: "2026-12-24T00:00:00Z",
      updated_at: "2026-12-24T00:02:15Z",
    };

    const t1: TeamworkTask = {
      ...makeTask("1", "T1", "implementer", [], "completed"),
      started_at: "2026-12-24T00:00:10Z",
      completed_at: "2026-12-24T00:01:10Z",
    };
    const t2: TeamworkTask = {
      ...makeTask("2", "T2", "implementer", [], "completed"),
      started_at: "2026-12-24T00:00:20Z",
      completed_at: "2026-12-24T00:02:00Z",
    };
    // Legacy task without started_at
    const t3: TeamworkTask = {
      ...makeTask("3", "T3", "tester", ["T1", "T2"], "completed"),
      started_at: null,
      completed_at: null,
    };

    const stats: TeamworkRunStats = {
      runId: "run-1",
      totalTurns: 2,
      totalSteps: 2,
      inputTokens: 5000,
      outputTokens: 1000,
      cachedReadTokens: 0,
      totalTokens: 6000,
      totalLlmMs: 12000,
      totalToolMs: 3000,
      plannerTokens: 1000,
      byTask: {
        "1": {
          taskId: "1",
          turns: 1,
          steps: 1,
          inputTokens: 2000,
          outputTokens: 500,
          cachedReadTokens: 0,
          totalTokens: 2500,
          llmMs: 6000,
          toolMs: 1500,
        },
      },
    };

    const { container } = render(
      <TeamworkDagGraph
        run={completedRun}
        tasks={[t1, t2, t3]}
        stats={stats}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("2m 15s");
    expect(screen.getByTestId("dag-run-compute-duration")).toHaveTextContent(
      "15.0s compute",
    );
    // Parallel stage 1: earliest 00:00:10 -> latest 00:02:00 = 1m 50s
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("1m 50s");
    // Stage 2 has only legacy task without started_at -> omitted
    expect(screen.queryByTestId("stage-duration-2")).toBeNull();

    const t1Card = container.querySelector('[data-task-key="T1"]') as HTMLElement;
    expect(within(t1Card).getByTestId("task-wall-duration")).toHaveTextContent(
      "1m 00s",
    );
    expect(
      within(t1Card).getByTestId("task-compute-duration"),
    ).toHaveTextContent("(7.5s compute)");

    const t3Card = container.querySelector('[data-task-key="T3"]') as HTMLElement;
    expect(within(t3Card).queryByTestId("task-wall-duration")).toBeNull();

    // Advancing time does not mutate terminal durations
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("2m 15s");
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("1m 50s");
  });

  it("freezes run, stage, and rework task timers while paused and resumes live ticking on resume", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T00:05:00Z"));

    const pausedRun: TeamworkRun = {
      ...run,
      status: "paused",
      started_at: "2026-12-24T00:00:00Z",
      completed_at: null,
      created_at: "2026-12-24T00:00:00Z",
      updated_at: "2026-12-24T00:02:00Z",
    };

    const reworkTask: TeamworkTask = {
      ...makeTask("1", "T1", "implementer", [], "rework"),
      started_at: "2026-12-24T00:00:30Z",
      completed_at: null,
      updated_at: "2026-12-24T00:01:30Z",
    };

    const { container, rerender } = render(
      <TeamworkDagGraph
        run={pausedRun}
        tasks={[reworkTask]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const cardFor = (key: string) =>
      container.querySelector(`[data-task-key="${key}"]`) as HTMLElement;

    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("2m 00s");
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("1m 00s");
    expect(
      within(cardFor("T1")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("1m 00s");

    // While paused, advancing time must not tick run, stage, or rework task durations
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("2m 00s");
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("1m 00s");
    expect(
      within(cardFor("T1")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("1m 00s");

    // Resume run -> timers tick live from original started_at (now = 00:05:10)
    rerender(
      <TeamworkDagGraph
        run={{
          ...pausedRun,
          status: "running",
          updated_at: "2026-12-24T00:05:10Z",
        }}
        tasks={[
          {
            ...reworkTask,
            status: "in_progress",
            updated_at: "2026-12-24T00:05:10Z",
          },
        ]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("5m 10s");
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("4m 40s");
    expect(
      within(cardFor("T1")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("4m 40s");

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByTestId("dag-run-duration")).toHaveTextContent("5m 15s");
    expect(screen.getByTestId("stage-duration-1")).toHaveTextContent("4m 45s");
    expect(
      within(cardFor("T1")).getByTestId("task-wall-duration"),
    ).toHaveTextContent("4m 45s");
  });

  it("renders the collapsible initial prompt below the Execution Graph summary bar", () => {
    render(
      <TeamworkDagGraph
        run={{
          ...run,
          goal_prompt: "Build mdnotes\nwith live preview",
        }}
        tasks={[makeTask("1", "T1", "implementer", [])]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    expect(screen.getByTestId("teamwork-goal-prompt-preview")).toHaveTextContent(
      "Build mdnotes with live preview",
    );
    fireEvent.click(
      screen.getByRole("button", { name: /expand initial prompt/i }),
    );
    expect(screen.getByTestId("teamwork-goal-prompt-body").textContent).toBe(
      "Build mdnotes\nwith live preview",
    );
  });

  it("shows loading state, prevents duplicate merges, displays inline errors, and updates to Merged on success", async () => {
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    const onMerge = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const conflictedTask: TeamworkTask = {
      ...makeTask("t-conflict", "T1", "implementer", [], "completed"),
      title: "Conflicted branch task",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: "Conflict in src/app.ts",
    };
    const cleanTask: TeamworkTask = {
      ...makeTask("t-clean", "T2", "implementer", [], "completed"),
      title: "Clean unmerged task",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t2",
      worktree_merged: false,
      worktree_merge_error: null,
    };

    const { rerender } = render(
      <TeamworkDagGraph
        run={run}
        tasks={[conflictedTask, cleanTask]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    const conflictCard = screen
      .getByText("Conflicted branch task")
      .closest("[data-task-key]") as HTMLElement;
    const resolveBtn = within(conflictCard).getByRole("button", {
      name: /resolve \/ merge/i,
    });

    fireEvent.click(resolveBtn);
    const resolvingBtn = within(conflictCard).getByRole("button", {
      name: /resolving\.\.\./i,
    });
    expect(resolvingBtn).toBeDisabled();
    expect(resolvingBtn.querySelector(".animate-spin")).toBeTruthy();

    // Duplicate click while in flight is ignored
    fireEvent.click(resolvingBtn);
    expect(onMerge).toHaveBeenCalledTimes(1);

    // Reject first attempt -> inline error shown and button re-enabled
    await act(async () => {
      rejectFirst(new Error("Auto-resolve failed: dirty working tree"));
    });
    await waitFor(() => {
      expect(
        within(conflictCard).getByTestId("worktree-merge-error"),
      ).toHaveTextContent("Auto-resolve failed: dirty working tree");
    });
    const retryResolveBtn = within(conflictCard).getByRole("button", {
      name: /resolve \/ merge/i,
    });
    expect(retryResolveBtn).not.toBeDisabled();

    // Clean task loading state ("Merging...")
    const cleanCard = screen
      .getByText("Clean unmerged task")
      .closest("[data-task-key]") as HTMLElement;
    fireEvent.click(within(cleanCard).getByRole("button", { name: /^merge$/i }));
    const mergingBtn = within(cleanCard).getByRole("button", {
      name: /merging\.\.\./i,
    });
    expect(mergingBtn).toBeDisabled();
    expect(mergingBtn.querySelector(".animate-spin")).toBeTruthy();

    await act(async () => {
      resolveSecond();
    });

    // Simulate parent updating task state to merged on success
    rerender(
      <TeamworkDagGraph
        run={run}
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
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={onMerge}
      />,
    );

    expect(
      within(conflictCard).getByTestId("worktree-merged-badge"),
    ).toHaveTextContent("Merged");
    expect(
      within(conflictCard).queryByTestId("worktree-merge-error"),
    ).toBeNull();
    expect(
      within(cleanCard).getByTestId("worktree-merged-badge"),
    ).toHaveTextContent("Merged");
  });

  it("renders Workflow Run Header Strip, Check & Loop nodes, Human Gate Hero Card, Structured Outputs, and Save as Workflow", async () => {
    const resolvedPayload: ResolveWorkflowGateResult = {
      runId: "wf-run-368",
      taskId: "t-gate",
      taskKey: "merge_gate",
      decision: "approve",
      note: "Ship it!",
      routedToTaskKey: null,
      resetTaskKeys: [],
      alreadyResolved: false,
      taskStatus: "completed",
      runStatus: "running",
      run: { ...run, id: "wf-run-368", status: "running" },
      task: makeTask("t-gate", "merge_gate", "human_gate", ["review_fix"], "completed"),
    };
    const resolveSpy = vi
      .spyOn(api, "resolveWorkflowGate")
      .mockResolvedValue(resolvedPayload);
    const onGateResolved = vi.fn();
    const onSaveAsWorkflow = vi.fn();
    const onOpenWorkspaceFile = vi.fn();

    const workflowRun: TeamworkRun = {
      ...run,
      id: "wf-run-368",
      status: "awaiting_gate",
      workflow_id: "repo:feature-ship",
      workflow_slug: "feature-ship",
      execution_mode: "strict_workflow",
      integration_branch: "helix/wf-368",
      worker_node_id: "node-linux",
      workflow_inputs_json: JSON.stringify({ issue: "#364", base: "main" }),
    };

    const wfTasks: TeamworkTask[] = [
      {
        ...makeTask("t-spec", "spec", "architect", [], "completed", "wf-run-368"),
        title: "Spec & Plan",
        node_kind: "agent",
        node_config_json: JSON.stringify({
          workflowName: "Feature Ship Pipeline",
          stageId: "design",
          stageName: "Spec",
          stageIndex: 0,
        }),
      },
      {
        ...makeTask("t-impl", "impl_backend", "backend_engineer", ["spec"], "completed", "wf-run-368"),
        title: "Backend Gate Sync",
        node_kind: "agent",
        outputs_json: JSON.stringify({ pr_number: 368 }),
      },
      {
        ...makeTask("t-check", "verify", "check", ["impl_backend"], "completed", "wf-run-368"),
        title: "Shell Check",
        node_kind: "check",
        node_config_json: JSON.stringify({
          workflowName: "Feature Ship Pipeline",
          stageId: "verify",
          stageName: "Check",
          stageIndex: 2,
          command: "pnpm exec tsc --noEmit && pnpm test",
          expect: "exit_0",
        }),
        outputs_json: JSON.stringify({
          exit_code: 0,
          duration_ms: 28000,
          passed: true,
          tests_passed: 180,
          stdout_tail: "180 tests passed",
        }),
      },
      {
        ...makeTask("t-loop", "review_fix", "reviewer", ["verify"], "completed", "wf-run-368"),
        title: "Review ⇄ Fix",
        node_kind: "loop",
        loop_iteration: 2,
        loop_max_iterations: 3,
        node_config_json: JSON.stringify({
          workflowName: "Feature Ship Pipeline",
          stageId: "quality_loop",
          stageName: "Loop",
          stageIndex: 3,
          maxIterations: 3,
          onExhausted: "human_gate",
          evaluator: { role: "reviewer" },
          optimizer: { role: "implementer" },
        }),
        outputs_json: JSON.stringify({
          verdict: "APPROVE",
          passed: true,
          iterationsUsed: 2,
          maxIterations: 3,
          findings: [],
        }),
      },
      {
        ...makeTask("t-gate", "merge_gate", "human_gate", ["review_fix"], "awaiting_gate", "wf-run-368"),
        title: "Merge PR #368",
        node_kind: "human_gate",
        gate_payload_json: JSON.stringify({
          runId: "wf-run-368",
          taskId: "t-gate",
          taskKey: "merge_gate",
          workflowName: "Feature Ship Pipeline",
          stageName: "Merge PR #368",
          title: "Ready to Merge PR #368?",
          summary: "feat(workflows): add durable gate sync",
          prompt: "Review checks and previews before merging.",
          previewArtifacts: [
            {
              path: "previews/dark-ui.png",
              name: "dark-ui.png",
              kind: "image",
              exists: true,
            },
            {
              path: "artifacts/diff.md",
              name: "diff.md",
              kind: "markdown",
              exists: true,
              snippet: "### Diff Summary\n- 6 files changed",
            },
          ],
          upstreamOutputs: {
            open_pr: { pr_number: 368 },
          },
          summaryPills: [
            {
              stepId: "verify",
              kind: "check",
              label: "tsc + 180 tests passed",
              tone: "passed",
              exitCode: 0,
              detail: "Deterministic check ran in 28s",
            },
            {
              stepId: "review_fix",
              kind: "loop",
              label: "APPROVE",
              tone: "passed",
              verdict: "APPROVE",
              iteration: 2,
              maxIterations: 3,
              detail: "0 blocking issues",
            },
          ],
          availableActions: {
            approve: { enabled: true, label: "Approve & Merge" },
            requestChanges: {
              enabled: true,
              label: "Request Changes",
              routeTo: "impl_backend",
            },
            abort: { enabled: true, label: "Abort" },
          },
          createdAt: "2026-12-30T00:00:00Z",
        }),
      },
    ];

    const wfNotes: TeamworkNote[] = [];

    const { container } = render(
      <TeamworkDagGraph
        run={workflowRun}
        tasks={wfTasks}
        notes={wfNotes}
        agents={[]}
        workerNodes={[
          {
            id: "node-linux",
            name: "Server Linux",
            kind: "remote_helix",
            url: "http://10.0.0.2:7777",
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
        ]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
        onSaveAsWorkflow={onSaveAsWorkflow}
        onGateResolved={onGateResolved}
      />,
    );

    // Zero internal "0-token" jargon anywhere in rendered DOM
    expect(container.textContent).not.toMatch(/0-token/i);

    // Workflow Run Header Strip
    const header = screen.getByTestId("workflow-run-header-strip");
    expect(within(header).getByText("Feature Ship Pipeline")).toBeInTheDocument();
    expect(within(header).getByTestId("workflow-header-paused-gate-pill")).toHaveTextContent(
      /paused · human gate/i,
    );
    expect(within(header).getByTestId("workflow-input-chip-issue")).toHaveTextContent(
      "issue: #364",
    );
    expect(within(header).getByTestId("workflow-header-branch-pill")).toHaveTextContent(
      "helix/wf-368",
    );
    expect(within(header).getByTestId("workflow-header-worker-pill")).toHaveTextContent(
      "Server Linux",
    );
    expect(within(header).getByTestId("workflow-stage-progress-summary")).toHaveTextContent(
      /4 completed/i,
    );
    expect(within(header).getByTestId("workflow-stage-progress-summary")).toHaveTextContent(
      /1 awaiting approval/i,
    );

    // Shell Check node card
    const checkCard = container.querySelector('[data-task-key="verify"]') as HTMLElement;
    expect(within(checkCard).getByTestId("dag-node-check-badge")).toHaveTextContent(
      /local check/i,
    );
    expect(within(checkCard).getByTestId("dag-check-exit-pill")).toHaveTextContent(
      "EXIT 0",
    );
    expect(within(checkCard).getByText(/tsc --noEmit/)).toBeInTheDocument();

    // Bounded Loop node card
    const loopCard = container.querySelector('[data-task-key="review_fix"]') as HTMLElement;
    expect(loopCard.className).toContain("border-dashed");
    expect(within(loopCard).getByTestId("dag-loop-pass-pill")).toHaveTextContent(
      "Pass 2/3",
    );
    expect(within(loopCard).getByTestId("dag-loop-verdict-pill")).toHaveTextContent(
      "APPROVE",
    );

    // Inline Amber Human Approval Gate Hero Card
    const gateHero = screen.getByTestId("workflow-human-gate-hero-card");
    expect(within(gateHero).getByText("Ready to Merge PR #368?")).toBeInTheDocument();
    expect(within(gateHero).getByTestId("gate-hero-check-summary")).toHaveTextContent(
      "EXIT 0",
    );
    expect(within(gateHero).getByTestId("gate-hero-loop-summary")).toHaveTextContent(
      "Pass 2/3",
    );

    // Clicking visual preview calls onOpenWorkspaceFile
    fireEvent.click(within(gateHero).getByRole("button", { name: /dark-ui\.png/i }));
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith("previews/dark-ui.png");

    // Structured Step Outputs card
    const outputsPanel = screen.getByTestId("workflow-structured-outputs-panel");
    expect(
      within(outputsPanel).getByTestId("structured-output-row-verify-tests_passed"),
    ).toHaveTextContent("180");
    expect(
      within(outputsPanel).getByTestId("structured-output-row-review_fix-verdict"),
    ).toHaveTextContent('"APPROVE"');

    // Save as Workflow CTA card
    fireEvent.click(screen.getByTestId("dag-save-as-workflow-btn"));
    expect(onSaveAsWorkflow).toHaveBeenCalledWith(workflowRun, wfTasks, wfNotes);

    // Steering note + Approve & Merge wired to resolveWorkflowGate
    const noteInput = within(gateHero).getByRole("textbox", {
      name: /optional steering note/i,
    });
    fireEvent.change(noteInput, { target: { value: "Ship it!" } });
    fireEvent.click(within(gateHero).getByTestId("gate-approve-btn"));

    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith({
        runId: "wf-run-368",
        taskId: "t-gate",
        decision: "approve",
        note: "Ship it!",
        routeTo: undefined,
      });
    });
    await waitFor(() => {
      expect(onGateResolved).toHaveBeenCalledWith(resolvedPayload);
      expect(
        within(gateHero).getByTestId("workflow-gate-resolved-banner"),
      ).toBeInTheDocument();
    });

    resolveSpy.mockRestore();
  });

  it("supports Request Changes with routeTo, Abort, and error display on Human Gate Hero Card plus inverted Shell Check exit badge", async () => {
    const resolveSpy = vi
      .spyOn(api, "resolveWorkflowGate")
      .mockRejectedValueOnce(new Error("Gate lock conflict"))
      .mockResolvedValueOnce({
        runId: "wf-run-2",
        taskId: "t-gate-2",
        taskKey: "plan_gate",
        decision: "request_changes",
        note: "Add error handling",
        routedToTaskKey: "spec",
        resetTaskKeys: ["spec"],
        alreadyResolved: false,
        taskStatus: "pending",
        runStatus: "running",
        run: { ...run, id: "wf-run-2", status: "running" },
        task: makeTask("t-gate-2", "plan_gate", "human_gate", ["repro"], "pending"),
      });

    const wfRun: TeamworkRun = {
      ...run,
      id: "wf-run-2",
      status: "awaiting_gate",
      workflow_id: "repo:bug-repro",
    };

    const wfTasks: TeamworkTask[] = [
      {
        ...makeTask("t-repro", "repro", "check", [], "completed", "wf-run-2"),
        title: "Verify Failing Repro",
        node_kind: "check",
        node_config_json: JSON.stringify({
          command: "pnpm exec vitest run bug.test.ts",
          expect: "exit_nonzero",
        }),
        outputs_json: JSON.stringify({
          exit_code: 1,
          passed: true,
          expect: "exit_nonzero",
          duration_ms: 1400,
        }),
      },
      {
        ...makeTask("t-gate-2", "plan_gate", "human_gate", ["repro"], "awaiting_gate", "wf-run-2"),
        title: "Approve Fix Plan",
        node_kind: "human_gate",
        gate_payload_json: JSON.stringify({
          runId: "wf-run-2",
          taskId: "t-gate-2",
          taskKey: "plan_gate",
          title: "Approve Fix Plan",
          prompt: "Confirm reproduction before patching.",
          previewArtifacts: [],
          upstreamOutputs: {},
          summaryPills: [],
          availableActions: {
            approve: { enabled: true, label: "Approve" },
            requestChanges: {
              enabled: true,
              label: "Request Changes",
              routeTo: "spec",
            },
            abort: { enabled: true, label: "Abort" },
          },
          createdAt: "2026-12-30T00:00:00Z",
        }),
      },
    ];

    render(
      <TeamworkDagGraph
        run={wfRun}
        tasks={wfTasks}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    // Inverted check displays EXIT 1 (expected)
    expect(screen.getByTestId("dag-check-exit-pill")).toHaveTextContent(
      "EXIT 1 (expected)",
    );

    const gateHero = screen.getByTestId("workflow-human-gate-hero-card");
    const noteInput = within(gateHero).getByRole("textbox", {
      name: /optional steering note/i,
    });
    fireEvent.change(noteInput, { target: { value: "Add error handling" } });

    // First click fails and shows error alert
    fireEvent.click(within(gateHero).getByTestId("gate-request-changes-btn"));
    await waitFor(() => {
      expect(within(gateHero).getByTestId("workflow-gate-error")).toHaveTextContent(
        /Gate lock conflict/,
      );
    });

    // Retry Request Changes succeeds with routeTo
    fireEvent.click(within(gateHero).getByTestId("gate-request-changes-btn"));
    await waitFor(() => {
      expect(resolveSpy).toHaveBeenLastCalledWith({
        runId: "wf-run-2",
        taskId: "t-gate-2",
        decision: "request_changes",
        note: "Add error handling",
        routeTo: "spec",
      });
    });
    await waitFor(() => {
      expect(
        within(gateHero).getByTestId("workflow-gate-resolved-banner"),
      ).toBeInTheDocument();
    });

    resolveSpy.mockRestore();
  });

  it("resets WorkflowHumanGateHeroCard local resolved/steering state when advancing to a different gate task", async () => {
    const wfRun: TeamworkRun = {
      ...run,
      id: "wf-run-seq",
      status: "awaiting_gate",
      workflow_id: "repo:feature-ship",
      workflow_slug: "feature-ship",
    };

    const gateA: TeamworkTask = {
      ...makeTask("t-gate-a", "spec_gate", "human_gate", [], "awaiting_gate", "wf-run-seq"),
      title: "Approve Spec",
      node_kind: "human_gate",
      gate_payload_json: JSON.stringify({
        runId: "wf-run-seq",
        taskId: "t-gate-a",
        taskKey: "spec_gate",
        title: "Approve Spec",
        prompt: "Review spec A",
        previewArtifacts: [],
        upstreamOutputs: {},
        summaryPills: [],
        availableActions: {
          approve: { enabled: true, label: "Approve Spec" },
          requestChanges: { enabled: true, label: "Request Changes" },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-30T00:00:00Z",
      }),
    };

    const resolveSpy = vi
      .spyOn(api, "resolveWorkflowGate")
      .mockResolvedValue({
        runId: "wf-run-seq",
        taskId: "t-gate-a",
        taskKey: "spec_gate",
        decision: "approve",
        resetTaskKeys: [],
        alreadyResolved: false,
        taskStatus: "completed",
        runStatus: "running",
        run: { ...wfRun, status: "running" },
        task: { ...gateA, status: "completed" },
      });

    const gateB: TeamworkTask = {
      ...makeTask("t-gate-b", "merge_gate", "human_gate", ["spec_gate"], "awaiting_gate", "wf-run-seq"),
      title: "Approve Merge",
      node_kind: "human_gate",
      gate_payload_json: JSON.stringify({
        runId: "wf-run-seq",
        taskId: "t-gate-b",
        taskKey: "merge_gate",
        title: "Approve Merge",
        prompt: "Review PR merge B",
        previewArtifacts: [],
        upstreamOutputs: {},
        summaryPills: [],
        availableActions: {
          approve: { enabled: true, label: "Approve Merge" },
          requestChanges: { enabled: true, label: "Request Changes" },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-30T00:05:00Z",
      }),
    };

    const { rerender } = render(
      <TeamworkDagGraph
        run={wfRun}
        tasks={[gateA]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const heroA = screen.getByTestId("workflow-human-gate-hero-card");
    fireEvent.change(
      within(heroA).getByRole("textbox", { name: /optional steering note/i }),
      { target: { value: "Looks good for spec" } },
    );
    fireEvent.click(within(heroA).getByTestId("gate-approve-btn"));
    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    });

    // Advance run to gate B -> steering note and resolved state MUST reset cleanly
    rerender(
      <TeamworkDagGraph
        run={wfRun}
        tasks={[{ ...gateA, status: "completed" }, gateB]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const heroB = screen.getByTestId("workflow-human-gate-hero-card");
    expect(heroB).toHaveTextContent("Approve Merge");
    expect(
      within(heroB).getByRole("textbox", { name: /optional steering note/i }),
    ).toHaveValue("");
    expect(within(heroB).getByTestId("gate-approve-btn")).toBeEnabled();

    resolveSpy.mockRestore();
  });

  it("shows portaled Merged branch tooltip on hover, keyboard focus + Escape, and mobile tap without opening parent task modal", () => {
    const mergedRun: TeamworkRun = {
      ...run,
      integration_branch: "helix/tw-ce373d27",
    };
    const mergedTask: TeamworkTask = {
      ...makeTask("t-merged", "T2", "implementer", [], "completed"),
      title: "Add merge tooltip",
      use_worktree: true,
      worktree_branch: "helix/tw-ce373d27-t2",
      worktree_merged: true,
    };

    render(
      <TeamworkDagGraph
        run={mergedRun}
        tasks={[mergedTask]}
        notes={[]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const badge = screen.getByTestId("worktree-merged-badge");
    // Accessible <button type="button"> with zero nested <button> elements
    expect(badge.tagName).toBe("BUTTON");
    expect(badge).toHaveAttribute("type", "button");
    expect(badge.parentElement?.closest("button")).toBeNull();
    expect(badge.querySelector("button")).toBeNull();
    expect(badge).toHaveTextContent("Merged");
    expect(badge).toHaveAttribute(
      "aria-label",
      "Merge details: helix/tw-ce373d27-t2 into helix/tw-ce373d27",
    );
    expect(badge).toHaveAttribute("aria-expanded", "false");
    expect(badge).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByTestId("worktree-merged-tooltip")).toBeNull();

    // 1. Desktop hover opens portaled tooltip in document.body above DAG cards
    fireEvent.mouseEnter(badge);
    const hoverTooltip = screen.getByTestId("worktree-merged-tooltip");
    expect(hoverTooltip).toHaveAttribute("role", "tooltip");
    expect(hoverTooltip.parentElement).toBe(document.body);
    expect(hoverTooltip.className).toContain("z-[70]");
    expect(hoverTooltip.className).toContain("max-w-[calc(100vw-16px)]");
    expect(badge).toHaveAttribute("aria-expanded", "true");
    expect(badge).toHaveAttribute("aria-describedby", hoverTooltip.id);
    expect(hoverTooltip).toHaveTextContent(
      "Merged helix/tw-ce373d27-t2 → helix/tw-ce373d27",
    );
    // Optional metadata row omitted cleanly when no SHA or timestamp exists
    expect(
      within(hoverTooltip).queryByTestId("worktree-merged-tooltip-meta"),
    ).toBeNull();

    fireEvent.mouseLeave(badge);
    expect(screen.queryByTestId("worktree-merged-tooltip")).toBeNull();
    expect(badge).toHaveAttribute("aria-expanded", "false");

    // 2. Keyboard focus opens tooltip, Enter/Space stops propagation, Escape dismisses
    fireEvent.focus(badge);
    expect(screen.getByTestId("worktree-merged-tooltip")).toBeInTheDocument();

    fireEvent.keyDown(badge, { key: "Enter" });
    fireEvent.keyDown(badge, { key: " " });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(badge, { key: "Escape" });
    expect(screen.queryByTestId("worktree-merged-tooltip")).toBeNull();
    expect(badge).toHaveAttribute("aria-expanded", "false");

    // Blur + re-focus re-opens tooltip cleanly
    fireEvent.blur(badge);
    fireEvent.focus(badge);
    expect(screen.getByTestId("worktree-merged-tooltip")).toBeInTheDocument();
    fireEvent.blur(badge);
    expect(screen.queryByTestId("worktree-merged-tooltip")).toBeNull();

    // 3. Mobile tap toggles tooltip and stops propagation so task modal does NOT open
    fireEvent.click(badge);
    expect(screen.getByTestId("worktree-merged-tooltip")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Tapping outside closes the tooltip
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("worktree-merged-tooltip")).toBeNull();

    // Tap open again, then tap badge again to toggle closed
    fireEvent.click(badge);
    expect(screen.getByTestId("worktree-merged-tooltip")).toBeInTheDocument();
    fireEvent.click(badge);
    expect(screen.queryByTestId("worktree-merged-tooltip")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows fallback target workspace label and clamps Merged tooltip within 375px mobile viewport", () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 375,
    });

    try {
      const mergedTask: TeamworkTask = {
        ...makeTask("t-fallback", "T3", "implementer", [], "completed"),
        title: "Fallback target merge",
        use_worktree: true,
        worktree_branch: "helix-tw-run1-t3",
        worktree_merged: true,
      };

      render(
        <TeamworkDagGraph
          run={{ ...run, integration_branch: null }}
          tasks={[mergedTask]}
          notes={[]}
          agents={[]}
          onApprove={vi.fn()}
          onInspectWorker={vi.fn()}
          onRetryTask={vi.fn()}
          onSkipTask={vi.fn()}
          onMergeWorktree={vi.fn()}
        />,
      );

      const badge = screen.getByTestId("worktree-merged-badge");
      vi.spyOn(badge, "getBoundingClientRect").mockReturnValue({
        x: 310,
        y: 120,
        top: 120,
        bottom: 140,
        left: 310,
        right: 365,
        width: 55,
        height: 20,
        toJSON: () => ({}),
      });

      expect(badge).toHaveAttribute(
        "aria-label",
        "Merge details: helix-tw-run1-t3 into target workspace",
      );

      fireEvent.click(badge);
      const tooltip = screen.getByTestId("worktree-merged-tooltip");
      expect(tooltip).toHaveTextContent(
        "Merged helix-tw-run1-t3 → target workspace",
      );
      const leftPx = Number.parseFloat(tooltip.style.left);
      expect(leftPx).toBeGreaterThanOrEqual(8);
      expect(leftPx).toBeLessThanOrEqual(375 - 8);
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
    }
  });

  it("displays short 7-char merge commit SHA and formatted merge timestamp when available on task or status notes", () => {
    const mergedRun: TeamworkRun = {
      ...run,
      integration_branch: "helix/tw-99aa11bb",
    };
    const taskWithExplicitMeta = {
      ...makeTask("t-sha", "T1", "implementer", [], "completed"),
      title: "Explicit merge metadata",
      use_worktree: true,
      worktree_branch: "helix/tw-99aa11bb-t1",
      worktree_merged: true,
      worktree_merge_commit_sha: "a1b2c3d4e5f6789012345678901234567890abcd",
      worktree_merged_at: "2026-12-30T01:15:00Z",
    } as TeamworkTask;

    const taskWithNoteTimestamp: TeamworkTask = {
      ...makeTask("t-note", "T2", "tester", ["T1"], "completed"),
      title: "Note-derived merge timestamp",
      use_worktree: true,
      worktree_branch: "helix/tw-99aa11bb-t2",
      worktree_merged: true,
    };

    const mergeNotes: TeamworkNote[] = [
      {
        id: "note-merge-t2",
        run_id: "run-1",
        task_id: "t-note",
        author_role: "orchestrator",
        author_label: "Orchestrator",
        kind: "status",
        content:
          "Auto-merged worktree branch `helix/tw-99aa11bb-t2` for T2 into target workspace (commit deadbeef1234567).",
        created_at: "2026-12-30T01:20:00Z",
      },
    ];

    render(
      <TeamworkDagGraph
        run={mergedRun}
        tasks={[taskWithExplicitMeta, taskWithNoteTimestamp]}
        notes={mergeNotes}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const card1 = screen
      .getByText("Explicit merge metadata")
      .closest("[data-task-key]") as HTMLElement;
    const badge1 = within(card1).getByTestId("worktree-merged-badge");
    fireEvent.mouseEnter(badge1);

    const tooltip1 = screen.getByTestId("worktree-merged-tooltip");
    expect(tooltip1).toHaveTextContent(
      "Merged helix/tw-99aa11bb-t1 → helix/tw-99aa11bb",
    );
    expect(
      within(tooltip1).getByTestId("worktree-merged-tooltip-sha"),
    ).toHaveTextContent("Commit a1b2c3d");
    expect(
      within(tooltip1).getByTestId("worktree-merged-tooltip-sha"),
    ).not.toHaveTextContent("a1b2c3d4");
    expect(
      within(tooltip1).getByTestId("worktree-merged-tooltip-time"),
    ).toHaveTextContent(/^Merged .+/);
    fireEvent.mouseLeave(badge1);

    const card2 = screen
      .getByText("Note-derived merge timestamp")
      .closest("[data-task-key]") as HTMLElement;
    const badge2 = within(card2).getByTestId("worktree-merged-badge");
    fireEvent.mouseEnter(badge2);

    const tooltip2 = screen.getByTestId("worktree-merged-tooltip");
    expect(tooltip2).toHaveTextContent(
      "Merged helix/tw-99aa11bb-t2 → helix/tw-99aa11bb",
    );
    expect(
      within(tooltip2).getByTestId("worktree-merged-tooltip-sha"),
    ).toHaveTextContent("Commit deadbee");
    expect(
      within(tooltip2).getByTestId("worktree-merged-tooltip-time"),
    ).toHaveTextContent(/^Merged .+/);
  });

  it("renders single-line compact Output, Switch, Watch Live, and Inspect output footer pills with whitespace-nowrap and shrink-0", () => {
    const completedTask = makeTask("1", "T1", "implementer", [], "completed");
    const runningTask = makeTask("2", "T2", "implementer", ["T1"], "in_progress");
    const checkTask: TeamworkTask = {
      ...makeTask("3", "T3", "check", ["T1"], "completed"),
      worker_session_id: null,
      node_kind: "check",
      node_config_json: JSON.stringify({
        command: "pnpm test",
        expect: "exit_0",
      }),
      outputs_json: JSON.stringify({
        exit_code: 0,
        passed: true,
        duration_ms: 1200,
      }),
    };

    const stats: TeamworkRunStats = {
      runId: "run-1",
      totalTurns: 3,
      totalSteps: 5,
      inputTokens: 120_000,
      outputTokens: 24_000,
      cachedReadTokens: 0,
      totalTokens: 144_000,
      totalLlmMs: 42_000,
      totalToolMs: 8_000,
      plannerTokens: 0,
      byTask: {
        "1": {
          taskId: "1",
          turns: 2,
          steps: 3,
          inputTokens: 80_000,
          outputTokens: 16_000,
          cachedReadTokens: 0,
          totalTokens: 96_000,
          llmMs: 28_000,
          toolMs: 5_000,
        },
        "2": {
          taskId: "2",
          turns: 1,
          steps: 2,
          inputTokens: 40_000,
          outputTokens: 8_000,
          cachedReadTokens: 0,
          totalTokens: 48_000,
          llmMs: 14_000,
          toolMs: 3_000,
        },
      },
    };

    const { container } = render(
      <TeamworkDagGraph
        run={run}
        tasks={[completedTask, runningTask, checkTask]}
        stats={stats}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    // Completed task uses concise "Output" label instead of wrapping "View Output"
    expect(screen.queryByRole("button", { name: "View Output" })).toBeNull();

    const t1Card = container.querySelector('[data-task-key="T1"]') as HTMLElement;
    const t2Card = container.querySelector('[data-task-key="T2"]') as HTMLElement;
    const t3Card = container.querySelector('[data-task-key="T3"]') as HTMLElement;

    const outputBtn = within(t1Card).getByRole("button", { name: "Output" });
    const switchBtn = within(t1Card).getByRole("button", {
      name: "Configure T1",
    });
    const watchLiveBtn = within(t2Card).getByRole("button", {
      name: "Watch Live",
    });
    const inspectOutputBtn = within(t3Card).getByRole("button", {
      name: "Inspect output",
    });

    expect(switchBtn).toHaveTextContent("Switch");
    expect(outputBtn).toHaveTextContent("Output");
    expect(watchLiveBtn).toHaveTextContent("Watch Live");
    expect(inspectOutputBtn).toHaveTextContent("Inspect output");

    for (const pill of [outputBtn, switchBtn, watchLiveBtn, inspectOutputBtn]) {
      expect(pill.className).toContain("whitespace-nowrap");
      expect(pill.className).toContain("shrink-0");
      expect(pill.className).toContain("h-5");
      expect(pill.className).toContain("leading-none");
      expect(pill.className).toContain("rounded-full");
      const icon = pill.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("class")).toContain("shrink-0");
    }

    // Narrow-safe footer: action pills wrap onto the next row instead of clipping,
    // while the telemetry readout can shrink/wrap.
    const t1Actions = within(t1Card).getByTestId("dag-card-footer-actions");
    expect(t1Actions.className).toContain("flex-wrap");
    expect(t1Actions.className).toContain("min-w-0");
    expect(t1Actions.className).not.toContain("shrink-0");
    const t1Telemetry = t1Card.querySelector("span.tabular-nums") as HTMLElement;
    expect(t1Telemetry.className).toContain("min-w-0");
  });

  it("renders bounded-loop live phase, both role actors, and role-scoped Switch updates", () => {
    const agents = [
      {
        id: "agent-copilot",
        name: "GitHub Copilot CLI",
        transport: "stdio" as const,
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "",
      },
      {
        id: "agent-omp",
        name: "Oh My Pi (OMP)",
        transport: "stdio" as const,
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "",
      },
    ];
    const onUpdateTask = vi.fn();
    const onRetryTask = vi.fn();
    const loopTask: TeamworkTask = {
      ...makeTask("loop-1", "ux_review_loop", "ux_engineer", [], "in_progress"),
      title: "UX Review and Improve Loop",
      node_kind: "loop",
      loop_iteration: 2,
      loop_max_iterations: 6,
      node_config_json: JSON.stringify({
        stageId: "ux_review",
        stageName: "UX Review",
        stageIndex: 0,
        maxIterations: 6,
        onExhausted: "human_gate",
        evaluator: {
          role: "ux_reviewer",
          agentConnectionId: "agent-copilot",
          agentName: "GitHub Copilot CLI",
          model: "gemini-4-hydrogen",
          prompt: "Review",
        },
        optimizer: {
          role: "ux_engineer",
          agentConnectionId: "agent-omp",
          agentName: "Oh My Pi (OMP)",
          model: "homelab/auto",
          prompt: "Fix",
          useWorktree: true,
        },
        postFixCheck: { command: "pnpm run build", expect: "exit_0" },
      }),
      outputs_json: JSON.stringify({
        currentPhase: "optimizer",
        phaseStartedAt: new Date(Date.now() - 12_000).toISOString(),
        phaseIteration: 2,
        // Stale counter from pass 1 must not regress the badge to Pass 1/6.
        iterationsUsed: 1,
        verdict: "NEEDS WORK",
        passed: false,
        findings: ["Contrast issue"],
        maxIterations: 6,
        history: [
          {
            iteration: 1,
            verdict: "NEEDS WORK",
            passed: false,
            findings: ["Contrast issue"],
            evaluatorSummary: "Pass 1 found issues",
            evaluatorOutputs: { verdict: "NEEDS WORK" },
            evaluatorAgentConnectionId: "agent-copilot",
            evaluatorAgentName: "GitHub Copilot CLI",
            evaluatorModel: "gemini-4-hydrogen",
            optimizerSummary: "Applied pass 1 fixes",
            optimizerAgentConnectionId: "agent-omp",
            optimizerAgentName: "Oh My Pi (OMP)",
            optimizerModel: "homelab/auto",
          },
        ],
      }),
    };

    const { container } = render(
      <TeamworkDagGraph
        run={run}
        tasks={[loopTask]}
        agents={agents}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={onRetryTask}
        onUpdateTask={onUpdateTask}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    const card = container.querySelector(
      '[data-task-key="ux_review_loop"]',
    ) as HTMLElement;
    expect(within(card).getByTestId("dag-loop-pass-pill")).toHaveTextContent(
      "Pass 2/6",
    );
    const evaluatorRole = within(card).getByTestId("dag-loop-role-evaluator");
    expect(evaluatorRole).toHaveTextContent("UX Reviewer");
    expect(evaluatorRole).toHaveTextContent(
      "GitHub Copilot CLI · gemini-4-hydrogen",
    );
    const optimizerRole = within(card).getByTestId("dag-loop-role-optimizer");
    expect(optimizerRole).toHaveTextContent("UX Engineer");
    expect(optimizerRole).toHaveTextContent("Oh My Pi (OMP) · homelab/auto");

    const livePhase = within(card).getByTestId("dag-loop-live-phase");
    expect(livePhase).toHaveTextContent(
      "Currently executing: Optimizer — UX Engineer (Oh My Pi (OMP) · homelab/auto)",
    );
    expect(livePhase).toHaveTextContent("then: post-fix check");
    expect(within(card).getByTestId("dag-loop-exhaustion-policy")).toHaveTextContent(
      "On exhaustion: Human Gate",
    );
    expect(within(card).getByTestId("dag-loop-last-result")).toHaveTextContent(
      "Pass 1 · Evaluator UX Reviewer: NEEDS WORK",
    );
    // Both role actors are already shown above; omit the redundant generic agent readout.
    expect(within(card).queryByTestId("task-agent-readout")).toBeNull();

    // Switch asks which role first, then scopes the picker to that role.
    const switchBtn = within(card).getByRole("button", {
      name: "Configure ux_review_loop",
    });
    expect(switchBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(switchBtn);
    expect(switchBtn).toHaveAttribute("aria-expanded", "true");
    const roleChooser = within(card).getByTestId("loop-role-configurator");
    expect(roleChooser).toHaveTextContent("Switch which role?");
    const evalChoice = within(roleChooser).getByTestId("loop-switch-role-evaluator");
    expect(evalChoice).toHaveTextContent(
      "Evaluator — UX Reviewer (current: GitHub Copilot CLI · gemini-4-hydrogen)",
    );
    expect(evalChoice.textContent).toContain("Evaluator — UX Reviewer");
    expect(evalChoice).toHaveTextContent(
      "current: GitHub Copilot CLI · gemini-4-hydrogen",
    );
    const optChoice = within(roleChooser).getByTestId("loop-switch-role-optimizer");
    expect(optChoice).toHaveTextContent("Optimizer — UX Engineer");
    expect(optChoice).toHaveTextContent(
      "current: Oh My Pi (OMP) · homelab/auto",
    );

    // Save an evaluator-only override -> optimizer is untouched.
    fireEvent.click(evalChoice);
    const evalPanel = within(card).getByTestId("loop-role-configurator");
    expect(evalPanel).toHaveTextContent("Switch Evaluator — UX Reviewer");
    expect(evalPanel).toHaveTextContent("Agent");
    expect(evalPanel).toHaveTextContent("Model");
    const evalModelInput = within(evalPanel).getByLabelText(
      "Model override for UX Reviewer",
    );
    expect(evalModelInput).toHaveValue("gemini-4-hydrogen");
    fireEvent.change(evalModelInput, { target: { value: "gemini-5" } });
    fireEvent.click(within(evalPanel).getByRole("button", { name: "Save (next pass)" }));
    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    const patch = onUpdateTask.mock.calls[0][1];
    expect(patch.roleOverrides.evaluator).toEqual({
      agentConnectionId: "agent-copilot",
      model: "gemini-5",
      configOptions: expect.objectContaining({ model: "gemini-5" }),
    });
    expect(patch.roleOverrides.optimizer).toBeUndefined();

    // Restart targeting the optimizer sends only the optimizer override.
    fireEvent.click(within(card).getByRole("button", { name: "Configure ux_review_loop" }));
    fireEvent.click(
      within(within(card).getByTestId("loop-role-configurator")).getByTestId(
        "loop-switch-role-optimizer",
      ),
    );
    const optPanel = within(card).getByTestId("loop-role-configurator");
    expect(optPanel).toHaveTextContent("Switch Optimizer — UX Engineer");
    fireEvent.change(
      within(optPanel).getByLabelText("Model override for UX Engineer"),
      { target: { value: "homelab/new" } },
    );
    fireEvent.click(within(optPanel).getByRole("button", { name: /restart & run/i }));
    expect(onRetryTask).toHaveBeenCalledTimes(1);
    const retryOverrides = onRetryTask.mock.calls[0][4];
    expect(retryOverrides.optimizer).toEqual({
      agentConnectionId: "agent-omp",
      model: "homelab/new",
      configOptions: expect.objectContaining({ model: "homelab/new" }),
    });
    expect(retryOverrides.evaluator).toBeUndefined();
  });

  it("adapts the DAG to narrow container widths without viewport breakpoints", () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    const onSaveAsWorkflow = vi.fn();
    const tasks = [
      {
        ...makeTask("t1", "T1", "implementer", [], "completed"),
        outputs_json: JSON.stringify({ report_path: "artifacts/report.md" }),
      },
      {
        ...makeTask("t2", "T2", "check", ["T1"], "completed"),
        node_kind: "check",
        node_config_json: JSON.stringify({ command: "pnpm test", expect: "exit_0" }),
        outputs_json: JSON.stringify({ exit_code: 0, passed: true }),
      },
    ];
    try {
      const { container } = render(
        <TeamworkDagGraph
          run={{
            ...run,
            status: "completed",
            workflow_id: "repo:feature-ship",
          }}
          tasks={tasks}
          agents={[]}
          onApprove={vi.fn()}
          onInspectWorker={vi.fn()}
          onRetryTask={vi.fn()}
          onSkipTask={vi.fn()}
          onMergeWorktree={vi.fn()}
          onSaveAsWorkflow={onSaveAsWorkflow}
        />,
      );

      const root = container.firstElementChild as HTMLElement;
      expect(root.getAttribute("data-dag-layout")).toBe("wide");
      const card = container.querySelector('[data-task-key="T1"]') as HTMLElement;
      expect(card.className).toContain("w-[340px]");
      expect(card.classList.contains("w-full")).toBe(false);

      act(() => {
        resizeCallback?.(
          [{ contentRect: { width: 300 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });

      expect(root.getAttribute("data-dag-layout")).toBe("narrow");
      expect(card.classList.contains("w-full")).toBe(true);
      expect(card.className).not.toContain("w-[340px]");
      const readout = within(card).getByTestId("task-agent-readout");
      expect(readout.className).toContain("min-w-0");
      expect(readout.className).toContain("flex-1");
      expect(readout.className).toContain("truncate");
      expect(readout.className).not.toContain("max-w-[230px]");

      const footerRow = screen.getByTestId("dag-workflow-footer-row");
      expect(footerRow.getAttribute("data-layout")).toBe("narrow");
      expect(footerRow.className).toContain("grid-cols-1");
      expect(footerRow.className).not.toContain("grid-cols-[1.25fr_1fr]");
      expect(screen.getByTestId("workflow-structured-outputs-panel")).toHaveAttribute(
        "data-compact",
        "true",
      );
      expect(screen.getByTestId("save-as-workflow-card")).toHaveAttribute(
        "data-compact",
        "true",
      );
      const saveBtn = screen.getByTestId("dag-save-as-workflow-btn");
      expect(saveBtn.classList.contains("w-full")).toBe(true);
      const promoToken = screen.getByText(".helix/workflows/");
      expect(promoToken.className).toContain("break-all");
      const typedBadge = screen.getByTestId("structured-outputs-typed-contract-badge");
      expect(typedBadge.className).toContain("shrink-0");
      expect(typedBadge).toHaveTextContent("Typed Contract");

      act(() => {
        resizeCallback?.(
          [{ contentRect: { width: 900 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(root.getAttribute("data-dag-layout")).toBe("wide");
      expect(card.className).toContain("w-[340px]");
      expect(footerRow.className).toContain("grid-cols-[1.25fr_1fr]");
      expect(saveBtn.classList.contains("w-full")).toBe(false);
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("localizes Output, Switch, and Watch Live DAG card footer pills across non-English locales", async () => {
    const completedTask = makeTask("1", "T1", "implementer", [], "completed");
    const runningTask = makeTask("2", "T2", "implementer", ["T1"], "in_progress");

    const cases = [
      { locale: "zh-CN" as const, output: "输出", sw: "切换", watch: "实时查看" },
      { locale: "es" as const, output: "Salida", sw: "Cambiar", watch: "Ver en vivo" },
      { locale: "de" as const, output: "Ausgabe", sw: "Wechseln", watch: "Live ansehen" },
      { locale: "fr" as const, output: "Sortie", sw: "Basculer", watch: "Voir en direct" },
    ];

    const { rerender } = render(
      <TeamworkDagGraph
        run={run}
        tasks={[completedTask, runningTask]}
        agents={[]}
        onApprove={vi.fn()}
        onInspectWorker={vi.fn()}
        onRetryTask={vi.fn()}
        onSkipTask={vi.fn()}
        onMergeWorktree={vi.fn()}
      />,
    );

    for (const c of cases) {
      await act(async () => {
        await setLanguagePreference(c.locale);
      });
      rerender(
        <TeamworkDagGraph
          run={run}
          tasks={[completedTask, runningTask]}
          agents={[]}
          onApprove={vi.fn()}
          onInspectWorker={vi.fn()}
          onRetryTask={vi.fn()}
          onSkipTask={vi.fn()}
          onMergeWorktree={vi.fn()}
        />,
      );

      expect(screen.getByRole("button", { name: c.output })).toHaveClass(
        "whitespace-nowrap",
        "shrink-0",
      );
      expect(screen.getByRole("button", { name: c.watch })).toHaveClass(
        "whitespace-nowrap",
        "shrink-0",
      );
      expect(
        screen.getByRole("button", { name: "Configure T1" }),
      ).toHaveTextContent(c.sw);
    }
  });
});
