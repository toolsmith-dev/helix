import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import ModelFallbackSettingsSection from "./ModelFallbackSettingsSection";
import { DEFAULT_SETTINGS, type AppSettings } from "../settings";
import type { AgentConnection } from "../types";
import * as api from "../api";

vi.mock("../api", () => ({
  listAgentConnections: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
}));

const MOCK_AGENTS: AgentConnection[] = [
  {
    id: "agent-1",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    default_config_options: "{}",
    is_default: false,
    created_at: "2026-01-01T00:00:00Z",
  },
];

describe("ModelFallbackSettingsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listAgentConnections).mockResolvedValue(MOCK_AGENTS);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "claude-opus-4-6",
        options: [
          { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
          { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
          { value: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
        ],
      },
    ]);
  });

  it("renders opt-in toggle off by default and disables trigger checkboxes until enabled", () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{ ...DEFAULT_SETTINGS }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    const toggle = screen.getByTestId("setting-auto-fallback-enabled");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("setting-auto-fallback-credits")).toBeDisabled();

    fireEvent.click(toggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      autoFallbackEnabled: true,
    });
  });

  it("allows toggling trigger categories when enabled", () => {
    const onUpdateSettings = vi.fn();
    const enabledSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      autoFallbackEnabled: true,
    };
    render(
      <ModelFallbackSettingsSection
        settings={enabledSettings}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    const rateLimitBox = screen.getByTestId("setting-auto-fallback-rate-limit");
    expect(rateLimitBox).not.toBeDisabled();
    expect(rateLimitBox).toBeChecked();

    fireEvent.click(rateLimitBox);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      autoFallbackOnRateLimit: false,
    });
  });

  it("opens add modal, probes agent models, and adds a fallback model to the chain", async () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{ ...DEFAULT_SETTINGS, autoFallbackEnabled: true }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    fireEvent.click(screen.getByTestId("add-fallback-model-btn"));
    expect(screen.getByTestId("add-fallback-model-modal")).toBeInTheDocument();

    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    const modelSelect = await screen.findByTestId("fallback-modal-model-select");
    fireEvent.click(modelSelect);
    fireEvent.click(await screen.findByText("Claude Sonnet 4.6"));
    fireEvent.click(screen.getByTestId("fallback-modal-save-btn"));

    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-1": [
          { agentConnectionId: "agent-1", modelId: "claude-sonnet-4-6" },
        ],
      },
    });
  });

  it("reorders and removes configured fallback models", () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: {
            "agent-1": [
              { agentConnectionId: "agent-1", modelId: "model-b" },
              { agentConnectionId: "agent-1", modelId: "model-c" },
            ],
          },
        }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    expect(screen.getByTestId("fallback-chain-agent-1")).toBeInTheDocument();
    const moveDownBtns = screen.getAllByRole("button", {
      name: /move fallback model down/i,
    });
    fireEvent.click(moveDownBtns[0]);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-1": [
          { agentConnectionId: "agent-1", modelId: "model-c" },
          { agentConnectionId: "agent-1", modelId: "model-b" },
        ],
      },
    });

    const removeBtns = screen.getAllByRole("button", {
      name: /remove fallback model/i,
    });
    fireEvent.click(removeBtns[0]);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-1": [
          { agentConnectionId: "agent-1", modelId: "model-c" },
        ],
      },
    });
  });
});
