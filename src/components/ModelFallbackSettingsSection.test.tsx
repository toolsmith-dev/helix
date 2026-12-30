import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import ModelFallbackSettingsSection from "./ModelFallbackSettingsSection";
import {
  DEFAULT_SETTINGS,
  sanitizeSettings,
  type AppSettings,
} from "../settings";
import type { AgentConnection } from "../types";
import * as api from "../api";

vi.mock("../api", () => ({
  listAgentConnections: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
}));

const MOCK_AGENTS: AgentConnection[] = [
  {
    id: "agent-1",
    name: "Antigravity",
    transport: "stdio",
    config: "{}",
    default_config_options: "{}",
    is_default: true,
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "agent-2",
    name: "OMP",
    transport: "stdio",
    config: "{}",
    default_config_options: "{}",
    is_default: false,
    created_at: "2026-01-01T00:00:00Z",
  },
];

const DEFAULT_AGENT_MODELS = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: "claude-opus-4-6",
    options: [
      { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
      { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      { value: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    ],
  },
];

const OMP_AGENT_MODELS = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: "homelab/auto",
    options: [
      { value: "homelab/auto", name: "Homelab Auto" },
      { value: "openrouter/free", name: "OpenRouter Free" },
    ],
  },
];

function mockAgentModels() {
  vi.mocked(api.probeAgentConfigOptions).mockImplementation(async (agentId) =>
    agentId === "agent-2" ? OMP_AGENT_MODELS : DEFAULT_AGENT_MODELS,
  );
}

async function openModalAndSelectDefaultModel() {
  fireEvent.click(screen.getByTestId("add-fallback-model-btn"));
  const modelSelect = await screen.findByTestId("fallback-modal-model-select");
  fireEvent.click(modelSelect);
  fireEvent.click(await screen.findByText("Claude Sonnet 4.6"));
}

describe("ModelFallbackSettingsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listAgentConnections).mockResolvedValue(MOCK_AGENTS);
    mockAgentModels();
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

  it("mentions model unavailable in the provider-unavailable trigger copy", () => {
    render(
      <ModelFallbackSettingsSection
        settings={{ ...DEFAULT_SETTINGS }}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );

    const providerTrigger = screen.getByTestId(
      "setting-auto-fallback-provider-unavailable",
    );
    expect(providerTrigger).toBeInTheDocument();
    expect(
      screen.getByText(/provider or model unavailable/i),
    ).toBeInTheDocument();
  });

  it("allows toggling trigger categories when enabled", () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{ ...DEFAULT_SETTINGS, autoFallbackEnabled: true }}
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

  it("opens the add modal with source and target agents defaulting to the same agent and adds a same-agent target", async () => {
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
    expect(
      screen.getByTestId("fallback-modal-source-agent-select"),
    ).toHaveTextContent("Antigravity");
    expect(
      screen.getByTestId("fallback-modal-agent-select"),
    ).toHaveTextContent("Antigravity");

    const modelSelect = await screen.findByTestId("fallback-modal-model-select");
    fireEvent.click(modelSelect);
    fireEvent.click(await screen.findByText("Claude Sonnet 4.6"));
    fireEvent.click(screen.getByTestId("fallback-modal-save-btn"));

    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-1": [
          { agentConnectionId: "agent-1", modelId: "claude-sonnet-4-6" },
        ],
      },
    });
    expect(
      screen.queryByTestId("fallback-auto-enabled-notice"),
    ).not.toBeInTheDocument();
  });

  it("writes a cross-agent target under the source chain key and never into the target agent's chain", async () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{ ...DEFAULT_SETTINGS, autoFallbackEnabled: true }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    fireEvent.click(screen.getByTestId("add-fallback-model-btn"));
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    fireEvent.click(screen.getByTestId("fallback-modal-agent-select"));
    fireEvent.click(screen.getByRole("option", { name: /OMP/ }));

    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-2");
    });
    const modelSelect = await screen.findByTestId("fallback-modal-model-select");
    fireEvent.click(modelSelect);
    fireEvent.click(await screen.findByRole("option", { name: /Homelab Auto/ }));
    fireEvent.click(screen.getByTestId("fallback-modal-save-btn"));

    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-1": [
          { agentConnectionId: "agent-2", modelId: "homelab/auto" },
        ],
      },
    });
    const patch = onUpdateSettings.mock.calls[0][0] as Partial<AppSettings>;
    expect(patch.agentFallbackModels?.["agent-2"]).toBeUndefined();
  });

  it("keeps the target agent in sync with the source until the user picks a different target", async () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{ ...DEFAULT_SETTINGS, autoFallbackEnabled: true }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    fireEvent.click(screen.getByTestId("add-fallback-model-btn"));
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    fireEvent.click(screen.getByTestId("fallback-modal-source-agent-select"));
    fireEvent.click(screen.getByRole("option", { name: /OMP/ }));
    expect(
      screen.getByTestId("fallback-modal-agent-select"),
    ).toHaveTextContent("OMP");

    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-2");
    });
    const modelSelect = await screen.findByTestId("fallback-modal-model-select");
    fireEvent.click(modelSelect);
    fireEvent.click(await screen.findByRole("option", { name: /Homelab Auto/ }));
    fireEvent.click(screen.getByTestId("fallback-modal-save-btn"));

    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-2": [
          { agentConnectionId: "agent-2", modelId: "homelab/auto" },
        ],
      },
    });
  });

  it("auto-enables automatic fallback in the same update and shows a dismissible notice when adding while disabled", async () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{ ...DEFAULT_SETTINGS, autoFallbackEnabled: false }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    await openModalAndSelectDefaultModel();
    fireEvent.click(screen.getByTestId("fallback-modal-save-btn"));

    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-1": [
          { agentConnectionId: "agent-1", modelId: "claude-sonnet-4-6" },
        ],
      },
      autoFallbackEnabled: true,
    });

    const notice = screen.getByTestId("fallback-auto-enabled-notice");
    expect(notice).toHaveTextContent(
      "Automatic fallback was turned on so this chain can run.",
    );
    fireEvent.click(screen.getByRole("button", { name: /dismiss notice/i }));
    expect(
      screen.queryByTestId("fallback-auto-enabled-notice"),
    ).not.toBeInTheDocument();
  });

  it("shows Active/Inert chain status with localized reasons", () => {
    const chain: AppSettings["agentFallbackModels"] = {
      "agent-1": [{ agentConnectionId: "agent-2", modelId: "homelab/auto" }],
    };
    const { rerender } = render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: chain,
        }}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );

    expect(
      screen.getByTestId("fallback-chain-status-agent-1"),
    ).toHaveTextContent("Active");

    rerender(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: false,
          agentFallbackModels: chain,
        }}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );
    expect(
      screen.getByTestId("fallback-chain-status-agent-1"),
    ).toHaveTextContent("Inert — automatic fallback is off");

    rerender(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          autoFallbackOnCredits: false,
          autoFallbackOnRateLimit: false,
          autoFallbackOnProviderUnavailable: false,
          autoFallbackOnAuth: false,
          agentFallbackModels: chain,
        }}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );
    expect(
      screen.getByTestId("fallback-chain-status-agent-1"),
    ).toHaveTextContent("Inert — no failure triggers enabled");

    rerender(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: chain,
        }}
        onUpdateSettings={vi.fn()}
        agents={[]}
      />,
    );
    expect(
      screen.getByTestId("fallback-chain-status-agent-1"),
    ).toHaveTextContent("Inert — source agent is unavailable");
  });

  it("renders source-to-target chain headings, target agent names, unknown target labels, and missing-target warnings", () => {
    render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: {
            "agent-1": [
              { agentConnectionId: "ghost-agent", modelId: "ghost-model" },
              { agentConnectionId: "agent-2", modelId: "homelab/auto" },
            ],
          },
        }}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );

    const chain = screen.getByTestId("fallback-chain-agent-1");
    expect(chain).toHaveTextContent(
      "When sessions on Antigravity fail, fall back to:",
    );
    expect(screen.getByTestId("fallback-target-agent-agent-1-0")).toHaveTextContent(
      "Unknown agent (ghost-agent)",
    );
    expect(screen.getByTestId("fallback-target-agent-agent-1-1")).toHaveTextContent(
      "OMP",
    );
    expect(screen.getByTestId("fallback-target-agent-1-1")).toHaveTextContent(
      "homelab/auto",
    );
    const warning = screen.getByTestId(
      "fallback-chain-missing-target-agent-1",
    );
    expect(warning).toHaveTextContent("ghost-agent");
  });

  it("renders legacy string-array settings migrated on read as same-agent targets", () => {
    const migrated = sanitizeSettings({
      ...DEFAULT_SETTINGS,
      autoFallbackEnabled: true,
      agentFallbackModels: {
        "agent-1": ["claude-sonnet-4-6"],
      },
    });
    expect(migrated.agentFallbackModels).toEqual({
      "agent-1": [
        { agentConnectionId: "agent-1", modelId: "claude-sonnet-4-6" },
      ],
    });

    render(
      <ModelFallbackSettingsSection
        settings={migrated}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );

    expect(screen.getByTestId("fallback-chain-agent-1")).toHaveTextContent(
      "When sessions on Antigravity fail, fall back to:",
    );
    expect(screen.getByTestId("fallback-target-agent-agent-1-0")).toHaveTextContent(
      "Antigravity",
    );
    expect(screen.getByTestId("fallback-target-agent-1-0")).toHaveTextContent(
      "claude-sonnet-4-6",
    );
    expect(screen.getByTestId("fallback-chain-status-agent-1")).toHaveTextContent(
      "Active",
    );
  });

  it("dedupes existing source/target/model targets instead of saving a duplicate", async () => {
    const onUpdateSettings = vi.fn();
    vi.mocked(api.probeAgentConfigOptions).mockRejectedValue(
      new Error("probe failed"),
    );
    render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: {
            "agent-1": [
              { agentConnectionId: "agent-2", modelId: "homelab/auto" },
            ],
          },
        }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    fireEvent.click(screen.getByTestId("fallback-chain-add-agent-1"));
    const sourceSelect = screen.getByTestId(
      "fallback-modal-source-agent-select",
    );
    expect(sourceSelect).toHaveTextContent("Antigravity");
    fireEvent.click(screen.getByTestId("fallback-modal-agent-select"));
    fireEvent.click(screen.getByRole("option", { name: /OMP/ }));

    const input = await screen.findByTestId("fallback-modal-model-input");
    fireEvent.change(input, { target: { value: "homelab/auto" } });
    fireEvent.click(screen.getByTestId("fallback-modal-save-btn"));

    expect(onUpdateSettings).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("fallback-auto-enabled-notice"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("add-fallback-model-modal"),
    ).not.toBeInTheDocument();
  });

  it("disables already-configured target models in the modal model picker", async () => {
    render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: {
            "agent-1": [
              { agentConnectionId: "agent-2", modelId: "homelab/auto" },
            ],
          },
        }}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );

    fireEvent.click(screen.getByTestId("fallback-chain-add-agent-1"));
    fireEvent.click(screen.getByTestId("fallback-modal-agent-select"));
    fireEvent.click(screen.getByRole("option", { name: /OMP/ }));
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-2");
    });

    const modelSelect = await screen.findByTestId("fallback-modal-model-select");
    fireEvent.click(modelSelect);
    const existingOption = await screen.findByRole("option", {
      name: /Homelab Auto/,
    });
    expect(existingOption).toBeDisabled();
    const freshOption = screen.getByRole("option", {
      name: /OpenRouter Free/,
    });
    expect(freshOption).not.toBeDisabled();
  });

  it("reorders and removes configured fallback targets", () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: {
            "agent-1": [
              { agentConnectionId: "agent-2", modelId: "model-b" },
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
      name: /move fallback target down/i,
    });
    fireEvent.click(moveDownBtns[0]);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {
        "agent-1": [
          { agentConnectionId: "agent-1", modelId: "model-c" },
          { agentConnectionId: "agent-2", modelId: "model-b" },
        ],
      },
    });

    const removeBtns = screen.getAllByRole("button", {
      name: /remove fallback target/i,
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

  it("deletes the chain key when its last target is removed", () => {
    const onUpdateSettings = vi.fn();
    render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: {
            "agent-1": [
              { agentConnectionId: "agent-2", modelId: "homelab/auto" },
            ],
          },
        }}
        onUpdateSettings={onUpdateSettings}
        agents={MOCK_AGENTS}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /remove fallback target/i }),
    );
    expect(onUpdateSettings).toHaveBeenCalledWith({
      agentFallbackModels: {},
    });
  });

  it("renders no native select elements and no nested buttons with chain cards and the modal open", async () => {
    render(
      <ModelFallbackSettingsSection
        settings={{
          ...DEFAULT_SETTINGS,
          autoFallbackEnabled: true,
          agentFallbackModels: {
            "agent-1": [
              { agentConnectionId: "agent-2", modelId: "homelab/auto" },
            ],
          },
        }}
        onUpdateSettings={vi.fn()}
        agents={MOCK_AGENTS}
      />,
    );

    fireEvent.click(screen.getByTestId("add-fallback-model-btn"));
    await screen.findByTestId("fallback-modal-model-select");

    expect(document.querySelectorAll("select")).toHaveLength(0);
    const buttons = Array.from(document.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.querySelector("button")).toBeNull();
      expect(button.parentElement?.closest("button")).toBeNull();
    }
  });
});
