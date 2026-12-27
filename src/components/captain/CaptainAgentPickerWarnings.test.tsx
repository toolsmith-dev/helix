import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import UnifiedModelPicker from "../UnifiedModelPicker";
import FirstRunWizardModal from "../FirstRunWizardModal";
import * as api from "../../api";
import * as backend from "../../backend";
import type { AgentConnection } from "../../types";

vi.mock("../../api", () => ({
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

vi.mock("../../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../backend")>();
  return {
    ...actual,
    isLocalBackend: vi.fn(() => true),
    backendListen: vi.fn().mockResolvedValue(() => {}),
  };
});

const CLAUDE_AGENT: AgentConnection = {
  id: "agent-claude",
  name: "Claude Code",
  transport: "stdio",
  config: JSON.stringify({
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
  }),
  is_default: true,
  default_config_options: "{}",
  created_at: "2026-01-01T00:00:00Z",
};

const DEVIN_CLOUD_AGENT: AgentConnection = {
  id: "agent-devin-cloud",
  name: "Devin Cloud",
  transport: "devin-cloud",
  config: JSON.stringify({ token: "tok", orgId: "org-1" }),
  is_default: false,
  default_config_options: "{}",
  created_at: "2026-01-01T00:00:00Z",
};

const HERMES_LOCAL_AGENT: AgentConnection = {
  id: "agent-hermes-local",
  name: "Hermes (Local)",
  transport: "stdio",
  config: JSON.stringify({ command: "hermes", args: ["acp"] }),
  is_default: false,
  default_config_options: "{}",
  created_at: "2026-01-01T00:00:00Z",
};

const HERMES_SSH_AGENT: AgentConnection = {
  id: "agent-hermes-ssh",
  name: "Hermes (Remote SSH)",
  transport: "stdio",
  config: JSON.stringify({
    command: "ssh",
    args: ["-T", "dev@remote", "hermes", "acp"],
  }),
  is_default: false,
  default_config_options: "{}",
  created_at: "2026-01-01T00:00:00Z",
};

describe("Captain agent picker compatibility warnings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    vi.mocked(api.detectInstalledAgents).mockResolvedValue([]);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([]);
    vi.mocked(api.listAgentAuthMethods).mockResolvedValue([]);
  });

  it("shows non-blocking remote MCP warning in UnifiedModelPicker for Captain sessions only", () => {
    const { rerender } = render(
      <UnifiedModelPicker
        agents={[CLAUDE_AGENT, DEVIN_CLOUD_AGENT, HERMES_LOCAL_AGENT]}
        selectedAgentId={DEVIN_CLOUD_AGENT.id}
        configOptions={[]}
        open={true}
        isCaptainSession={true}
        onOpenChange={vi.fn()}
        onSelectAgent={vi.fn()}
        onChangeConfigOption={vi.fn()}
        onManageAgents={vi.fn()}
      />,
    );

    expect(
      screen.getByTestId("captain-agent-warning-indicator"),
    ).toBeInTheDocument();
    const banner = screen.getByTestId("captain-agent-compatibility-warning");
    expect(banner).toHaveAttribute("data-warning-code", "remote_mcp_unavailable");
    expect(banner).toHaveTextContent("No local MCP");
    expect(banner).toHaveTextContent("captain_post_message");

    // Non-Captain sessions do not show Captain compatibility warnings
    rerender(
      <UnifiedModelPicker
        agents={[CLAUDE_AGENT, DEVIN_CLOUD_AGENT, HERMES_LOCAL_AGENT]}
        selectedAgentId={DEVIN_CLOUD_AGENT.id}
        configOptions={[]}
        open={true}
        isCaptainSession={false}
        onOpenChange={vi.fn()}
        onSelectAgent={vi.fn()}
        onChangeConfigOption={vi.fn()}
        onManageAgents={vi.fn()}
      />,
    );
    expect(
      screen.queryByTestId("captain-agent-warning-indicator"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-agent-compatibility-warning"),
    ).not.toBeInTheDocument();
  });

  it("shows partial shell guardrail warning for Hermes ACP in Captain UnifiedModelPicker", () => {
    render(
      <UnifiedModelPicker
        agents={[CLAUDE_AGENT, HERMES_LOCAL_AGENT]}
        selectedAgentId={HERMES_LOCAL_AGENT.id}
        configOptions={[]}
        open={true}
        isCaptainSession={true}
        onOpenChange={vi.fn()}
        onSelectAgent={vi.fn()}
        onChangeConfigOption={vi.fn()}
        onManageAgents={vi.fn()}
      />,
    );

    const banner = screen.getByTestId("captain-agent-compatibility-warning");
    expect(banner).toHaveAttribute(
      "data-warning-code",
      "hermes_partial_guardrail",
    );
    expect(banner).toHaveTextContent("Partial guardrail");
    expect(banner).toHaveTextContent("request_permission");
  });

  it("shows non-blocking warning in FirstRunWizardModal when selecting Hermes SSH or Hermes ACP as Default Captain agent", async () => {
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      { ...HERMES_SSH_AGENT, is_default: true },
      HERMES_LOCAL_AGENT,
      CLAUDE_AGENT,
    ]);

    render(
      <FirstRunWizardModal
        initialUiMode="simple"
        onComplete={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const warning = await screen.findByTestId("wizard-captain-agent-warning");
    expect(warning).toHaveAttribute("data-warning-code", "remote_mcp_unavailable");
    expect(warning).toHaveTextContent("No local MCP");

    // Non-blocking: Next button remains enabled
    const nextBtn = screen.getByRole("button", { name: /continue|next/i });
    expect(nextBtn).not.toBeDisabled();

    // Switching to Claude Code clears the warning
    const selectTrigger = screen.getByRole("button", {
      name: /default captain agent/i,
    });
    fireEvent.click(selectTrigger);
    const claudeOption = await screen.findByRole("option", {
      name: /claude code/i,
    });
    fireEvent.click(claudeOption);

    await waitFor(() => {
      expect(
        screen.queryByTestId("wizard-captain-agent-warning"),
      ).not.toBeInTheDocument();
    });
  });
});
