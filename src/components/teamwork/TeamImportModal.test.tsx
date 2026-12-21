import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentConnection, WorkerNode } from "../../types";
import TeamImportModal from "./TeamImportModal";
import {
  exportTeamToPortableJson,
  serializePortableTeam,
} from "./teamExport";
import { buildLinearPipelineTemplate } from "./workflowTemplates";

const AGENTS: AgentConnection[] = [
  {
    id: "agent-claude",
    name: "Claude Code",
    transport: "stdio",
    config: '{"command":"claude"}',
    is_default: true,
    default_config_options: "{}",
    created_at: "",
  },
  {
    id: "agent-codex",
    name: "Codex CLI",
    transport: "stdio",
    config: '{"command":"codex"}',
    is_default: false,
    default_config_options: "{}",
    created_at: "",
  },
];

const WORKER_NODES: WorkerNode[] = [
  {
    id: "node-linux",
    name: "Linux Runner",
    kind: "remote_helix",
    url: "https://linux.local:7777",
    hasToken: true,
    os: "linux",
    labels: [],
    configJson: "{}",
    enabled: true,
    createdAt: "",
    updatedAt: "",
  },
];

function makeValidExportJson(): string {
  const wf = buildLinearPipelineTemplate();
  const payload = exportTeamToPortableJson(
    {
      name: "Release Squad",
      description: "Ships features safely",
      maxParallelWorkers: 3,
      maxRetries: 4,
      autoRunPlan: false,
      autoApproveWorkers: true,
      workflowMode: "direct",
      roles: [
        {
          role: "planner",
          label: "Planner",
          agentConnectionId: "agent-claude",
          configOptions: {},
          instructions: "Plan it",
          enabled: true,
        },
        {
          role: "implementer",
          label: "Implementer",
          agentConnectionId: null,
          configOptions: {},
          instructions: "Build it",
          enabled: true,
        },
      ],
      workflow: wf,
    },
    AGENTS,
    WORKER_NODES,
  );
  // Simulate an exported hint for an agent not installed locally
  payload.team.roles[1].agentNameHint = "Missing Local Agent";
  payload.team.roles[1].agentTypeHint = "unknown";
  return serializePortableTeam(payload);
}

describe("TeamImportModal", () => {
  it("renders via createPortal at z-[60], uses zero native <select> elements, and validates JSON live", () => {
    render(
      <TeamImportModal
        isOpen={true}
        agents={AGENTS}
        workerNodes={WORKER_NODES}
        onClose={vi.fn()}
        onLoadIntoDraft={vi.fn()}
        onSaveAsPreset={vi.fn()}
      />,
    );

    const backdrop = screen.getByTestId("team-import-modal-backdrop");
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.className).toContain("z-[60]");
    expect(document.querySelectorAll("select")).toHaveLength(0);

    const textarea = screen.getByLabelText("Team JSON payload");
    fireEvent.change(textarea, { target: { value: "{invalid" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/Invalid JSON/i);

    // Paste valid JSON
    fireEvent.change(textarea, { target: { value: makeValidExportJson() } });
    expect(screen.getByText("Valid Team Export (v1)")).toBeInTheDocument();
    expect(screen.getByText("Direct DAG")).toBeInTheDocument();
    expect(screen.getByText(/Workflow Preview \(4 steps\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Import notes/i)).toBeInTheDocument();
    // Still zero native <select> elements even with full remapping UI mounted
    expect(document.querySelectorAll("select")).toHaveLength(0);
  });

  it("supports renaming, remapping agents & worker nodes via SearchableConfigSelect, and loading into draft", () => {
    const onLoadIntoDraft = vi.fn();
    const onClose = vi.fn();

    render(
      <TeamImportModal
        isOpen={true}
        agents={AGENTS}
        workerNodes={WORKER_NODES}
        onClose={onClose}
        onLoadIntoDraft={onLoadIntoDraft}
        onSaveAsPreset={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Team JSON payload"), {
      target: { value: makeValidExportJson() },
    });

    // Remap Implementer agent to Codex CLI using SearchableConfigSelect
    fireEvent.click(
      screen.getByRole("button", { name: "Agent for Implementer" }),
    );
    fireEvent.click(screen.getByRole("option", { name: /Codex CLI/i }));

    // Remap Implementer worker node to Linux Runner using SearchableConfigSelect
    fireEvent.click(
      screen.getByRole("button", { name: "Worker node for Implementer" }),
    );
    fireEvent.click(screen.getByRole("option", { name: /Linux Runner/i }));

    fireEvent.click(screen.getByRole("button", { name: "Load into Draft" }));

    expect(onLoadIntoDraft).toHaveBeenCalledTimes(1);
    const draft = onLoadIntoDraft.mock.calls[0][0];
    expect(draft.workflowMode).toBe("direct");
    expect(draft.workflow?.nodes).toHaveLength(4);
    expect(draft.roles[0].agentConnectionId).toBe("agent-claude");
    expect(draft.roles[1].agentConnectionId).toBe("agent-codex");
    expect(draft.roles[1].targetNodeId).toBe("node-linux");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports renaming and saving as a preset", async () => {
    const onSaveAsPreset = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <TeamImportModal
        isOpen={true}
        agents={AGENTS}
        workerNodes={WORKER_NODES}
        projectId="proj-1"
        onClose={onClose}
        onLoadIntoDraft={vi.fn()}
        onSaveAsPreset={onSaveAsPreset}
      />,
    );

    fireEvent.change(screen.getByLabelText("Team JSON payload"), {
      target: { value: makeValidExportJson() },
    });

    fireEvent.change(screen.getByLabelText("Imported team name"), {
      target: { value: "Custom Imported Squad" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Save as Preset/i }));

    await waitFor(() => {
      expect(onSaveAsPreset).toHaveBeenCalledTimes(1);
    });
    const savedInput = onSaveAsPreset.mock.calls[0][0];
    expect(savedInput.name).toBe("Custom Imported Squad");
    expect(savedInput.projectId).toBe("proj-1");
    expect(savedInput.workflowMode).toBe("direct");
    expect(savedInput.workflow?.nodes).toHaveLength(4);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("loads a .helix-team.json file via file upload input", async () => {
    render(
      <TeamImportModal
        isOpen={true}
        agents={AGENTS}
        onClose={vi.fn()}
        onLoadIntoDraft={vi.fn()}
      />,
    );

    const file = new File([makeValidExportJson()], "release.helix-team.json", {
      type: "application/json",
    });
    const input = screen.getByLabelText("Upload team JSON file");
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText("Valid Team Export (v1)")).toBeInTheDocument();
    });
    expect(screen.getByText("Loaded: release.helix-team.json")).toBeInTheDocument();
  });
});
