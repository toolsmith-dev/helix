import type {
  TeamRoleConfig,
  TeamWorkflowDefinition,
  TeamWorkflowEdge,
  TeamWorkflowNode,
} from "../../types";

export type WorkflowValidationCode =
  | "empty_workflow"
  | "missing_node_key"
  | "duplicate_node_key"
  | "missing_node_role"
  | "missing_node_title"
  | "unknown_role"
  | "missing_edge_source"
  | "missing_edge_target"
  | "self_edge"
  | "duplicate_edge"
  | "cycle"
  | "self_rework_target"
  | "invalid_rework_target";

export interface WorkflowValidationIssue {
  severity: "error" | "warning";
  code: WorkflowValidationCode;
  message: string;
  nodeKey?: string;
  edgeId?: string;
}

export interface WorkflowValidationResult {
  valid: boolean;
  errors: WorkflowValidationIssue[];
  warnings: WorkflowValidationIssue[];
  issues: WorkflowValidationIssue[];
  cycleNodeKeys: string[];
}

export interface WorkflowStarterTemplate {
  id: "linear_pipeline" | "parallel_tracks" | "tdd_loop" | "auto_from_roles";
  name: string;
  description: string;
  build: (roles?: TeamRoleConfig[]) => TeamWorkflowDefinition;
}

const NODE_X_START = 80;
const NODE_Y_START = 80;
const NODE_X_GAP = 320;
const NODE_Y_GAP = 160;

/**
 * Generates the next unused step key (S1, S2, ...).
 */
export function nextWorkflowNodeKey(nodes: TeamWorkflowNode[]): string {
  const used = new Set(nodes.map((n) => n.nodeKey.trim().toUpperCase()));
  let idx = 1;
  while (used.has(`S${idx}`)) {
    idx += 1;
  }
  return `S${idx}`;
}

/**
 * Computes clean left-to-right stage positions for a workflow DAG.
 */
export function layoutWorkflowNodes(
  workflow: TeamWorkflowDefinition,
): TeamWorkflowDefinition {
  if (workflow.nodes.length === 0) {
    return { nodes: [], edges: [...workflow.edges] };
  }

  const byKey = new Map<string, TeamWorkflowNode>();
  for (const node of workflow.nodes) {
    byKey.set(node.nodeKey, node);
  }

  const parentsByKey = new Map<string, string[]>();
  for (const node of workflow.nodes) {
    parentsByKey.set(node.nodeKey, []);
  }
  for (const edge of workflow.edges) {
    if (
      byKey.has(edge.source) &&
      byKey.has(edge.target) &&
      edge.source !== edge.target
    ) {
      parentsByKey.get(edge.target)?.push(edge.source);
    }
  }

  const stageByKey = new Map<string, number>();
  const visiting = new Set<string>();

  const computeStage = (key: string): number => {
    const cached = stageByKey.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    let stage = 0;
    for (const parent of parentsByKey.get(key) ?? []) {
      stage = Math.max(stage, computeStage(parent) + 1);
    }
    visiting.delete(key);
    stageByKey.set(key, stage);
    return stage;
  };

  for (const node of workflow.nodes) {
    computeStage(node.nodeKey);
  }

  const stages = new Map<number, TeamWorkflowNode[]>();
  let maxStageSize = 1;
  for (const node of workflow.nodes) {
    const stage = stageByKey.get(node.nodeKey) ?? 0;
    const list = stages.get(stage) ?? [];
    list.push(node);
    stages.set(stage, list);
    maxStageSize = Math.max(maxStageSize, list.length);
  }

  const positionedByKey = new Map<string, { x: number; y: number }>();
  const totalHeight = (maxStageSize - 1) * NODE_Y_GAP;

  for (const [stage, list] of stages.entries()) {
    const stageHeight = (list.length - 1) * NODE_Y_GAP;
    const yOffset = NODE_Y_START + Math.round((totalHeight - stageHeight) / 2);
    list.forEach((node, rowIdx) => {
      positionedByKey.set(node.nodeKey, {
        x: NODE_X_START + stage * NODE_X_GAP,
        y: yOffset + rowIdx * NODE_Y_GAP,
      });
    });
  }

  return {
    nodes: workflow.nodes.map((node) => ({
      ...node,
      position: positionedByKey.get(node.nodeKey) ?? {
        x: NODE_X_START,
        y: NODE_Y_START,
      },
    })),
    edges: workflow.edges.map((e) => ({ ...e })),
  };
}

/**
 * Validates a workflow DAG for cycles, missing references, duplicate keys,
 * and invalid rework targets.
 */
export function validateWorkflowDag(
  workflow: TeamWorkflowDefinition | null | undefined,
  availableRoles?: TeamRoleConfig[],
): WorkflowValidationResult {
  const issues: WorkflowValidationIssue[] = [];
  const cycleNodeKeys: string[] = [];

  if (!workflow || !Array.isArray(workflow.nodes) || workflow.nodes.length === 0) {
    issues.push({
      severity: "error",
      code: "empty_workflow",
      message: "Workflow must contain at least one step node.",
    });
    return {
      valid: false,
      errors: issues,
      warnings: [],
      issues,
      cycleNodeKeys,
    };
  }

  const roleSet =
    availableRoles && availableRoles.length > 0
      ? new Set(availableRoles.map((r) => r.role.trim()).filter(Boolean))
      : null;

  const nodeMap = new Map<string, TeamWorkflowNode>();
  const seenKeys = new Set<string>();

  for (const node of workflow.nodes) {
    const key = typeof node.nodeKey === "string" ? node.nodeKey.trim() : "";
    if (!key) {
      issues.push({
        severity: "error",
        code: "missing_node_key",
        message: "A workflow step is missing its nodeKey.",
      });
      continue;
    }
    if (seenKeys.has(key)) {
      issues.push({
        severity: "error",
        code: "duplicate_node_key",
        nodeKey: key,
        message: `Duplicate workflow step key "${key}".`,
      });
    } else {
      seenKeys.add(key);
      nodeMap.set(key, node);
    }

    const role = typeof node.role === "string" ? node.role.trim() : "";
    if (!role) {
      issues.push({
        severity: "error",
        code: "missing_node_role",
        nodeKey: key,
        message: `Step "${key}" must assign a team role.`,
      });
    } else if (roleSet && !roleSet.has(role)) {
      issues.push({
        severity: "warning",
        code: "unknown_role",
        nodeKey: key,
        message: `Step "${key}" references role "${role}", which is not in the current team roster.`,
      });
    }

    const title = typeof node.title === "string" ? node.title.trim() : "";
    if (!title) {
      issues.push({
        severity: "warning",
        code: "missing_node_title",
        nodeKey: key,
        message: `Step "${key}" has no title.`,
      });
    }
  }

  const edges = Array.isArray(workflow.edges) ? workflow.edges : [];
  const adj = new Map<string, string[]>();
  const parents = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();

  for (const key of nodeMap.keys()) {
    adj.set(key, []);
    parents.set(key, new Set());
    inDegree.set(key, 0);
  }

  const seenEdges = new Set<string>();
  for (const edge of edges) {
    const source = typeof edge.source === "string" ? edge.source.trim() : "";
    const target = typeof edge.target === "string" ? edge.target.trim() : "";
    const edgeId = edge.id || `e-${source}-${target}`;

    if (!nodeMap.has(source)) {
      issues.push({
        severity: "error",
        code: "missing_edge_source",
        edgeId,
        message: `Edge "${edgeId}" references unknown source step "${source || "(empty)"}".`,
      });
      continue;
    }
    if (!nodeMap.has(target)) {
      issues.push({
        severity: "error",
        code: "missing_edge_target",
        edgeId,
        message: `Edge "${edgeId}" references unknown target step "${target || "(empty)"}".`,
      });
      continue;
    }
    if (source === target) {
      issues.push({
        severity: "error",
        code: "self_edge",
        edgeId,
        nodeKey: source,
        message: `Step "${source}" cannot depend on itself.`,
      });
      continue;
    }

    const pairKey = `${source}->${target}`;
    if (seenEdges.has(pairKey)) {
      issues.push({
        severity: "warning",
        code: "duplicate_edge",
        edgeId,
        message: `Duplicate dependency edge from "${source}" to "${target}".`,
      });
      continue;
    }
    seenEdges.add(pairKey);

    adj.get(source)!.push(target);
    parents.get(target)!.add(source);
    inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
  }

  // Kahn's topological sort to detect cycles
  const queue: string[] = [];
  for (const [key, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(key);
  }
  let visitedCount = 0;
  const remainingInDegree = new Map(inDegree);

  while (queue.length > 0) {
    const curr = queue.shift()!;
    visitedCount += 1;
    for (const next of adj.get(curr) ?? []) {
      const nextDeg = (remainingInDegree.get(next) ?? 0) - 1;
      remainingInDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  if (visitedCount < nodeMap.size) {
    for (const [key, deg] of remainingInDegree.entries()) {
      if (deg > 0) cycleNodeKeys.push(key);
    }
    issues.push({
      severity: "error",
      code: "cycle",
      message: `Workflow contains a dependency cycle involving: ${cycleNodeKeys.join(", ")}.`,
    });
  }

  // Compute ancestors for rework target validation
  const getAncestors = (startKey: string): Set<string> => {
    const ancestors = new Set<string>();
    const stack = Array.from(parents.get(startKey) ?? []);
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (ancestors.has(curr)) continue;
      ancestors.add(curr);
      for (const p of parents.get(curr) ?? []) {
        if (!ancestors.has(p)) stack.push(p);
      }
    }
    return ancestors;
  };

  for (const [key, node] of nodeMap.entries()) {
    const reworkTarget = node.reworkTargetNodeKey?.trim();
    if (!reworkTarget) continue;

    if (reworkTarget === key) {
      issues.push({
        severity: "error",
        code: "self_rework_target",
        nodeKey: key,
        message: `Step "${key}" cannot set itself as its rework target.`,
      });
    } else if (!nodeMap.has(reworkTarget)) {
      issues.push({
        severity: "error",
        code: "invalid_rework_target",
        nodeKey: key,
        message: `Step "${key}" points rework target to unknown step "${reworkTarget}".`,
      });
    } else {
      const ancestors = getAncestors(key);
      if (!ancestors.has(reworkTarget)) {
        issues.push({
          severity: "warning",
          code: "invalid_rework_target",
          nodeKey: key,
          message: `Step "${key}" rework target "${reworkTarget}" is not an upstream dependency of "${key}".`,
        });
      }
    }
  }

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    issues,
    cycleNodeKeys,
  };
}

function getEnabledRoles(roles?: TeamRoleConfig[]): TeamRoleConfig[] {
  if (!roles || roles.length === 0) return [];
  const enabled = roles.filter((r) => r.enabled !== false);
  return enabled.length > 0 ? enabled : roles;
}

function pickRoleByCategory(
  roles: TeamRoleConfig[],
  pattern: RegExp,
  fallbackRole: string,
): string {
  const match = roles.find((r) => pattern.test(r.role.toLowerCase()));
  if (match) return match.role;
  return roles[0]?.role ?? fallbackRole;
}

function makeEdge(source: string, target: string): TeamWorkflowEdge {
  return {
    id: `e-${source}-${target}`,
    source,
    target,
  };
}

/**
 * Starter template: Linear Pipeline (Plan -> Implement -> Test -> Review).
 */
export function buildLinearPipelineTemplate(
  roles?: TeamRoleConfig[],
): TeamWorkflowDefinition {
  const enabled = getEnabledRoles(roles);
  const plannerRole = pickRoleByCategory(
    enabled,
    /plan|architect|design|producer/,
    "planner",
  );
  const implementerRole = pickRoleByCategory(
    enabled,
    /implement|engineer|dev|code|backend|frontend/,
    "implementer",
  );
  const testerRole = pickRoleByCategory(
    enabled,
    /test|qa|verify|playtest/,
    "tester",
  );
  const reviewerRole = pickRoleByCategory(
    enabled,
    /review|audit|critic|security/,
    "reviewer",
  );

  const nodes: TeamWorkflowNode[] = [
    {
      nodeKey: "S1",
      role: plannerRole,
      title: "Plan & Architecture",
      instructions:
        "Analyze the goal ({{goal}}), inspect relevant files, and post a concrete implementation plan with interfaces and edge cases.",
      acceptanceCriteria: "Clear plan posted to the shared board.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: null,
    },
    {
      nodeKey: "S2",
      role: implementerRole,
      title: "Implement Solution",
      instructions:
        "Implement the planned changes for {{goal}} cleanly, following project conventions and adding unit tests.",
      acceptanceCriteria: "Implementation compiles and unit tests are added.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: null,
    },
    {
      nodeKey: "S3",
      role: testerRole,
      title: "Verify & Test",
      instructions:
        "Run the test suite, typechecks, and build verification for {{goal}}. Request rework if anything fails.",
      acceptanceCriteria: "All tests, typechecks, and builds pass.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: "S2",
    },
    {
      nodeKey: "S4",
      role: reviewerRole,
      title: "Final Code Review",
      instructions:
        "Review all changes for correctness, edge cases, UX polish, and adherence to acceptance criteria.",
      acceptanceCriteria: "Changes approved with zero blocking issues.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: "S2",
    },
  ];

  const edges: TeamWorkflowEdge[] = [
    makeEdge("S1", "S2"),
    makeEdge("S2", "S3"),
    makeEdge("S3", "S4"),
  ];

  return layoutWorkflowNodes({ nodes, edges });
}

/**
 * Starter template: Parallel Tracks (Plan -> Track A || Track B -> Integrate & Test -> Review).
 */
export function buildParallelTracksTemplate(
  roles?: TeamRoleConfig[],
): TeamWorkflowDefinition {
  const enabled = getEnabledRoles(roles);
  const plannerRole = pickRoleByCategory(
    enabled,
    /plan|architect|design|producer/,
    "planner",
  );
  const implementers = enabled.filter((r) =>
    /implement|engineer|dev|code|backend|frontend|gameplay|system/.test(
      r.role.toLowerCase(),
    ),
  );
  const trackARole = implementers[0]?.role ?? "implementer";
  const trackBRole = implementers[1]?.role ?? implementers[0]?.role ?? "implementer";
  const testerRole = pickRoleByCategory(
    enabled,
    /test|qa|verify|playtest/,
    "tester",
  );
  const reviewerRole = pickRoleByCategory(
    enabled,
    /review|audit|critic|security/,
    "reviewer",
  );

  const nodes: TeamWorkflowNode[] = [
    {
      nodeKey: "S1",
      role: plannerRole,
      title: "Plan & Shared Contract",
      instructions:
        "Define the shared API/types contract for {{goal}} so parallel implementation tracks can work independently without conflicts.",
      acceptanceCriteria: "Shared contract posted to the teamwork board.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: null,
    },
    {
      nodeKey: "S2",
      role: trackARole,
      title: "Parallel Track A",
      instructions:
        "Implement Track A (e.g. backend/core logic) for {{goal}} according to the shared contract.",
      acceptanceCriteria: "Track A implemented and unit-tested.",
      useWorktree: true,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: null,
    },
    {
      nodeKey: "S3",
      role: trackBRole,
      title: "Parallel Track B",
      instructions:
        "Implement Track B (e.g. frontend/UI integration) for {{goal}} according to the shared contract.",
      acceptanceCriteria: "Track B implemented and unit-tested.",
      useWorktree: true,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: null,
    },
    {
      nodeKey: "S4",
      role: testerRole,
      title: "Integration & Verification",
      instructions:
        "Verify Track A and Track B work together end-to-end for {{goal}} and run the full test & build suite.",
      acceptanceCriteria: "Full test suite and build pass across both tracks.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: "S2",
    },
    {
      nodeKey: "S5",
      role: reviewerRole,
      title: "Final Review",
      instructions:
        "Perform a holistic review of the integrated solution for {{goal}}.",
      acceptanceCriteria: "Integrated solution approved.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: "S4",
    },
  ];

  const edges: TeamWorkflowEdge[] = [
    makeEdge("S1", "S2"),
    makeEdge("S1", "S3"),
    makeEdge("S2", "S4"),
    makeEdge("S3", "S4"),
    makeEdge("S4", "S5"),
  ];

  return layoutWorkflowNodes({ nodes, edges });
}

/**
 * Starter template: TDD Loop (Write Failing Tests -> Implement to Pass -> Verify & Audit -> Review).
 */
export function buildTddLoopTemplate(
  roles?: TeamRoleConfig[],
): TeamWorkflowDefinition {
  const enabled = getEnabledRoles(roles);
  const implementerRole = pickRoleByCategory(
    enabled,
    /implement|engineer|dev|code|backend|frontend/,
    "implementer",
  );
  const testerRole = pickRoleByCategory(
    enabled,
    /test|qa|verify|playtest/,
    "tester",
  );
  const reviewerRole = pickRoleByCategory(
    enabled,
    /review|audit|critic|security/,
    "reviewer",
  );

  const nodes: TeamWorkflowNode[] = [
    {
      nodeKey: "S1",
      role: testerRole,
      title: "Write Failing Tests (Red)",
      instructions:
        "Write focused failing tests that specify the exact expected behavior and edge cases for {{goal}}.",
      acceptanceCriteria: "Failing test cases committed and verified to fail for the right reason.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: null,
    },
    {
      nodeKey: "S2",
      role: implementerRole,
      title: "Implement to Pass (Green)",
      instructions:
        "Write the cleanest implementation needed to make all tests from S1 pass for {{goal}}.",
      acceptanceCriteria: "All new and existing tests pass.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: null,
    },
    {
      nodeKey: "S3",
      role: testerRole,
      title: "Verify & Regression Suite",
      instructions:
        "Run the full test suite, typecheck, and edge-case checks. Send back to S2 if any regression or uncovered edge case is found.",
      acceptanceCriteria: "Full test suite and build pass with zero regressions.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: "S2",
    },
    {
      nodeKey: "S4",
      role: reviewerRole,
      title: "Refactor & Code Review",
      instructions:
        "Review code quality, readability, and test coverage for {{goal}}. Request rework if cleanup is needed.",
      acceptanceCriteria: "Clean, well-tested implementation approved.",
      useWorktree: false,
      agentConnectionId: null,
      configOptions: {},
      targetNodeId: null,
      reworkTargetNodeKey: "S2",
    },
  ];

  const edges: TeamWorkflowEdge[] = [
    makeEdge("S1", "S2"),
    makeEdge("S2", "S3"),
    makeEdge("S3", "S4"),
  ];

  return layoutWorkflowNodes({ nodes, edges });
}

function classifyRoleStage(roleKey: string): 0 | 1 | 2 | 3 {
  const key = roleKey.toLowerCase();
  if (/plan|architect|producer|design|research|spec/.test(key)) return 0;
  if (/test|qa|playtest|verify|security/.test(key)) return 2;
  if (/review|audit|critic|ux|polish/.test(key)) return 3;
  return 1;
}

/**
 * Generates a cleanly laid-out workflow DAG directly from the current team roles.
 * Groups roles into logical stages (Plan -> Build [parallel if multiple] -> Test -> Review)
 * with sensible edges and rework targets.
 */
export function buildAutoLayoutFromRoles(
  roles?: TeamRoleConfig[],
): TeamWorkflowDefinition {
  const enabled = getEnabledRoles(roles);
  if (enabled.length === 0) {
    return buildLinearPipelineTemplate();
  }

  const stageBuckets: TeamRoleConfig[][] = [[], [], [], []];
  for (const role of enabled) {
    stageBuckets[classifyRoleStage(role.role)].push(role);
  }

  const nonEmptyStages = stageBuckets.filter((bucket) => bucket.length > 0);
  const nodes: TeamWorkflowNode[] = [];
  const edges: TeamWorkflowEdge[] = [];
  const stageNodeKeys: string[][] = [];

  let stepIdx = 1;
  let firstImplementerKey: string | null = null;

  for (const bucket of nonEmptyStages) {
    const keysInStage: string[] = [];
    const stageClass = classifyRoleStage(bucket[0].role);
    const isParallelBuild = stageClass === 1 && bucket.length > 1;

    for (const roleCfg of bucket) {
      const nodeKey = `S${stepIdx}`;
      stepIdx += 1;

      if (stageClass === 1 && !firstImplementerKey) {
        firstImplementerKey = nodeKey;
      }

      const reworkTargetNodeKey =
        (stageClass === 2 || stageClass === 3) && firstImplementerKey
          ? firstImplementerKey
          : null;

      nodes.push({
        nodeKey,
        role: roleCfg.role,
        title: roleCfg.label?.trim() || roleCfg.role,
        instructions: roleCfg.instructions?.trim()
          ? roleCfg.instructions
          : `Execute the ${roleCfg.label || roleCfg.role} step for {{goal}}.`,
        acceptanceCriteria: "",
        useWorktree: isParallelBuild,
        agentConnectionId: null,
        configOptions: {},
        targetNodeId: null,
        reworkTargetNodeKey,
      });

      keysInStage.push(nodeKey);
    }

    stageNodeKeys.push(keysInStage);
  }

  for (let i = 0; i < stageNodeKeys.length - 1; i += 1) {
    const fromKeys = stageNodeKeys[i];
    const toKeys = stageNodeKeys[i + 1];
    for (const source of fromKeys) {
      for (const target of toKeys) {
        edges.push(makeEdge(source, target));
      }
    }
  }

  return layoutWorkflowNodes({ nodes, edges });
}

export const WORKFLOW_STARTER_TEMPLATES: WorkflowStarterTemplate[] = [
  {
    id: "linear_pipeline",
    name: "Linear Pipeline",
    description: "Sequential Plan → Implement → Test → Review with rework routing.",
    build: buildLinearPipelineTemplate,
  },
  {
    id: "parallel_tracks",
    name: "Parallel Tracks",
    description: "Plan once, execute two worktree tracks in parallel, then integrate & review.",
    build: buildParallelTracksTemplate,
  },
  {
    id: "tdd_loop",
    name: "TDD Loop",
    description: "Red-Green-Verify test-driven workflow with automatic rework back to implementation.",
    build: buildTddLoopTemplate,
  },
  {
    id: "auto_from_roles",
    name: "Auto-layout from roles",
    description: "Generate a staged DAG automatically from your currently enabled team roles.",
    build: buildAutoLayoutFromRoles,
  },
];
