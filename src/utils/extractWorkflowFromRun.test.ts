import { describe, expect, it } from "vitest";
import type { TeamworkNote, TeamworkRun, TeamworkTask } from "../types";
import {
  extractWorkflowFromRun,
  sanitizeWorkflowIdentifier,
  serializeWorkflowDefinitionToYaml,
  slugifyWorkflowId,
} from "./extractWorkflowFromRun";

function makeRun(overrides: Partial<TeamworkRun> = {}): TeamworkRun {
  return {
    id: "run-1",
    session_id: "sess-1",
    preset_id: "preset-fullstack",
    goal_prompt: "Implement OAuth PKCE token refresh with rotation",
    status: "completed",
    config_json: JSON.stringify({
      roles: [],
      maxParallelWorkers: 3,
      maxRetries: 2,
      autoRunPlan: true,
      autoApproveWorkers: true,
      autoMergeWorktrees: true,
    }),
    created_at: "2026-12-30T00:00:00Z",
    updated_at: "2026-12-30T00:10:00Z",
    ...overrides,
  };
}

function makeTask(overrides: Partial<TeamworkTask> = {}): TeamworkTask {
  return {
    id: "t-1",
    run_id: "run-1",
    task_key: "T1",
    title: "Draft Architecture Plan",
    description: "Draft the plan for Implement OAuth PKCE token refresh with rotation",
    acceptance_criteria: "Spec includes API schema and test matrix",
    assigned_role: "planner",
    depends_on_json: "[]",
    status: "completed",
    use_worktree: false,
    worktree_merged: false,
    retry_count: 0,
    max_retries: 2,
    position: 0,
    created_at: "2026-12-30T00:00:00Z",
    updated_at: "2026-12-30T00:02:00Z",
    ...overrides,
  };
}

describe("extractWorkflowFromRun", () => {
  it("sanitizes slugs and identifiers to match helix-core schema rules", () => {
    expect(slugifyWorkflowId("  Feature: Ship & Verify!! ")).toBe(
      "feature-ship-verify",
    );
    expect(slugifyWorkflowId("---")).toBe("saved-workflow");
    expect(sanitizeWorkflowIdentifier("123 Step Name!", "step")).toBe(
      "s_123_step_name",
    );
  });

  it("extracts an Auto-DAG run preserving parallel lanes, worktrees, roles, and goal parameterization", () => {
    const run = makeRun();
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t1",
        task_key: "T1",
        title: "Design Schema",
        assigned_role: "architect",
        use_worktree: false,
        depends_on_json: "[]",
        position: 0,
      }),
      makeTask({
        id: "t2",
        task_key: "T2",
        title: "Implement Backend",
        description: "Build backend endpoints for Implement OAuth PKCE token refresh with rotation",
        assigned_role: "backend_engineer",
        use_worktree: true,
        depends_on_json: JSON.stringify(["T1"]),
        position: 1,
      }),
      makeTask({
        id: "t3",
        task_key: "T3",
        title: "Implement Frontend",
        description: "Build UI flows",
        assigned_role: "frontend_engineer",
        use_worktree: true,
        depends_on_json: JSON.stringify(["T1"]),
        position: 2,
      }),
      makeTask({
        id: "t4",
        task_key: "T4",
        title: "Final Verification",
        description: "Run integration tests",
        assigned_role: "tester",
        use_worktree: false,
        depends_on_json: JSON.stringify(["T2", "T3"]),
        position: 3,
      }),
    ];

    const draft = extractWorkflowFromRun({ run, tasks });

    expect(draft.slug).toBe("implement-oauth-pkce-token-refresh-with-rotation");
    expect(draft.definition.apiVersion).toBe("helix.workflow/v1");
    expect(draft.definition.mode).toBe("strict");
    expect(draft.definition.team?.maxParallelWorkers).toBe(3);
    expect(draft.definition.inputs?.goal).toMatchObject({
      type: "text",
      required: true,
      primary: true,
    });

    // 3 topological stages: [T1], [T2, T3] parallel, [T4]
    expect(draft.definition.stages).toHaveLength(3);
    expect(draft.definition.stages[0].steps).toHaveLength(1);
    expect(draft.definition.stages[1].steps).toHaveLength(2);
    expect(draft.definition.stages[2].steps).toHaveLength(1);

    const backendStep = draft.definition.stages[1].steps[0];
    expect(backendStep.role).toBe("backend_engineer");
    expect(backendStep.useWorktree).toBe(true);
    expect(backendStep.prompt).toContain("${{ inputs.goal }}");

    // Generated YAML contains valid helix.workflow/v1 header and zero internal jargon
    expect(draft.rawYaml).toContain("apiVersion: helix.workflow/v1");
    expect(draft.rawYaml).toContain("primary: true");
    expect(draft.rawYaml).toContain("stages:");
    expect(draft.rawYaml.toLowerCase()).not.toContain("0-token");
  });

  it("converts agent tasks that experienced rework into bounded Review-Fix loop stages", () => {
    const run = makeRun({
      goal_prompt: "Fix dark mode contrast across modals",
    });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t1",
        task_key: "T1",
        title: "Implement Contrast Tokens",
        assigned_role: "frontend_engineer",
        use_worktree: true,
        retry_count: 1,
        depends_on_json: "[]",
        position: 0,
      }),
      makeTask({
        id: "t2",
        task_key: "T2",
        title: "Polish Mobile Spacing",
        assigned_role: "frontend_engineer",
        use_worktree: true,
        retry_count: 0,
        depends_on_json: JSON.stringify(["T1"]),
        position: 1,
      }),
    ];
    const notes: TeamworkNote[] = [
      {
        id: "n1",
        run_id: "run-1",
        task_id: "t2",
        author_role: "reviewer",
        author_label: "Reviewer",
        kind: "rework_request",
        content: "Mobile chip wraps unevenly at 375px.",
        created_at: "2026-12-30T00:05:00Z",
      },
    ];

    const draft = extractWorkflowFromRun({ run, tasks, notes });
    expect(draft.convertedReworkStepIds).toEqual(["t1", "t2"]);

    const loopStep1 = draft.definition.stages[0].steps[0];
    expect(loopStep1.kind).toBe("loop");
    expect(loopStep1.maxIterations).toBe(3);
    expect(loopStep1.onExhausted).toBe("human_gate");
    expect(loopStep1.evaluator?.role).toBe("reviewer");
    expect(loopStep1.optimizer?.role).toBe("frontend_engineer");
    expect(loopStep1.optimizer?.useWorktree).toBe(true);
    expect(draft.rawYaml).toContain("kind: loop");
    expect(draft.rawYaml).toContain("maxIterations: 3");
    expect(draft.rawYaml).toContain("onExhausted: human_gate");
  });

  it("preserves existing check, human_gate, and loop node configs from workflow runs", () => {
    const run = makeRun({
      workflow_id: "repo:feature-ship",
      workflow_slug: "feature-ship",
      execution_mode: "strict_workflow",
      workflow_inputs_json: JSON.stringify({
        issue: "#364",
        include_ui: true,
        max_passes: 3,
      }),
    });

    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-spec",
        task_key: "draft_spec",
        title: "Draft Spec",
        node_kind: "agent",
        node_config_json: JSON.stringify({
          stageId: "design",
          stageName: "Spec & Architecture",
          stageIndex: 0,
        }),
        output_schema_json: JSON.stringify({
          spec_path: { type: "file_path", required: true },
        }),
        position: 0,
      }),
      makeTask({
        id: "t-gate",
        task_key: "approve_spec",
        title: "Approve Spec",
        description: "Review spec before coding",
        node_kind: "human_gate",
        depends_on_json: JSON.stringify(["draft_spec"]),
        node_config_json: JSON.stringify({
          stageId: "spec_gate",
          stageName: "Spec Sign-Off",
          stageIndex: 1,
          previewArtifacts: ["${{ steps.draft_spec.outputs.spec_path }}"],
          actions: {
            approve: { label: "Approve & Build", next: "continue" },
            rework: { label: "Revise Spec", routeTo: "draft_spec" },
            reject: { label: "Cancel Run", next: "cancel" },
          },
          timeoutHours: 48,
        }),
        position: 1,
      }),
      makeTask({
        id: "t-check",
        task_key: "verify_build",
        title: "Verify Build",
        node_kind: "check",
        depends_on_json: JSON.stringify(["approve_spec"]),
        node_config_json: JSON.stringify({
          stageId: "verify",
          stageName: "Deterministic Check",
          stageIndex: 2,
          command: "pnpm run build",
          expect: "exit_0",
          timeoutSeconds: 300,
          onFail: { routeTo: "draft_spec", maxIterations: 2 },
        }),
        position: 2,
      }),
      makeTask({
        id: "t-loop",
        task_key: "review_fix",
        title: "Review & Fix Loop",
        node_kind: "loop",
        depends_on_json: JSON.stringify(["verify_build"]),
        loop_max_iterations: 3,
        node_config_json: JSON.stringify({
          stageId: "quality_loop",
          stageName: "Review-Fix Loop",
          stageIndex: 3,
          maxIterations: 3,
          onExhausted: "human_gate",
          evaluator: { role: "reviewer", prompt: "Audit diff" },
          optimizer: { role: "implementer", useWorktree: true, prompt: "Patch findings" },
          postFixCheck: { command: "pnpm test", expect: "exit_0", timeoutSeconds: 180 },
        }),
        position: 3,
      }),
    ];

    const draft = extractWorkflowFromRun({ run, tasks });
    expect(draft.slug).toBe("feature-ship");
    expect(draft.definition.stages.map((s) => s.id)).toEqual([
      "design",
      "spec_gate",
      "verify",
      "quality_loop",
    ]);
    expect(draft.definition.inputs?.issue?.type).toBe("string");
    expect(draft.definition.inputs?.include_ui?.type).toBe("boolean");
    expect(draft.definition.inputs?.max_passes?.type).toBe("number");
    expect(draft.definition.inputs?.goal?.primary).toBe(true);

    const gateStep = draft.definition.stages[1].steps[0];
    expect(gateStep.kind).toBe("human_gate");
    expect(gateStep.actions?.rework?.routeTo).toBe("draft_spec");

    const checkStep = draft.definition.stages[2].steps[0];
    expect(checkStep.kind).toBe("check");
    expect(checkStep.command).toBe("pnpm run build");
    expect(checkStep.expect).toBe("exit_0");

    const loopStep = draft.definition.stages[3].steps[0];
    expect(loopStep.kind).toBe("loop");
    expect(loopStep.postFixCheck?.command).toBe("pnpm test");

    // Re-serializing produces deterministic identical YAML
    expect(serializeWorkflowDefinitionToYaml(draft.definition)).toBe(
      draft.rawYaml,
    );
  });

  it("produces a valid fallback stage when run has zero tasks", () => {
    const draft = extractWorkflowFromRun({
      run: makeRun({ goal_prompt: "Empty run test" }),
      tasks: [],
    });

    expect(draft.definition.stages).toHaveLength(1);
    expect(draft.definition.stages[0].steps).toHaveLength(1);
    expect(draft.rawYaml).toContain("apiVersion: helix.workflow/v1");
  });
});
