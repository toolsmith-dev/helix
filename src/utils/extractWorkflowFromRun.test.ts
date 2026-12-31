import { describe, expect, it } from "vitest";
import type {
  AgentConnection,
  TeamworkNote,
  TeamworkRun,
  TeamworkTask,
  WorkerNode,
} from "../types";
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

  it("quotes YAML 1.2 reserved leading scalars, float/special literals, unsafe map keys, and multiline strings with leading indentation", () => {
    const yaml = serializeWorkflowDefinitionToYaml({
      apiVersion: "helix.workflow/v1",
      id: "yaml-quoting",
      name: "@YAML Quoting",
      description: ".inf",
      version: 1,
      category: "general",
      mode: "strict",
      inputs: {
        "true": { type: "string", label: "+42", default: "-.inf" },
        "bad:key": { type: "string", label: ".nan", placeholder: "`backtick`" },
      },
      stages: [
        {
          id: "s1",
          name: "Stage 1",
          steps: [
            {
              id: "step_1",
              kind: "agent",
              title: "Agent Step",
              role: "reviewer",
              skills: ["@code-review", "`cmd`", "+1", ".nan"],
              configOptions: {
                "model:id": "claude-opus",
                "on": "high",
              },
              prompt: "  indented first line\r\nsecond line",
              outputs: {
                "yes": { type: "string", required: true },
              },
            },
          ],
        },
      ],
    });

    // Leading @, `, +, .inf, -.inf, .nan MUST be double-quoted in YAML 1.2
    expect(yaml).toContain('name: "@YAML Quoting"');
    expect(yaml).toContain('description: ".inf"');
    expect(yaml).toContain('label: "+42"');
    expect(yaml).toContain('default: "-.inf"');
    expect(yaml).toContain('label: ".nan"');
    expect(yaml).toContain('placeholder: "`backtick`"');
    expect(yaml).toContain(
      'skills: ["@code-review", "`cmd`", "+1", ".nan"]',
    );
    // Unsafe map keys MUST be quoted
    expect(yaml).toContain('  "true":');
    expect(yaml).toContain('  "bad:key":');
    expect(yaml).toContain('"model:id": claude-opus');
    expect(yaml).toContain('"on": high');
    expect(yaml).toContain('"yes":');
    // CRLF normalized & explicit block indentation indicator used when first non-empty line starts with spaces
    expect(yaml).not.toContain("\r");
    expect(yaml).toContain(
      "        prompt: |2-\n            indented first line\n          second line",
    );
  });

  it("preserves loop passWhen, evaluator/optimizer agentConnectionId & configOptions, and postFixCheck pattern & targetNodeId", () => {
    const run = makeRun({ workflow_slug: "loop-roundtrip" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-loop",
        task_key: "review_loop",
        title: "Review Loop",
        node_kind: "loop",
        node_config_json: JSON.stringify({
          stageId: "quality",
          stageName: "Quality",
          stageIndex: 0,
          maxIterations: 4,
          passWhen: "${{ steps.review_loop.outputs.verdict == 'pass' }}",
          onExhausted: "human_gate",
          evaluator: {
            role: "reviewer",
            agentConnectionId: "agent-claude",
            configOptions: { model: "claude-opus", effort: "high" },
            prompt: "Audit carefully.",
          },
          optimizer: {
            role: "implementer",
            agentConnectionId: "agent-codex",
            configOptions: { model: "gpt-5" },
            useWorktree: true,
            prompt: "Patch issues.",
          },
          postFixCheck: {
            command: "pnpm test",
            expect: "output_matches",
            pattern: "0 failed",
            timeoutSeconds: 240,
            targetNodeId: "node-linux-1",
          },
        }),
      }),
    ];

    const draft = extractWorkflowFromRun({ run, tasks });
    const loop = draft.definition.stages[0].steps[0];
    expect(loop.passWhen).toBe(
      "${{ steps.review_loop.outputs.verdict == 'pass' }}",
    );
    expect(loop.evaluator?.agentConnectionId).toBe("agent-claude");
    expect(loop.evaluator?.configOptions).toEqual({
      model: "claude-opus",
      effort: "high",
    });
    expect(loop.optimizer?.agentConnectionId).toBe("agent-codex");
    expect(loop.optimizer?.configOptions).toEqual({ model: "gpt-5" });
    expect(loop.postFixCheck?.pattern).toBe("0 failed");
    expect(loop.postFixCheck?.targetNodeName).toBe("node-linux-1");

    expect(draft.rawYaml).toContain(
      'passWhen: "${{ steps.review_loop.outputs.verdict == \'pass\' }}"',
    );
    expect(draft.rawYaml).toContain("agentConnectionId: agent-claude");
    expect(draft.rawYaml).toContain("agentConnectionId: agent-codex");
    expect(draft.rawYaml).toContain("pattern: 0 failed");
    expect(draft.rawYaml).toContain("targetNodeName: node-linux-1");
  });

  it("emits portable agentKind/agentName, targetNodeName, and template marker with local context", () => {
    const agentUuid = "11111111-2222-4333-8444-555555555555";
    const nodeUuid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const run = makeRun({ workflow_slug: "portable-extract" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-agent",
        task_key: "implement",
        title: "Implement feature",
        assigned_role: "implementer",
        agent_connection_id: agentUuid,
        target_node_id: nodeUuid,
        config_options_json: JSON.stringify({
          model: "homelab/auto",
          effort: "high",
        }),
      }),
    ];
    const agentConnections: AgentConnection[] = [
      {
        id: agentUuid,
        name: "Oh My Pi (OMP)",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        agent_kind: "omp",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
    const workerNodes: WorkerNode[] = [
      {
        id: nodeUuid,
        name: "Linux Build Box",
        kind: "remote",
        url: "https://linux.local:7700",
        hasToken: true,
        os: "linux",
        arch: "x86_64",
        labels: [],
        configJson: "{}",
        enabled: true,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];
    const draft = extractWorkflowFromRun(
      { run, tasks },
      undefined,
      { agentConnections, workerNodes },
    );
    const step = draft.definition.stages[0].steps[0];
    expect(step.agentConnectionId).toBeUndefined();
    expect(step.agentKind).toBe("omp");
    expect(step.agentName).toBe("Oh My Pi (OMP)");
    expect(step.targetNodeId).toBeUndefined();
    expect(step.targetNodeName).toBe("Linux Build Box");
    expect(step.model).toBe("homelab/auto");
    expect(draft.isTemplate).toBe(true);
    expect(draft.nonPortableNotes).toEqual([]);
    expect(draft.rawYaml).toContain("agentKind: omp");
    expect(draft.rawYaml).toContain('agentName: "Oh My Pi (OMP)"');
    expect(draft.rawYaml).toContain("targetNodeName: Linux Build Box");
    expect(draft.rawYaml).not.toContain(agentUuid);
    expect(draft.rawYaml).not.toContain(nodeUuid);
    expect(serializeWorkflowDefinitionToYaml(draft.definition)).toBe(
      draft.rawYaml,
    );
  });

  it("extracts portable bindings from remote-target node config and worker resolved snapshots", () => {
    const run = makeRun({ workflow_slug: "remote-portable-extract" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-remote",
        task_key: "implement",
        title: "Implement remote feature",
        assigned_role: "implementer",
        agent_connection_id: null,
        config_options_json: "{}",
        node_config_json: JSON.stringify({
          stageId: "work",
          stageName: "Work",
          stageIndex: 0,
          agentKind: "omp",
          agentName: "Declared OMP",
          model: "Auto (Homelab)",
          bindingPolicy: "fallback",
          resolvedBinding: {
            agent: {
              id: "worker-local-omp-id",
              name: "Oh My Pi",
              kind: "omp",
              isDefault: true,
              source: "workflowRole:implementer",
            },
            model: {
              value: "homelab/auto",
              displayName: "Auto (Homelab)",
              status: "canonical",
              source: "workflowRole:implementer",
            },
            warnings: [],
          },
        }),
      }),
    ];
    const draft = extractWorkflowFromRun({ run, tasks });
    const step = draft.definition.stages[0].steps[0];
    expect(step.agentConnectionId).toBeUndefined();
    expect(step.agentKind).toBe("omp");
    expect(step.agentName).toBe("Oh My Pi");
    expect(step.model).toBe("homelab/auto");
    expect(draft.definition.bindingPolicy).toBe("fallback");
    expect(draft.rawYaml).toContain("agentKind: omp");
    expect(draft.rawYaml).toContain("agentName: Oh My Pi");
    expect(draft.rawYaml).toContain("model: homelab/auto");
    expect(draft.rawYaml).toContain("bindingPolicy: fallback");
    expect(draft.rawYaml).not.toContain("worker-local-omp-id");
  });

  it("keeps local pins and reports non-portable notes when kind/node metadata is unavailable", () => {
    const agentUuid = "11111111-2222-4333-8444-555555555555";
    const nodeUuid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const run = makeRun({ workflow_slug: "unportable-extract" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-agent",
        task_key: "implement",
        title: "Implement feature",
        assigned_role: "implementer",
        agent_connection_id: agentUuid,
        target_node_id: nodeUuid,
        config_options_json: JSON.stringify({ model: "homelab/auto" }),
      }),
    ];
    const agentConnections: AgentConnection[] = [
      {
        id: agentUuid,
        name: "Mystery Agent",
        transport: "stdio",
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        agent_kind: null,
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
    const draft = extractWorkflowFromRun(
      { run, tasks },
      undefined,
      { agentConnections, workerNodes: [] },
    );
    const step = draft.definition.stages[0].steps[0];
    expect(step.agentConnectionId).toBe(agentUuid);
    expect(step.agentKind).toBeUndefined();
    expect(step.targetNodeId).toBe(nodeUuid);
    expect(step.targetNodeName).toBeUndefined();
    expect(draft.nonPortableNotes).toHaveLength(2);
    expect(draft.nonPortableNotes.join(" ")).toContain("no detected kind");
    expect(draft.nonPortableNotes.join(" ")).toContain("was not found in context");
    expect(draft.rawYaml).toContain(`agentConnectionId: ${agentUuid}`);
    expect(draft.rawYaml).toContain(`targetNodeId: ${nodeUuid}`);
  });

  it("preserves UUID-only team role pins as portable roles bindings resolved from local agent context", () => {
    const agentUuid = "11111111-2222-4333-8444-555555555555";
    const run = makeRun({
      workflow_slug: "uuid-role-portable",
      config_json: JSON.stringify({
        roles: [
          {
            role: "implementer",
            label: "Implementer",
            agentConnectionId: agentUuid,
            agentKind: null,
            agentName: null,
            configOptions: {},
            instructions: "",
            enabled: true,
          },
          {
            role: "reviewer",
            label: "Reviewer",
            agentKind: "claude",
            agentName: "Claude Code",
            configOptions: { model: "claude-opus-4-5" },
            instructions: "",
            enabled: true,
          },
        ],
        maxParallelWorkers: 3,
        maxRetries: 2,
        autoRunPlan: true,
        autoApproveWorkers: true,
        autoMergeWorktrees: true,
      }),
    });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-impl",
        task_key: "implement",
        title: "Implement role-pinned feature",
        assigned_role: "implementer",
        agent_connection_id: null,
        config_options_json: "{}",
      }),
      makeTask({
        id: "t-review",
        task_key: "review",
        title: "Review role-pinned feature",
        assigned_role: "reviewer",
        agent_connection_id: null,
        config_options_json: "{}",
      }),
    ];
    const agentConnections: AgentConnection[] = [
      {
        id: agentUuid,
        name: "Oh My Pi (OMP)",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        agent_kind: "omp",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];
    const draft = extractWorkflowFromRun(
      { run, tasks },
      undefined,
      { agentConnections, workerNodes: [] },
    );
    const steps = draft.definition.stages[0].steps;
    expect(steps.map((s) => s.role)).toEqual(["implementer", "reviewer"]);
    expect(steps[0].agentConnectionId).toBeUndefined();
    expect(steps[1].agentConnectionId).toBeUndefined();
    expect(draft.definition.roles).toEqual({
      implementer: { agentKind: "omp", agentName: "Oh My Pi (OMP)" },
      reviewer: {
        agentKind: "claude",
        agentName: "Claude Code",
        model: "claude-opus-4-5",
      },
    });
    expect(draft.nonPortableNotes).toEqual([]);
    expect(draft.rawYaml).toContain("roles:");
    expect(draft.rawYaml).toContain("agentKind: omp");
    expect(draft.rawYaml).toContain('agentName: "Oh My Pi (OMP)"');
    expect(draft.rawYaml).toContain("agentKind: claude");
    expect(draft.rawYaml).toContain("agentName: Claude Code");
    expect(draft.rawYaml).toContain("model: claude-opus-4-5");
    expect(draft.rawYaml).not.toContain(agentUuid);
    expect(serializeWorkflowDefinitionToYaml(draft.definition)).toBe(
      draft.rawYaml,
    );
  });

  it("retains UUID-only team role pins when local metadata is unavailable and reports portability notes", () => {
    const agentUuid = "22222222-3333-4444-8555-666666666666";
    const unusedUuid = "33333333-4444-4555-8666-777777777777";
    const run = makeRun({
      workflow_slug: "uuid-role-unresolved",
      config_json: JSON.stringify({
        roles: [
          {
            role: "reviewer",
            label: "Reviewer",
            agentConnectionId: agentUuid,
            agentKind: null,
            agentName: null,
            configOptions: {
              model: "claude-opus-4-5",
              effort: "high",
            },
            instructions: "",
            enabled: true,
          },
          {
            role: "unused_role",
            label: "Unused",
            agentConnectionId: unusedUuid,
            configOptions: {},
            instructions: "",
            enabled: true,
          },
        ],
        maxParallelWorkers: 3,
        maxRetries: 2,
        autoRunPlan: true,
        autoApproveWorkers: true,
        autoMergeWorktrees: true,
        bindingPolicy: "fallback",
      }),
    });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-review",
        task_key: "review",
        title: "Review change",
        assigned_role: "reviewer",
        agent_connection_id: null,
        config_options_json: "{}",
      }),
    ];
    const draft = extractWorkflowFromRun({ run, tasks });
    const step = draft.definition.stages[0].steps[0];
    expect(step.role).toBe("reviewer");
    expect(step.agentConnectionId).toBeUndefined();
    expect(draft.definition.bindingPolicy).toBe("fallback");
    expect(draft.definition.roles).toEqual({
      reviewer: {
        agentConnectionId: agentUuid,
        model: "claude-opus-4-5",
        configOptions: { effort: "high" },
      },
    });
    expect(draft.nonPortableNotes).toEqual([
      `Agent connection '${agentUuid}' was not found in context; kept local agentConnectionId pin.`,
    ]);
    expect(draft.rawYaml).toContain(
      "roles:\n  reviewer:\n",
    );
    expect(draft.rawYaml).toContain(`agentConnectionId: ${agentUuid}`);
    expect(draft.rawYaml).toContain("model: claude-opus-4-5");
    expect(draft.rawYaml).toContain("effort: high");
    expect(draft.rawYaml).toContain("bindingPolicy: fallback");
    expect(draft.rawYaml).not.toContain(unusedUuid);
    expect(serializeWorkflowDefinitionToYaml(draft.definition)).toBe(
      draft.rawYaml,
    );
  });

  it("preserves task agentConnectionId, first-class model, and non-model configOptions during run extraction", () => {
    const run = makeRun({ workflow_slug: "agent-model-extraction" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-agent",
        task_key: "implement",
        title: "Implement feature",
        assigned_role: "implementer",
        agent_connection_id: "agent-codex",
        config_options_json: JSON.stringify({
          model: "gpt-5-codex",
          effort: "high",
        }),
      }),
    ];
    const draft = extractWorkflowFromRun({ run, tasks });
    const step = draft.definition.stages[0].steps[0];
    expect(step.kind).toBe("agent");
    expect(step.agentConnectionId).toBe("agent-codex");
    expect(step.model).toBe("gpt-5-codex");
    expect(step.configOptions).toEqual({ effort: "high" });
    expect(draft.rawYaml).toContain("agentConnectionId: agent-codex");
    expect(draft.rawYaml).toContain("model: gpt-5-codex");
    expect(draft.rawYaml).toContain("effort: high");
    expect(serializeWorkflowDefinitionToYaml(draft.definition)).toBe(
      draft.rawYaml,
    );
  });

  it("preserves loop parent binding fields in serialized YAML", () => {
    const run = makeRun({ workflow_slug: "loop-parent-binding" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-loop",
        task_key: "review_loop",
        title: "Review Loop",
        node_kind: "loop",
        node_config_json: JSON.stringify({
          stageId: "quality",
          stageName: "Quality",
          stageIndex: 0,
          evaluator: { role: "reviewer", prompt: "Evaluate." },
          optimizer: { role: "implementer", prompt: "Fix." },
        }),
      }),
    ];
    const draft = extractWorkflowFromRun({ run, tasks, notes: [] });
    const loop = draft.definition.stages[0].steps[0];
    loop.agentKind = "omp";
    loop.agentName = "OMP";
    loop.model = "homelab/auto";
    loop.targetNodeName = "Linux";
    const yaml = serializeWorkflowDefinitionToYaml(draft.definition);
    expect(yaml).toContain("agentKind: omp");
    expect(yaml).toContain("agentName: OMP");
    expect(yaml).toContain("model: homelab/auto");
    expect(yaml).toContain("targetNodeName: Linux");
  });

  it("preserves loop evaluator/optimizer first-class model fields during run extraction", () => {
    const run = makeRun({ workflow_slug: "loop-model-extraction" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t-loop",
        task_key: "review_loop",
        title: "Review Loop",
        node_kind: "loop",
        node_config_json: JSON.stringify({
          stageId: "quality",
          stageName: "Quality",
          stageIndex: 0,
          maxIterations: 3,
          evaluator: {
            role: "reviewer",
            agentConnectionId: "agent-claude",
            model: "claude-opus-4-5",
            prompt: "Audit carefully.",
          },
          optimizer: {
            role: "implementer",
            agentConnectionId: "agent-codex",
            model: "gpt-5-codex",
            configOptions: { effort: "high" },
            useWorktree: true,
            prompt: "Patch findings.",
          },
        }),
      }),
    ];
    const draft = extractWorkflowFromRun({ run, tasks });
    const loop = draft.definition.stages[0].steps[0];
    expect(loop.evaluator?.model).toBe("claude-opus-4-5");
    expect(loop.optimizer?.model).toBe("gpt-5-codex");
    expect(loop.optimizer?.configOptions).toEqual({ effort: "high" });
    const evaluatorIdx = draft.rawYaml.indexOf("evaluator:");
    const optimizerIdx = draft.rawYaml.indexOf("optimizer:");
    expect(evaluatorIdx).toBeGreaterThan(-1);
    expect(optimizerIdx).toBeGreaterThan(evaluatorIdx);
    const evaluatorBlock = draft.rawYaml.slice(evaluatorIdx, optimizerIdx);
    expect(evaluatorBlock).toContain("model: claude-opus-4-5");
    expect(draft.rawYaml.slice(optimizerIdx)).toContain("model: gpt-5-codex");
    expect(serializeWorkflowDefinitionToYaml(draft.definition)).toBe(
      draft.rawYaml,
    );
  });

  it("serializes loop step parent binding fields losslessly", () => {
    const loopWithParent = {
      apiVersion: "helix.workflow/v1",
      id: "loop-parent-roundtrip",
      name: "Loop Parent Roundtrip",
      description: "",
      version: 1,
      category: "general" as const,
      mode: "strict" as const,
      stages: [
        {
          id: "quality",
          name: "Quality",
          steps: [
            {
              id: "review_fix",
              kind: "loop" as const,
              title: "Review & Fix",
              role: "reviewer",
              agentConnectionId: "agent-claude",
              model: "claude-opus-4-5",
              targetNodeId: "node-linux-1",
              configOptions: { effort: "high", thought_level: "high" },
              maxIterations: 2,
              evaluator: {
                kind: "agent" as const,
                role: "reviewer",
                prompt: "Evaluate.",
              },
              optimizer: {
                kind: "agent" as const,
                role: "implementer",
                prompt: "Fix.",
              },
            },
          ],
        },
      ],
    };
    const yaml = serializeWorkflowDefinitionToYaml(loopWithParent);
    const loopStart = yaml.indexOf("- id: review_fix");
    const evaluatorStart = yaml.indexOf("evaluator:");
    const parentBlock = yaml.slice(loopStart, evaluatorStart);
    expect(parentBlock).toContain("role: reviewer");
    expect(parentBlock).toContain("agentConnectionId: agent-claude");
    expect(parentBlock).toContain("model: claude-opus-4-5");
    expect(parentBlock).toContain("targetNodeId: node-linux-1");
    expect(parentBlock).toContain("effort: high");
    expect(parentBlock).toContain("thought_level: high");
    // Deterministic round-trip keeps all parent fields.
    expect(
      serializeWorkflowDefinitionToYaml(JSON.parse(JSON.stringify(loopWithParent))),
    ).toBe(yaml);
  });

  it("lifts devinVersion task config options into first-class model during extraction", () => {
    const run = makeRun({ workflow_slug: "devin-extract" });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t1",
        task_key: "T1",
        title: "Implement Devin Change",
        assigned_role: "implementer",
        agent_connection_id: "agent-devin",
        config_options_json: JSON.stringify({
          devinVersion: "devin-1.5",
          effort: "high",
        }),
        node_config_json: JSON.stringify({
          stageId: "main",
          stageName: "Main",
          stageIndex: 0,
        }),
      }),
    ];
    const draft = extractWorkflowFromRun({ run, tasks });
    const step = draft.definition.stages[0].steps[0];
    expect(step.model).toBe("devin-1.5");
    expect(step.configOptions).toEqual({ effort: "high" });
    expect(draft.rawYaml).toContain("model: devin-1.5");
    expect(draft.rawYaml).not.toContain("devinVersion:");
  });

  it("serializes step, loop actor, workflow role, and team default agent+model bindings losslessly", () => {
    const definition = {
      apiVersion: "helix.workflow/v1",
      id: "binding-roundtrip",
      name: "Binding Roundtrip",
      description: "Agent and model bindings",
      version: 1,
      category: "general",
      mode: "strict" as const,
      team: {
        preset: "preset-x",
        maxParallelWorkers: 2,
        defaultAgentConnectionId: "agent-claude",
        defaultModel: "claude-opus-4-5",
      },
      roles: {
        reviewer: {
          agentConnectionId: "agent-claude",
          model: "claude-opus-4-5",
          configOptions: { effort: "high" },
        },
        "code-reviewer": {
          agentConnectionId: "agent-codex",
          model: "gpt-5-codex",
        },
        empty_binding: {},
      },
      stages: [
        {
          id: "ship",
          name: "Ship",
          steps: [
            {
              id: "implement",
              kind: "agent" as const,
              title: "Implement",
              role: "implementer",
              agentConnectionId: "agent-codex",
              model: "gpt-5-codex",
              configOptions: { effort: "high" },
              prompt: "Implement it.",
            },
            {
              id: "review_fix",
              kind: "loop" as const,
              title: "Review & Fix",
              role: "reviewer",
              agentConnectionId: "agent-claude",
              model: "claude-opus-4-5",
              targetNodeId: "node-linux-1",
              configOptions: { effort: "high" },
              maxIterations: 3,
              evaluator: {
                kind: "agent" as const,
                role: "reviewer",
                agentConnectionId: "agent-claude",
                model: "claude-opus-4-5",
                configOptions: { effort: "high" },
                prompt: "Evaluate.",
              },
              optimizer: {
                kind: "agent" as const,
                role: "implementer",
                agentConnectionId: "agent-codex",
                model: "gpt-5-codex",
                configOptions: { effort: "medium" },
                prompt: "Fix.",
              },
            },
          ],
        },
      ],
    };

    const yaml = serializeWorkflowDefinitionToYaml(definition);
    expect(yaml).toMatch(
      /^team:\n(?:  .*\n)*  defaultAgentConnectionId: agent-claude\n  defaultModel: claude-opus-4-5$/m,
    );
    expect(yaml).toMatch(
      /^roles:\n  reviewer:\n    agentConnectionId: agent-claude\n    model: claude-opus-4-5\n    configOptions:\n      effort: high\n  code-reviewer:\n    agentConnectionId: agent-codex\n    model: gpt-5-codex$/m,
    );
    // Empty role bindings are omitted instead of emitting invalid null mappings.
    expect(yaml).not.toContain("empty_binding");

    const implementIdx = yaml.indexOf("- id: implement");
    const reviewFixIdx = yaml.indexOf("- id: review_fix");
    expect(implementIdx).toBeGreaterThan(-1);
    expect(reviewFixIdx).toBeGreaterThan(implementIdx);
    const implementBlock = yaml.slice(implementIdx, reviewFixIdx);
    expect(implementBlock).toContain("agentConnectionId: agent-codex");
    expect(implementBlock).toContain("model: gpt-5-codex");
    expect(implementBlock).toContain("effort: high");

    const reviewFixBlock = yaml.slice(reviewFixIdx, yaml.indexOf("evaluator:"));
    expect(reviewFixBlock).toContain("role: reviewer");
    expect(reviewFixBlock).toContain("agentConnectionId: agent-claude");
    expect(reviewFixBlock).toContain("model: claude-opus-4-5");
    expect(reviewFixBlock).toContain("targetNodeId: node-linux-1");
    expect(reviewFixBlock).toContain("effort: high");

    const evaluatorIdx = yaml.indexOf("evaluator:");
    const optimizerIdx = yaml.indexOf("optimizer:");
    expect(evaluatorIdx).toBeGreaterThan(reviewFixIdx);
    expect(optimizerIdx).toBeGreaterThan(evaluatorIdx);
    const evaluatorBlock = yaml.slice(evaluatorIdx, optimizerIdx);
    expect(evaluatorBlock).toContain("agentConnectionId: agent-claude");
    expect(evaluatorBlock).toContain("model: claude-opus-4-5");
    expect(evaluatorBlock).toContain("effort: high");
    const optimizerBlock = yaml.slice(optimizerIdx);
    expect(optimizerBlock).toContain("agentConnectionId: agent-codex");
    expect(optimizerBlock).toContain("model: gpt-5-codex");
    expect(optimizerBlock).toContain("effort: medium");

    // Deterministic re-serialization (parse -> serialize -> parse preserves shape).
    expect(
      serializeWorkflowDefinitionToYaml(JSON.parse(JSON.stringify(definition))),
    ).toBe(yaml);

    // Absent new fields stay omitted.
    const minimal = serializeWorkflowDefinitionToYaml({
      apiVersion: "helix.workflow/v1",
      id: "minimal",
      name: "Minimal",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      team: { maxParallelWorkers: 2 },
      stages: [
        {
          id: "s1",
          name: "Stage",
          steps: [
            {
              id: "step_1",
              kind: "agent",
              title: "Agent",
              role: "implementer",
              prompt: "Do it.",
            },
          ],
        },
      ],
    });
    expect(minimal).not.toContain("roles:");
    expect(minimal).not.toContain("model:");
    expect(minimal).not.toContain("defaultAgentConnectionId");
    expect(minimal).not.toContain("defaultModel");
  });

  it("ensures validator parity: omits invalid/self routeTo, keeps outputs on rework-to-loop, and sanitizes unknown template roots", () => {
    const run = makeRun({
      goal_prompt: "Deploy service with ${{ secrets.API_KEY }}",
    });
    const tasks: TeamworkTask[] = [
      makeTask({
        id: "t1",
        task_key: "T1",
        title: "Build Artifact",
        description:
          "Use ${{ secrets.NPM_TOKEN }} and ${{ inputs.goal }} plus ${{ env.STAGE }}",
        acceptance_criteria: "Emit ${{ steps.t1.outputs.bundle_path }} cleanly",
        assigned_role: "implementer",
        retry_count: 1,
        output_schema_json: JSON.stringify({
          bundle_path: { type: "file_path", required: true },
        }),
        position: 0,
      }),
      makeTask({
        id: "t2",
        task_key: "T2",
        title: "Check Self & Unknown Route",
        node_kind: "check",
        depends_on_json: JSON.stringify(["T1"]),
        node_config_json: JSON.stringify({
          command: "pnpm test",
          expect: "exit_0",
          onFail: { routeTo: "T2", maxIterations: 2 },
        }),
        position: 1,
      }),
      makeTask({
        id: "t3",
        task_key: "T3",
        title: "Gate Unknown Route",
        node_kind: "human_gate",
        depends_on_json: JSON.stringify(["T2"]),
        node_config_json: JSON.stringify({
          actions: {
            approve: { label: "Approve", next: "continue" },
            rework: { label: "Rework", routeTo: "nonexistent_task" },
          },
        }),
        position: 2,
      }),
    ];

    const draft = extractWorkflowFromRun({ run, tasks });

    // Reworked agent step converted to loop preserves original declared outputs alongside verdict/findings
    const loopStep = draft.definition.stages[0].steps[0];
    expect(loopStep.kind).toBe("loop");
    expect(loopStep.evaluator?.outputs?.bundle_path).toMatchObject({
      type: "file_path",
      required: true,
    });
    expect(loopStep.evaluator?.outputs?.verdict).toBeDefined();
    expect(loopStep.evaluator?.outputs?.findings).toBeDefined();

    // Unknown template roots sanitized while valid Helix roots preserved
    expect(loopStep.optimizer?.prompt).not.toContain("${{ secrets.");
    expect(loopStep.optimizer?.prompt).not.toContain("${{ env.");
    expect(loopStep.optimizer?.prompt).toContain("{{ secrets.NPM_TOKEN }}");
    expect(loopStep.optimizer?.prompt).toContain("${{ inputs.goal }}");
    expect(loopStep.optimizer?.prompt).toContain("${{ steps.t1.outputs.bundle_path }}");
    expect(loopStep.optimizer?.prompt).toContain("${{ loop.iteration }}");

    // Self-referencing check onFail.routeTo and nonexistent human_gate rework.routeTo are omitted
    const checkStep = draft.definition.stages[1].steps[0];
    expect(checkStep.onFail?.routeTo).toBeUndefined();
    const gateStep = draft.definition.stages[2].steps[0];
    expect(gateStep.actions?.rework?.routeTo).toBeUndefined();
  });
});
