import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import TeamWorkflowDesignerModal, {
  wouldCreateCycle,
} from "./TeamWorkflowDesignerModal";
import { buildDefaultTeamRoles } from "./TeamworkComposerControl";
import type { AgentConnection, WorkerNode } from "../../types";

const sampleAgents: AgentConnection[] = [
  {
    id: "agent-1",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    created_at: "",
  },
  {
    id: "agent-2",
    name: "Codex CLI",
    transport: "stdio",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "",
  },
];

const sampleWorkerNodes: WorkerNode[] = [
  {
    id: "node-mac",
    name: "Mac Studio",
    kind: "remote_helix",
    url: "https://mac.local",
    hasToken: true,
    os: "macos",
    arch: "arm64",
    labels: [],
    configJson: "{}",
    enabled: true,
    createdAt: "",
    updatedAt: "",
  },
];

describe("TeamWorkflowDesignerModal", () => {
  it("detects dependency cycles accurately with wouldCreateCycle", () => {
    const edges = [
      { id: "e-S1-S2", source: "S1", target: "S2" },
      { id: "e-S2-S3", source: "S2", target: "S3" },
    ];
    expect(wouldCreateCycle("S1", "S1", edges)).toBe(true);
    expect(wouldCreateCycle("S3", "S1", edges)).toBe(true);
    expect(wouldCreateCycle("S2", "S1", edges)).toBe(true);
    expect(wouldCreateCycle("S1", "S3", edges)).toBe(false);
    expect(wouldCreateCycle("S3", "S4", edges)).toBe(false);
  });

  it("portals at z-[60] with zero native <select> elements and supports adding multiple role instances", () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <TeamWorkflowDesignerModal
        isOpen
        teamName="Core Team"
        roles={buildDefaultTeamRoles("agent-1")}
        agents={sampleAgents}
        workerNodes={sampleWorkerNodes}
        initialWorkflowMode="dynamic"
        initialWorkflow={null}
        onClose={onClose}
        onSave={onSave}
      />,
    );

    const backdrop = screen.getByTestId("workflow-designer-backdrop");
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.className).toContain("z-[60]");
    expect(document.querySelectorAll("select")).toHaveLength(0);

    // Add two Implementer steps via the palette + button
    const addImplBtn = screen.getByRole("button", {
      name: "Add Implementer step",
    });
    fireEvent.click(addImplBtn);
    fireEvent.click(addImplBtn);

    // Automatically switched from Dynamic to Direct Run
    expect(screen.getByRole("radio", { name: "Direct Run" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Validation pill shows 2 steps
    expect(screen.getByTestId("workflow-validation-pill")).toHaveTextContent(
      /Valid · 2 steps/i,
    );

    // Still zero native selects even with Step Inspector open
    expect(document.querySelectorAll("select")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /Save Workflow/i }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const [savedMode, savedWorkflow] = onSave.mock.calls[0];
    expect(savedMode).toBe("direct");
    expect(savedWorkflow.nodes).toHaveLength(2);
    expect(savedWorkflow.nodes.map((n: { nodeKey: string }) => n.nodeKey)).toEqual([
      "S1",
      "S2",
    ]);
    expect(savedWorkflow.nodes.every((n: { role: string }) => n.role === "implementer")).toBe(
      true,
    );
  });

  it("applies starter templates, edits step properties via inspector, and saves rework target & overrides", () => {
    const onSave = vi.fn();

    render(
      <TeamWorkflowDesignerModal
        isOpen
        teamName="Feature Squad"
        roles={buildDefaultTeamRoles("agent-1")}
        agents={sampleAgents}
        workerNodes={sampleWorkerNodes}
        initialWorkflowMode="dynamic"
        initialWorkflow={null}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    // Apply Linear Pipeline template from the left pane
    const leftPane = screen.getByRole("complementary", {
      name: /Role Palette and Starter Templates/i,
    });
    fireEvent.click(
      within(leftPane).getByRole("button", { name: /Linear Pipeline/i }),
    );

    expect(screen.getByTestId("workflow-validation-pill")).toHaveTextContent(
      /Valid · 4 steps/i,
    );

    // S1 is auto-selected; edit title, insert {{goal}}, toggle worktree, set overrides
    const titleInput = screen.getByLabelText("Step title");
    fireEvent.change(titleInput, { target: { value: "Architecture Blueprint" } });

    fireEvent.click(screen.getByRole("button", { name: "+ {{goal}}" }));
    const instrInput = screen.getByLabelText("Step instructions");
    expect((instrInput as HTMLTextAreaElement).value).toContain("{{goal}}");

    const worktreeSwitch = screen.getByRole("switch", {
      name: /Use isolated git worktree/i,
    });
    fireEvent.click(worktreeSwitch);
    expect(worktreeSwitch).toHaveAttribute("aria-checked", "true");

    // Pick Agent Override via SearchableConfigSelect
    fireEvent.click(
      screen.getByRole("button", { name: "Step agent override" }),
    );
    fireEvent.click(screen.getByRole("option", { name: /Codex CLI/i }));

    // Pick Worker Node Override via SearchableConfigSelect
    fireEvent.click(
      screen.getByRole("button", { name: "Step worker node override" }),
    );
    fireEvent.click(screen.getByRole("option", { name: /Mac Studio/i }));

    // Switch execution mode to Planner-Hydrated
    fireEvent.click(screen.getByRole("radio", { name: "Planner-Hydrated" }));

    fireEvent.click(screen.getByRole("button", { name: /Save Workflow/i }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const [savedMode, savedWorkflow] = onSave.mock.calls[0];
    expect(savedMode).toBe("planner_hydrated");
    expect(savedWorkflow.nodes[0]).toMatchObject({
      nodeKey: "S1",
      title: "Architecture Blueprint",
      useWorktree: true,
      agentConnectionId: "agent-2",
      targetNodeId: "node-mac",
    });
    expect(savedWorkflow.edges).toHaveLength(3);
  });

  it("supports deleting steps, clearing workflow, and disabling save when non-dynamic workflow is empty", () => {
    const onSave = vi.fn();

    render(
      <TeamWorkflowDesignerModal
        isOpen
        roles={buildDefaultTeamRoles("agent-1")}
        agents={sampleAgents}
        initialWorkflowMode="direct"
        initialWorkflow={{
          nodes: [
            {
              nodeKey: "S1",
              role: "implementer",
              title: "Build",
              instructions: "",
              acceptanceCriteria: "",
              useWorktree: false,
              agentConnectionId: null,
              configOptions: {},
              targetNodeId: null,
              reworkTargetNodeKey: null,
              position: { x: 80, y: 80 },
            },
          ],
          edges: [],
        }}
        onClose={vi.fn()}
        onSave={onSave}
      />,
    );

    // Delete S1 via Step Inspector
    fireEvent.click(screen.getByRole("button", { name: /Delete Step S1/i }));

    // Direct mode with 0 steps is invalid and Save Workflow is disabled
    const saveBtn = screen.getByRole("button", { name: /Save Workflow/i });
    expect(saveBtn).toBeDisabled();
    expect(screen.getByTestId("workflow-validation-pill")).toHaveTextContent(
      /1 error/i,
    );

    // Switching back to Dynamic makes empty workflow valid and saves null
    fireEvent.click(screen.getByRole("radio", { name: "Dynamic" }));
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);
    expect(onSave).toHaveBeenCalledWith("dynamic", null);
  });
});
