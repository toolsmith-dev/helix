import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import FirstRunWizardModal from "./FirstRunWizardModal";
import * as api from "../api";
import * as backend from "../backend";
import type { AgentConnection, DetectedAcpAgent, Project } from "../types";

vi.mock("../api", () => ({
  listAgentConnections: vi.fn(),
  detectInstalledAgents: vi.fn(),
  bulkCreateAgentConnections: vi.fn(),
  createAgentConnection: vi.fn(),
  updateAgentConnection: vi.fn(),
  setDefaultAgentConnection: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
  pickDirectory: vi.fn(),
  listAgentAuthMethods: vi.fn(),
  startAgentAuth: vi.fn(),
  submitAgentAuthResponse: vi.fn(),
  cancelAgentAuth: vi.fn(),
  listRemoteDirectory: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isLocalBackend: vi.fn(() => true),
    backendListen: vi.fn().mockResolvedValue(() => {}),
  };
});

const DETECTED_AGENTS: DetectedAcpAgent[] = [
  {
    presetId: "antigravity",
    label: "Antigravity",
    command: "agy",
    args: ["acp"],
    source: "binary",
    version: "1.4.0",
    alreadyConfigured: false,
    authHint: "Sign in with Google",
  },
  {
    presetId: "claude-code",
    label: "Claude Code",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
    source: "npx_companion",
    version: "2.1.0",
    alreadyConfigured: false,
    authHint: "Anthropic login",
  },
];

const CONFIGURED_AGENT: AgentConnection = {
  id: "agent-1",
  name: "Antigravity",
  transport: "stdio",
  config: JSON.stringify({ command: "agy", args: ["acp"] }),
  is_default: true,
  default_config_options: "{}",
  created_at: "2026-01-01T00:00:00Z",
};

describe("FirstRunWizardModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    vi.mocked(api.listAgentConnections).mockResolvedValue([]);
    vi.mocked(api.detectInstalledAgents).mockResolvedValue(DETECTED_AGENTS);
    vi.mocked(api.bulkCreateAgentConnections).mockImplementation(async (specs) =>
      specs.map((spec, idx) => ({
        id: `created-agent-${idx + 1}`,
        name: spec.name,
        transport: (spec.transport ?? "stdio") as AgentConnection["transport"],
        config: JSON.stringify({ command: spec.command, args: spec.args }),
        is_default: idx === 0,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      })),
    );
    vi.mocked(api.createAgentConnection).mockImplementation(
      async (name, transport, config) => ({
        id: `single-created-${name.toLowerCase().replace(/\s+/g, "-")}`,
        name,
        transport,
        config,
        is_default: false,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      }),
    );
    vi.mocked(api.setDefaultAgentConnection).mockResolvedValue(CONFIGURED_AGENT);
    vi.mocked(api.updateAgentConnection).mockResolvedValue(CONFIGURED_AGENT);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([]);
    vi.mocked(api.listAgentAuthMethods).mockResolvedValue([]);
    vi.mocked(api.pickDirectory).mockResolvedValue(null);
  });

  it("portals to document.body with backdrop below z-[100] and renders zero native select elements", async () => {
    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const backdrop = await screen.findByTestId("first-run-wizard-backdrop");
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.className).toContain("z-[60]");
    expect(backdrop.className).not.toContain("z-[100]");

    await waitFor(() => {
      expect(screen.getByTestId("wizard-connector-card-antigravity")).toBeInTheDocument();
    });

    // AGENTS.md rule: never use native HTML <select>
    expect(backdrop.querySelectorAll("select").length).toBe(0);
  });

  it("Step 1 detects local ACP connectors, supports toggling, Add key / Login, and default Captain agent & model selection", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentConnections).mockResolvedValue([CONFIGURED_AGENT]);
    vi.mocked(api.detectInstalledAgents).mockResolvedValue([
      { ...DETECTED_AGENTS[0], alreadyConfigured: true },
      DETECTED_AGENTS[1],
    ]);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-2.5-pro",
        options: [
          { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
          { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
        ],
      },
    ]);

    const onAgentsChanged = vi.fn();
    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onAgentsChanged={onAgentsChanged}
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    // Wait for connector cards & model probe
    const agyCard = await screen.findByTestId("wizard-connector-card-antigravity");
    const claudeCard = screen.getByTestId("wizard-connector-card-claude-code");
    expect(within(agyCard).getByText(/Detected/i)).toBeInTheDocument();
    expect(within(claudeCard).getByText(/Detected/i)).toBeInTheDocument();

    // Open Add key / Login on Antigravity (opens AgentAuthModal)
    await user.click(screen.getByTestId("wizard-auth-antigravity"));
    await waitFor(() => {
      expect(api.listAgentAuthMethods).toHaveBeenCalledWith("agent-1");
    });
    // Close AgentAuthModal
    const closeAuthButtons = screen.getAllByRole("button", { name: /close/i });
    await user.click(closeAuthButtons[closeAuthButtons.length - 1]);

    // Select model via SearchableConfigSelect
    const modelTrigger = await screen.findByRole("button", {
      name: "Default Captain model",
    });
    await user.click(modelTrigger);
    await user.click(screen.getByRole("option", { name: /Claude Sonnet 4/i }));

    // Toggle Claude Code off then back on to verify toggleability
    expect(claudeCard).toHaveAttribute("aria-checked", "true");
    await user.click(claudeCard);
    expect(claudeCard).toHaveAttribute("aria-checked", "false");
    await user.click(claudeCard);
    expect(claudeCard).toHaveAttribute("aria-checked", "true");

    // Advance to Step 2 — persists selected detected connectors, default agent, and default model
    await user.click(screen.getByTestId("wizard-next-button"));

    await waitFor(() => {
      expect(screen.getByTestId("wizard-step-2")).toBeInTheDocument();
    });
    expect(api.bulkCreateAgentConnections).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "Claude Code",
        transport: "stdio",
        command: "npx",
      }),
    ]);
    expect(api.setDefaultAgentConnection).toHaveBeenCalledWith("agent-1");
    expect(api.updateAgentConnection).toHaveBeenCalledWith(
      "agent-1",
      "Antigravity",
      "stdio",
      CONFIGURED_AGENT.config,
      JSON.stringify({ model: "claude-sonnet-4" }),
    );
    expect(onAgentsChanged).toHaveBeenCalled();
  });

  it("completes full 3-step flow with Advanced Mode and project folder picker", async () => {
    const user = userEvent.setup();
    vi.mocked(api.pickDirectory).mockResolvedValue("C:\\dev\\helix-demo");

    const createdProject: Project = {
      id: "proj-new-1",
      name: "helix-demo",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\helix-demo",
      default_agent_connection_id: "created-agent-1",
      default_config_options: "{}",
      permission_policy: "ask",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const onCreateProject = vi.fn().mockResolvedValue(createdProject);
    const onComplete = vi.fn();

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onCreateProject={onCreateProject}
        onComplete={onComplete}
        onSkip={vi.fn()}
      />,
    );

    // Step 1 -> Step 2
    await screen.findByTestId("wizard-connector-card-antigravity");
    await user.click(screen.getByTestId("wizard-next-button"));

    // Step 2: verify wireframes, copy, and switch to Advanced Mode
    await screen.findByTestId("wizard-step-2");
    expect(screen.getByTestId("wireframe-simple-mode")).toBeInTheDocument();
    expect(screen.getByTestId("wireframe-advanced-mode")).toBeInTheDocument();
    expect(
      screen.getByText(/Recommended for getting started/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/You can switch anytime from the top bar\./i),
    ).toBeInTheDocument();

    const simpleCard = screen.getByTestId("wizard-mode-simple");
    const advancedCard = screen.getByTestId("wizard-mode-advanced");
    expect(simpleCard).toHaveAttribute("aria-pressed", "true");
    await user.click(advancedCard);
    expect(advancedCard).toHaveAttribute("aria-pressed", "true");

    // Step 2 -> Step 3
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-3");

    // Pick folder & verify project name auto-fills and primary CTA updates
    await user.click(screen.getByTestId("wizard-browse-folder"));
    await waitFor(() => {
      expect(screen.getByLabelText("Repository folder")).toHaveValue(
        "C:\\dev\\helix-demo",
      );
    });
    expect(screen.getByLabelText("Project name")).toHaveValue("helix-demo");
    expect(screen.getByTestId("wizard-finish-button")).toHaveTextContent(
      "Add project & start",
    );
    expect(screen.getByTestId("wizard-finish-button")).toBeEnabled();

    // Finish
    await user.click(screen.getByTestId("wizard-finish-button"));

    await waitFor(() => {
      expect(onCreateProject).toHaveBeenCalledWith({
        name: "helix-demo",
        workingDir: "C:\\dev\\helix-demo",
        defaultAgentConnectionId: "created-agent-1",
      });
    });
    expect(onComplete).toHaveBeenCalledWith({
      uiMode: "advanced",
      defaultAgentConnectionId: "created-agent-1",
      defaultModel: null,
      createdProject,
      forceWorkspaceCaptain: false,
    });
  });

  it("supports 'Skip for now' on Step 3 without creating a project", async () => {
    const user = userEvent.setup();
    const onCreateProject = vi.fn();
    const onComplete = vi.fn();

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onCreateProject={onCreateProject}
        onComplete={onComplete}
        onSkip={vi.fn()}
      />,
    );

    await screen.findByTestId("wizard-connector-card-antigravity");
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-2");
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-3");

    expect(screen.getByTestId("wizard-finish-button")).toHaveTextContent(
      "Add project & start",
    );
    expect(screen.getByTestId("wizard-finish-button")).toBeDisabled();
    expect(screen.getByTestId("wizard-skip-project")).toHaveTextContent(
      "Skip for now",
    );

    await user.click(screen.getByTestId("wizard-skip-project"));

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledWith({
        uiMode: "simple",
        defaultAgentConnectionId: "created-agent-1",
        defaultModel: null,
        createdProject: null,
        forceWorkspaceCaptain: true,
      });
    });
    expect(onCreateProject).not.toHaveBeenCalled();
  });

  it("normalizes raw CLI version output when rendering detected connector cards", async () => {
    vi.mocked(api.detectInstalledAgents).mockResolvedValue([
      {
        presetId: "copilot",
        label: "GitHub Copilot CLI",
        command: "copilot",
        args: ["--acp"],
        source: "binary",
        version: "GitHub Copilot CLI 1.0.129.",
        alreadyConfigured: false,
        authHint: "GitHub Copilot login",
      },
    ]);

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const copilotCard = await screen.findByTestId(
      "wizard-connector-card-copilot",
    );
    expect(within(copilotCard).getByText("v1.0.129")).toBeInTheDocument();
    expect(
      within(copilotCard).queryByText(/vGitHub Copilot CLI/),
    ).not.toBeInTheDocument();
  });

  it("includes GitHub Copilot CLI in fallback connector cards when nothing is detected", async () => {
    vi.mocked(api.detectInstalledAgents).mockResolvedValue([]);

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const copilotCard = await screen.findByTestId(
      "wizard-connector-card-copilot",
    );
    expect(within(copilotCard).getByText("GitHub Copilot CLI")).toBeInTheDocument();
    expect(within(copilotCard).getByText("GitHub Copilot login")).toBeInTheDocument();
  });

  it("invokes onSkip when clicking Skip setup or pressing Escape", async () => {
    const user = userEvent.setup();
    const onSkip = vi.fn();

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onComplete={vi.fn()}
        onSkip={onSkip}
      />,
    );

    await screen.findByTestId("wizard-step-1");
    await user.click(screen.getByTestId("wizard-skip-button"));
    expect(onSkip).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onSkip).toHaveBeenCalledTimes(2);
  });

  it("renders the optional Import Existing Sessions CTA on Step 3 and triggers onOpenImportSessions", async () => {
    const user = userEvent.setup();
    const onOpenImportSessions = vi.fn();

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onOpenImportSessions={onOpenImportSessions}
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    await screen.findByTestId("wizard-connector-card-antigravity");
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-2");
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-3");

    expect(screen.getByTestId("wizard-import-sessions-card")).toBeInTheDocument();
    expect(screen.getByText("Import Existing Sessions")).toBeInTheDocument();
    const importBtn = screen.getByTestId("wizard-import-sessions-button");
    expect(importBtn).toHaveTextContent("Import Sessions…");

    await user.click(importBtn);
    expect(onOpenImportSessions).toHaveBeenCalledTimes(1);
  });

  it("uses compact stepper labels on narrow viewports, shorter mobile previews, and a stacked Step 3 mobile footer", async () => {
    const user = userEvent.setup();

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    await screen.findByTestId("wizard-connector-card-antigravity");
    const stepper = screen.getByLabelText("Setup steps");
    const fullAgents = within(stepper).getByText("Connect agents");
    expect(fullAgents.className).toContain("hidden sm:inline");
    const compactAgents = within(stepper).getByText("Agents");
    expect(compactAgents.className).toContain("sm:hidden");
    expect(compactAgents.className).not.toContain("truncate");
    expect(within(stepper).getByText("Mode")).toBeInTheDocument();
    expect(within(stepper).getByText("Project")).toBeInTheDocument();
    expect(
      screen.getByTestId("first-run-wizard-modal").className,
    ).toContain("max-h-[calc(100dvh-1.5rem)]");

    // Step 1 body reserves bottom breathing room above the sticky footer, and
    // the footer carries a theme-token top border + inset shadow scroll affordance.
    const wizardBody = screen.getByTestId("wizard-body");
    expect(wizardBody.className).toContain("pb-6");
    expect(wizardBody.className).toContain("sm:pb-7");
    const wizardFooter = screen.getByTestId("wizard-footer");
    expect(wizardFooter.className).toContain("border-t");
    expect(wizardFooter.className).toContain("border-border");
    expect(wizardFooter.className).toContain("shadow-inner");

    // Simulated scrollable body renders the bottom fade + "More options below"
    // cue above the sticky footer.
    Object.defineProperty(wizardBody, "scrollHeight", {
      configurable: true,
      value: 900,
    });
    Object.defineProperty(wizardBody, "clientHeight", {
      configurable: true,
      value: 500,
    });
    fireEvent.scroll(wizardBody);
    expect(screen.getByTestId("wizard-scroll-fade").className).toContain(
      "helix-scroll-fade-bottom",
    );
    expect(screen.getByTestId("wizard-scroll-cue")).toHaveTextContent(
      "More options below",
    );

    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-2");
    expect(
      screen.getByTestId("wireframe-simple-mode").getAttribute("class"),
    ).toContain("h-24 sm:h-auto");
    expect(
      screen.getByTestId("wireframe-advanced-mode").getAttribute("class"),
    ).toContain("h-24 sm:h-auto");

    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-3");

    const skip = screen.getByTestId("wizard-skip-project");
    const footer = skip.parentElement;
    expect(footer?.className).toContain("flex-wrap");
    expect(footer?.className).toContain("sm:flex-nowrap");
    expect(skip.className).toContain("order-3");
    expect(skip.className).toContain("sm:order-2");
    expect(skip).toHaveTextContent("Skip for now");
    expect(skip).toHaveAttribute(
      "title",
      "Skip and start in Workspace Captain",
    );
    expect(skip).toHaveAttribute("aria-describedby", "wizard-skip-hint");
    expect(screen.getByText(/Not ready to pick a repo/)).toHaveAttribute(
      "id",
      "wizard-skip-hint",
    );

    const finish = screen.getByTestId("wizard-finish-button");
    expect(finish.className).toContain("w-full");
    expect(finish.className).toContain("order-1");
    expect(finish.className).toContain("sm:order-3");
    expect(finish.className).toContain("sm:w-auto");

    const back = screen.getByTestId("wizard-back-button");
    expect(back.className).toContain("order-2");
    expect(back.className).toContain("sm:order-1");
  });
});
