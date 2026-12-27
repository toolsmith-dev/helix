import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { generateTeamPreset } from "../../api";
import TeamPresetModal from "./TeamPresetModal";
import type { AgentConnection, TeamPreset } from "../../types";

vi.mock("../../api", () => ({
  generateTeamPreset: vi.fn(),
  listProjectNodeMappings: vi.fn().mockResolvedValue([]),
  probeAgentConfigOptions: vi.fn().mockResolvedValue([]),
  probeWorkerAgentConfigOptions: vi.fn().mockResolvedValue([]),
  probeWorkerNode: vi.fn().mockResolvedValue(null),
}));

const mockAgents: AgentConnection[] = [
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

const existingPreset: TeamPreset = {
  id: "preset-1",
  name: "Backend Squad",
  description: "API design, implementation, and tests",
  project_id: "proj-1",
  roles_json: JSON.stringify([
    {
      role: "planner",
      label: "Architect",
      agentConnectionId: "agent-1",
      configOptions: { model: "claude-opus-4" },
      instructions: "Plan endpoints",
      enabled: true,
    },
    {
      role: "implementer",
      label: "Rust Dev",
      agentConnectionId: "agent-2",
      configOptions: {},
      instructions: "Write clean Rust",
      enabled: true,
    },
  ]),
  max_parallel_workers: 4,
  max_retries: 5,
  auto_run_plan: true,
  auto_approve_workers: true,
  auto_merge_worktrees: false,
  is_default: false,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

describe("TeamPresetModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("validates required team name and creates a new preset with added/removed members", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockImplementation(async (input) => ({
      ...existingPreset,
      id: "preset-created",
      name: input.name,
      description: input.description ?? "",
      roles_json: JSON.stringify(input.roles),
    }));
    const onClose = vi.fn();

    render(
      <TeamPresetModal
        open={true}
        mode="create"
        agents={mockAgents}
        defaultAgentId="agent-1"
        projectId="proj-1"
        onSave={onSave}
        onClose={onClose}
      />,
    );

    expect(
      screen.getByRole("dialog", { name: /create team preset/i }),
    ).toBeInTheDocument();

    // Submit empty -> validation error
    await user.click(screen.getByRole("button", { name: /save team/i }));
    expect(screen.getByText(/team name is required/i)).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    // Fill name & description
    fireEvent.change(screen.getByLabelText(/team name/i), {
      target: { value: "Frontend Strike Team" },
    });
    fireEvent.change(screen.getByLabelText(/description & strategy/i), {
      target: { value: "Fast UI iteration with visual review" },
    });

    // Add a new member
    await user.click(screen.getByRole("button", { name: /add member/i }));
    const roleNameInput = screen.getByLabelText(/role name 5/i);
    fireEvent.change(roleNameInput, {
      target: { value: "Accessibility Auditor" },
    });

    const instructionsInput = screen.getByLabelText(
      /instructions for accessibility auditor/i,
    );
    fireEvent.change(instructionsInput, {
      target: { value: "Audit keyboard nav and contrast" },
    });

    // Submit
    await user.click(screen.getByRole("button", { name: /save team/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    const [savedInput, existingId] = onSave.mock.calls[0];
    expect(existingId).toBeNull();
    expect(savedInput.name).toBe("Frontend Strike Team");
    expect(savedInput.description).toBe("Fast UI iteration with visual review");
    expect(savedInput.roles).toHaveLength(5);
    expect(savedInput.roles[4].label).toBe("Accessibility Auditor");
    expect(savedInput.roles[4].instructions).toBe(
      "Audit keyboard nav and contrast",
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("loads existing preset in edit mode and saves updates with existingId", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue({
      ...existingPreset,
      name: "Backend Squad v2",
    });
    const onClose = vi.fn();

    render(
      <TeamPresetModal
        open={true}
        mode="edit"
        initialPreset={existingPreset}
        agents={mockAgents}
        defaultAgentId="agent-1"
        projectId="proj-1"
        onSave={onSave}
        onClose={onClose}
      />,
    );

    expect(
      screen.getByRole("dialog", { name: /edit team preset/i }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/team name/i)).toHaveValue("Backend Squad");
    expect(screen.getByLabelText(/description & strategy/i)).toHaveValue(
      "API design, implementation, and tests",
    );

    // Rename & save
    const nameInput = screen.getByLabelText(/team name/i);
    await user.clear(nameInput);
    await user.type(nameInput, "Backend Squad v2");

    await user.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });
    const [savedInput, existingId] = onSave.mock.calls[0];
    expect(existingId).toBe("preset-1");
    expect(savedInput.name).toBe("Backend Squad v2");
    expect(savedInput.maxParallelWorkers).toBe(4);
    expect(savedInput.maxRetries).toBe(5);
    expect(savedInput.autoMergeWorktrees).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports two-step delete in edit mode", async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <TeamPresetModal
        open={true}
        mode="edit"
        initialPreset={existingPreset}
        agents={mockAgents}
        onSave={vi.fn()}
        onDelete={onDelete}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^delete$/i }));
    expect(onDelete).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /confirm delete/i }));
    await waitFor(() => {
      expect(onDelete).toHaveBeenCalledWith("preset-1");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Cancel button, backdrop click, and Escape key", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    const { rerender } = render(
      <TeamPresetModal
        open={true}
        mode="create"
        agents={mockAgents}
        onSave={vi.fn()}
        onClose={onClose}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("team-preset-modal-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);

    rerender(
      <TeamPresetModal
        open={false}
        mode="create"
        agents={mockAgents}
        onSave={vi.fn()}
        onClose={onClose}
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows error banner and stays open when onSave rejects", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockRejectedValue(new Error("Database locked"));
    const onClose = vi.fn();

    render(
      <TeamPresetModal
        open={true}
        mode="create"
        agents={mockAgents}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    fireEvent.change(screen.getByLabelText(/team name/i), {
      target: { value: "QA Squad" },
    });
    await user.click(screen.getByRole("button", { name: /save team/i }));

    expect(await screen.findByText(/database locked/i)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("drafts form fields via the top Build with AI bar without auto-saving and supports Undo draft", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    vi.mocked(generateTeamPreset).mockResolvedValueOnce({
      name: "AI Frontend Squad",
      description: "Frontend dev + reviewer + QA",
      roles: [
        {
          role: "implementer",
          label: "Frontend Dev",
          agentConnectionId: "agent-1",
          configOptions: {},
          instructions: "Build React UI",
          enabled: true,
        },
        {
          role: "reviewer",
          label: "Code Reviewer",
          agentConnectionId: "agent-2",
          configOptions: {},
          instructions: "Check accessibility and bugs",
          enabled: true,
        },
      ],
      maxParallelWorkers: 2,
      maxRetries: 4,
      autoRunPlan: false,
      autoApproveWorkers: true,
      autoMergeWorktrees: true,
    });

    render(
      <TeamPresetModal
        open={true}
        mode="create"
        createSubmitLabel="Save & Select"
        agents={mockAgents}
        defaultAgentId="agent-1"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    const aiInput = screen.getByLabelText(/describe the team you want/i);
    fireEvent.change(aiInput, {
      target: { value: "frontend dev + code reviewer + QA tester" },
    });
    await user.click(screen.getByRole("button", { name: /^generate$/i }));

    await waitFor(() => {
      expect(screen.getByLabelText(/team name/i)).toHaveValue(
        "AI Frontend Squad",
      );
    });
    expect(screen.getByText(/draft applied below/i)).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    // Undo restores previous blank draft
    await user.click(screen.getByRole("button", { name: /undo draft/i }));
    expect(screen.getByLabelText(/team name/i)).toHaveValue("");
    expect(screen.queryByText(/draft applied below/i)).not.toBeInTheDocument();
  });

  it("treats built-in presets as copy-on-save and hides Delete", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue({
      ...existingPreset,
      id: "preset-copy",
      is_default: false,
    });
    const builtInPreset: TeamPreset = {
      ...existingPreset,
      id: "builtin:default",
      name: "Standard Squad",
      is_default: true,
    };

    render(
      <TeamPresetModal
        open={true}
        mode="edit"
        initialPreset={builtInPreset}
        agents={mockAgents}
        onSave={onSave}
        onDelete={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("dialog", { name: /customize built-in team/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^delete$/i })).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /save as custom copy/i }),
    );
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Standard Squad", isDefault: false }),
        null,
      );
    });
  });
});
