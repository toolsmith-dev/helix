import { describe, expect, it } from "vitest";
import type {
  AgentConnection,
  LoopAgentSpec,
  SessionConfigOption,
  TeamPreset,
  WorkflowDefinition,
  WorkflowRoleBinding,
  WorkflowStep,
  WorkflowValidationDiagnostic,
} from "../../types";
import {
  buildPortableAgentRef,
  collectActorFieldDiagnostics,
  collectReferencedRoleKeys,
  displayModelName,
  explicitModelFromBinding,
  findAgentConnectionByRef,
  findModelConfigOption,
  findSelectedPreset,
  findWorkflowRoleBindingKey,
  isNonPortableDiagnostic,
  isUuidShaped,
  modelFromConfigOptions,
  normalizeConfigOptionKey,
  normalizeRoleKey,
  resolveCatalogModelChoice,
  resolveLoopEffectiveBinding,
  resolveLoopParentEffectiveBinding,
  resolveRoleEffectiveBinding,
  resolveStepEffectiveBinding,
  resolveTeamDefaultsEffectiveBinding,
  sanitizeRoleBinding,
  stripModelConfigOptions,
  withAgentBindingPatch,
  withConfigOptionValue,
  withModelAssignment,
} from "./workflowAgentBinding";

function makeAgent(overrides: Partial<AgentConnection> & { id: string; name: string }): AgentConnection {
  return {
    transport: "stdio",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

const claudeAgent = makeAgent({
  id: "agent-claude",
  name: "Claude Code",
  is_default: true,
  default_config_options: JSON.stringify({ model: "claude-sonnet", effort: "high" }),
});
const codexAgent = makeAgent({
  id: "agent-codex",
  name: "Codex CLI",
});

const fullstackPreset: TeamPreset = {
  id: "preset-fullstack",
  name: "Fullstack Squad",
  description: "Test preset",
  roles_json: JSON.stringify([
    {
      role: "reviewer",
      label: "Reviewer",
      agentConnectionId: "agent-codex",
      configOptions: { model: "gpt-5" },
      instructions: "",
    },
    {
      role: "implementer",
      label: "Implementer",
      agentConnectionId: "agent-claude",
      configOptions: {},
      instructions: "",
    },
  ]),
  max_parallel_workers: 2,
  max_retries: 2,
  auto_run_plan: false,
  auto_approve_workers: true,
  is_default: false,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const presetEmpty: TeamPreset = {
  ...fullstackPreset,
  id: "preset-empty",
  name: "Empty Preset",
  roles_json: "[]",
};

function makeAgentStep(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id: "review",
    kind: "agent",
    title: "Review changes",
    role: "reviewer",
    prompt: "Review the diff",
    ...overrides,
  };
}

function makeLoopStep(
  evaluator: Partial<LoopAgentSpec> | null = {},
  optimizer: Partial<LoopAgentSpec> | null = {},
  overrides: Partial<WorkflowStep> = {},
): WorkflowStep {
  return {
    id: "review_fix",
    kind: "loop",
    title: "Review and fix",
    role: "reviewer",
    maxIterations: 3,
    evaluator: evaluator
      ? {
          kind: "agent",
          role: "reviewer",
          prompt: "Evaluate",
          ...evaluator,
        }
      : undefined,
    optimizer: optimizer
      ? {
          kind: "agent",
          role: "implementer",
          prompt: "Fix",
          ...optimizer,
        }
      : undefined,
    ...overrides,
  };
}

function makeDefinition(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  const stageSteps = overrides.stages?.[0]?.steps ?? [makeAgentStep()];
  return {
    apiVersion: "helix.workflow/v1",
    id: "test-workflow",
    name: "Test Workflow",
    description: "",
    version: 1,
    category: "general",
    mode: "strict",
    stages: [{ id: "main", name: "Main", steps: stageSteps }],
    ...overrides,
  };
}

describe("workflowAgentBinding precedence", () => {
  it("normalizes role keys to match the backend resolver ('-' -> '_', lowercase)", () => {
    expect(normalizeRoleKey("  Code-Reviewer  ")).toBe("code_reviewer");
    expect(normalizeConfigOptionKey("Model:ID")).toBe("modelid");
  });

  it("resolves step > workflow role > preset role > team defaults > default agent in order", () => {
    const step = makeAgentStep({ role: "reviewer" });
    const base: WorkflowDefinition = makeDefinition({
      team: { preset: "preset-fullstack" },
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const context = {
      definition: base,
      teamPresets: [fullstackPreset, presetEmpty],
      agentConnections: [claudeAgent, codexAgent],
      defaultAgentConnectionId: "agent-claude",
    };

    // Preset role layer.
    let resolved = resolveStepEffectiveBinding(context, step);
    expect(resolved.agentConnectionId).toBe("agent-codex");
    expect(resolved.agentSource).toBe("preset");
    expect(resolved.model).toBe("gpt-5");
    expect(resolved.modelSource).toBe("preset");
    expect(resolved.modelExplicit).toBe(true);

    // Workflow role binding overrides preset role.
    const roleBinding: WorkflowRoleBinding = {
      agentConnectionId: "agent-claude",
      model: "claude-opus",
    };
    const withRole: WorkflowDefinition = {
      ...base,
      roles: { "code-reviewer": roleBinding },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [makeAgentStep({ role: "code-reviewer" })],
        },
      ],
    };
    // Step role changed to code-reviewer: no preset role exists, so role binding applies.
    resolved = resolveStepEffectiveBinding(
      { ...context, definition: withRole },
      withRole.stages[0].steps[0],
    );
    expect(resolved.agentConnectionId).toBe("agent-claude");
    expect(resolved.agentSource).toBe("role");
    expect(resolved.model).toBe("claude-opus");
    expect(resolved.modelSource).toBe("role");

    // Step override wins over workflow role.
    const stepOverride = makeAgentStep({
      role: "code-reviewer",
      agentConnectionId: "agent-codex",
      model: "gpt-5-codex",
    });
    const withStepOverride: WorkflowDefinition = {
      ...withRole,
      stages: [{ id: "main", name: "Main", steps: [stepOverride] }],
    };
    resolved = resolveStepEffectiveBinding(
      { ...context, definition: withStepOverride },
      stepOverride,
    );
    expect(resolved.agentConnectionId).toBe("agent-codex");
    expect(resolved.agentSource).toBe("step");
    expect(resolved.model).toBe("gpt-5-codex");
    expect(resolved.modelSource).toBe("step");

    // Team defaults apply when no role/preset binding matches.
    const customRoleStep = makeAgentStep({ role: "security_auditor" });
    const teamOnly: WorkflowDefinition = {
      ...base,
      roles: {},
      team: {
        preset: "preset-fullstack",
        defaultAgentConnectionId: "agent-claude",
        defaultModel: "team-default-model",
      },
      stages: [{ id: "main", name: "Main", steps: [customRoleStep] }],
    };
    resolved = resolveStepEffectiveBinding(
      { ...context, definition: teamOnly },
      customRoleStep,
    );
    expect(resolved.agentConnectionId).toBe("agent-claude");
    expect(resolved.agentSource).toBe("team");
    expect(resolved.model).toBe("team-default-model");
    expect(resolved.modelSource).toBe("team");

    // Default agent + agent default_config_options apply last.
    const fallbackDef: WorkflowDefinition = {
      ...base,
      team: { preset: "preset-empty" },
      stages: [{ id: "main", name: "Main", steps: [customRoleStep] }],
    };
    resolved = resolveStepEffectiveBinding(
      { ...context, definition: fallbackDef, defaultAgentConnectionId: "agent-claude" },
      customRoleStep,
    );
    expect(resolved.agentConnectionId).toBe("agent-claude");
    expect(resolved.agentSource).toBe("default");
    expect(resolved.agentName).toBe("Claude Code");
    expect(resolved.model).toBe("claude-sonnet");
    expect(resolved.modelSource).toBe("default");
    expect(resolved.modelExplicit).toBe(false);
  });

  it("prefers first-class model over configOptions.model within one layer", () => {
    const step = makeAgentStep({
      model: "first-class-model",
      configOptions: { model: "legacy-model", effort: "high" },
    });
    const def = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const resolved = resolveStepEffectiveBinding(
      {
        definition: def,
        agentConnections: [claudeAgent, codexAgent],
        defaultAgentConnectionId: "agent-claude",
      },
      step,
    );
    expect(resolved.model).toBe("first-class-model");
    expect(resolved.modelSource).toBe("step");

    const legacyOnly = makeAgentStep({
      configOptions: { "model:id": "legacy-model" },
    });
    expect(modelFromConfigOptions(legacyOnly.configOptions)).toBeNull();
    expect(modelFromConfigOptions(legacyOnly.configOptions, "model:id")).toBe(
      "legacy-model",
    );

    const roleDef = makeDefinition({
      roles: {
        reviewer: {
          model: "role-first",
          configOptions: { model: "role-legacy" },
        },
      },
      stages: [{ id: "main", name: "Main", steps: [makeAgentStep()] }],
    });
    expect(
      resolveStepEffectiveBinding(
        { definition: roleDef, agentConnections: [claudeAgent] },
        roleDef.stages[0].steps[0],
      ).model,
    ).toBe("role-first");
  });

  it("recognizes detected/legacy model option ids (devinVersion and catalog-provided ids)", () => {
    const legacyConfig = { devinVersion: "devin-1.5", effort: "high" };
    expect(modelFromConfigOptions(legacyConfig)).toBe("devin-1.5");
    expect(
      explicitModelFromBinding({ configOptions: legacyConfig }),
    ).toBe("devin-1.5");
    expect(stripModelConfigOptions(legacyConfig)).toEqual({ effort: "high" });
    expect(
      withModelAssignment(
        { configOptions: legacyConfig },
        "devin-2.0",
      ),
    ).toEqual({ model: "devin-2.0", configOptions: { effort: "high" } });

    // Generic catalog-provided model option id works when callers pass it.
    const customConfig = { engineModel: "opus-5", effort: "low" };
    expect(modelFromConfigOptions(customConfig, "engineModel")).toBe("opus-5");
    expect(stripModelConfigOptions(customConfig, "engineModel")).toEqual({
      effort: "low",
    });
    expect(
      withModelAssignment(
        { configOptions: customConfig },
        "sonnet-5",
        "engineModel",
      ),
    ).toEqual({
      model: "sonnet-5",
      configOptions: { effort: "low" },
    });

    // Effective preview lifts devinVersion as an explicit step model.
    const step = makeAgentStep({ configOptions: legacyConfig });
    const def = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const resolved = resolveStepEffectiveBinding(
      { definition: def, agentConnections: [claudeAgent] },
      step,
    );
    expect(resolved.model).toBe("devin-1.5");
    expect(resolved.modelSource).toBe("step");
    expect(resolved.modelExplicit).toBe(true);
  });

  it("resolves loop parent binding fields separately from actor roles", () => {
    const parentOnly = makeLoopStep({}, {}, {
      agentConnectionId: "agent-codex",
      model: "parent-model",
      configOptions: { effort: "medium" },
    });
    const parentDef = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [parentOnly] }],
      roles: {
        reviewer: { model: "role-model" },
      },
    });
    const parentResolved = resolveLoopParentEffectiveBinding(
      { definition: parentDef, agentConnections: [claudeAgent, codexAgent] },
      parentOnly,
    );
    expect(parentResolved.agentConnectionId).toBe("agent-codex");
    expect(parentResolved.model).toBe("parent-model");
    expect(parentResolved.modelSource).toBe("step");

    // A loop step with a role resolves that role's default binding locally.
    const withRole = makeLoopStep({}, {}, { role: "reviewer" });
    const roleDef = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [withRole] }],
      roles: { reviewer: { model: "role-model" } },
    });
    expect(
      resolveLoopParentEffectiveBinding(
        { definition: roleDef, agentConnections: [claudeAgent] },
        withRole,
      ).model,
    ).toBe("role-model");

    // Without a parent role, parent preview falls back to team/default rather than
    // guessing one actor's default role.
    const noRole = makeLoopStep({}, {}, { role: undefined });
    const teamDef = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [noRole] }],
      team: { preset: "preset-fullstack", defaultModel: "team-model" },
    });
    const teamResolved = resolveLoopParentEffectiveBinding(
      {
        definition: teamDef,
        teamPresets: [fullstackPreset],
        agentConnections: [claudeAgent, codexAgent],
        defaultAgentConnectionId: "agent-claude",
      },
      noRole,
    );
    expect(teamResolved.model).toBe("team-model");
    expect(teamResolved.modelSource).toBe("team");
  });

  it("matches preset refs by id, case-insensitive name, and slug like the backend", () => {
    const def = makeDefinition({ team: { preset: "fullstack squad" } });
    expect(findSelectedPreset(def, [fullstackPreset])?.id).toBe(
      "preset-fullstack",
    );
    expect(
      findSelectedPreset(
        makeDefinition({ team: { preset: "Fullstack-Squad" } }),
        [fullstackPreset],
      )?.id,
    ).toBe("preset-fullstack");
    expect(
      findSelectedPreset(
        makeDefinition({ team: { preset: "preset-fullstack" } }),
        [fullstackPreset],
      )?.id,
    ).toBe("preset-fullstack");
    expect(
      findSelectedPreset(
        makeDefinition({ team: { preset: "missing" } }),
        [fullstackPreset],
      ),
    ).toBeNull();

    // Resolution uses the slug-matched preset role instead of falling back to default.
    const step = makeAgentStep({ role: "reviewer" });
    const slugDef = makeDefinition({
      team: { preset: "fullstack-squad" },
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const resolved = resolveStepEffectiveBinding(
      {
        definition: slugDef,
        teamPresets: [fullstackPreset],
        agentConnections: [claudeAgent, codexAgent],
      },
      step,
    );
    expect(resolved.agentSource).toBe("preset");
    expect(resolved.agentConnectionId).toBe("agent-codex");
    expect(resolved.model).toBe("gpt-5");
  });

  it("resolves loop evaluator/optimizer with substep > parent step > role > preset > team > default", () => {
    const withRole = {
      roles: {
        reviewer: { agentConnectionId: "agent-claude", model: "role-eval-model" },
        implementer: { agentConnectionId: "agent-codex", model: "role-opt-model" },
      },
    };
    const step = makeLoopStep(
      { model: "eval-model", agentConnectionId: "agent-claude" },
      {},
      {
        role: "reviewer",
        model: "parent-model",
        agentConnectionId: "agent-codex",
      },
    );
    const def = makeDefinition({
      team: { preset: "preset-fullstack" },
      roles: withRole.roles,
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const context = {
      definition: def,
      teamPresets: [fullstackPreset],
      agentConnections: [claudeAgent, codexAgent],
      defaultAgentConnectionId: "agent-claude",
    };

    const evaluator = resolveLoopEffectiveBinding(context, step, "evaluator");
    expect(evaluator.roleKey).toBe("reviewer");
    expect(evaluator.agentConnectionId).toBe("agent-claude");
    expect(evaluator.agentSource).toBe("step");
    expect(evaluator.model).toBe("eval-model");
    expect(evaluator.modelSource).toBe("step");

    // Optimizer has no substep override: parent step model/agent win over role bindings.
    const optimizer = resolveLoopEffectiveBinding(context, step, "optimizer");
    expect(optimizer.roleKey).toBe("implementer");
    expect(optimizer.agentConnectionId).toBe("agent-codex");
    expect(optimizer.agentSource).toBe("step");
    expect(optimizer.model).toBe("parent-model");
    expect(optimizer.modelSource).toBe("step");

    // Parent step without overrides falls through to the role binding.
    const bareLoop = makeLoopStep({}, {}, { role: "reviewer" });
    const defBare = makeDefinition({
      roles: withRole.roles,
      stages: [{ id: "main", name: "Main", steps: [bareLoop] }],
    });
    const bareContext = { ...context, definition: defBare };
    const bareOptimizer = resolveLoopEffectiveBinding(
      bareContext,
      bareLoop,
      "optimizer",
    );
    expect(bareOptimizer.agentConnectionId).toBe("agent-codex");
    expect(bareOptimizer.agentSource).toBe("role");
    expect(bareOptimizer.model).toBe("role-opt-model");
    expect(bareOptimizer.modelSource).toBe("role");

    // Substep without a role inherits the parent step's role for role lookup.
    const inheritedRoleLoop = makeLoopStep(
      { role: "", model: "eval-model" },
      { role: null, model: "opt-model" },
      { role: "implementer" },
    );
    const defInherited = makeDefinition({
      roles: withRole.roles,
      stages: [{ id: "main", name: "Main", steps: [inheritedRoleLoop] }],
    });
    expect(
      resolveLoopEffectiveBinding(
        { ...context, definition: defInherited },
        inheritedRoleLoop,
        "evaluator",
      ).roleKey,
    ).toBe("implementer");
    expect(
      resolveLoopEffectiveBinding(
        { ...context, definition: defInherited },
        inheritedRoleLoop,
        "optimizer",
      ).roleKey,
    ).toBe("implementer");
    // No role on substep or parent falls back to reviewer/implementer defaults.
    const defaultRoleLoop = makeLoopStep(
      { role: null },
      { role: null },
      { role: null },
    );
    const defDefault = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [defaultRoleLoop] }],
    });
    expect(
      resolveLoopEffectiveBinding(
        { ...context, definition: defDefault },
        defaultRoleLoop,
        "evaluator",
      ).roleKey,
    ).toBe("reviewer");
    expect(
      resolveLoopEffectiveBinding(
        { ...context, definition: defDefault },
        defaultRoleLoop,
        "optimizer",
      ).roleKey,
    ).toBe("implementer");
  });

  it("supports inherited previews without dropping lower-precedence layers", () => {
    const step = makeAgentStep({
      role: "reviewer",
      agentConnectionId: "agent-claude",
      model: "step-model",
    });
    const def = makeDefinition({
      roles: { reviewer: { agentConnectionId: "agent-codex", model: "role-model" } },
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const context = {
      definition: def,
      agentConnections: [claudeAgent, codexAgent],
      defaultAgentConnectionId: "agent-claude",
    };
    const inherited = resolveStepEffectiveBinding(context, step, {
      ignoreAgent: true,
      ignoreModel: true,
    });
    expect(inherited.agentConnectionId).toBe("agent-codex");
    expect(inherited.agentSource).toBe("role");
    expect(inherited.model).toBe("role-model");
    expect(inherited.modelSource).toBe("role");

    const inheritedModelOnly = resolveStepEffectiveBinding(context, step, {
      ignoreModel: true,
    });
    expect(inheritedModelOnly.agentConnectionId).toBe("agent-claude");
    expect(inheritedModelOnly.agentSource).toBe("step");
    expect(inheritedModelOnly.model).toBe("role-model");
    expect(inheritedModelOnly.modelSource).toBe("role");

    const loopStep = makeLoopStep(
      { role: "reviewer", agentConnectionId: "agent-claude", model: "eval-model" },
      { role: "implementer", model: "opt-model" },
      { role: "reviewer", agentConnectionId: "agent-claude", model: "parent-model" },
    );
    const loopDef = makeDefinition({
      roles: { implementer: { agentConnectionId: "agent-codex", model: "impl-role-model" } },
      stages: [{ id: "main", name: "Main", steps: [loopStep] }],
    });
    const loopContext = { ...context, definition: loopDef };
    const inheritedEvaluator = resolveLoopEffectiveBinding(
      loopContext,
      loopStep,
      "evaluator",
      { ignoreAgent: true, ignoreModel: true },
    );
    expect(inheritedEvaluator.agentConnectionId).toBe("agent-claude");
    expect(inheritedEvaluator.model).toBe("parent-model");
    expect(inheritedEvaluator.modelSource).toBe("step");
  });

  it("resolves role and team-default effective bindings for the editor summaries", () => {
    const def = makeDefinition({
      team: {
        preset: "preset-fullstack",
        defaultAgentConnectionId: "agent-codex",
        defaultModel: "team-model",
      },
      roles: {
        reviewer: { agentConnectionId: "agent-claude", model: "role-model" },
      },
    });
    const context = {
      definition: def,
      teamPresets: [fullstackPreset],
      agentConnections: [claudeAgent, codexAgent],
      defaultAgentConnectionId: "agent-claude",
    };

    const reviewer = resolveRoleEffectiveBinding(context, "reviewer");
    expect(reviewer.agentConnectionId).toBe("agent-claude");
    expect(reviewer.model).toBe("role-model");
    expect(reviewer.modelExplicit).toBe(true);

    const implementer = resolveRoleEffectiveBinding(context, "implementer");
    expect(implementer.agentConnectionId).toBe("agent-claude");
    expect(implementer.agentSource).toBe("preset");
    // No preset role model, so the workflow team default model applies.
    expect(implementer.model).toBe("team-model");
    expect(implementer.modelSource).toBe("team");

    const inheritedReviewerAgent = resolveRoleEffectiveBinding(
      context,
      "reviewer",
      { ignoreAgent: true, ignoreModel: true },
    );
    expect(inheritedReviewerAgent.agentConnectionId).toBe("agent-codex");
    expect(inheritedReviewerAgent.agentSource).toBe("preset");
    expect(inheritedReviewerAgent.model).toBe("gpt-5");
    expect(inheritedReviewerAgent.modelSource).toBe("preset");

    const teamDefaults = resolveTeamDefaultsEffectiveBinding(context);
    expect(teamDefaults.agentConnectionId).toBe("agent-codex");
    expect(teamDefaults.agentSource).toBe("team");
    expect(teamDefaults.model).toBe("team-model");
    expect(teamDefaults.modelSource).toBe("team");

    const inheritedTeam = resolveTeamDefaultsEffectiveBinding(context, {
      ignoreAgent: true,
      ignoreModel: true,
    });
    expect(inheritedTeam.agentConnectionId).toBe("agent-claude");
    expect(inheritedTeam.agentSource).toBe("default");
    expect(inheritedTeam.model).toBe("claude-sonnet");
  });

  it("collects referenced roles and resolves role binding keys/helpers", () => {
    const def = makeDefinition({
      stages: [
        {
          id: "s1",
          name: "Stage 1",
          steps: [
            makeAgentStep({ id: "a", role: "implementer" }),
            makeLoopStep(
              { role: "Code-Reviewer" },
              { role: null },
              { id: "loop", role: "reviewer" },
            ),
          ],
        },
      ],
      roles: { "code-reviewer": { model: "review" }, custom: { model: "x" } },
    });
    const roleKeys = collectReferencedRoleKeys(def);
    expect(roleKeys).toEqual(["implementer", "code_reviewer", "reviewer"]);
    expect(Array.from(new Set(roleKeys))).toEqual([
      "implementer",
      "code_reviewer",
      "reviewer",
    ]);
    expect(findWorkflowRoleBindingKey(def.roles, "code-reviewer")).toBe(
      "code-reviewer",
    );
    expect(findWorkflowRoleBindingKey(def.roles, "Code_Reviewer")).toBe(
      "code-reviewer",
    );
    expect(findWorkflowRoleBindingKey(def.roles, "missing")).toBeNull();

    expect(
      sanitizeRoleBinding({
        agentConnectionId: "  agent-claude ",
        model: " ",
        configOptions: { effort: " high ", blank: "" },
      }),
    ).toEqual({
      agentConnectionId: "agent-claude",
      configOptions: { effort: "high" },
    });
    expect(sanitizeRoleBinding({})).toBeNull();

    const updated = withModelAssignment(
      {
        model: "old",
        configOptions: { model: "legacy", effort: "high" },
      },
      "new-model",
    );
    expect(updated).toEqual({
      model: "new-model",
      configOptions: { effort: "high" },
    });
    const cleared = withModelAssignment(updated, null);
    expect(cleared.model).toBeUndefined();
    expect(cleared.configOptions).toEqual({ effort: "high" });
    expect(
      explicitModelFromBinding({ configOptions: { model: "legacy" } }),
    ).toBe("legacy");
  });

  it("sets, preserves, and clears config option values without dropping other keys", () => {
    const base = {
      model: "m",
      configOptions: { effort: "low", thinking: "medium" },
    };
    const updated = withConfigOptionValue(base, "thinking", "high");
    expect(updated).toEqual({
      model: "m",
      configOptions: { effort: "low", thinking: "high" },
    });
    expect(base.configOptions).toEqual({ effort: "low", thinking: "medium" });

    const cleared = withConfigOptionValue(
      { configOptions: { thinking: "high" } },
      "thinking",
      "",
    );
    expect(cleared).toEqual({});
    expect("configOptions" in cleared).toBe(false);
  });

  it("includes team defaultConfigOptions in effective binding config option display", () => {
    const step = makeAgentStep({ role: "reviewer" });
    const def = makeDefinition({
      team: {
        defaultAgentConnectionId: "agent-claude",
        defaultConfigOptions: { thinking: "high" },
      },
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const resolved = resolveTeamDefaultsEffectiveBinding({
      definition: def,
      agentConnections: [claudeAgent],
      defaultAgentConnectionId: "agent-claude",
    });
    expect(resolved.configOptions?.thinking).toBe("high");
    expect(resolved.configOptions?.effort).toBe("high");
  });
});

describe("workflowAgentBinding model catalog helpers", () => {
  const modelOption: SessionConfigOption = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "claude-sonnet-4-5",
    options: [
      { value: "claude-opus-4-5", name: "Claude Opus 4.5" },
      { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { value: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    ],
  };

  it("mirrors backend catalog value matching and friendly-name display", () => {
    expect(resolveCatalogModelChoice(modelOption, "claude-opus-4-5")).toBe(
      "claude-opus-4-5",
    );
    expect(resolveCatalogModelChoice(modelOption, "Claude Opus 4.5")).toBe(
      "claude-opus-4-5",
    );
    expect(resolveCatalogModelChoice(modelOption, "CLAUDE-OPUS-4-5")).toBe(
      "claude-opus-4-5",
    );
    expect(resolveCatalogModelChoice(modelOption, "claude opus 4.5")).toBe(
      "claude-opus-4-5",
    );
    expect(resolveCatalogModelChoice(modelOption, "claude-opus")).toBe(
      "claude-opus-4-5",
    );
    expect(resolveCatalogModelChoice(modelOption, "claude-")).toBeNull();
    expect(resolveCatalogModelChoice(modelOption, "unknown-model")).toBeNull();
    expect(resolveCatalogModelChoice(null, "anything")).toBeNull();
    expect(
      resolveCatalogModelChoice(
        { ...modelOption, options: [] },
        "freeform-model",
      ),
    ).toBe("freeform-model");
    expect(displayModelName("claude-opus-4-5", modelOption)).toBe(
      "Claude Opus 4.5",
    );
    expect(displayModelName("friendly only", modelOption)).toBe("friendly only");
    expect(displayModelName(null, modelOption)).toBeNull();
  });

  it("classifies devinVersion and catalog-provided model option diagnostics as model fields", () => {
    const diagnostics: WorkflowValidationDiagnostic[] = [
      {
        path: "roles.reviewer.configOptions.devinVersion",
        severity: "error",
        code: "UNKNOWN_MODEL",
        message: "Unknown Devin version",
      },
      {
        path: "roles.reviewer.configOptions.engineModel",
        severity: "error",
        code: "UNKNOWN_MODEL",
        message: "Unknown engine model",
      },
    ];
    expect(
      collectActorFieldDiagnostics(diagnostics, "roles.reviewer").model,
    ).toHaveLength(1);
    expect(
      collectActorFieldDiagnostics(diagnostics, "roles.reviewer").config,
    ).toHaveLength(1);
    expect(
      collectActorFieldDiagnostics(diagnostics, "roles.reviewer", undefined, "engineModel")
        .model,
    ).toHaveLength(2);
  });

  it("finds model options across provider naming conventions", () => {
    expect(findModelConfigOption([modelOption])?.id).toBe("model");
    expect(
      findModelConfigOption([
        { ...modelOption, id: "mode", category: "mode", name: "Mode" },
      ]),
    ).toBeNull();
    expect(
      findModelConfigOption([
        {
          ...modelOption,
          id: "devinVersion",
          category: undefined,
          name: "Version",
        },
      ])?.id,
    ).toBe("devinVersion");
    expect(
      findModelConfigOption([
        {
          ...modelOption,
          id: "engineModel",
          category: undefined,
          name: "Model",
        },
      ])?.id,
    ).toBe("engineModel");
  });
});

describe("workflowAgentBinding diagnostics", () => {
  const diagnostics: WorkflowValidationDiagnostic[] = [
    {
      path: "stages[0].steps[0].agentConnectionId",
      severity: "error",
      code: "UNKNOWN_AGENT_CONNECTION",
      message: "Unknown agent",
    },
    {
      path: "stages[0].steps[0].model",
      severity: "error",
      code: "UNKNOWN_MODEL",
      message: "Unknown model",
    },
    {
      path: "stages[0].steps[0].configOptions.model",
      severity: "warning",
      code: "AGENT_CATALOG_UNAVAILABLE",
      message: "Legacy model config",
    },
    {
      path: "stages[0].steps[0].configOptions.effort",
      severity: "warning",
      code: "INVALID_CONFIG_OPTIONS",
      message: "Effort config",
    },
    {
      path: "roles.reviewer.model",
      severity: "warning",
      code: "AGENT_CATALOG_UNAVAILABLE",
      message: "Role catalog unavailable",
    },
  ];

  it("classifies kind/name and target-node diagnostics by path", () => {
    const kindDiagnostics: WorkflowValidationDiagnostic[] = [
      {
        path: "stages[0].steps[0].agentKind",
        severity: "error",
        code: "UNKNOWN_AGENT_KIND",
        message: "Unknown kind",
      },
      {
        path: "stages[0].steps[0].agentName",
        severity: "warning",
        code: "NON_PORTABLE_AGENT_ID",
        message: "Non portable",
      },
      {
        path: "stages[0].steps[0].targetNodeName",
        severity: "error",
        code: "TARGET_NODE_NOT_FOUND",
        message: "Unknown node",
      },
    ];
    const fields = collectActorFieldDiagnostics(
      kindDiagnostics,
      "stages[0].steps[0]",
    );
    expect(fields.agent.map((d) => d.code)).toEqual([
      "UNKNOWN_AGENT_KIND",
      "NON_PORTABLE_AGENT_ID",
    ]);
    expect(fields.targetNode.map((d) => d.code)).toEqual([
      "TARGET_NODE_NOT_FOUND",
    ]);
    expect(
      collectActorFieldDiagnostics(kindDiagnostics, "stages[0].steps[0]")
        .model,
    ).toEqual([]);
    expect(isNonPortableDiagnostic(kindDiagnostics[0])).toBe(false);
    expect(isNonPortableDiagnostic(kindDiagnostics[1])).toBe(true);
  });

  it("classifies actor field diagnostics by path", () => {
    const stepFields = collectActorFieldDiagnostics(
      diagnostics,
      "stages[0].steps[0]",
    );
    expect(stepFields.agent.map((d) => d.code)).toEqual([
      "UNKNOWN_AGENT_CONNECTION",
    ]);
    expect(stepFields.model.map((d) => d.code)).toEqual([
      "UNKNOWN_MODEL",
      "AGENT_CATALOG_UNAVAILABLE",
    ]);
    expect(stepFields.config.map((d) => d.code)).toEqual([
      "INVALID_CONFIG_OPTIONS",
    ]);

    const roleFields = collectActorFieldDiagnostics(diagnostics, "roles.reviewer");
    expect(roleFields.model.map((d) => d.code)).toEqual([
      "AGENT_CATALOG_UNAVAILABLE",
    ]);
  });
});

describe("workflowAgentBinding logical kind/name + policy mirror", () => {
  const ompA = makeAgent({
    id: "uuid-omp-a",
    name: "OMP Alpha",
    agent_kind: "omp",
  });
  const ompB = makeAgent({
    id: "uuid-omp-b",
    name: "OMP Beta",
    agent_kind: "omp",
  });
  const uuidMissing = "11111111-2222-4333-8444-555555555555";

  it("resolves kind + normalized name across differing UUIDs", () => {
    const def = makeDefinition({
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            makeAgentStep({
              agentKind: " OMP ",
              agentName: " omp alpha ",
            }),
          ],
        },
      ],
    });
    const resolved = resolveStepEffectiveBinding(
      {
        definition: def,
        agentConnections: [ompA, ompB],
        defaultAgentConnectionId: "uuid-omp-b",
      },
      def.stages[0].steps[0],
    );
    expect(resolved.agentConnectionId).toBe("uuid-omp-a");
    expect(resolved.agentKind).toBe("omp");
    expect(resolved.agentName).toBe("OMP Alpha");
    expect(resolved.agentRefKind).toBe("kind");
    expect(resolved.pinned).toBe(false);
    expect(resolved.failures).toEqual([]);
  });

  it("disambiguates same-kind candidates deterministically (default agent, then is_default, else ambiguous)", () => {
    const step = makeAgentStep({ agentKind: "omp" });
    const def = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const viaDefault = resolveStepEffectiveBinding(
      {
        definition: def,
        agentConnections: [ompA, ompB],
        defaultAgentConnectionId: "uuid-omp-b",
      },
      step,
    );
    expect(viaDefault.agentConnectionId).toBe("uuid-omp-b");

    const viaIsDefault = resolveStepEffectiveBinding(
      {
        definition: def,
        agentConnections: [ompA, { ...ompB, is_default: true }],
      },
      step,
    );
    expect(viaIsDefault.agentConnectionId).toBe("uuid-omp-b");

    const ambiguous = resolveStepEffectiveBinding(
      {
        definition: def,
        agentConnections: [ompA, ompB],
      },
      step,
    );
    expect(ambiguous.agentConnectionId).toBeNull();
    expect(ambiguous.failures[0]?.code).toBe("AMBIGUOUS_AGENT_KIND");
    expect(ambiguous.failures[0]?.layer).toBe("step");
  });

  it("reports UUID pin mismatch under strict and skips the layer under fallback", () => {
    const strictStep = makeAgentStep({ agentConnectionId: uuidMissing });
    const strictDef = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [strictStep] }],
    });
    const strictResolved = resolveStepEffectiveBinding(
      {
        definition: strictDef,
        agentConnections: [claudeAgent, codexAgent],
        defaultAgentConnectionId: "agent-claude",
      },
      strictStep,
    );
    expect(strictResolved.agentConnectionId).toBeNull();
    expect(strictResolved.failures[0]).toMatchObject({
      code: "UNKNOWN_AGENT_CONNECTION",
      layer: "step",
      reference: uuidMissing,
    });

    const fallbackDef = makeDefinition({
      bindingPolicy: "fallback",
      roles: { reviewer: { agentKind: "codex" } },
      stages: [{ id: "main", name: "Main", steps: [strictStep] }],
    });
    const fallbackResolved = resolveStepEffectiveBinding(
      {
        definition: fallbackDef,
        agentConnections: [
          claudeAgent,
          { ...codexAgent, agent_kind: "codex" },
        ],
        defaultAgentConnectionId: "agent-claude",
      },
      strictStep,
    );
    expect(fallbackResolved.agentConnectionId).toBe("agent-codex");
    expect(fallbackResolved.agentSource).toBe("role");
    expect(fallbackResolved.warnings[0]).toMatchObject({
      code: "PINNED_AGENT_ID_NOT_FOUND",
      layer: "step",
      reference: uuidMissing,
    });
  });

  it("resolves case-insensitive non-UUID connection names and helper utilities", () => {
    const step = makeAgentStep({ agentConnectionId: "  claude code " });
    const def = makeDefinition({
      stages: [{ id: "main", name: "Main", steps: [step] }],
    });
    const resolved = resolveStepEffectiveBinding(
      {
        definition: def,
        agentConnections: [claudeAgent, codexAgent],
      },
      step,
    );
    expect(resolved.agentConnectionId).toBe("agent-claude");
    expect(resolved.pinned).toBe(true);
    expect(findAgentConnectionByRef([claudeAgent], "claude code")?.id).toBe(
      "agent-claude",
    );
    expect(buildPortableAgentRef(claudeAgent)).toBeNull();
    expect(
      buildPortableAgentRef(makeAgent({ id: "x", name: "OMP", agent_kind: "omp" })),
    ).toEqual({ agentKind: "omp", agentName: "OMP" });
    expect(isUuidShaped(uuidMissing)).toBe(true);
    expect(isUuidShaped("claude-code")).toBe(false);
    const patched = withAgentBindingPatch(
      { agentConnectionId: "agent-claude", model: "m" },
      { agentKind: " claude-code ", agentName: "Claude Code" },
    );
    expect(patched).toEqual({
      model: "m",
      agentKind: "claude-code",
      agentName: "Claude Code",
    });
  });

  it("rejects duplicate display names/prefixes instead of first-match", () => {
    const modelOption: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "v1",
      options: [
        { value: "provider-a/deepseek", name: "DeepSeek V4 Flash" },
        { value: "provider-b/deepseek", name: "DeepSeek V4 Flash" },
        { value: "provider-a/unique", name: "Unique Model" },
      ],
    };
    expect(resolveCatalogModelChoice(modelOption, "DeepSeek V4 Flash")).toBeNull();
    expect(resolveCatalogModelChoice(modelOption, "provider-a/")).toBeNull();
    expect(resolveCatalogModelChoice(modelOption, "provider-a/deep")).toBe(
      "provider-a/deepseek",
    );
    expect(resolveCatalogModelChoice(modelOption, "p")).toBeNull();
    expect(resolveCatalogModelChoice(modelOption, "provider-a/unique")).toBe(
      "provider-a/unique",
    );
    expect(resolveCatalogModelChoice(modelOption, "Unique")).toBe(
      "provider-a/unique",
    );
  });
});
