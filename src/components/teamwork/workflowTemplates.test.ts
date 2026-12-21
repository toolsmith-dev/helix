import { describe, expect, it } from "vitest";
import type { TeamRoleConfig, TeamWorkflowDefinition } from "../../types";
import {
  buildAutoLayoutFromRoles,
  buildLinearPipelineTemplate,
  buildParallelTracksTemplate,
  buildTddLoopTemplate,
  layoutWorkflowNodes,
  nextWorkflowNodeKey,
  validateWorkflowDag,
  WORKFLOW_STARTER_TEMPLATES,
} from "./workflowTemplates";

const SAMPLE_ROLES: TeamRoleConfig[] = [
  {
    role: "planner",
    label: "Planner",
    agentConnectionId: null,
    configOptions: {},
    instructions: "Plan tasks",
    enabled: true,
  },
  {
    role: "backend_engineer",
    label: "Backend Engineer",
    agentConnectionId: null,
    configOptions: {},
    instructions: "Build API",
    enabled: true,
  },
  {
    role: "frontend_engineer",
    label: "Frontend Engineer",
    agentConnectionId: null,
    configOptions: {},
    instructions: "Build UI",
    enabled: true,
  },
  {
    role: "tester",
    label: "Tester",
    agentConnectionId: null,
    configOptions: {},
    instructions: "Run tests",
    enabled: true,
  },
  {
    role: "reviewer",
    label: "Reviewer",
    agentConnectionId: null,
    configOptions: {},
    instructions: "Review code",
    enabled: true,
  },
];

describe("workflowTemplates", () => {
  describe("validateWorkflowDag", () => {
    it("accepts a valid multi-stage DAG with upstream rework targets", () => {
      const wf = buildLinearPipelineTemplate(SAMPLE_ROLES);
      const result = validateWorkflowDag(wf, SAMPLE_ROLES);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.cycleNodeKeys).toHaveLength(0);
    });

    it("rejects empty or null workflows", () => {
      expect(validateWorkflowDag(null).valid).toBe(false);
      expect(validateWorkflowDag({ nodes: [], edges: [] }).errors[0]?.code).toBe(
        "empty_workflow",
      );
    });

    it("detects cycles and reports cycleNodeKeys", () => {
      const cyclic: TeamWorkflowDefinition = {
        nodes: [
          { nodeKey: "S1", role: "planner", title: "Step 1" },
          { nodeKey: "S2", role: "implementer", title: "Step 2" },
          { nodeKey: "S3", role: "tester", title: "Step 3" },
        ],
        edges: [
          { id: "e1", source: "S1", target: "S2" },
          { id: "e2", source: "S2", target: "S3" },
          { id: "e3", source: "S3", target: "S1" },
        ],
      };
      const result = validateWorkflowDag(cyclic);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.code === "cycle")).toBe(true);
      expect(result.cycleNodeKeys.sort()).toEqual(["S1", "S2", "S3"]);
    });

    it("detects duplicate keys, missing edge refs, and self-edges", () => {
      const bad: TeamWorkflowDefinition = {
        nodes: [
          { nodeKey: "S1", role: "planner", title: "One" },
          { nodeKey: "S1", role: "tester", title: "Duplicate" },
        ],
        edges: [
          { id: "e-self", source: "S1", target: "S1" },
          { id: "e-missing-src", source: "NOPE", target: "S1" },
          { id: "e-missing-dst", source: "S1", target: "MISSING" },
        ],
      };
      const result = validateWorkflowDag(bad);
      expect(result.valid).toBe(false);
      const codes = result.errors.map((e) => e.code);
      expect(codes).toContain("duplicate_node_key");
      expect(codes).toContain("self_edge");
      expect(codes).toContain("missing_edge_source");
      expect(codes).toContain("missing_edge_target");
    });

    it("validates reworkTargetNodeKey for self-reference, unknown node, and non-ancestor warning", () => {
      const wf: TeamWorkflowDefinition = {
        nodes: [
          {
            nodeKey: "S1",
            role: "planner",
            title: "Plan",
            reworkTargetNodeKey: "S1",
          },
          {
            nodeKey: "S2",
            role: "implementer",
            title: "Impl",
            reworkTargetNodeKey: "S99",
          },
          {
            nodeKey: "S3",
            role: "tester",
            title: "Test",
            reworkTargetNodeKey: "S2",
          },
        ],
        edges: [{ id: "e1", source: "S1", target: "S2" }],
      };
      const result = validateWorkflowDag(wf);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.code === "self_rework_target")).toBe(
        true,
      );
      expect(
        result.errors.some(
          (e) => e.code === "invalid_rework_target" && e.nodeKey === "S2",
        ),
      ).toBe(true);
      expect(
        result.warnings.some(
          (w) => w.code === "invalid_rework_target" && w.nodeKey === "S3",
        ),
      ).toBe(true);
    });

    it("warns when a node references a role not present in availableRoles", () => {
      const wf: TeamWorkflowDefinition = {
        nodes: [{ nodeKey: "S1", role: "security_auditor", title: "Audit" }],
        edges: [],
      };
      const result = validateWorkflowDag(wf, SAMPLE_ROLES);
      expect(result.valid).toBe(true);
      expect(result.warnings.some((w) => w.code === "unknown_role")).toBe(true);
    });
  });

  describe("starter templates & auto-layout", () => {
    it("exposes all four starter templates and each produces a valid positioned DAG", () => {
      expect(WORKFLOW_STARTER_TEMPLATES.map((t) => t.id)).toEqual([
        "linear_pipeline",
        "parallel_tracks",
        "tdd_loop",
        "auto_from_roles",
      ]);

      for (const tpl of WORKFLOW_STARTER_TEMPLATES) {
        const wf = tpl.build(SAMPLE_ROLES);
        const validation = validateWorkflowDag(wf, SAMPLE_ROLES);
        expect(validation.valid).toBe(true);
        expect(wf.nodes.length).toBeGreaterThanOrEqual(4);
        for (const node of wf.nodes) {
          expect(node.position).toBeDefined();
          expect(typeof node.position?.x).toBe("number");
          expect(typeof node.position?.y).toBe("number");
        }
      }
    });

    it("builds parallel tracks with two worktree nodes sharing stage 1", () => {
      const wf = buildParallelTracksTemplate(SAMPLE_ROLES);
      const s2 = wf.nodes.find((n) => n.nodeKey === "S2")!;
      const s3 = wf.nodes.find((n) => n.nodeKey === "S3")!;
      expect(s2.useWorktree).toBe(true);
      expect(s3.useWorktree).toBe(true);
      expect(s2.position?.x).toBe(s3.position?.x);
      expect(s2.position?.y).not.toBe(s3.position?.y);
      expect(s2.role).toBe("backend_engineer");
      expect(s3.role).toBe("frontend_engineer");
    });

    it("builds TDD loop starting with tester and routing rework to S2", () => {
      const wf = buildTddLoopTemplate(SAMPLE_ROLES);
      expect(wf.nodes[0].role).toBe("tester");
      expect(wf.nodes[2].reworkTargetNodeKey).toBe("S2");
      expect(wf.nodes[3].reworkTargetNodeKey).toBe("S2");
    });

    it("auto-layouts current roles into parallel build tracks when multiple engineers exist", () => {
      const wf = buildAutoLayoutFromRoles(SAMPLE_ROLES);
      expect(wf.nodes).toHaveLength(5);
      const backend = wf.nodes.find((n) => n.role === "backend_engineer")!;
      const frontend = wf.nodes.find((n) => n.role === "frontend_engineer")!;
      const tester = wf.nodes.find((n) => n.role === "tester")!;

      expect(backend.useWorktree).toBe(true);
      expect(frontend.useWorktree).toBe(true);
      expect(backend.position?.x).toBe(frontend.position?.x);
      expect(backend.position?.y).not.toBe(frontend.position?.y);
      expect(tester.reworkTargetNodeKey).toBe(backend.nodeKey);
      expect(validateWorkflowDag(wf, SAMPLE_ROLES).valid).toBe(true);
    });

    it("computes nextWorkflowNodeKey and cleanly lays out custom edges", () => {
      expect(
        nextWorkflowNodeKey([
          { nodeKey: "S1", role: "planner", title: "A" },
          { nodeKey: "S2", role: "implementer", title: "B" },
        ]),
      ).toBe("S3");

      const laidOut = layoutWorkflowNodes({
        nodes: [
          { nodeKey: "A", role: "planner", title: "A" },
          { nodeKey: "B", role: "implementer", title: "B" },
        ],
        edges: [{ id: "e-A-B", source: "A", target: "B" }],
      });
      expect(laidOut.nodes[0].position!.x).toBeLessThan(
        laidOut.nodes[1].position!.x,
      );
    });
  });
});
