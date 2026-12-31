import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import TeamworkTaskModal, {
  isTaskRunning,
  taskStatusPillClass,
} from "./TeamworkTaskModal";
import type { TeamworkTask } from "../../types";

const task: TeamworkTask = {
  id: "t1",
  run_id: "run-1",
  task_key: "T1",
  title: "Polish projects UI",
  description: "",
  acceptance_criteria: "",
  assigned_role: "ui_polish_implementer",
  agent_connection_id: null,
  depends_on_json: "[]",
  status: "running",
  use_worktree: false,
  worker_session_id: "ws1",
  worktree_branch: null,
  worktree_merged: false,
  retry_count: 0,
  max_retries: 2,
  result_summary: null,
  rework_feedback: null,
  position: 0,
  created_at: "",
  updated_at: "",
};

describe("taskStatusPillClass", () => {
  it("maps running to the same loop active badge as in_progress", () => {
    expect(taskStatusPillClass("running")).toBe(
      taskStatusPillClass("in_progress"),
    );
    expect(taskStatusPillClass("running")).toContain("bg-loop/15");
    expect(taskStatusPillClass("completed")).toContain("bg-success/15");
    expect(taskStatusPillClass("pending")).toContain("bg-muted");
  });

  it("isTaskRunning covers both backend active statuses", () => {
    expect(isTaskRunning("running")).toBe(true);
    expect(isTaskRunning("in_progress")).toBe(true);
    expect(isTaskRunning("pending")).toBe(false);
    expect(isTaskRunning("completed")).toBe(false);
  });
});

describe("TeamworkTaskModal", () => {
  it("renders running tasks with a spinner on an open, hairline-divided canvas", () => {
    render(
      <TeamworkTaskModal
        task={task}
        allTasks={[task]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "T1 task details" });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText("UI Polish Implementer")).toBeInTheDocument();
    expect(screen.getByText("running")).toBeInTheDocument();

    // Active status shows the spinning loader.
    expect(dialog.querySelector(".animate-spin")).toBeTruthy();

    // Hairline-divided body; no nested bordered boxes inside the modal.
    expect(dialog.querySelector('[class*="divide-y"]')).toBeTruthy();
    expect(
      dialog.querySelector('[class*="rounded-lg border border-border/70"]'),
    ).toBeNull();
    expect(screen.getByText("Task Brief")).toBeInTheDocument();
    expect(screen.getByText("Output Summary")).toBeInTheDocument();
  });

  it("renders OS/Node badge and allows switching Execution Target", () => {
    const onUpdateTask = vi.fn();
    render(
      <TeamworkTaskModal
        task={{
          ...task,
          status: "pending",
          target_node_id: "node-linux",
          resolved_os: "linux",
        }}
        allTasks={[task]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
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
        ]}
        onUpdateTask={onUpdateTask}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    expect(screen.getByTestId("task-target-badge")).toHaveTextContent(
      /Ubuntu Runner · Linux/i,
    );

    fireEvent.click(screen.getByLabelText("Execution target for T1"));
    fireEvent.click(screen.getByRole("option", { name: "Target: Local" }));
    expect(onUpdateTask).toHaveBeenCalledWith("t1", { targetNodeId: null });
  });

  it("renders worktree merge conflict alert, Resolve / Merge action, and Merged badge", () => {
    const onMerge = vi.fn();
    const { rerender } = render(
      <TeamworkTaskModal
        task={{
          ...task,
          status: "completed",
          use_worktree: true,
          worktree_branch: "helix-tw-run1-t1",
          worktree_merged: false,
          worktree_merge_error: "Conflict in src/api.ts",
        }}
        allTasks={[task]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onMergeWorktree={onMerge}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      /Conflict in src\/api\.ts/i,
    );
    const resolveBtns = screen.getAllByRole("button", {
      name: /resolve \/ merge/i,
    });
    fireEvent.click(resolveBtns[0]);
    expect(onMerge).toHaveBeenCalledWith("t1");

    rerender(
      <TeamworkTaskModal
        task={{
          ...task,
          status: "completed",
          use_worktree: true,
          worktree_branch: "helix-tw-run1-t1",
          worktree_merged: true,
          worktree_merge_error: null,
        }}
        allTasks={[task]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onMergeWorktree={onMerge}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /merge/i })).toBeNull();
    expect(screen.getByTestId("worktree-merged-badge")).toHaveTextContent(
      "Merged",
    );
  });

  it("wraps and caps long unbreakable rework feedback and merge errors", () => {
    const longToken =
      "workflows_webhooks_http_tests::http_inbound_webhook_enforces_body_limit_rate_limit_401_cap_and_project_isolation";
    const failedTask: TeamworkTask = {
      ...task,
      status: "failed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: `Conflict in src/api.ts: ${longToken}`,
      rework_feedback: `Shell Check failed.\n\n${longToken}`,
    };

    render(
      <TeamworkTaskModal
        task={failedTask}
        allTasks={[failedTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    const feedback = screen.getByText(/Shell Check failed\./);
    expect(feedback.textContent).toContain(longToken);
    expect(feedback.className).toContain("whitespace-pre-wrap");
    expect(feedback.className).toContain("break-words");
    expect(feedback.className).toContain("[overflow-wrap:anywhere]");
    expect(feedback.className).toContain("max-h-56");
    expect(feedback.className).toContain("overflow-y-auto");

    const conflict = screen.getByText(/Conflict in src\/api\.ts/);
    expect(conflict.textContent).toContain(longToken);
    expect(conflict.className).toContain("whitespace-pre-wrap");
    expect(conflict.className).toContain("break-words");
    expect(conflict.className).toContain("[overflow-wrap:anywhere]");
    expect(conflict.className).toContain("max-h-56");
    expect(conflict.className).toContain("overflow-y-auto");
  });

  it("shows Resolving... loading state, inline error on failure, and re-enables for retry", async () => {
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
      ...task,
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: "Conflict in src/api.ts",
    };

    const { rerender } = render(
      <TeamworkTaskModal
        task={conflictedTask}
        allTasks={[conflictedTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onMergeWorktree={onMerge}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    const resolveBtns = screen.getAllByRole("button", {
      name: /resolve \/ merge/i,
    });
    fireEvent.click(resolveBtns[0]);

    const resolvingBtns = screen.getAllByRole("button", {
      name: /resolving\.\.\./i,
    });
    expect(resolvingBtns).toHaveLength(2);
    for (const btn of resolvingBtns) {
      expect(btn).toBeDisabled();
      expect(btn.querySelector(".animate-spin")).toBeTruthy();
    }

    fireEvent.click(resolvingBtns[0]);
    expect(onMerge).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectFirst(new Error("Could not resolve conflict automatically"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("worktree-merge-error")).toHaveTextContent(
        "Could not resolve conflict automatically",
      );
    });

    const retriedBtns = screen.getAllByRole("button", {
      name: /resolve \/ merge/i,
    });
    expect(retriedBtns[0]).not.toBeDisabled();

    // Retry and succeed
    fireEvent.click(retriedBtns[0]);
    expect(onMerge).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveSecond();
    });

    rerender(
      <TeamworkTaskModal
        task={{
          ...conflictedTask,
          worktree_merged: true,
          worktree_merge_error: null,
        }}
        allTasks={[conflictedTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onMergeWorktree={onMerge}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("worktree-merge-error")).toBeNull();
    expect(screen.getByTestId("worktree-merged-badge")).toHaveTextContent(
      "Merged",
    );
  });

  it("shows Merging... loading state and inline error when clean Merge Branch fails", async () => {
    let rejectMerge!: (err: Error) => void;
    const onMerge = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectMerge = reject;
        }),
    );

    const cleanTask: TeamworkTask = {
      ...task,
      status: "completed",
      use_worktree: true,
      worktree_branch: "helix-tw-run1-t1",
      worktree_merged: false,
      worktree_merge_error: null,
    };

    render(
      <TeamworkTaskModal
        task={cleanTask}
        allTasks={[cleanTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onMergeWorktree={onMerge}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /merge branch/i }));
    const mergingBtn = screen.getByRole("button", { name: /merging\.\.\./i });
    expect(mergingBtn).toBeDisabled();
    expect(mergingBtn.querySelector(".animate-spin")).toBeTruthy();

    await act(async () => {
      rejectMerge(new Error("Uncommitted changes in main repo"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("worktree-merge-error")).toHaveTextContent(
        "Uncommitted changes in main repo",
      );
    });
    expect(
      screen.getByRole("button", { name: /merge branch/i }),
    ).not.toBeDisabled();
  });

  it("renders Shell Check output inspector with command, exit code, stdout/stderr, and zero 0-token jargon", () => {
    const checkTask: TeamworkTask = {
      ...task,
      id: "t-check",
      task_key: "verify",
      title: "Shell Check",
      assigned_role: "check",
      status: "failed",
      node_kind: "check",
      node_config_json: JSON.stringify({
        command: "pnpm exec tsc --noEmit && pnpm test",
        expect: "exit_0",
        onFail: { routeTo: "impl", maxIterations: 3 },
      }),
      outputs_json: JSON.stringify({
        exit_code: 1,
        duration_ms: 14200,
        passed: false,
        stdout_tail: "vitest: 120 passed, 1 failed",
        stderr_tail: "Error: expected true to be false",
      }),
    };

    render(
      <TeamworkTaskModal
        task={checkTask}
        allTasks={[checkTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "verify task details" });
    expect(dialog.textContent).not.toMatch(/0-token/i);
    expect(screen.getByTestId("task-modal-check-inspector")).toBeInTheDocument();
    expect(screen.getByTestId("modal-check-exit-badge")).toHaveTextContent("EXIT 1");
    expect(screen.getByTestId("modal-check-stdout")).toHaveTextContent(
      "vitest: 120 passed, 1 failed",
    );
    expect(screen.getByTestId("modal-check-stderr")).toHaveTextContent(
      "Error: expected true to be false",
    );
  });

  it("renders Loop History inspector with per-iteration tabs, findings, fixer summary, and postFixCheck", () => {
    const loopTask: TeamworkTask = {
      ...task,
      id: "t-loop",
      task_key: "review_fix",
      title: "Review ⇄ Fix",
      assigned_role: "reviewer",
      status: "completed",
      node_kind: "loop",
      loop_iteration: 2,
      loop_max_iterations: 3,
      node_config_json: JSON.stringify({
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
        history: [
          {
            iteration: 1,
            verdict: "needs_rework",
            passed: false,
            findings: ["Mobile chip overflows at 375px"],
            evaluatorSummary: "Found mobile overflow.",
            optimizerSummary: "Added min-w-0 truncate.",
            optimizerWorktreeBranch: "helix/wf-fix-1",
            optimizerDurationMs: 12000,
            postFixCheck: {
              command: "pnpm run build",
              expect: "exit_0",
              exitCode: 0,
              passed: true,
              timedOut: false,
              durationMs: 4200,
              stdoutTail: "dist/ ready",
              stderrTail: "",
              detail: "exit 0",
            },
          },
          {
            iteration: 2,
            verdict: "APPROVE",
            passed: true,
            findings: [],
            evaluatorSummary: "All checks green on pass 2.",
          },
        ],
      }),
    };

    render(
      <TeamworkTaskModal
        task={loopTask}
        allTasks={[loopTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    expect(screen.getByTestId("modal-loop-pass-badge")).toHaveTextContent("Pass 2/3");
    expect(screen.getByTestId("task-modal-loop-inspector")).toBeInTheDocument();
    // Role summary lives in the modal header pills; the loop body must not duplicate it.
    expect(screen.queryByTestId("modal-loop-role-pair")).toBeNull();
    // Evaluator summary already covers the zero-blocking-issues verdict, so no duplicate heading.
    expect(
      within(screen.getByTestId("loop-iteration-panel-2")).queryByText(
        /blocking issues/i,
      ),
    ).toBeNull();
    expect(screen.getByTestId("loop-iteration-panel-2")).toHaveTextContent(
      "All checks green on pass 2.",
    );

    // Switch to Pass 1 tab
    fireEvent.click(screen.getByTestId("loop-iteration-tab-1"));
    expect(screen.getByTestId("loop-iteration-panel-1")).toHaveTextContent(
      "Mobile chip overflows at 375px",
    );
    expect(screen.getByTestId("loop-iteration-panel-1")).toHaveTextContent(
      "Added min-w-0 truncate.",
    );
    expect(screen.getByTestId("loop-postfix-check-card")).toHaveTextContent(
      "pnpm run build",
    );
    expect(screen.getByTestId("loop-postfix-check-card")).toHaveTextContent(
      "dist/ ready",
    );
  });

  it("renders Outputs tab with typed structured outputs and clickable file & URL actions", () => {
    const onOpenWorkspaceFile = vi.fn();
    const onClose = vi.fn();
    const outTask: TeamworkTask = {
      ...task,
      id: "t-out",
      task_key: "impl",
      title: "Implement Feature",
      status: "completed",
      outputs_json: JSON.stringify({
        pr_number: 368,
        pr_url: "https://github.com/toolsmith-dev/helix/pull/368",
        plan_path: "artifacts/spec.md",
      }),
      output_schema_json: JSON.stringify({
        pr_number: { type: "number", required: true },
        pr_url: { type: "url", required: true },
        plan_path: { type: "file_path", required: true },
      }),
    };

    render(
      <TeamworkTaskModal
        task={outTask}
        allTasks={[outTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onClose={onClose}
        onViewOutput={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /outputs \(3\)/i }));
    expect(screen.getByTestId("task-modal-outputs-inspector")).toBeInTheDocument();
    expect(screen.getByTestId("modal-output-entry-pr_number")).toHaveTextContent(
      "368",
    );
    expect(
      screen.getByRole("link", {
        name: /github\.com\/toolsmith-dev\/helix\/pull\/368/i,
      }),
    ).toHaveAttribute("href", "https://github.com/toolsmith-dev/helix/pull/368");

    fireEvent.click(screen.getByRole("button", { name: /artifacts\/spec\.md/i }));
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith("artifacts/spec.md");
    expect(onClose).toHaveBeenCalled();
  });

  it("shows bounded-loop live phase, both role actors, pass-role history, and modal role-scoped Switch", () => {
    const onUpdateTask = vi.fn();
    const onRetryTask = vi.fn();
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
    const loopTask: TeamworkTask = {
      ...task,
      id: "t-loop-live",
      task_key: "ux_review_loop",
      title: "UX Review and Improve Loop",
      assigned_role: "ux_engineer",
      status: "in_progress",
      node_kind: "loop",
      loop_iteration: 2,
      loop_max_iterations: 6,
      node_config_json: JSON.stringify({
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
        phaseStartedAt: "2026-12-31T12:50:00Z",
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
            evaluatorSummary: "Pass 1 found issues.",
            evaluatorOutputs: { verdict: "NEEDS WORK" },
            evaluatorAgentConnectionId: "agent-copilot",
            evaluatorAgentName: "GitHub Copilot CLI",
            evaluatorModel: "gemini-4-hydrogen",
            optimizerSummary: "Applied pass 1 fixes.",
            optimizerAgentConnectionId: "agent-omp",
            optimizerAgentName: "Oh My Pi (OMP)",
            optimizerModel: "homelab/auto",
          },
        ],
      }),
    };

    render(
      <TeamworkTaskModal
        task={loopTask}
        allTasks={[loopTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={agents}
        onUpdateTask={onUpdateTask}
        onRetryTask={onRetryTask}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    expect(screen.getByTestId("modal-loop-pass-badge")).toHaveTextContent("Pass 2/6");
    expect(screen.getByTestId("modal-loop-role-evaluator")).toHaveTextContent(
      "UX Reviewer",
    );
    expect(screen.getByTestId("modal-loop-role-evaluator")).toHaveTextContent(
      "GitHub Copilot CLI · gemini-4-hydrogen",
    );
    expect(screen.getByTestId("modal-loop-role-optimizer")).toHaveTextContent(
      "UX Engineer",
    );
    expect(screen.getByTestId("modal-loop-role-optimizer")).toHaveTextContent(
      "Oh My Pi (OMP) · homelab/auto",
    );
    expect(screen.getByTestId("modal-loop-live-phase")).toHaveTextContent(
      "Currently executing: Optimizer — UX Engineer (Oh My Pi (OMP) · homelab/auto)",
    );
    expect(screen.getByTestId("modal-loop-live-phase")).toHaveTextContent(
      "then: post-fix check",
    );
    expect(screen.getByTestId("modal-loop-exhaustion-policy")).toHaveTextContent(
      "On exhaustion: Human Gate",
    );

    // Completed pass history is labelled with pass + role + actor metadata.
    const evaluatorPanel = screen.getByTestId("loop-iteration-panel-1");
    expect(evaluatorPanel).toHaveTextContent("Pass 1 · Evaluator UX Reviewer");
    expect(screen.getByTestId("loop-iteration-evaluator-actor")).toHaveTextContent(
      "GitHub Copilot CLI · gemini-4-hydrogen",
    );

    // Modal exposes the same role-scoped Switch flow.
    fireEvent.click(screen.getByTestId("modal-loop-switch-btn"));
    const switchPanel = screen.getByTestId("modal-loop-switch-panel");
    expect(switchPanel).toHaveTextContent("Switch which role?");
    fireEvent.click(within(switchPanel).getByTestId("loop-switch-role-optimizer"));
    const optimizerPanel = screen.getByTestId("loop-role-configurator");
    expect(optimizerPanel).toHaveTextContent("Switch Optimizer — UX Engineer");
    fireEvent.change(
      within(optimizerPanel).getByLabelText("Model override for UX Engineer"),
      { target: { value: "homelab/new" } },
    );
    fireEvent.click(
      within(optimizerPanel).getByRole("button", { name: "Save (next pass)" }),
    );
    expect(onUpdateTask).toHaveBeenCalledTimes(1);
    const patch = onUpdateTask.mock.calls[0][1];
    expect(patch.roleOverrides.optimizer).toEqual({
      agentConnectionId: "agent-omp",
      model: "homelab/new",
      configOptions: expect.objectContaining({ model: "homelab/new" }),
    });
    expect(patch.roleOverrides.evaluator).toBeUndefined();
  });

  it("renders raw workflow template text with an unresolved indicator when resolved fields are absent", () => {
    const templateTask: TeamworkTask = {
      ...task,
      task_key: "qa_dogfood",
      title: "QA ${{ inputs.release_version }}",
      description: "You are QA for ${{ inputs.release_version }}.",
      acceptance_criteria: "Report covers ${{ inputs.release_version }}",
      node_kind: "agent",
      node_config_json: "{}",
    };
    render(
      <TeamworkTaskModal
        task={templateTask}
        allTasks={[templateTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", {
      name: "qa_dogfood task details",
    });
    expect(dialog).toHaveTextContent("QA ${{ inputs.release_version }}");
    expect(dialog).toHaveTextContent(
      "You are QA for ${{ inputs.release_version }}.",
    );
    expect(dialog).toHaveTextContent("Report covers ${{ inputs.release_version }}");
    expect(screen.getByTestId("task-brief-unresolved")).toHaveTextContent(
      "Template — not resolved yet",
    );
    expect(screen.getByTestId("task-criteria-unresolved")).toHaveTextContent(
      "Template — not resolved yet",
    );
  });

  it("renders resolved title, brief, and acceptance criteria from backend interpolation", () => {
    const resolvedTask: TeamworkTask = {
      ...task,
      task_key: "qa_dogfood",
      status: "completed",
      title: "QA ${{ inputs.release_version }}",
      description: "Raw brief for ${{ inputs.release_version }}",
      acceptance_criteria: "Raw criteria for ${{ inputs.release_version }}",
      node_kind: "agent",
      node_config_json: "{}",
      resolved_title: "QA v0.1.149",
      resolved_description:
        "You are the independent QA/dogfood engineer for Helix release v0.1.149.",
      resolved_acceptance_criteria: "Report covers v0.1.149",
    };
    render(
      <TeamworkTaskModal
        task={resolvedTask}
        allTasks={[resolvedTask]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", {
      name: "qa_dogfood task details",
    });
    expect(dialog).toHaveTextContent("QA v0.1.149");
    expect(dialog).toHaveTextContent(
      "You are the independent QA/dogfood engineer for Helix release v0.1.149.",
    );
    expect(dialog).toHaveTextContent("Report covers v0.1.149");
    expect(dialog).not.toHaveTextContent("${{");
    expect(screen.queryByTestId("task-brief-unresolved")).toBeNull();
    expect(screen.queryByTestId("task-criteria-unresolved")).toBeNull();
  });

  it("scopes Stage and Blocks to tasks from the same run", () => {
    const rootTask: TeamworkTask = {
      ...task,
      id: "t-root",
      task_key: "check_repo_root",
      status: "completed",
      depends_on_json: "[]",
    };
    const currentTask: TeamworkTask = {
      ...task,
      id: "t-current",
      task_key: "check_node_deps",
      status: "failed",
      depends_on_json: JSON.stringify(["check_repo_root"]),
    };
    const sameRunDownstream: TeamworkTask = {
      ...task,
      id: "t-same-run",
      task_key: "check_build",
      status: "pending",
      depends_on_json: JSON.stringify(["check_node_deps"]),
    };
    const foreignRoot: TeamworkTask = {
      ...task,
      id: "o-root",
      run_id: "run-2",
      task_key: "check_repo_root",
      status: "completed",
      depends_on_json: "[]",
    };
    const foreignDownstream: TeamworkTask = {
      ...task,
      id: "o-downstream",
      run_id: "run-2",
      task_key: "capture_baseline",
      status: "pending",
      depends_on_json: JSON.stringify(["check_node_deps"]),
    };

    render(
      <TeamworkTaskModal
        task={currentTask}
        allTasks={[
          rootTask,
          currentTask,
          sameRunDownstream,
          foreignRoot,
          foreignDownstream,
        ]}
        notes={[]}
        taskStats={null}
        runConfigJson="{}"
        agents={[]}
        onClose={vi.fn()}
        onViewOutput={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", {
      name: "check_node_deps task details",
    });
    expect(dialog).toHaveTextContent(
      "Stage 2 · After check_repo_root · Blocks check_build",
    );
    expect(dialog).not.toHaveTextContent("capture_baseline");
  });
});