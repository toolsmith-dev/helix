import { describe, expect, it } from "vitest";
import type { TeamworkNote, TeamworkRun, TeamworkTask } from "../types";
import {
  collectRunStructuredOutputs,
  extractStructuredOutputs,
  getTaskNodeKind,
  isWorkflowRun,
  parseGatePayload,
  parseLoopExecutionSummary,
  parseShellCheckSummary,
  parseTaskOutputSchema,
  parseTaskOutputs,
  parseWorkflowInputs,
  parseWorkflowNodeConfig,
} from "./workflowTaskMeta";

function makeTask(overrides: Partial<TeamworkTask> = {}): TeamworkTask {
  return {
    id: "task-1",
    run_id: "run-1",
    task_key: "T1",
    title: "Sample Task",
    description: "Task description",
    acceptance_criteria: "Tests pass",
    assigned_role: "implementer",
    depends_on_json: "[]",
    status: "completed",
    use_worktree: true,
    worktree_merged: true,
    retry_count: 0,
    max_retries: 2,
    position: 0,
    created_at: "2026-12-30T00:00:00Z",
    updated_at: "2026-12-30T00:01:00Z",
    ...overrides,
  };
}

function makeRun(overrides: Partial<TeamworkRun> = {}): TeamworkRun {
  return {
    id: "run-1",
    session_id: "sess-1",
    goal_prompt: "Ship feature #364",
    status: "running",
    config_json: "{}",
    created_at: "2026-12-30T00:00:00Z",
    updated_at: "2026-12-30T00:01:00Z",
    ...overrides,
  };
}

describe("workflowTaskMeta", () => {
  it("normalizes node kinds and detects workflow runs cleanly", () => {
    expect(getTaskNodeKind(makeTask({ node_kind: undefined }))).toBe("agent");
    expect(getTaskNodeKind(makeTask({ node_kind: "check" }))).toBe("check");
    expect(getTaskNodeKind(makeTask({ node_kind: "human_gate" }))).toBe("human_gate");
    expect(getTaskNodeKind(makeTask({ node_kind: "loop" }))).toBe("loop");

    expect(isWorkflowRun(makeRun())).toBe(false);
    expect(isWorkflowRun(makeRun({ workflow_id: "repo:feature-ship" }))).toBe(true);
    expect(isWorkflowRun(makeRun({ execution_mode: "strict_workflow" }))).toBe(true);
    expect(
      isWorkflowRun(makeRun(), [makeTask({ node_kind: "check" })]),
    ).toBe(true);
  });

  it("safely handles malformed or empty JSON fields without throwing", () => {
    expect(parseWorkflowInputs(null)).toEqual({});
    expect(parseWorkflowInputs("{bad json")).toEqual({});
    expect(parseWorkflowNodeConfig("{not json")).toBeNull();
    expect(parseTaskOutputs("[]")).toBeNull();
    expect(parseTaskOutputSchema("not-json")).toBeNull();
    expect(
      parseGatePayload(makeTask({ gate_payload_json: "{invalid" })),
    ).toBeNull();
  });

  it("parses WorkflowNodeConfig matching compiler.rs camelCase JSON", () => {
    const cfg = parseWorkflowNodeConfig(
      JSON.stringify({
        workflowName: "Feature Ship Pipeline",
        stageId: "verify",
        stageName: "Deterministic Verification",
        stageIndex: 3,
        when: "${{ inputs.include_ui == true }}",
        command: "pnpm test",
        expect: "exit_0",
        timeoutSeconds: 300,
        onFail: { routeTo: "impl_frontend", maxIterations: 3 },
      }),
    );

    expect(cfg).not.toBeNull();
    expect(cfg?.workflowName).toBe("Feature Ship Pipeline");
    expect(cfg?.stageId).toBe("verify");
    expect(cfg?.stageIndex).toBe(3);
    expect(cfg?.command).toBe("pnpm test");
    expect(cfg?.expect).toBe("exit_0");
    expect(cfg?.onFail?.routeTo).toBe("impl_frontend");
  });

  it("parses Shell Check execution outputs including inverted exit_nonzero checks", () => {
    const passingCheck = makeTask({
      task_key: "verify",
      node_kind: "check",
      node_config_json: JSON.stringify({
        stageId: "verify",
        stageName: "Shell Check",
        stageIndex: 3,
        command: "pnpm test",
        expect: "exit_0",
        timeoutSeconds: 300,
      }),
      outputs_json: JSON.stringify({
        exit_code: 0,
        exitCode: 0,
        stdout_tail: "142 passed",
        stderr_tail: "",
        duration_ms: 28400,
        passed: true,
        timed_out: false,
        expect: "exit_0",
        command: "pnpm test",
      }),
    });

    const parsed = parseShellCheckSummary(passingCheck);
    expect(parsed).toEqual(
      expect.objectContaining({
        command: "pnpm test",
        expect: "exit_0",
        exitCode: 0,
        durationMs: 28400,
        stdoutTail: "142 passed",
        stderrTail: "",
        passed: true,
        timedOut: false,
        expectedFailure: false,
      }),
    );

    const invertedCheck = makeTask({
      task_key: "confirm_repro",
      node_kind: "check",
      status: "completed",
      node_config_json: JSON.stringify({
        stageId: "repro_check",
        stageName: "Confirm Repro Fails",
        stageIndex: 2,
        command: "cargo test bug_repro",
        expect: "exit_nonzero",
      }),
      outputs_json: JSON.stringify({
        exit_code: 1,
        duration_ms: 4200,
        passed: true,
        stdout_tail: "test bug_repro ... FAILED",
        stderr_tail: "assertion left == right failed",
        expect: "exit_nonzero",
      }),
    });

    const parsedInverted = parseShellCheckSummary(invertedCheck);
    expect(parsedInverted?.exitCode).toBe(1);
    expect(parsedInverted?.passed).toBe(true);
    expect(parsedInverted?.expectedFailure).toBe(true);
  });

  it("parses Bounded Loop per-iteration history matching LoopIterationRecord", () => {
    const loopTask = makeTask({
      id: "task-loop",
      task_key: "review_fix",
      node_kind: "loop",
      status: "completed",
      loop_iteration: 2,
      loop_max_iterations: 3,
      node_config_json: JSON.stringify({
        stageId: "quality_loop",
        stageName: "Review-Fix Loop",
        stageIndex: 4,
        maxIterations: 3,
        onExhausted: "human_gate",
        evaluator: { role: "reviewer", prompt: "Review diff" },
        optimizer: { role: "implementer", prompt: "Fix findings" },
      }),
      outputs_json: JSON.stringify({
        verdict: "APPROVE",
        passed: true,
        exhausted: false,
        findings: [],
        iterations: 2,
        iterationsUsed: 2,
        maxIterations: 3,
        totalDurationMs: 54000,
        history: [
          {
            iteration: 1,
            startedAt: "2026-12-30T00:01:00Z",
            completedAt: "2026-12-30T00:01:35Z",
            verdict: "needs_rework",
            passed: false,
            findings: ["Mobile chip overflows at 375px", "Add unit test for empty input"],
            evaluatorSummary: "Found 2 issues to address",
            evaluatorOutputs: { verdict: "needs_rework" },
            evaluatorDurationMs: 12000,
            optimizerSummary: "Fixed chip wrapping and added unit tests",
            optimizerWorktreeBranch: "helix/loop-iter-1",
            optimizerDurationMs: 18000,
            postFixCheck: {
              command: "pnpm run build",
              expect: "exit_0",
              exitCode: 0,
              passed: true,
              timedOut: false,
              durationMs: 5000,
              stdoutTail: "built in 4.8s",
              stderrTail: "",
              detail: "exit 0",
            },
            durationMs: 35000,
            totalTokens: 12400,
          },
          {
            iteration: 2,
            startedAt: "2026-12-30T00:01:36Z",
            completedAt: "2026-12-30T00:01:55Z",
            verdict: "APPROVE",
            passed: true,
            findings: [],
            evaluatorSummary: "All checks clean and zero blocking issues",
            evaluatorOutputs: { verdict: "APPROVE" },
            evaluatorDurationMs: 19000,
            durationMs: 19000,
            totalTokens: 6100,
          },
        ],
      }),
    });

    const summary = parseLoopExecutionSummary(loopTask);
    expect(summary).not.toBeNull();
    expect(summary?.currentIteration).toBe(2);
    expect(summary?.maxIterations).toBe(3);
    expect(summary?.verdict).toBe("APPROVE");
    expect(summary?.passed).toBe(true);
    expect(summary?.exhausted).toBe(false);
    expect(summary?.history).toHaveLength(2);
    expect(summary?.history[0].findings).toEqual([
      "Mobile chip overflows at 375px",
      "Add unit test for empty input",
    ]);
    expect(summary?.history[0].postFixCheck?.exitCode).toBe(0);
    expect(summary?.history[1].passed).toBe(true);
    expect(summary?.lastPostFixCheck?.command).toBe("pnpm run build");
    expect(summary?.evaluatorRole).toBe("reviewer");
    expect(summary?.optimizerRole).toBe("implementer");
  });

  it("parses gate_payload_json and falls back gracefully on partial payloads", () => {
    const gateTask = makeTask({
      id: "gate-1",
      run_id: "run-368",
      task_key: "merge_gate",
      title: "Ready to Merge PR #368?",
      node_kind: "human_gate",
      status: "awaiting_gate",
      gate_payload_json: JSON.stringify({
        runId: "run-368",
        taskId: "gate-1",
        taskKey: "merge_gate",
        workflowName: "Feature Ship Pipeline",
        title: "Ready to Merge PR #368?",
        prompt: "Review diff and visual previews before approving merge.",
        summaryPills: [
          {
            stepId: "verify",
            kind: "check",
            label: "tsc + 180 tests passed",
            tone: "passed",
            exitCode: 0,
          },
        ],
        previewArtifacts: [
          {
            path: "previews/dark-ui.png",
            name: "dark-ui.png",
            kind: "image",
            exists: true,
          },
        ],
        availableActions: {
          approve: { enabled: true, label: "Approve & Merge" },
          requestChanges: { enabled: true, label: "Request Changes", routeTo: "impl" },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-30T00:05:00Z",
      }),
    });

    const payload = parseGatePayload(gateTask);
    expect(payload).not.toBeNull();
    expect(payload?.workflowName).toBe("Feature Ship Pipeline");
    expect(payload?.summaryPills).toHaveLength(1);
    expect(payload?.previewArtifacts).toHaveLength(1);
    expect(payload?.availableActions.approve.label).toBe("Approve & Merge");
    expect(payload?.availableActions.requestChanges.routeTo).toBe("impl");
  });

  it("extracts typed structured outputs and flattens run-wide outputs cleanly", () => {
    const verifyTask = makeTask({
      id: "t-verify",
      task_key: "verify",
      title: "Shell Check",
      node_kind: "check",
      outputs_json: JSON.stringify({
        exit_code: 0,
        stdout_tail: "ok",
        tests_passed: 180,
      }),
    });
    const prTask = makeTask({
      id: "t-pr",
      task_key: "open_pr",
      title: "Open PR",
      node_kind: "agent",
      outputs_json: JSON.stringify({
        pr_number: 368,
        pr_url: "https://github.com/toolsmith-dev/helix/pull/368",
        spec_path: "artifacts/spec.md",
      }),
      output_schema_json: JSON.stringify({
        pr_url: { type: "url", required: true },
        spec_path: { type: "file_path", required: false },
      }),
    });

    const prEntries = extractStructuredOutputs(prTask);
    expect(prEntries.find((e) => e.key === "pr_url")?.kind).toBe("url");
    expect(prEntries.find((e) => e.key === "spec_path")?.kind).toBe("file_path");

    // Internal check keys like stdout_tail are excluded by default so user outputs stay crisp
    const verifyEntries = extractStructuredOutputs(verifyTask);
    expect(verifyEntries.map((e) => e.key)).toEqual(["tests_passed"]);

    const runOutputs = collectRunStructuredOutputs([verifyTask, prTask]);
    expect(runOutputs.map((item) => item.path)).toEqual([
      "steps.verify.outputs.tests_passed",
      "steps.open_pr.outputs.pr_number",
      "steps.open_pr.outputs.pr_url",
      "steps.open_pr.outputs.spec_path",
    ]);
  });

  it("falls back to teamwork notes for check detail and loop findings", () => {
    const notes: TeamworkNote[] = [
      {
        id: "n1",
        run_id: "run-1",
        task_id: "t-check",
        author_role: "check",
        author_label: "Shell Check (verify)",
        kind: "status",
        content: "Shell Check passed (exit 0, 1200ms)",
        created_at: "2026-12-30T00:01:00Z",
      },
      {
        id: "n2",
        run_id: "run-1",
        task_id: "t-loop",
        author_role: "reviewer",
        author_label: "Reviewer",
        kind: "finding",
        content: "Missing null guard in handler",
        created_at: "2026-12-30T00:02:00Z",
      },
    ];

    const checkSummary = parseShellCheckSummary(
      makeTask({
        id: "t-check",
        node_kind: "check",
        node_config_json: JSON.stringify({
          stageId: "verify",
          stageName: "Verify",
          stageIndex: 0,
          command: "pnpm test",
        }),
      }),
      notes,
    );
    expect(checkSummary?.detail).toContain("Shell Check passed");

    const loopSummary = parseLoopExecutionSummary(
      makeTask({
        id: "t-loop",
        node_kind: "loop",
        loop_iteration: 1,
        loop_max_iterations: 3,
      }),
      notes,
    );
    expect(loopSummary?.findings).toEqual(["Missing null guard in handler"]);
  });

  it("derives the active pass from live loop_iteration and suppresses stale verdicts during the evaluator phase", () => {
    const liveLoopTask = makeTask({
      id: "task-loop-live",
      task_key: "ux_review_loop",
      node_kind: "loop",
      status: "in_progress",
      assigned_role: "ux_reviewer",
      loop_iteration: 2,
      loop_max_iterations: 6,
      node_config_json: JSON.stringify({
        stageId: "ux_review",
        stageName: "UX Review",
        stageIndex: 4,
        maxIterations: 6,
        onExhausted: "human_gate",
        evaluator: {
          role: "ux_reviewer",
          agentConnectionId: "agent-copilot",
          agentName: "GitHub Copilot CLI",
          model: "gemini-4-hydrogen",
          prompt: "Review screenshots",
        },
        optimizer: {
          role: "ux_engineer",
          agentConnectionId: "agent-omp",
          agentName: "Oh My Pi (OMP)",
          model: "homelab/auto",
          prompt: "Apply fixes",
          useWorktree: true,
        },
        postFixCheck: { command: "pnpm run build", expect: "exit_0" },
      }),
      outputs_json: JSON.stringify({
        currentPhase: "evaluator",
        phaseStartedAt: "2026-12-31T12:44:00Z",
        phaseIteration: 2,
        iterationsUsed: 1,
        verdict: "NEEDS WORK",
        passed: false,
        findings: ["stale finding from pass 1"],
        maxIterations: 6,
        history: [
          {
            iteration: 1,
            verdict: "NEEDS WORK",
            passed: false,
            findings: ["Mobile chip overflows"],
            evaluatorSummary: "Found issues",
            evaluatorOutputs: { verdict: "NEEDS WORK" },
            evaluatorAgentConnectionId: "agent-copilot",
            evaluatorAgentName: "GitHub Copilot CLI",
            evaluatorModel: "gemini-4-hydrogen",
            optimizerSummary: "Applied fixes",
            optimizerAgentConnectionId: "agent-omp",
            optimizerAgentName: "Oh My Pi (OMP)",
            optimizerModel: "homelab/auto",
          },
        ],
      }),
    });

    const summary = parseLoopExecutionSummary(liveLoopTask);
    expect(summary).not.toBeNull();
    // Live loop_iteration (2) wins over stale outputs.iterationsUsed (1).
    expect(summary?.currentIteration).toBe(2);
    expect(summary?.maxIterations).toBe(6);
    expect(summary?.livePhase).toBe("evaluator");
    expect(summary?.phaseStartedAt).toBe("2026-12-31T12:44:00Z");
    expect(summary?.activeRole).toBe("ux_reviewer");
    expect(summary?.verdict).toBeNull();
    expect(summary?.passed).toBeNull();
    expect(summary?.findings).toEqual([]);
    expect(summary?.hasPostFixCheck).toBe(true);
    expect(summary?.evaluatorSpec?.model).toBe("gemini-4-hydrogen");
    expect(summary?.optimizerSpec?.agentConnectionId).toBe("agent-omp");
    // Completed pass history keeps the actor metadata for per-pass attribution.
    expect(summary?.history[0].verdict).toBe("NEEDS WORK");
    expect(summary?.history[0].evaluatorAgentConnectionId).toBe("agent-copilot");
    expect(summary?.history[0].evaluatorAgentName).toBe("GitHub Copilot CLI");
    expect(summary?.history[0].evaluatorModel).toBe("gemini-4-hydrogen");
    expect(summary?.history[0].optimizerAgentName).toBe("Oh My Pi (OMP)");
  });

  it("keeps fresh optimizer-phase verdicts while the loop is live", () => {
    const optimizerPhaseTask = makeTask({
      id: "task-loop-opt",
      task_key: "ux_review_loop",
      node_kind: "loop",
      status: "in_progress",
      assigned_role: "ux_engineer",
      loop_iteration: 2,
      loop_max_iterations: 6,
      node_config_json: JSON.stringify({
        stageId: "ux_review",
        stageName: "UX Review",
        stageIndex: 4,
        maxIterations: 6,
        evaluator: { role: "ux_reviewer", prompt: "Review" },
        optimizer: { role: "ux_engineer", prompt: "Fix" },
      }),
      outputs_json: JSON.stringify({
        currentPhase: "optimizer",
        phaseStartedAt: "2026-12-31T12:50:00Z",
        iterationsUsed: 2,
        verdict: "NEEDS WORK",
        passed: false,
        findings: ["Contrast issue"],
        maxIterations: 6,
      }),
    });

    const summary = parseLoopExecutionSummary(optimizerPhaseTask);
    expect(summary?.currentIteration).toBe(2);
    expect(summary?.livePhase).toBe("optimizer");
    expect(summary?.activeRole).toBe("ux_engineer");
    expect(summary?.verdict).toBe("NEEDS WORK");
    expect(summary?.findings).toEqual(["Contrast issue"]);
  });
});
