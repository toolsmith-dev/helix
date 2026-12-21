import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import TeamworkSetupPanel from "./TeamworkSetupPanel";
import {
  buildDefaultTeamRoles,
  type TeamworkDraftConfig,
} from "./TeamworkComposerControl";
import type { WorkerNode, WorkerNodeProbeResult } from "../../types";

import * as api from "../../api";

const { probedOpts } = vi.hoisted(() => ({
  probedOpts: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "claude-opus-4-6",
      options: [
        { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
        { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ],
}));

vi.mock("../../api", () => ({
  probeAgentConfigOptions: vi.fn().mockResolvedValue(probedOpts),
  checkAgentSupportsMcpHttp: vi.fn().mockResolvedValue(true),
  generateTeamPreset: vi.fn(),
  probeWorkerNode: vi.fn(),
  probeWorkerAgentConfigOptions: vi.fn(),
  listProjectNodeMappings: vi.fn().mockResolvedValue([]),
}));

describe("TeamworkSetupPanel", () => {
  beforeEach(() => {
    vi.mocked(api.probeAgentConfigOptions).mockClear();
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue(probedOpts);
    vi.mocked(api.probeWorkerNode).mockReset();
    vi.mocked(api.probeWorkerAgentConfigOptions).mockReset();
    vi.mocked(api.listProjectNodeMappings).mockReset();
    vi.mocked(api.listProjectNodeMappings).mockResolvedValue([]);
  });
  it("renders inheritance labels, hides duplicate summary when expanded, shows token badge, and updates role options", async () => {
    const onChangeConfig = vi.fn();
    const roles = buildDefaultTeamRoles("a1");

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles,
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        onChangeConfig={onChangeConfig}
        presets={[]}
        agents={[
          {
            id: "a1",
            name: "Claude Code",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        defaultAgentId="a1"
        defaultAgentConfigOptions={probedOpts}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("complementary", { name: /team setup & guardrails/i }),
    ).toBeInTheDocument();

    // Roles start collapsed; open the Planner editor to reach its controls
    fireEvent.click(screen.getByLabelText("Configure Planner role"));

    // Explicit model inheritance & token multiplier badge
    expect(
      screen.getAllByText(/Inherits \(Claude Opus 4\.6\)/i).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getByText(/~4x–12x token usage · Max 2 retries/i),
    ).toBeInTheDocument();

    // Planner editor opens on click: instructions appear once (in the textarea), not duplicated in a <p>
    const plannerInstrMatches = screen.getAllByDisplayValue(
      roles[0].instructions,
    );
    expect(plannerInstrMatches).toHaveLength(1);

    const modelTrigger = await screen.findByRole("button", {
      name: "Model for Planner",
    });
    fireEvent.click(modelTrigger);
    const modelSearch = screen.getByLabelText("Filter model options");
    fireEvent.change(modelSearch, { target: { value: "sonnet" } });
    fireEvent.click(screen.getByRole("option", { name: /Claude Sonnet 4.6/i }));

    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({
            role: "planner",
            configOptions: expect.objectContaining({
              model: "claude-sonnet-4-6",
            }),
          }),
        ]),
      }),
    );

    fireEvent.click(screen.getByLabelText("Thinking level for Planner"));
    fireEvent.click(screen.getByRole("option", { name: "Thinking: High" }));
    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({
            role: "planner",
            configOptions: expect.objectContaining({ thought_level: "high" }),
          }),
        ]),
      }),
    );

    fireEvent.click(
      screen.getByRole("button", { name: /increase max parallel workers/i }),
    );
    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({ maxParallelWorkers: 4 }),
    );

    // Skip Planner role via Include in team / Skipped toggle
    expect(screen.getByText("Include in team")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("switch", { name: /include planner role in team/i }),
    );
    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({ role: "planner", enabled: false }),
        ]),
      }),
    );

    // Reorder Planner down via Move Planner down button
    fireEvent.click(
      screen.getByRole("button", { name: /move planner down/i }),
    );
    const lastCall =
      onChangeConfig.mock.calls[onChangeConfig.mock.calls.length - 1][0];
    expect(lastCall.roles[0].role).toBe("implementer");
    expect(lastCall.roles[1].role).toBe("planner");

    // Pointer-drag Planner grip handle onto Implementer card with ghost + drop indicator
    const roleCards = document.querySelectorAll<HTMLElement>("[data-role-idx]");
    expect(roleCards.length).toBeGreaterThanOrEqual(2);
    roleCards[0].getBoundingClientRect = () =>
      ({ top: 0, bottom: 50, left: 0, right: 280, width: 280, height: 50 }) as DOMRect;
    roleCards[1].getBoundingClientRect = () =>
      ({ top: 60, bottom: 110, left: 0, right: 280, width: 280, height: 50 }) as DOMRect;

    const dragHandle = screen.getByRole("button", {
      name: /drag to reorder planner/i,
    });
    fireEvent.pointerDown(dragHandle, { clientX: 20, clientY: 20 });
    expect(screen.getByTestId("role-drag-ghost")).toBeTruthy();

    fireEvent.pointerMove(window, { clientX: 40, clientY: 85 });
    expect(screen.getByTestId("role-drop-indicator")).toBeTruthy();

    fireEvent.pointerUp(window);
    expect(screen.queryByTestId("role-drag-ghost")).toBeNull();
    const dragReorderCall =
      onChangeConfig.mock.calls[onChangeConfig.mock.calls.length - 1][0];
    expect(dragReorderCall.roles[0].role).toBe("implementer");
    expect(dragReorderCall.roles[1].role).toBe("planner");
  });

  it("generates a domain team pipeline via Build with AI and supports saving as preset", async () => {
    const onChangeConfig = vi.fn();
    const onSavePreset = vi.fn().mockResolvedValue({
      id: "preset-game-1",
      name: "Game Dev Pipeline",
      description: "Pipeline for building a 2D game",
      project_id: "proj-1",
      roles_json: "[]",
      max_parallel_workers: 4,
      max_retries: 2,
      auto_run_plan: false,
      auto_approve_workers: false,
      is_default: false,
      created_at: "",
      updated_at: "",
    });

    vi.mocked(api.generateTeamPreset).mockResolvedValueOnce({
      name: "Game Dev Pipeline",
      description: "Pipeline for building a 2D game",
      maxParallelWorkers: 4,
      maxRetries: 2,
      autoRunPlan: false,
      autoApproveWorkers: false,
      roles: [
        {
          role: "planner",
          label: "Game Architect",
          agentConnectionId: "a1",
          configOptions: {},
          instructions: "Plan gameplay and QA milestones.",
          enabled: true,
        },
        {
          role: "gameplay_engineer",
          label: "Gameplay Engineer",
          agentConnectionId: "a1",
          configOptions: {},
          instructions: "Implement core game loop and physics.",
          enabled: true,
        },
        {
          role: "qa_playtester",
          label: "QA Playtester",
          agentConnectionId: "a1",
          configOptions: {},
          instructions: "Test gameplay scenarios and report bugs.",
          enabled: true,
        },
      ],
    });

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        onChangeConfig={onChangeConfig}
        presets={[]}
        agents={[
          {
            id: "a1",
            name: "Claude Code",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        projectId="proj-1"
        defaultAgentId="a1"
        defaultAgentConfigOptions={probedOpts}
        onSavePreset={onSavePreset}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /build team with ai/i }));
    const textarea = screen.getByLabelText(/describe what you are building/i);
    fireEvent.change(textarea, {
      target: { value: "I am building a 2D roguelike game" },
    });

    fireEvent.click(screen.getByRole("button", { name: /generate team/i }));

    await waitFor(() => {
      expect(api.generateTeamPreset).toHaveBeenCalledWith({
        description: "I am building a 2D roguelike game",
        projectId: "proj-1",
        agentConnectionId: "a1",
        currentConfig: expect.objectContaining({
          roles: expect.any(Array),
          maxParallelWorkers: 3,
          maxRetries: 2,
        }),
        currentPresetName: null,
      });
    });

    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        presetId: null,
        maxParallelWorkers: 4,
        maxRetries: 2,
        roles: expect.arrayContaining([
          expect.objectContaining({ role: "planner", label: "Game Architect" }),
          expect.objectContaining({
            role: "gameplay_engineer",
            label: "Gameplay Engineer",
          }),
          expect.objectContaining({
            role: "qa_playtester",
            label: "QA Playtester",
          }),
        ]),
      }),
    );

    expect(screen.getByText(/generated: game dev pipeline/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /save as preset/i }));
    await waitFor(() => {
      expect(onSavePreset).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Game Dev Pipeline",
          description: "Pipeline for building a 2D game",
          projectId: "proj-1",
        }),
        null,
      );
    });
  });

  it("displays an error alert when AI team generation fails", async () => {
    vi.mocked(api.generateTeamPreset).mockRejectedValueOnce(
      new Error("No agent configured"),
    );

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[]}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /build team with ai/i }));
    fireEvent.change(screen.getByLabelText(/describe what you are building/i), {
      target: { value: "Build a game" },
    });
    fireEvent.click(screen.getByRole("button", { name: /generate team/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("No agent configured");
    });
  });

  it("keeps all agents selectable in the role agent selector (including those bridged over stdio)", async () => {
    vi.mocked(api.checkAgentSupportsMcpHttp).mockImplementation(
      async (agentId) => agentId === "a1",
    );

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[
          {
            id: "a1",
            name: "Claude Code",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
          {
            id: "a2",
            name: "Antigravity",
            transport: "stdio",
            config: "{}",
            is_default: false,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        defaultAgentId="a1"
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText("Configure Planner role"));

    fireEvent.click(screen.getByLabelText("Agent for Planner"));

    const agyOption = screen.getByRole("option", {
      name: "Antigravity",
    }) as HTMLButtonElement;
    expect(agyOption).not.toBeDisabled();

    const supportedOption = screen.getByRole("option", {
      name: "Claude Code",
    }) as HTMLButtonElement;
    expect(supportedOption).not.toBeDisabled();
  });

  it("starts with all roles collapsed, opens a role editor on click, and overlays below xl", () => {
    const { container } = render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("a1"),
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[]}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByLabelText("Configure Planner role"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("Configure Implementer role"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("Configure Tester role"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("Configure Reviewer role"),
    ).toBeInTheDocument();
    expect(
      screen.queryByLabelText("Instructions for Reviewer"),
    ).toBeNull();

    fireEvent.click(screen.getByLabelText("Configure Reviewer role"));
    expect(
      screen.getByLabelText("Instructions for Reviewer"),
    ).toBeInTheDocument();

    const asideClass = container.querySelector("aside")?.className ?? "";
    expect(asideClass).toContain("fixed");
    expect(asideClass).toContain("md:absolute");
    expect(asideClass).toContain("xl:static");
  });

  it("toggles unlimited retries (-1) in guardrails", () => {
    const onChangeConfig = vi.fn();
    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles: [
            {
              role: "planner",
              label: "Planner",
              configOptions: {},
              instructions: "Plan",
              enabled: true,
            },
          ],
          maxParallelWorkers: 3,
          maxRetries: 10,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        onChangeConfig={onChangeConfig}
        presets={[]}
        agents={[]}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /toggle unlimited retries/i }));
    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({ maxRetries: -1 }),
    );
  });

  it("renders full-page mobile overlay classes and Back-to-chat button", () => {
    const onClose = vi.fn();
    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles: [
            {
              role: "planner",
              label: "Planner",
              configOptions: {},
              instructions: "Plan",
              enabled: true,
            },
          ],
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[]}
        onClose={onClose}
      />,
    );

    const aside = screen.getByRole("complementary", {
      name: "Team Setup & Guardrails",
    });
    expect(aside.className).toContain("fixed");
    expect(aside.className).toContain("inset-0");
    expect(aside.className).toContain("h-dvh");
    expect(aside.className).toContain("max-w-none");

    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("excludes hermes-gateway agents from role choices and warns when selected as default", () => {
    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles: buildDefaultTeamRoles("gw1"),
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: false,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[
          {
            id: "gw1",
            name: "Hermes Remote HTTP",
            transport: "hermes-gateway",
            config: '{"url":"http://192.168.1.189:8080"}',
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
          {
            id: "a1",
            name: "Claude Local",
            transport: "stdio",
            config: "{}",
            is_default: false,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        defaultAgentId="gw1"
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      /Hermes Remote HTTP Gateway does not support Teamwork MCP tools/i,
    );

    fireEvent.click(screen.getByLabelText("Configure Planner role"));
    fireEvent.click(screen.getByLabelText("Agent for Planner"));

    expect(
      screen.getByRole("option", { name: "Claude Local" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: "Hermes Remote HTTP" }),
    ).not.toBeInTheDocument();
  });

  it("allows selecting a remote Worker Node execution target for worker roles and shows target badge", () => {
    const onChangeConfig = vi.fn();
    const roles = buildDefaultTeamRoles("a1");
    roles[2] = { ...roles[2], targetNodeId: "node-linux" };

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles,
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        onChangeConfig={onChangeConfig}
        presets={[]}
        agents={[
          {
            id: "a1",
            name: "Claude Local",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        workerNodes={[
          {
            id: "node-linux",
            name: "Ubuntu Runner",
            kind: "remote_helix",
            url: "http://192.168.1.189:7878",
            hasToken: true,
            os: "linux",
            arch: "x86_64",
            version: "0.1.60",
            labels: ["linux"],
            defaultAgentConnectionId: null,
            configJson: "{}",
            enabled: true,
            createdAt: "",
            updatedAt: "",
          },
        ]}
        defaultAgentId="a1"
        onClose={vi.fn()}
      />,
    );

    // Collapsed Tester role displays the remote node badge
    expect(screen.getByTestId("role-target-badge")).toHaveTextContent(
      /Ubuntu Runner · linux/i,
    );

    // Expand Implementer role and assign it to Ubuntu Runner
    fireEvent.click(screen.getByLabelText("Configure Implementer role"));
    fireEvent.click(screen.getByLabelText("Execution target for Implementer"));
    fireEvent.click(
      screen.getByRole("option", { name: "Ubuntu Runner (linux/x86_64)" }),
    );

    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({
            role: "implementer",
            targetNodeId: "node-linux",
            agentConnectionId: null,
          }),
        ]),
      }),
    );
  });

  it("places Execution Target above Agent, Model, and Thinking for non-planner roles", () => {
    const roles = buildDefaultTeamRoles("a1");
    const workerNodes: WorkerNode[] = [
      {
        id: "node-linux",
        name: "Ubuntu Runner",
        kind: "remote_helix",
        url: "http://192.168.1.189:7878",
        hasToken: true,
        os: "linux",
        arch: "x86_64",
        version: "0.1.60",
        labels: ["linux"],
        defaultAgentConnectionId: null,
        configJson: "{}",
        enabled: true,
        createdAt: "",
        updatedAt: "",
      },
    ];

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles,
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[
          {
            id: "a1",
            name: "Claude Local",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        workerNodes={workerNodes}
        defaultAgentId="a1"
        defaultAgentConfigOptions={probedOpts}
        onClose={vi.fn()}
      />,
    );

    // Planner should not show Execution Target
    fireEvent.click(screen.getByLabelText("Configure Planner role"));
    expect(screen.queryByLabelText("Execution target for Planner")).toBeNull();

    // Implementer should show Execution Target strictly before Agent, Model, and Thinking
    fireEvent.click(screen.getByLabelText("Configure Implementer role"));
    const targetEl = screen.getByLabelText("Execution target for Implementer");
    const agentEl = screen.getByLabelText("Agent for Implementer");
    const modelEl = screen.getByLabelText("Model for Implementer");
    const thinkingEl = screen.getByLabelText("Thinking level for Implementer");

    expect(
      targetEl.compareDocumentPosition(agentEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      targetEl.compareDocumentPosition(modelEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      targetEl.compareDocumentPosition(thinkingEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("probes remote worker capabilities and remote agent config options (cached per node & node+agent) and passes mapped remoteWorkingDir", async () => {
    const linuxNode: WorkerNode = {
      id: "node-linux",
      name: "Ubuntu Runner",
      kind: "remote_helix",
      url: "http://192.168.1.189:7878",
      hasToken: true,
      os: "linux",
      arch: "x86_64",
      version: "0.1.60",
      labels: ["linux"],
      defaultAgentConnectionId: "rem-claude",
      configJson: "{}",
      enabled: true,
      createdAt: "",
      updatedAt: "",
    };

    vi.mocked(api.listProjectNodeMappings).mockResolvedValue([
      {
        id: "map-1",
        projectId: "proj-1",
        nodeId: "node-linux",
        remoteWorkingDir: "/srv/helix-repo",
        syncStrategy: "git_remote",
        remoteAgentConnectionId: null,
        createdAt: "",
        updatedAt: "",
      },
    ]);

    vi.mocked(api.probeWorkerNode).mockResolvedValue({
      node: linuxNode,
      online: true,
      capabilities: {
        os: "linux",
        arch: "x86_64",
        version: "0.1.60",
        gitAvailable: true,
        agents: [
          {
            id: "rem-claude",
            name: "Remote Claude",
            transport: "stdio",
            isDefault: true,
          },
          {
            id: "rem-codex",
            name: "Remote Codex",
            transport: "stdio",
            isDefault: false,
          },
        ],
      },
      error: null,
    });

    vi.mocked(api.probeWorkerAgentConfigOptions).mockImplementation(
      async (_nodeId, agentId) => {
        if (agentId === "rem-codex") {
          return [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gpt-5-codex",
              options: [
                { value: "gpt-5-codex", name: "GPT-5 Codex" },
                { value: "o4-mini", name: "o4-mini" },
              ],
            },
            {
              id: "effort",
              name: "Reasoning Effort",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "xhigh", name: "Extra High" },
              ],
            },
          ];
        }
        return [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "remote-opus",
            options: [
              { value: "remote-opus", name: "Remote Opus" },
              { value: "remote-sonnet", name: "Remote Sonnet" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ];
      },
    );

    const initialRoles = buildDefaultTeamRoles("local-a1");
    initialRoles[1] = {
      ...initialRoles[1],
      agentConnectionId: "local-a1",
      configOptions: {
        model: "claude-sonnet-4-6",
        thought_level: "high",
        custom_flag: "keep-me",
      },
    };

    let latestConfig: TeamworkDraftConfig = {
      presetId: null,
      roles: initialRoles,
      maxParallelWorkers: 3,
      maxRetries: 2,
      autoRunPlan: false,
      autoApproveWorkers: true,
    };

    function StatefulHarness() {
      const [cfg, setCfg] = useState<TeamworkDraftConfig>(latestConfig);
      return (
        <TeamworkSetupPanel
          config={cfg}
          onChangeConfig={(next) => {
            latestConfig = next;
            setCfg(next);
          }}
          presets={[]}
          agents={[
            {
              id: "local-a1",
              name: "Local Claude",
              transport: "stdio",
              config: "{}",
              is_default: true,
              default_config_options: "{}",
              created_at: "",
            },
          ]}
          workerNodes={[linuxNode]}
          projectId="proj-1"
          defaultAgentId="local-a1"
          defaultAgentConfigOptions={probedOpts}
          onClose={vi.fn()}
        />
      );
    }

    render(<StatefulHarness />);

    // Expand Implementer and switch Execution Target from Local -> Ubuntu Runner
    fireEvent.click(screen.getByLabelText("Configure Implementer role"));
    fireEvent.click(screen.getByLabelText("Execution target for Implementer"));
    fireEvent.click(
      screen.getByRole("option", { name: "Ubuntu Runner (linux/x86_64)" }),
    );

    // Incompatible local agent & model/thinking config options are cleared; unrelated keys stay
    expect(latestConfig.roles[1].targetNodeId).toBe("node-linux");
    expect(latestConfig.roles[1].agentConnectionId).toBeNull();
    expect(latestConfig.roles[1].configOptions).toEqual({
      custom_flag: "keep-me",
    });

    // Probed worker node & remote default agent config with remoteWorkingDir
    await waitFor(() => {
      expect(api.probeWorkerNode).toHaveBeenCalledTimes(1);
      expect(api.probeWorkerNode).toHaveBeenCalledWith("node-linux");
    });

    await waitFor(() => {
      expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledWith(
        "node-linux",
        "rem-claude",
        "/srv/helix-repo",
      );
    });

    // Remote Agent dropdown lists remote agents + "Worker default agent"
    fireEvent.click(screen.getByLabelText("Agent for Implementer"));
    expect(
      screen.getByRole("option", { name: "Worker default agent" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Remote Claude" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Remote Codex" }),
    ).toBeInTheDocument();

    // Select Remote Codex -> probes rem-codex config options
    fireEvent.click(screen.getByRole("option", { name: "Remote Codex" }));
    await waitFor(() => {
      expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledWith(
        "node-linux",
        "rem-codex",
        "/srv/helix-repo",
      );
    });

    // Model dropdown now shows Remote Codex models
    const modelTrigger = await screen.findByRole("button", {
      name: "Model for Implementer",
    });
    fireEvent.click(modelTrigger);
    fireEvent.click(screen.getByRole("option", { name: "o4-mini" }));
    expect(latestConfig.roles[1].configOptions?.model).toBe("o4-mini");

    // Thinking dropdown shows Remote Codex thinking levels
    fireEvent.click(screen.getByLabelText("Thinking level for Implementer"));
    fireEvent.click(screen.getByRole("option", { name: "Thinking: Extra High" }));
    expect(latestConfig.roles[1].configOptions?.effort).toBe("xhigh");

    // Assigning a second role (Tester) to the same remote node reuses cached probes (no duplicate calls)
    fireEvent.click(screen.getByLabelText("Configure Tester role"));
    fireEvent.click(screen.getByLabelText("Execution target for Tester"));
    fireEvent.click(
      screen.getByRole("option", { name: "Ubuntu Runner (linux/x86_64)" }),
    );
    await waitFor(() => {
      expect(latestConfig.roles[2].targetNodeId).toBe("node-linux");
    });
    expect(api.probeWorkerNode).toHaveBeenCalledTimes(1);
    expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledTimes(2);

    // Switching Implementer back to Local clears remote agentConnectionId and model/thinking options
    fireEvent.click(screen.getByLabelText("Configure Implementer role"));
    fireEvent.click(screen.getByLabelText("Execution target for Implementer"));
    fireEvent.click(
      screen.getByRole("option", { name: "Execution Target: Local" }),
    );
    expect(latestConfig.roles[1].targetNodeId).toBeNull();
    expect(latestConfig.roles[1].agentConnectionId).toBeNull();
    expect(latestConfig.roles[1].configOptions).toEqual({
      custom_flag: "keep-me",
    });
  });

  it("skips live probing for container_profile nodes and falls back to Worker default agent + manual model input", async () => {
    const containerNode: WorkerNode = {
      id: "node-docker",
      name: "Docker Sandbox",
      kind: "container_profile",
      url: "",
      hasToken: false,
      os: "linux",
      arch: "x86_64",
      version: null,
      labels: ["docker"],
      defaultAgentConnectionId: null,
      configJson: '{"runtime":"docker","image":"helix-worker:latest"}',
      enabled: true,
      createdAt: "",
      updatedAt: "",
    };

    const roles = buildDefaultTeamRoles("a1");
    roles[1] = {
      ...roles[1],
      targetNodeId: "node-docker",
      agentConnectionId: null,
      configOptions: {},
    };

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles,
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[
          {
            id: "a1",
            name: "Local Claude",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        workerNodes={[containerNode]}
        defaultAgentId="a1"
        defaultAgentConfigOptions={probedOpts}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText("Configure Implementer role"));

    expect(api.probeWorkerNode).not.toHaveBeenCalled();
    expect(api.probeWorkerAgentConfigOptions).not.toHaveBeenCalled();
    expect(screen.getByTestId("remote-container-note")).toBeInTheDocument();
    expect(screen.getByLabelText("Agent for Implementer")).toHaveTextContent(
      "Worker default agent",
    );
    // Manual text input for model (not a select button)
    const modelInput = screen.getByLabelText("Model for Implementer");
    expect(modelInput.tagName).toBe("INPUT");
  });

  it("shows loading and offline/error feedback cleanly when probing an ssh_remote or remote_helix worker", async () => {
    const sshNode: WorkerNode = {
      id: "node-ssh",
      name: "Mac Mini SSH",
      kind: "ssh_remote",
      url: "",
      hasToken: false,
      os: "macos",
      arch: "arm64",
      version: null,
      labels: ["macos"],
      defaultAgentConnectionId: null,
      configJson: '{"destination":"dev@mac-mini"}',
      enabled: true,
      createdAt: "",
      updatedAt: "",
    };

    let resolveProbe!: (val: WorkerNodeProbeResult) => void;
    vi.mocked(api.probeWorkerNode).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve as (val: WorkerNodeProbeResult) => void;
        }),
    );

    const roles = buildDefaultTeamRoles("a1");
    roles[1] = {
      ...roles[1],
      targetNodeId: "node-ssh",
      agentConnectionId: null,
      configOptions: {},
    };

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles,
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        onChangeConfig={vi.fn()}
        presets={[]}
        agents={[
          {
            id: "a1",
            name: "Local Claude",
            transport: "stdio",
            config: "{}",
            is_default: true,
            default_config_options: "{}",
            created_at: "",
          },
        ]}
        workerNodes={[sshNode]}
        defaultAgentId="a1"
        defaultAgentConfigOptions={probedOpts}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText("Configure Implementer role"));

    // Loading state while probeWorkerNode is pending
    expect(screen.getByTestId("remote-node-probing")).toHaveTextContent(
      /probing worker node capabilities/i,
    );

    // Resolve as offline
    resolveProbe({
      node: sshNode,
      online: false,
      capabilities: null,
      error: "Connection refused",
    });

    await waitFor(() => {
      expect(screen.getByTestId("remote-node-probe-error")).toHaveTextContent(
        /connection refused/i,
      );
    });
    expect(api.probeWorkerAgentConfigOptions).not.toHaveBeenCalled();

    // Clicking Retry re-triggers probeWorkerNode
    vi.mocked(api.probeWorkerNode).mockResolvedValueOnce({
      node: sshNode,
      online: true,
      capabilities: {
        os: "macos",
        arch: "arm64",
        version: "0.1.60",
        gitAvailable: true,
        agents: [
          {
            id: "mac-claude",
            name: "Mac Claude",
            transport: "stdio",
            isDefault: true,
          },
        ],
      },
      error: null,
    });
    vi.mocked(api.probeWorkerAgentConfigOptions).mockResolvedValueOnce([]);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(api.probeWorkerNode).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("remote-node-probe-error")).toBeNull();
    });
  });

  it("clears incompatible agentConnectionId and model/thinking options when switching between two remote nodes", () => {
    const onChangeConfig = vi.fn();
    const roles = buildDefaultTeamRoles("a1");
    roles[1] = {
      ...roles[1],
      targetNodeId: "node-linux",
      agentConnectionId: "rem-linux-agent",
      configOptions: {
        model: "linux-model-1",
        thought_level: "high",
        effort: "high",
        keep_key: "preserved",
      },
    };

    const workerNodes: WorkerNode[] = [
      {
        id: "node-linux",
        name: "Linux Runner",
        kind: "remote_helix",
        url: "http://10.0.0.1:7878",
        hasToken: true,
        os: "linux",
        arch: "x86_64",
        version: "0.1.60",
        labels: [],
        defaultAgentConnectionId: null,
        configJson: "{}",
        enabled: true,
        createdAt: "",
        updatedAt: "",
      },
      {
        id: "node-mac",
        name: "Mac Runner",
        kind: "ssh_remote",
        url: "",
        hasToken: false,
        os: "macos",
        arch: "arm64",
        version: "0.1.60",
        labels: [],
        defaultAgentConnectionId: null,
        configJson: '{"destination":"dev@mac"}',
        enabled: true,
        createdAt: "",
        updatedAt: "",
      },
    ];

    vi.mocked(api.probeWorkerNode).mockResolvedValue({
      node: workerNodes[0],
      online: true,
      capabilities: {
        os: "linux",
        arch: "x86_64",
        version: "0.1.60",
        gitAvailable: true,
        agents: [],
      },
      error: null,
    });

    render(
      <TeamworkSetupPanel
        config={{
          presetId: null,
          roles,
          maxParallelWorkers: 3,
          maxRetries: 2,
          autoRunPlan: false,
          autoApproveWorkers: true,
        }}
        onChangeConfig={onChangeConfig}
        presets={[]}
        agents={[]}
        workerNodes={workerNodes}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByLabelText("Configure Implementer role"));
    fireEvent.click(screen.getByLabelText("Execution target for Implementer"));
    fireEvent.click(
      screen.getByRole("option", { name: "Mac Runner (macos/arm64)" }),
    );

    expect(onChangeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        roles: expect.arrayContaining([
          expect.objectContaining({
            role: "implementer",
            targetNodeId: "node-mac",
            agentConnectionId: null,
            configOptions: { keep_key: "preserved" },
          }),
        ]),
      }),
    );
  });

  it("displays workflow summary badge, opens TeamWorkflowDesignerModal, saves workflow, and supports export & import", async () => {
    const roles = buildDefaultTeamRoles("a1");
    const onSavePreset = vi.fn().mockResolvedValue({
      id: "preset-new",
      name: "Workflow Team",
      description: "",
      project_id: null,
      roles_json: JSON.stringify(roles),
      max_parallel_workers: 3,
      max_retries: 2,
      auto_run_plan: false,
      auto_approve_workers: true,
      workflow_mode: "direct",
      workflow_json: null,
      is_default: false,
      created_at: "",
      updated_at: "",
    });
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    function Harness() {
      const [cfg, setCfg] = useState<TeamworkDraftConfig>({
        presetId: null,
        roles,
        maxParallelWorkers: 3,
        maxRetries: 2,
        autoRunPlan: false,
        autoApproveWorkers: true,
        workflowMode: "dynamic",
        workflow: null,
      });
      return (
        <TeamworkSetupPanel
          config={cfg}
          onChangeConfig={setCfg}
          presets={[]}
          agents={[
            {
              id: "a1",
              name: "Claude Code",
              transport: "stdio",
              config: "{}",
              is_default: true,
              default_config_options: "{}",
              created_at: "",
            },
          ]}
          defaultAgentId="a1"
          onSavePreset={onSavePreset}
          onClose={vi.fn()}
        />
      );
    }

    render(<Harness />);

    const summaryBadge = screen.getByTestId("workflow-summary-badge");
    expect(summaryBadge).toHaveTextContent(/Dynamic/i);

    // Launch Visual Workflow Designer
    fireEvent.click(screen.getByRole("button", { name: /Design Workflow/i }));
    expect(
      screen.getByRole("dialog", { name: /Visual Workflow Designer/i }),
    ).toBeInTheDocument();

    // Apply Linear Pipeline template and save
    const leftPane = screen.getByRole("complementary", {
      name: /Role Palette and Starter Templates/i,
    });
    fireEvent.click(
      leftPane.querySelector("button:has(div)")
        ? screen.getAllByRole("button", { name: /Linear Pipeline/i })[0]
        : screen.getByRole("button", { name: /Linear Pipeline/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Save Workflow/i }));

    // Summary badge now reflects Direct Run + 4 steps + 3 edges
    await waitFor(() => {
      expect(screen.getByTestId("workflow-summary-badge")).toHaveTextContent(
        /Direct Run/i,
      );
      expect(screen.getByTestId("workflow-summary-badge")).toHaveTextContent(
        /4 steps · 3 edges/i,
      );
    });

    // Copy JSON exports portable v1 payload including workflowMode & workflow
    fireEvent.click(
      screen.getByRole("button", { name: /Copy team JSON to clipboard/i }),
    );
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledTimes(1);
    });
    const exported = JSON.parse(writeTextMock.mock.calls[0][0]);
    expect(exported.schemaVersion).toBe(1);
    expect(exported.team.workflowMode).toBe("direct");
    expect(exported.team.workflow.nodes).toHaveLength(4);

    // Save Preset passes workflowMode & workflow
    fireEvent.click(screen.getByRole("button", { name: /Save Preset/i }));
    fireEvent.change(screen.getByPlaceholderText("Preset name..."), {
      target: { value: "Workflow Team" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => {
      expect(onSavePreset).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Workflow Team",
          workflowMode: "direct",
          workflow: expect.objectContaining({
            nodes: expect.arrayContaining([
              expect.objectContaining({ nodeKey: "S1" }),
            ]),
          }),
        }),
        null,
      );
    });

    // Import button launches TeamImportModal
    fireEvent.click(screen.getByRole("button", { name: /Import team JSON/i }));
    expect(
      screen.getByRole("dialog", { name: /Import Team Configuration/i }),
    ).toBeInTheDocument();
  });
});
