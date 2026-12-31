import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});