import { describe, expect, it } from "vitest";
import type { AgentConnection, TeamPreset, WorkerNode } from "../../types";
import {
  buildExportFileName,
  exportTeamToPortableJson,
  HELIX_TEAM_SCHEMA_VERSION,
  inferAgentTypeHint,
  matchLocalAgent,
  matchLocalWorkerNode,
  parseAndResolvePortableTeam,
  serializePortableTeam,
} from "./teamExport";
import { buildLinearPipelineTemplate } from "./workflowTemplates";

const AGENTS: AgentConnection[] = [
  {
    id: "uuid-agent-claude-1234",
    name: "Claude Code",
    transport: "stdio",
    config: '{"command":"claude"}',
    is_default: true,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "uuid-agent-codex-5678",
    name: "Codex CLI",
    transport: "stdio",
    config: '{"command":"codex"}',
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const WORKER_NODES: WorkerNode[] = [
  {
    id: "uuid-node-linux-9999",
    name: "Linux Build Box",
    kind: "remote_helix",
    url: "https://linux.local:7777",
    hasToken: true,
    os: "linux",
    labels: ["gpu"],
    configJson: "{}",
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

describe("teamExport", () => {
  it("exports portable schemaVersion 1 JSON without leaking machine-local UUIDs", () => {
    const workflow = buildLinearPipelineTemplate();
    workflow.nodes[1].agentConnectionId = "uuid-agent-codex-5678";
    workflow.nodes[1].targetNodeId = "uuid-node-linux-9999";

    const preset: TeamPreset = {
      id: "uuid-preset-local-1",
      name: "Full-Stack Pipeline",
      description: "Plan, build, test, review",
      project_id: "uuid-project-local-1",
      roles_json: JSON.stringify([
        {
          role: "planner",
          label: "Planner",
          agentConnectionId: "uuid-agent-claude-1234",
          configOptions: { model: "claude-opus-4-6" },
          instructions: "Plan carefully",
          enabled: true,
          targetNodeId: null,
        },
        {
          role: "implementer",
          label: "Implementer",
          agentConnectionId: "uuid-agent-codex-5678",
          configOptions: {},
          instructions: "Implement cleanly",
          enabled: true,
          targetNodeId: "uuid-node-linux-9999",
        },
      ]),
      max_parallel_workers: 4,
      max_retries: 3,
      auto_run_plan: true,
      auto_approve_workers: true,
      is_default: false,
      workflow_mode: "direct",
      workflow_json: JSON.stringify(workflow),
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    const exported = exportTeamToPortableJson(preset, AGENTS, WORKER_NODES);
    const json = serializePortableTeam(exported);

    expect(exported.schemaVersion).toBe(HELIX_TEAM_SCHEMA_VERSION);
    expect(exported.team.name).toBe("Full-Stack Pipeline");
    expect(exported.team.workflowMode).toBe("direct");
    expect(exported.team.roles[0].agentNameHint).toBe("Claude Code");
    expect(exported.team.roles[0].agentTypeHint).toBe("claude");
    expect(exported.team.roles[1].agentNameHint).toBe("Codex CLI");
    expect(exported.team.roles[1].targetNodeNameHint).toBe("Linux Build Box");
    expect(exported.team.workflow?.nodes[1].agentNameHint).toBe("Codex CLI");
    expect(exported.team.workflow?.nodes[1].targetNodeNameHint).toBe(
      "Linux Build Box",
    );

    // Ensure no local UUIDs leaked into the serialized portable file
    expect(json).not.toContain("uuid-agent-claude-1234");
    expect(json).not.toContain("uuid-agent-codex-5678");
    expect(json).not.toContain("uuid-node-linux-9999");
    expect(json).not.toContain("uuid-preset-local-1");
    expect(json).not.toContain("uuid-project-local-1");
    expect(buildExportFileName(preset.name)).toBe(
      "full-stack-pipeline.helix-team.json",
    );
  });

  it("round-trips export and auto-matches local agents and worker nodes", () => {
    const workflow = buildLinearPipelineTemplate();
    const exported = exportTeamToPortableJson(
      {
        name: "My Team",
        description: "Desc",
        roles: [
          {
            role: "planner",
            label: "Planner",
            agentConnectionId: "uuid-agent-claude-1234",
            configOptions: { model: "claude-opus-4-6" },
            instructions: "Plan",
            enabled: true,
          },
          {
            role: "implementer",
            label: "Implementer",
            agentConnectionId: "uuid-agent-codex-5678",
            configOptions: {},
            instructions: "Code",
            enabled: true,
            targetNodeId: "uuid-node-linux-9999",
          },
          {
            role: "tester",
            label: "Tester",
            agentConnectionId: null,
            configOptions: {},
            instructions: "Test",
            enabled: true,
          },
          {
            role: "reviewer",
            label: "Reviewer",
            agentConnectionId: null,
            configOptions: {},
            instructions: "Review",
            enabled: true,
          },
        ],
        workflowMode: "planner_hydrated",
        workflow,
      },
      AGENTS,
      WORKER_NODES,
    );

    const imported = parseAndResolvePortableTeam(
      serializePortableTeam(exported),
      AGENTS,
      WORKER_NODES,
    );

    expect(imported.ok).toBe(true);
    expect(imported.errors).toHaveLength(0);
    expect(imported.resolved?.workflowMode).toBe("planner_hydrated");
    expect(imported.resolved?.roles[0].agentConnectionId).toBe(
      "uuid-agent-claude-1234",
    );
    expect(imported.resolved?.roles[1].agentConnectionId).toBe(
      "uuid-agent-codex-5678",
    );
    expect(imported.resolved?.roles[1].targetNodeId).toBe(
      "uuid-node-linux-9999",
    );
    expect(imported.resolved?.roles[2].agentConnectionId).toBeNull();
  });

  it("falls back to Project / Session Default with warnings when local agents or nodes are missing", () => {
    const payload = {
      schemaVersion: 1,
      exportedAt: "2026-12-21T00:00:00Z",
      team: {
        name: "Remote Team",
        description: "",
        maxParallelWorkers: 2,
        maxRetries: 5,
        autoRunPlan: false,
        autoApproveWorkers: true,
        workflowMode: "dynamic",
        roles: [
          {
            role: "implementer",
            label: "Implementer",
            instructions: "Build it",
            enabled: true,
            configOptions: {},
            agentNameHint: "Unknown Exotic Agent",
            agentTypeHint: "exotic",
            targetNodeNameHint: "Missing Mac Mini",
          },
        ],
        workflow: null,
      },
    };

    const result = parseAndResolvePortableTeam(
      JSON.stringify(payload),
      AGENTS,
      WORKER_NODES,
    );
    expect(result.ok).toBe(true);
    expect(result.resolved?.roles[0].agentConnectionId).toBeNull();
    expect(result.resolved?.roles[0].targetNodeId).toBeNull();
    expect(result.resolved?.roleMatches[0].agentMatchKind).toBe("unmatched");
    expect(result.resolved?.roleMatches[0].nodeMatchKind).toBe("unmatched");
    expect(result.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("matches by type hint when exact name differs", () => {
    expect(inferAgentTypeHint(AGENTS[0])).toBe("claude");
    const match = matchLocalAgent("My Other Claude", "claude", AGENTS);
    expect(match).toEqual({
      agentId: "uuid-agent-claude-1234",
      matchKind: "type_hint",
    });

    const nodeMatch = matchLocalWorkerNode("linux build box", WORKER_NODES);
    expect(nodeMatch).toEqual({
      nodeId: "uuid-node-linux-9999",
      matchKind: "case_insensitive_name",
    });
  });

  it("rejects invalid JSON, wrong schemaVersion, cyclic workflows, and direct mode without workflow", () => {
    expect(parseAndResolvePortableTeam("{bad json", AGENTS).ok).toBe(false);

    const wrongVersion = parseAndResolvePortableTeam(
      JSON.stringify({ schemaVersion: 99, team: { name: "X", roles: [] } }),
      AGENTS,
    );
    expect(wrongVersion.ok).toBe(false);
    expect(wrongVersion.errors.some((e) => /schemaVersion/i.test(e))).toBe(
      true,
    );

    const directNoWf = parseAndResolvePortableTeam(
      JSON.stringify({
        schemaVersion: 1,
        team: {
          name: "Direct Empty",
          workflowMode: "direct",
          roles: [{ role: "implementer", label: "Impl" }],
          workflow: null,
        },
      }),
      AGENTS,
    );
    expect(directNoWf.ok).toBe(false);
    expect(directNoWf.errors.some((e) => /requires a non-empty/i.test(e))).toBe(
      true,
    );

    const cyclic = parseAndResolvePortableTeam(
      JSON.stringify({
        schemaVersion: 1,
        team: {
          name: "Cyclic",
          workflowMode: "direct",
          roles: [{ role: "implementer", label: "Impl" }],
          workflow: {
            nodes: [
              { nodeKey: "S1", role: "implementer", title: "A" },
              { nodeKey: "S2", role: "implementer", title: "B" },
            ],
            edges: [
              { id: "e1", source: "S1", target: "S2" },
              { id: "e2", source: "S2", target: "S1" },
            ],
          },
        },
      }),
      AGENTS,
    );
    expect(cyclic.ok).toBe(false);
    expect(cyclic.errors.some((e) => /cycle/i.test(e))).toBe(true);
  });
});
