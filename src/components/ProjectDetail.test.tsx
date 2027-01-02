import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ProjectDetail from "./ProjectDetail";
import * as api from "../api";
import type { Project } from "../types";

vi.mock("../api", () => ({
  createSession: vi.fn(),
  createSkill: vi.fn(),
  deletePermissionRule: vi.fn(),
  deleteProject: vi.fn(),
  deleteProjectSourceControl: vi.fn(),
  deleteProjectDevinConfig: vi.fn(),
  deleteSession: vi.fn(),
  deleteSkill: vi.fn(),
  detectProjectSourceControl: vi.fn().mockResolvedValue(null),
  getProjectDevinConfig: vi.fn().mockResolvedValue(null),
  getProjectSourceControl: vi.fn().mockResolvedValue(null),
  listAgentConnections: vi.fn(),
  listAgentSkills: vi.fn().mockResolvedValue([]),
  getAgentSkill: vi.fn(),
  saveAgentSkill: vi.fn(),
  deleteAgentSkill: vi.fn(),
  setAgentSkillEnabled: vi.fn(),
  getAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(false),
  setAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(undefined),
  listDevinOrgResources: vi.fn().mockResolvedValue({
    repositories: [],
    playbooks: [],
    blueprints: [],
  }),
  listMcpServers: vi.fn(),
  listPermissionRules: vi.fn(),
  listSessionsForProject: vi.fn(),
  listSkillsForProject: vi.fn(),
  pickDirectory: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
  updateProject: vi.fn(),
  updateProjectDefaultWorktree: vi.fn(),
  updateProjectWorktreeBaseBranch: vi.fn(),
  updateProjectDevinConfig: vi.fn(),
  updateProjectMcpServers: vi.fn(),
  updateProjectMemory: vi.fn(),
  updateProjectSecretsAccess: vi.fn(),
  updateProjectSourceControl: vi.fn(),
  updateSkill: vi.fn(),
}));

vi.mock("../backend", () => ({
  isLocalBackend: vi.fn(() => true),
  getActiveRemoteBackend: vi.fn(() => null),
}));

function lastUpdateProjectCall() {
  const calls = vi.mocked(api.updateProject).mock.calls;
  return calls[calls.length - 1]!;
}

const project: Project = {
  id: "p1",
  name: "Test Project",
  description: "Desc",
  instructions: "Be helpful",
  working_dir: "C:\\temp",
  default_agent_connection_id: null,
  default_config_options: "{}",
  permission_policy: "ask",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

describe("ProjectDetail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listSkillsForProject).mockResolvedValue([]);
    vi.mocked(api.listAgentSkills).mockResolvedValue([]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listPermissionRules).mockResolvedValue([]);
    vi.mocked(api.listMcpServers).mockResolvedValue([]);
    vi.mocked(api.updateProjectMcpServers).mockResolvedValue(project);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        type: "select",
        currentValue: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "accept_edits", name: "Accept edits" },
        ],
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: '{"command":"agy","args":["acp"]}',
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
  });

  it("displays unified quick-config picker, supports inline rename, and updates working directory", async () => {
    const user = userEvent.setup();
    const onProjectUpdated = vi.fn();
    const updated: Project = {
      ...project,
      name: "Renamed",
      working_dir: "C:\\dev",
    };
    vi.mocked(api.updateProject).mockResolvedValue(updated);

    render(
      <ProjectDetail
        project={project}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Test Project")).toBeInTheDocument();
    });
    expect(screen.getByText("C:\\temp")).toBeInTheDocument();

    const picker = screen.getByTestId("project-quick-model-picker");
    const trigger = within(picker).getByTestId("unified-model-picker-trigger");
    expect(trigger).toHaveTextContent("Global default");

    // Inline click-to-rename in the hero header
    await user.click(screen.getByRole("button", { name: "Rename project" }));
    const nameInput = screen.getByLabelText("Project name");
    await user.clear(nameInput);
    await user.type(nameInput, "Renamed{Enter}");
    expect(api.updateProject).toHaveBeenCalledWith(
      "p1",
      "Renamed",
      "Desc",
      "Be helpful",
      "C:\\temp",
      null,
      "{}",
      "ask",
    );

    // Unified picker updates live without entering a separate Edit mode
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Agent Antigravity" }));
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("a1", "C:\\temp");
      expect(api.updateProject).toHaveBeenCalledWith(
        "p1",
        "Renamed",
        "Desc",
        "Be helpful",
        "C:\\temp",
        "a1",
        "{}",
        "ask",
      );
    });

    await user.click(
      await screen.findByRole("button", { name: "Claude Sonnet 5.5" }),
    );
    await user.click(screen.getByRole("button", { name: "Accept edits" }));
    await user.click(screen.getByRole("button", { name: "Medium" }));

    await user.click(screen.getByLabelText("Tool permissions"));
    await user.click(screen.getByRole("option", { name: "Allow all" }));

    const lastCall = lastUpdateProjectCall();
    expect(lastCall[0]).toBe("p1");
    expect(lastCall[1]).toBe("Renamed");
    expect(lastCall[4]).toBe("C:\\temp");
    expect(lastCall[5]).toBe("a1");
    expect(JSON.parse(lastCall[6]!)).toEqual({
      model: "claude-sonnet-5-5",
      mode: "accept_edits",
      thought_level: "medium",
    });
    expect(lastCall[7]).toBe("allow_all");

    expect(trigger).toHaveTextContent("Claude Sonnet 5.5");
    expect(trigger).toHaveTextContent("Medium");
    expect(trigger).toHaveTextContent("Mode: Accept edits");

    // Configuration tab allows browsing working directory
    await user.click(screen.getByRole("tab", { name: "Configuration" }));
    const dirInput = screen.getByPlaceholderText("C:\\path\\to\\workspace");
    vi.mocked(api.pickDirectory).mockResolvedValueOnce("C:\\dev");
    await user.click(
      screen.getByRole("button", { name: "Browse working directory" }),
    );
    expect(dirInput).toHaveValue("C:\\dev");
    expect(onProjectUpdated).toHaveBeenCalled();
  });

  it("persists the selected agent and resets project config options", async () => {
    const user = userEvent.setup();
    const onProjectUpdated = vi.fn();
    vi.mocked(api.updateProject).mockResolvedValue(project);

    render(
      <ProjectDetail
        project={{
          ...project,
          default_config_options: JSON.stringify({
            model: "claude-sonnet-5-5",
            thought_level: "medium",
          }),
        }}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    const trigger = await screen.findByTestId("unified-model-picker-trigger");
    expect(trigger).toHaveTextContent("Global default");

    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Agent Antigravity" }));

    await waitFor(() => {
      expect(api.updateProject).toHaveBeenCalledWith(
        "p1",
        "Test Project",
        "Desc",
        "Be helpful",
        "C:\\temp",
        "a1",
        "{}",
        "ask",
      );
    });
    expect(onProjectUpdated).toHaveBeenCalledWith(project);
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Gemini 4 Neon");
    });
    expect(trigger).toHaveTextContent("Mode: Ask");
    expect(trigger).not.toHaveTextContent("Claude Sonnet 5.5");

    // Selecting Global default clears the agent and project model defaults.
    await user.click(screen.getByRole("button", { name: "Global default" }));
    await waitFor(() => {
      expect(api.updateProject).toHaveBeenLastCalledWith(
        "p1",
        "Test Project",
        "Desc",
        "Be helpful",
        "C:\\temp",
        null,
        "{}",
        "ask",
      );
    });
    expect(trigger).toHaveTextContent("Global default");
  });

  it("persists model, thinking, and mode defaults and supports clearing back to defaults", async () => {
    const user = userEvent.setup();
    vi.mocked(api.updateProject).mockResolvedValue({
      ...project,
      default_agent_connection_id: "a1",
    });

    render(
      <ProjectDetail
        project={{ ...project, default_agent_connection_id: "a1" }}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    const trigger = await screen.findByTestId("unified-model-picker-trigger");
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Gemini 4 Neon");
    });
    expect(trigger).toHaveTextContent("high");
    expect(trigger).toHaveTextContent("Mode: Ask");

    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "Claude Sonnet 5.5" }));
    await waitFor(() => {
      const call = lastUpdateProjectCall();
      expect(JSON.parse(call[6]!)).toEqual({ model: "claude-sonnet-5-5" });
    });

    await user.click(screen.getByRole("button", { name: "Accept edits" }));
    await waitFor(() => {
      const call = lastUpdateProjectCall();
      expect(JSON.parse(call[6]!)).toEqual({
        model: "claude-sonnet-5-5",
        mode: "accept_edits",
      });
    });

    await user.click(screen.getByRole("button", { name: "Medium" }));
    await waitFor(() => {
      const call = lastUpdateProjectCall();
      expect(JSON.parse(call[6]!)).toEqual({
        model: "claude-sonnet-5-5",
        mode: "accept_edits",
        thought_level: "medium",
      });
    });
    expect(trigger).toHaveTextContent("Claude Sonnet 5.5");
    expect(trigger).toHaveTextContent("Medium");
    expect(trigger).toHaveTextContent("Mode: Accept edits");

    // Clearing the model override falls back to the probed agent default.
    await user.click(trigger);
    const modelsList = screen.getByTestId("model-picker-models-list");
    await user.click(within(modelsList).getByRole("button", { name: "Default" }));
    await waitFor(() => {
      const call = lastUpdateProjectCall();
      expect(JSON.parse(call[6]!)).toEqual({
        mode: "accept_edits",
        thought_level: "medium",
      });
    });
    expect(trigger).toHaveTextContent("Gemini 4 Neon");
  });

  it("keeps tool permissions editable and persisted as its own pill", async () => {
    const user = userEvent.setup();
    vi.mocked(api.updateProject).mockResolvedValue(project);

    render(
      <ProjectDetail
        project={{ ...project, default_agent_connection_id: "a1" }}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await user.click(screen.getByLabelText("Tool permissions"));
    await user.click(screen.getByRole("option", { name: "Allow all" }));

    await waitFor(() => {
      expect(api.updateProject).toHaveBeenLastCalledWith(
        "p1",
        "Test Project",
        "Desc",
        "Be helpful",
        "C:\\temp",
        "a1",
        "{}",
        "allow_all",
      );
    });
  });

  it("shows a compact probe error without breaking the picker", async () => {
    const user = userEvent.setup();
    vi.mocked(api.probeAgentConfigOptions).mockRejectedValueOnce(
      new Error("probe failed"),
    );

    render(
      <ProjectDetail
        project={{ ...project, default_agent_connection_id: "a1" }}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    const error = await screen.findByTestId("project-quick-probe-error");
    expect(error).toHaveTextContent("probe failed");
    expect(error).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("unified-model-picker-trigger")).toHaveTextContent(
      "Antigravity",
    );
    await user.click(screen.getByTestId("unified-model-picker-trigger"));
    expect(
      await screen.findByText("Antigravity has no selectable models."),
    ).toBeInTheDocument();
  });

  it("wires Manage agents from the picker when a navigation callback is provided", async () => {
    const user = userEvent.setup();
    const onManageAgents = vi.fn();

    render(
      <ProjectDetail
        project={{ ...project, default_agent_connection_id: "a1" }}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
        onManageAgents={onManageAgents}
      />,
    );

    await user.click(screen.getByTestId("unified-model-picker-trigger"));
    await user.click(screen.getByRole("button", { name: "Manage agents" }));
    expect(onManageAgents).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("dialog", { name: "Agent and model selector" }),
    ).not.toBeInTheDocument();
  });

  it("creates skills and sessions using project default agent", async () => {
    const user = userEvent.setup();
    const onSessionSelected = vi.fn();
    vi.mocked(api.createSkill).mockResolvedValue({
      id: "sk1",
      project_id: "p1",
      name: "Testing",
      content: "Write tests",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.createSession).mockResolvedValue({
      id: "s1",
      project_id: "p1",
      title: "New chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });

    render(
      <ProjectDetail
        project={{ ...project, default_agent_connection_id: "a1" }}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={onSessionSelected}
      />,
    );

    await user.click(
      screen.getByRole("tab", { name: /Instructions & Skills/i }),
    );
    await user.click(screen.getByRole("button", { name: "Add skill" }));
    await user.type(screen.getByPlaceholderText("New skill name"), "Testing");
    await user.type(
      screen.getByPlaceholderText("Skill content / prompt fragment"),
      "Write tests",
    );
    await user.click(screen.getByRole("button", { name: "Save skill" }));
    expect(api.createSkill).toHaveBeenCalledWith("p1", "Testing", "Write tests");

    await user.click(screen.getByRole("button", { name: "New chat" }));
    expect(api.createSession).toHaveBeenCalledWith("p1", "New chat", "a1");
    await waitFor(() => {
      expect(onSessionSelected).toHaveBeenCalledWith("s1");
    });
  });

  it("supports per-project memory overrides and View Project Memory", async () => {
    const user = userEvent.setup();
    const onProjectUpdated = vi.fn();
    const onOpenMemory = vi.fn();
    const updated = {
      ...project,
      memory_provider: "hindsight",
      memory_bank_id: "proj-bank",
    };
    vi.mocked(api.updateProjectMemory).mockResolvedValue(updated);

    render(
      <ProjectDetail
        project={project}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
        onOpenMemory={onOpenMemory}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Project actions" }));
    await user.click(
      screen.getByRole("menuitem", { name: "View Project Memory" }),
    );
    expect(onOpenMemory).toHaveBeenCalledWith("p1");

    await user.click(screen.getByRole("tab", { name: "Configuration" }));
    await user.click(screen.getByLabelText("Project memory provider"));
    await user.click(screen.getByRole("option", { name: "Hindsight" }));
    await user.type(
      screen.getByLabelText("Project memory bank ID"),
      "proj-bank",
    );
    await user.click(screen.getByRole("button", { name: "Save memory" }));

    await waitFor(() => {
      expect(api.updateProjectMemory).toHaveBeenCalledWith(
        "p1",
        "hindsight",
        "proj-bank",
      );
      expect(onProjectUpdated).toHaveBeenCalledWith(updated);
    });
  });

  it("adapts quick-start prompts for non-code document projects", async () => {
    render(
      <ProjectDetail
        project={{
          ...project,
          name: "Health",
          description: "Health docs and forms",
          instructions: "",
        }}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole("button", {
        name: "Summarize files in this folder",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Explain this codebase" }),
    ).not.toBeInTheDocument();
  });

  it("pins header actions to one row, de-cards Configuration, and keeps a single primary CTA", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ProjectDetail
        project={project}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    // Header no longer wraps action buttons onto a second row.
    const headerRow = container.querySelector('[class*="sm:flex-row"]');
    expect(headerRow).toBeTruthy();
    expect(headerRow!.className).not.toContain("flex-wrap");

    // Quick-config pills stay on a single scrollable row.
    const pillStrip = container.querySelector(".no-scrollbar");
    expect(pillStrip).toBeTruthy();
    expect(pillStrip!.className).not.toContain("flex-wrap");

    // Configuration renders on the open canvas with hairline dividers, no outer card.
    await user.click(screen.getByRole("tab", { name: "Configuration" }));
    expect(container.querySelector('[class*="divide-y"]')).toBeTruthy();
    expect(
      container.querySelector('[class*="rounded-xl"][class*="bg-card/40"]'),
    ).toBeNull();

    const newChat = screen.getByRole("button", { name: "New chat" });
    expect(newChat.className).toContain("bg-primary");
    const saveMemory = screen.getByRole("button", { name: "Save memory" });
    expect(saveMemory.className).toContain("bg-secondary");
  });

  it("hides child worker sessions from the flat list and badges parents with agent-run counts", async () => {
    const session = (
      id: string,
      title: string,
      parent_session_id: string | null,
    ) => ({
      id,
      project_id: "p1",
      title,
      agent_connection_id: null,
      acp_session_id: null,
      worktree_path: null,
      worktree_branch: null,
      parent_session_id,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      session("s1", "Auth & Session Hardening", null),
      session("s2", "[T1] Audit auth flow", "s1"),
      session("s3", "[T2] Implement hardening", "s1"),
    ]);

    render(
      <ProjectDetail
        project={project}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Sessions (1)")).toBeInTheDocument();
    });
    expect(screen.queryByText("[T1] Audit auth flow")).toBeNull();
    expect(screen.queryByText("[T2] Implement hardening")).toBeNull();
    expect(screen.getByText("Auth & Session Hardening")).toBeInTheDocument();
    expect(screen.getByText(/2 agent runs/)).toBeInTheDocument();
  });

  it("renders horizontally scrollable sub-tabs and wrapping header actions for narrow viewports", () => {
    render(
      <ProjectDetail
        project={project}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
        onStartTeamwork={vi.fn()}
      />,
    );

    const tablist = screen.getByRole("tablist", { name: "Project sections" });
    expect(tablist.className).toContain("overflow-x-auto");
    expect(tablist.className).toContain("no-scrollbar");
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab.className).toContain("whitespace-nowrap");
    }

    const actionsGroup = screen.getByRole("button", { name: "New chat" }).parentElement!;
    expect(actionsGroup.className).toContain("flex-wrap");
  });

  it("renders Agent Skills panel alongside Reusable Skills on the Instructions & Skills tab", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentSkills).mockResolvedValue([
      {
        skillKey: "project:agents:code-review",
        name: "code-review",
        description: "Review diffs",
        scope: "project",
        source: "agents",
        isWritable: true,
        enabled: true,
        shadowedBy: null,
        filePath: "C:\\temp\\.agents\\skills\\code-review\\SKILL.md",
        baseDir: "C:\\temp\\.agents\\skills\\code-review",
        paths: [],
        metadata: {},
        disableModelInvocation: false,
        resources: { scripts: [], references: [], assets: [] },
        warnings: [],
      },
    ]);

    render(
      <ProjectDetail
        project={project}
        onProjectUpdated={vi.fn()}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await user.click(
      screen.getByRole("tab", { name: /Instructions & Skills/i }),
    );

    expect(
      await screen.findByText("Agent Skills (SKILL.md)"),
    ).toBeInTheDocument();
    expect(await screen.findByText("/code-review")).toBeInTheDocument();
    expect(screen.getByText("Reusable Skills")).toBeInTheDocument();
  });

  it("supports per-project secrets access override in the Configuration tab", async () => {
    const user = userEvent.setup();
    const onProjectUpdated = vi.fn();
    const updatedEnabled: Project = {
      ...project,
      secrets_access_mode: "enabled",
    };
    const updatedDisabled: Project = {
      ...project,
      secrets_access_mode: "disabled",
    };
    const updatedDefault: Project = {
      ...project,
      secrets_access_mode: null,
    };
    vi.mocked(api.updateProjectSecretsAccess)
      .mockResolvedValueOnce(updatedEnabled)
      .mockResolvedValueOnce(updatedDisabled)
      .mockResolvedValueOnce(updatedDefault);

    render(
      <ProjectDetail
        project={project}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "Configuration" }));
    const select = screen.getByLabelText("Project secrets access override");
    expect(select).toHaveValue("");

    await user.selectOptions(select, "enabled");
    await waitFor(() => {
      expect(api.updateProjectSecretsAccess).toHaveBeenCalledWith(
        "p1",
        "enabled",
      );
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedEnabled);
    });

    await user.selectOptions(select, "disabled");
    await waitFor(() => {
      expect(api.updateProjectSecretsAccess).toHaveBeenCalledWith(
        "p1",
        "disabled",
      );
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedDisabled);
    });

    await user.selectOptions(select, "");
    await waitFor(() => {
      expect(api.updateProjectSecretsAccess).toHaveBeenCalledWith("p1", null);
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedDefault);
    });
  });

  it("supports per-project default Git worktree override using SearchableConfigSelect", async () => {
    const user = userEvent.setup();
    const onProjectUpdated = vi.fn();
    const updatedTrue: Project = {
      ...project,
      default_use_worktree: true,
    };
    const updatedFalse: Project = {
      ...project,
      default_use_worktree: false,
    };
    const updatedNull: Project = {
      ...project,
      default_use_worktree: null,
    };
    vi.mocked(api.updateProjectDefaultWorktree)
      .mockResolvedValueOnce(updatedTrue)
      .mockResolvedValueOnce(updatedFalse)
      .mockResolvedValueOnce(updatedNull);

    render(
      <ProjectDetail
        project={{ ...project, default_use_worktree: null }}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "Configuration" }));

    const trigger = screen.getByRole("button", {
      name: "Default Git Worktree for New Chats",
    });
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger).toHaveTextContent("Use global default");

    await user.click(trigger);
    await user.click(
      screen.getByRole("option", { name: "Always use Git worktree" }),
    );
    await waitFor(() => {
      expect(api.updateProjectDefaultWorktree).toHaveBeenCalledWith("p1", true);
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedTrue);
    });
    expect(trigger).toHaveTextContent("Always use Git worktree");

    await user.click(trigger);
    await user.click(
      screen.getByRole("option", { name: "Never use Git worktree" }),
    );
    await waitFor(() => {
      expect(api.updateProjectDefaultWorktree).toHaveBeenCalledWith(
        "p1",
        false,
      );
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedFalse);
    });
    expect(trigger).toHaveTextContent("Never use Git worktree");

    await user.click(trigger);
    await user.click(
      screen.getByRole("option", { name: "Use global default" }),
    );
    await waitFor(() => {
      expect(api.updateProjectDefaultWorktree).toHaveBeenCalledWith("p1", null);
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedNull);
    });
    expect(trigger).toHaveTextContent("Use global default");
  });

  it("renders, edits, saves, and clears worktreeBaseBranch in Project Settings", async () => {
    const user = userEvent.setup();
    const onProjectUpdated = vi.fn();
    const updatedDevelop: Project = {
      ...project,
      worktreeBaseBranch: "develop",
    };
    const updatedAuto: Project = {
      ...project,
      worktreeBaseBranch: null,
    };
    vi.mocked(api.updateProjectWorktreeBaseBranch)
      .mockResolvedValueOnce(updatedDevelop)
      .mockResolvedValueOnce(updatedAuto);

    render(
      <ProjectDetail
        project={{ ...project, worktreeBaseBranch: null }}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "Configuration" }));

    const input = screen.getByLabelText("Worktree Base Branch") as HTMLInputElement;
    expect(input).toHaveAttribute("placeholder", "Auto-detect (origin/HEAD)");
    expect(input.value).toBe("");

    await user.type(input, "  develop  ");
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(api.updateProjectWorktreeBaseBranch).toHaveBeenCalledWith(
        "p1",
        "develop",
      );
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedDevelop);
    });
    expect(input.value).toBe("develop");

    // Reset to Auto clears back to null
    const resetBtn = screen.getByRole("button", { name: "Reset to Auto" });
    await user.click(resetBtn);

    await waitFor(() => {
      expect(api.updateProjectWorktreeBaseBranch).toHaveBeenCalledWith(
        "p1",
        null,
      );
      expect(onProjectUpdated).toHaveBeenCalledWith(updatedAuto);
    });
    expect(input.value).toBe("");
  });

  it("preserves worktreeBaseBranch input value and shows error when save fails", async () => {
    const user = userEvent.setup();
    const onProjectUpdated = vi.fn();
    vi.mocked(api.updateProjectWorktreeBaseBranch).mockRejectedValueOnce(
      new Error("Invalid worktree base branch: branch name cannot start with '-'."),
    );

    render(
      <ProjectDetail
        project={{ ...project, worktreeBaseBranch: "develop" }}
        onProjectUpdated={onProjectUpdated}
        onProjectDeleted={vi.fn()}
        onSessionSelected={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "Configuration" }));

    const input = screen.getByLabelText("Worktree Base Branch") as HTMLInputElement;
    expect(input.value).toBe("develop");

    // Failed Reset to Auto should NOT prematurely clear input state
    await user.click(screen.getByRole("button", { name: "Reset to Auto" }));

    await waitFor(() => {
      expect(api.updateProjectWorktreeBaseBranch).toHaveBeenCalledWith(
        "p1",
        null,
      );
      expect(
        screen.getByText(/Invalid worktree base branch/i),
      ).toBeInTheDocument();
    });
    expect(input.value).toBe("develop");
    expect(onProjectUpdated).not.toHaveBeenCalled();
  });
});
