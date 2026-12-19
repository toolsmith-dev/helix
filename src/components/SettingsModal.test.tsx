import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SettingsModal from "./SettingsModal";
import {
  DEFAULT_APPEARANCE,
  DEFAULT_SETTINGS,
  type AppearanceSettings,
} from "../settings";
import * as api from "../api";
import * as updater from "../updater";

import * as backend from "../backend";

const TEST_APPEARANCE: AppearanceSettings = { ...DEFAULT_APPEARANCE };
const CUSTOMIZED_APPEARANCE: AppearanceSettings = {
  ...DEFAULT_APPEARANCE,
  fontSize: "large",
};

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn().mockReturnValue(true),
    isLocalBackend: vi.fn().mockReturnValue(true),
    backendListen: vi.fn().mockResolvedValue(() => {}),
  };
});

vi.mock("../api", () => ({
  getMemoryConfig: vi.fn().mockResolvedValue({
    provider: "local",
    retrievalMode: "mcp",
    autoRetain: false,
    maxRecallItems: 5,
    hindsightBaseUrl: "http://localhost:8888",
    hindsightApiKey: "",
    hindsightDefaultBank: "helix-global",
  }),
  updateMemoryConfig: vi.fn().mockImplementation(async (cfg) => cfg),
  testMemoryConnection: vi.fn().mockResolvedValue({
    ok: true,
    provider: "hindsight",
    message: "Connected to Hindsight at http://localhost:8888",
  }),
  listHindsightBanks: vi.fn().mockResolvedValue([]),
  ensureHindsightBank: vi.fn().mockImplementation(async (bankId: string) => ({
    bankId,
    name: bankId,
  })),
  getBrowserConfig: vi.fn().mockResolvedValue({
    enabled: true,
    headless: true,
    executablePath: "",
    allowedDomains: [],
  }),
  getQuickChatPermissionPolicy: vi.fn().mockResolvedValue("ask"),
  updateQuickChatPermissionPolicy: vi.fn().mockImplementation(async (policy) => policy),
  getTerminalConfig: vi.fn().mockResolvedValue({ preferredShell: "auto" }),
  updateTerminalConfig: vi.fn().mockImplementation(async (cfg) => cfg),
  getAppControlConfig: vi.fn().mockResolvedValue({ enabled: false }),
  updateAppControlConfig: vi.fn().mockImplementation(async (cfg) => cfg),
  listAvailableShells: vi.fn().mockResolvedValue([
    { id: "powershell", name: "Windows PowerShell", executable: "powershell.exe" },
    { id: "cmd", name: "Command Prompt", executable: "cmd.exe" },
  ]),
  updateBrowserConfig: vi.fn().mockImplementation(async (cfg) => cfg),
  detectBrowserExecutable: vi.fn().mockResolvedValue("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"),
  pickExecutableFile: vi.fn().mockResolvedValue(null),
  getAutostartEnabled: vi.fn().mockResolvedValue(true),
  setAutostartEnabled: vi.fn().mockImplementation(async (enabled: boolean) => enabled),
  listAgentConnections: vi.fn().mockResolvedValue([]),
  listAgentSkills: vi.fn().mockResolvedValue([]),
  getAgentSkill: vi.fn(),
  saveAgentSkill: vi.fn(),
  deleteAgentSkill: vi.fn(),
  setAgentSkillEnabled: vi.fn(),
  getAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(false),
  setAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(undefined),
  listSecrets: vi.fn().mockResolvedValue([]),
  getSecretStoreInfo: vi.fn().mockResolvedValue({ backend: "os_keychain" }),
  createSecret: vi.fn(),
  updateSecret: vi.fn(),
  deleteSecret: vi.fn(),
  upsertSecret: vi.fn(),
  createAgentConnection: vi.fn(),
  updateAgentConnection: vi.fn(),
  deleteAgentConnection: vi.fn(),
  setDefaultAgentConnection: vi.fn(),
  detectAgentExecutable: vi.fn().mockResolvedValue(null),
  testAgentConnection: vi.fn(),
  probeAgentConfigOptions: vi.fn().mockResolvedValue([]),
  getVoiceStatus: vi.fn().mockResolvedValue({
    modelId: "parakeet-tdt-0.6b-v3-int8",
    modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
    installed: false,
    loaded: false,
    downloading: false,
    downloadedBytes: 0,
    totalBytes: 670_000_000,
    sizeOnDiskBytes: 0,
    modelDir: "",
  }),
  getVoiceLiveConfig: vi.fn().mockResolvedValue({
    provider: "gemini",
    model: "gemini-2.5-flash-native-audio-preview-09-2025",
    voice: "Puck",
    geminiSecretName: "GEMINI_API_KEY",
    openaiSecretName: "OPENAI_API_KEY",
    proactiveEvents: {
      permissions: true,
      questions: true,
      completions: true,
      errors: true,
      toolChatter: false,
    },
    idleTimeoutSeconds: 300,
    inputMode: "continuous",
  }),
  getVoiceLiveKeyStatus: vi.fn().mockResolvedValue({
    gemini: {
      provider: "gemini",
      secretName: "GEMINI_API_KEY",
      configured: false,
      source: "none",
    },
    openai: {
      provider: "openai",
      secretName: "OPENAI_API_KEY",
      configured: false,
      source: "none",
    },
  }),
  saveVoiceLiveConfig: vi.fn().mockImplementation(async (cfg) => cfg),
}));

describe("SettingsModal", () => {
  it("switches tabs, toggles chat settings, configures memory provider, and resets defaults", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();
    const onResetSettings = vi.fn();
    const onUpdateAppearance = vi.fn();
    const onResetAppearance = vi.fn();
    const onClose = vi.fn();

    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={CUSTOMIZED_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onResetSettings={onResetSettings}
        onUpdateAppearance={onUpdateAppearance}
        onResetAppearance={onResetAppearance}
        onClose={onClose}
      />,
    );

    const thinkingSwitch = screen.getByRole("switch", {
      name: "Show thinking process",
    });
    expect(thinkingSwitch).toHaveAttribute("aria-checked", "true");
    await user.click(thinkingSwitch);
    expect(onUpdateSettings).toHaveBeenCalledWith({ showThinking: false });

    const toolSwitch = screen.getByRole("switch", {
      name: "Show tool call feedback",
    });
    await user.click(toolSwitch);
    expect(onUpdateSettings).toHaveBeenCalledWith({ showToolCalls: false });

    const diffSwitch = screen.getByRole("switch", {
      name: "Show file diffs",
    });
    await user.click(diffSwitch);
    expect(onUpdateSettings).toHaveBeenCalledWith({ showFileDiffs: false });

    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, showFileDiffs: false }}
        appearance={CUSTOMIZED_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onResetSettings={onResetSettings}
        onUpdateAppearance={onUpdateAppearance}
        onResetAppearance={onResetAppearance}
        onClose={onClose}
      />,
    );
    expect(
      screen.getByRole("switch", { name: "Expand file diffs by default" }),
    ).toBeDisabled();
    const rememberSwitch = screen.getByRole("switch", {
      name: "Remember open sessions",
    });
    expect(rememberSwitch).toBeChecked();
    await user.click(rememberSwitch);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      rememberOpenSessions: false,
    });

    await user.click(screen.getByLabelText("Quick chat tool permissions"));
    await user.click(
      screen.getByRole("option", { name: "Allow all tool calls" }),
    );
    expect(api.updateQuickChatPermissionPolicy).toHaveBeenCalledWith(
      "allow_all",
    );

    await waitFor(() => {
      expect(api.listAvailableShells).toHaveBeenCalled();
    });
    await user.click(screen.getByLabelText("Preferred shell"));
    await user.click(
      screen.getByRole("option", { name: "Command Prompt (cmd)" }),
    );
    expect(api.updateTerminalConfig).toHaveBeenCalledWith({
      preferredShell: "cmd",
    });

    await user.click(screen.getByRole("tab", { name: "Secrets" }));
    expect(
      await screen.findByText("Encrypted Secrets Vault"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Reset (chat settings|appearance|to defaults)/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Memory" }));
    await user.click(screen.getByLabelText("Active Provider"));
    await user.click(
      screen.getByRole("option", { name: "Hindsight (Vectorize)" }),
    );
    expect(api.updateMemoryConfig).toHaveBeenCalled();
    expect(screen.getByLabelText("Hindsight Base URL")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Test Connection" }));
    await waitFor(() => {
      expect(
        screen.getByText("Connected to Hindsight at http://localhost:8888"),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("tab", { name: "Browser" }));
    expect(screen.getByText("Integrated Browser")).toBeInTheDocument();
    await user.click(
      screen.getByRole("switch", { name: "Auto-open Browser panel" }),
    );
    expect(onUpdateSettings).toHaveBeenCalledWith({
      autoOpenBrowserPanel: false,
    });
    await user.click(screen.getByRole("switch", { name: "Headless mode" }));
    expect(api.updateBrowserConfig).toHaveBeenCalledWith(
      expect.objectContaining({ headless: false }),
    );

    await user.click(screen.getByRole("tab", { name: "Appearance" }));
    await user.click(screen.getByRole("radio", { name: "Light" }));
    expect(onUpdateAppearance).toHaveBeenCalledWith({ colorMode: "light" });

    await user.click(screen.getByRole("tab", { name: "Shortcuts" }));
    expect(screen.getByText("Ctrl+,")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "About" }));
    expect(screen.getByText("Application")).toBeInTheDocument();
    expect(screen.getByText("Version")).toBeInTheDocument();
    expect(screen.getByText("Updates")).toBeInTheDocument();

    // Read-only tabs show no Reset action and no save indicator
    expect(
      screen.queryByRole("button", { name: /Reset (chat settings|appearance|to defaults)/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("All changes saved")).not.toBeInTheDocument();

    // Appearance tab reset is scoped to appearance settings only and requires confirmation
    await user.click(screen.getByRole("tab", { name: "Appearance" }));
    await user.click(screen.getByRole("button", { name: "Reset appearance" }));
    expect(onResetAppearance).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(onResetAppearance).toHaveBeenCalledTimes(1);
    expect(onResetSettings).not.toHaveBeenCalled();

    expect(screen.getByText("All changes saved")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("lists existing Hindsight banks and creates a missing default bank", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listHindsightBanks).mockResolvedValue([
      { bankId: "existing-bank", name: "Existing" },
    ]);

    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "Secrets" }));
    expect(
      await screen.findByText("Encrypted Secrets Vault"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Reset (chat settings|appearance|to defaults)/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Memory" }));
    await user.click(screen.getByLabelText("Active Provider"));
    await user.click(
      screen.getByRole("option", { name: "Hindsight (Vectorize)" }),
    );

    const existingChip = await screen.findByRole("button", {
      name: "existing-bank",
    });
    expect(existingChip).toBeInTheDocument();

    const createBtn = screen.getByRole("button", {
      name: 'Create "helix-global"',
    });
    await user.click(createBtn);

    await waitFor(() => {
      expect(api.ensureHindsightBank).toHaveBeenCalledWith(
        "helix-global",
        "http://localhost:8888",
        "",
      );
    });

    await user.click(existingChip);
    expect(api.updateMemoryConfig).toHaveBeenCalledWith(
      expect.objectContaining({ hindsightDefaultBank: "existing-bank" }),
    );
  });

  it("loads and toggles Start with Windows setting in Tauri desktop environment", async () => {
    const user = userEvent.setup();
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.getAutostartEnabled).mockResolvedValue(true);

    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const autostartSwitch = await screen.findByRole("switch", {
      name: /^Start (with (Windows|macOS)|on login)$/,
    });
    await waitFor(() => {
      expect(autostartSwitch).toHaveAttribute("aria-checked", "true");
    });

    await user.click(autostartSwitch);
    await waitFor(() => {
      expect(api.setAutostartEnabled).toHaveBeenCalledWith(false);
    });
  });

  it("renders the ACP Agents tab and supports opening directly with initialTab='agents'", async () => {
    const user = userEvent.setup();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="agents"
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const agentsTab = screen.getByRole("tab", { name: "ACP Agents" });
    expect(agentsTab).toHaveAttribute("aria-selected", "true");
    await waitFor(() => {
      expect(screen.getByText("Saved agents")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.getByText("Chat Window")).toBeInTheDocument();
  });

  it("scopes reset actions to Chat and Appearance pages, shows scoped notes elsewhere, and keeps read-only footers bare", async () => {
    const user = userEvent.setup();
    const onResetSettings = vi.fn();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={onResetSettings}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Reset chat settings" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "ACP Agents" }));
    expect(
      screen.queryByRole("button", { name: /Reset (chat settings|appearance|to defaults)/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Agent connections are saved automatically"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Secrets" }));
    expect(
      screen.queryByRole("button", { name: /Reset (chat settings|appearance|to defaults)/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Vault secrets are managed independently"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Memory" }));
    expect(screen.getByText("Changes apply immediately")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Browser" }));
    expect(screen.getByText("Changes apply immediately")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(
      screen.getByRole("button", { name: "Reset appearance" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Shortcuts" }));
    expect(
      screen.queryByRole("button", { name: /Reset (chat settings|appearance|to defaults)/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("All changes saved")).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "About" }));
    expect(
      screen.queryByRole("button", { name: /Reset (chat settings|appearance|to defaults)/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("All changes saved")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("reveals and hides the Hindsight API key with an embedded toggle", async () => {
    const user = userEvent.setup();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "Memory" }));
    await user.click(screen.getByLabelText("Active Provider"));
    await user.click(
      screen.getByRole("option", { name: "Hindsight (Vectorize)" }),
    );

    const keyInput = screen.getByLabelText("Hindsight API Key");
    expect(keyInput).toHaveAttribute("type", "password");

    await user.click(
      screen.getByRole("button", { name: "Show Hindsight API Key" }),
    );
    expect(keyInput).toHaveAttribute("type", "text");

    await user.click(
      screen.getByRole("button", { name: "Hide Hindsight API Key" }),
    );
    expect(keyInput).toHaveAttribute("type", "password");
  });

  it("loads and persists the opt-in AI agent app shell control toggle in Chat settings", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getAppControlConfig).mockResolvedValueOnce({ enabled: false });

    const { unmount } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "Allow AI agents to control app shell",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await user.click(toggle);
    expect(api.updateAppControlConfig).toHaveBeenCalledWith({ enabled: true });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    unmount();

    // Remount with backend returning persisted enabled=true
    vi.mocked(api.getAppControlConfig).mockResolvedValueOnce({ enabled: true });
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("switch", {
          name: "Allow AI agents to control app shell",
        }),
      ).toHaveAttribute("aria-checked", "true");
    });

    await user.click(
      screen.getByRole("switch", {
        name: "Allow AI agents to control app shell",
      }),
    );
    expect(api.updateAppControlConfig).toHaveBeenCalledWith({ enabled: false });

    // Switching to About tab must not render a duplicate Shell Control toggle
    await user.click(screen.getByRole("tab", { name: "About" }));
    expect(
      screen.queryByRole("switch", {
        name: "Allow AI agents to control app shell",
      }),
    ).not.toBeInTheDocument();
    expect(document.getElementById("setting-app-control-enabled")).toBeNull();
  });

  it("uses dvh sizing, touch close button, and bottom-bordered mobile tabs", () => {
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const dialogBackdrop = screen.getByRole("dialog", { name: "Settings" });
    const modalBox = dialogBackdrop.firstElementChild as HTMLElement;
    expect(modalBox.className).toContain("h-[92dvh]");
    expect(modalBox.className).toContain("max-h-[92dvh]");

    const closeBtn = screen.getByRole("button", { name: "Close settings" });
    expect(closeBtn.className).toContain("h-9");
    expect(closeBtn.className).toContain("w-9");

    const chatTab = screen.getByRole("tab", { name: "Chat" });
    expect(chatTab.className).toContain("border-b-2");
    expect(chatTab.className).toContain("sm:border-l-2");
  });

  it("scopes reset per tab with inline confirmation and disables it once the tab equals defaults", async () => {
    const user = userEvent.setup();
    const onResetSettings = vi.fn();
    const onResetAppearance = vi.fn();
    const baseProps = {
      systemPrefersDark: true,
      onUpdateSettings: vi.fn(),
      onResetSettings,
      onUpdateAppearance: vi.fn(),
      onResetAppearance,
      onClose: vi.fn(),
    };
    const { rerender } = render(
      <SettingsModal {...baseProps} settings={DEFAULT_SETTINGS} appearance={DEFAULT_APPEARANCE} />,
    );

    // Both tabs at defaults => reset disabled everywhere it is offered
    expect(
      screen.getByRole("button", { name: "Reset chat settings" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(
      screen.getByRole("button", { name: "Reset appearance" }),
    ).toBeDisabled();

    // Customize both scopes => reset enabled, requires confirmation, supports cancel, and stays scoped per tab
    rerender(
      <SettingsModal
        {...baseProps}
        settings={{ ...DEFAULT_SETTINGS, showThinking: false }}
        appearance={{ ...DEFAULT_APPEARANCE, colorMode: "light" }}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Reset appearance" }));
    expect(screen.getByText("Reset appearance?")).toBeInTheDocument();
    expect(onResetAppearance).not.toHaveBeenCalled();

    // Cancel aborts without resetting
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onResetAppearance).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Reset appearance" }),
    ).toBeInTheDocument();

    // Confirm resets appearance only
    await user.click(screen.getByRole("button", { name: "Reset appearance" }));
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(onResetAppearance).toHaveBeenCalledTimes(1);
    expect(onResetSettings).not.toHaveBeenCalled();

    // Chat tab reset requires confirmation and resets chat settings only
    await user.click(screen.getByRole("tab", { name: "Chat" }));
    await user.click(screen.getByRole("button", { name: "Reset chat settings" }));
    expect(screen.getByText("Reset chat settings?")).toBeInTheDocument();
    expect(onResetSettings).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm reset" }));
    expect(onResetSettings).toHaveBeenCalledTimes(1);
    expect(onResetAppearance).toHaveBeenCalledTimes(1);
  });

  it("hides desktop autostart setting when connected to a remote backend", () => {
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    try {
      render(
        <SettingsModal
          settings={DEFAULT_SETTINGS}
          appearance={TEST_APPEARANCE}
          systemPrefersDark={true}
          onUpdateSettings={vi.fn()}
          onResetSettings={vi.fn()}
          onUpdateAppearance={vi.fn()}
          onResetAppearance={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      expect(
        screen.queryByText(/^Start with|^Start on login$/),
      ).not.toBeInTheDocument();
    } finally {
      vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    }
  });

  it("shows the underlying error detail when an update check fails", async () => {
    const user = userEvent.setup();
    const spy = vi
      .spyOn(updater, "checkForAppUpdate")
      .mockRejectedValueOnce(new Error("404 Not Found"));
    try {
      render(
        <SettingsModal
          settings={DEFAULT_SETTINGS}
          appearance={TEST_APPEARANCE}
          systemPrefersDark={true}
          initialTab="about"
          onUpdateSettings={vi.fn()}
          onResetSettings={vi.fn()}
          onUpdateAppearance={vi.fn()}
          onResetAppearance={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      await user.click(
        screen.getByRole("button", { name: /Check for updates/i }),
      );
      expect(
        await screen.findByText("Update check failed: 404 Not Found"),
      ).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  it("does not query listHindsightBanks until the Memory tab is active", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getMemoryConfig).mockResolvedValueOnce({
      provider: "hindsight",
      retrievalMode: "both",
      autoRetain: true,
      maxRecallItems: 5,
      hindsightBaseUrl: "http://localhost:8888",
      hindsightApiKey: "",
      hindsightDefaultBank: "helix-default",
    });

    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="chat"
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await new Promise((r) => setTimeout(r, 450));
    expect(api.listHindsightBanks).not.toHaveBeenCalled();

    await user.click(screen.getByRole("tab", { name: "Memory" }));
    await waitFor(() => {
      expect(api.listHindsightBanks).toHaveBeenCalledWith(
        "http://localhost:8888",
        "",
      );
    });
  });

  it("renders AgentSkillsPanel when the Skills tab is selected", async () => {
    const user = userEvent.setup();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="chat"
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "Skills" }));
    expect(
      await screen.findByText("Global Agent Skills"),
    ).toBeInTheDocument();
    expect(api.listAgentSkills).toHaveBeenCalledWith(null);
  });

  it("keeps the Voice tab accessible for Live Voice on web while hiding the desktop dictation shortcut", async () => {
    const user = userEvent.setup();
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    try {
      render(
        <SettingsModal
          settings={DEFAULT_SETTINGS}
          appearance={TEST_APPEARANCE}
          systemPrefersDark={true}
          initialTab="voice"
          onUpdateSettings={vi.fn()}
          onResetSettings={vi.fn()}
          onUpdateAppearance={vi.fn()}
          onResetAppearance={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      expect(screen.getByRole("tab", { name: "Voice" })).toHaveAttribute(
        "aria-selected",
        "true",
      );

      await user.click(screen.getByRole("tab", { name: "Shortcuts" }));
      expect(screen.queryByText("Ctrl+Shift+D")).not.toBeInTheDocument();
    } finally {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    }
  });

  it("updates default context transfer mode in Chat settings and enables reset", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();

    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="chat"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Default context transfer mode",
    });
    expect(trigger).toHaveTextContent("Ask every time");
    expect(
      screen.getByRole("button", { name: /Reset chat settings/i }),
    ).toBeDisabled();

    await user.click(trigger);
    await user.click(
      screen.getByRole("option", { name: "Compact then transfer" }),
    );
    expect(onUpdateSettings).toHaveBeenCalledWith({
      contextTransferDefault: "compacted",
    });

    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, contextTransferDefault: "compacted" }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="chat"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Default context transfer mode" }),
    ).toHaveTextContent("Compact then transfer");
    expect(
      screen.getByRole("button", { name: /Reset chat settings/i }),
    ).toBeEnabled();
  });
});
