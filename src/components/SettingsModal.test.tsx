import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SettingsModal from "./SettingsModal";
import {
  DEFAULT_APPEARANCE,
  DEFAULT_SETTINGS,
  type AppearanceSettings,
} from "../settings";
import * as api from "../api";
import * as updater from "../updater";
import * as soundAlerts from "../utils/soundAlerts";
import * as desktopNotifications from "../utils/desktopNotifications";

import * as backend from "../backend";
import { LANGUAGE_STORAGE_KEY, setLanguagePreference } from "../i18n";

const TEST_APPEARANCE: AppearanceSettings = { ...DEFAULT_APPEARANCE };
const CUSTOMIZED_APPEARANCE: AppearanceSettings = {
  ...DEFAULT_APPEARANCE,
  fontSize: "large",
};

vi.mock("../utils/soundAlerts", () => ({
  playSoundAlert: vi.fn(() => true),
}));

vi.mock("../utils/desktopNotifications", () => ({
  isDesktopNotificationSupported: vi.fn(() => true),
  getDesktopNotificationPermission: vi.fn(() => "default"),
  requestDesktopNotificationPermission: vi.fn(async () => "granted"),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn().mockReturnValue(true),
    isLocalBackend: vi.fn().mockReturnValue(true),
    getActiveRemoteBackend: vi.fn().mockReturnValue(null),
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
  checkAgentRuntimePrereqs: vi.fn().mockResolvedValue({
    os: "windows",
    nodeInstalled: true,
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    nodeVersion: "v22.14.0",
    npxInstalled: true,
    npxPath: "C:\\Program Files\\nodejs\\npx.cmd",
    packageManager: "winget",
    canAutoInstallNode: true,
    installCommand: "winget install OpenJS.NodeJS.LTS",
  }),
  installNodejsRuntime: vi.fn().mockResolvedValue({
    ok: true,
    message: "Node.js LTS installed successfully.",
    installedPath: "C:\\Program Files\\nodejs\\npx.cmd",
    needsRestart: false,
  }),
  listAgentSkills: vi.fn().mockResolvedValue([]),
  getAgentSkill: vi.fn(),
  saveAgentSkill: vi.fn(),
  deleteAgentSkill: vi.fn(),
  setAgentSkillEnabled: vi.fn(),
  getAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(false),
  setAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(undefined),
  listSecrets: vi.fn().mockResolvedValue([]),
  getSecretStoreInfo: vi.fn().mockResolvedValue({ backend: "os_keychain" }),
  getSecretsAccessConfig: vi.fn().mockResolvedValue({ enabled: false }),
  saveSecretsAccessConfig: vi.fn().mockImplementation(async (cfg) => cfg),
  listSecretPermissionRules: vi.fn().mockResolvedValue([]),
  deletePermissionRule: vi.fn().mockResolvedValue(undefined),
  createSecret: vi.fn(),
  updateSecret: vi.fn(),
  deleteSecret: vi.fn(),
  listProjects: vi.fn().mockResolvedValue([]),
  listAutomations: vi.fn().mockResolvedValue([]),
  listAutomationRuns: vi.fn().mockResolvedValue([]),
  listTeamPresets: vi.fn().mockResolvedValue([]),
  listWorkerNodes: vi.fn().mockResolvedValue([]),
  getEmbeddedServerStatus: vi.fn().mockResolvedValue({
    enabled: false,
    running: false,
    host: "127.0.0.1",
    port: 0,
    localUrl: null,
    lanUrl: null,
  }),
  onWebhookDeliveryReceived: vi.fn().mockResolvedValue(() => {}),
  getWorktreeConfig: vi.fn(),
  setWorktreeRepoTrust: vi.fn(),
  listWorktreeStorageSummary: vi.fn().mockResolvedValue({
    totalSizeBytes: 4 * 1024 * 1024 * 1024,
    worktreeCount: 3,
    cleanableCount: 2,
    cleanableSizeBytes: 3 * 1024 * 1024 * 1024,
    hostFreeDiskBytes: 10 * 1024 * 1024 * 1024,
    lowDiskSpaceWarningGb: 15,
    lowDiskWarning: true,
    projects: [
      {
        projectId: "proj-1",
        projectName: "helix-acp",
        workingDir: "C:\\dev\\helix-acp",
        sizeBytes: 4 * 1024 * 1024 * 1024,
        worktreeCount: 3,
        cleanableCount: 2,
        cleanableSizeBytes: 3 * 1024 * 1024 * 1024,
      },
    ],
    worktrees: [
      {
        projectId: "proj-1",
        projectName: "helix-acp",
        path: "C:\\dev\\helix-acp\\.helix-worktrees\\merged-a",
        branch: "feat/merged-a",
        sizeBytes: 2 * 1024 * 1024 * 1024,
        isDirty: false,
        isMerged: true,
        hasUnpushedCommits: false,
        sessionId: "s-1",
        sessionTitle: "Merged Feature A",
        canClean: true,
      },
      {
        projectId: "proj-1",
        projectName: "helix-acp",
        path: "C:\\dev\\helix-acp\\.helix-worktrees\\merged-b",
        branch: "feat/merged-b",
        sizeBytes: 1 * 1024 * 1024 * 1024,
        isDirty: false,
        isMerged: true,
        hasUnpushedCommits: false,
        sessionId: "s-2",
        sessionTitle: "Merged Feature B",
        canClean: true,
      },
      {
        projectId: "proj-1",
        projectName: "helix-acp",
        path: "C:\\dev\\helix-acp\\.helix-worktrees\\dirty-c",
        branch: "fix/dirty-c",
        sizeBytes: 1 * 1024 * 1024 * 1024,
        isDirty: true,
        isMerged: false,
        hasUnpushedCommits: true,
        sessionId: "s-3",
        sessionTitle: "Active Fix C",
        canClean: false,
      },
    ],
  }),
  cleanupMergedWorktrees: vi.fn().mockResolvedValue({
    removedCount: 2,
    reclaimedBytes: 3 * 1024 * 1024 * 1024,
    skippedDirtyCount: 1,
    errors: [],
  }),
  upsertSecret: vi.fn(),
  createAgentConnection: vi.fn(),
  updateAgentConnection: vi.fn(),
  deleteAgentConnection: vi.fn(),
  setDefaultAgentConnection: vi.fn(),
  detectAgentExecutable: vi.fn().mockResolvedValue(null),
  testAgentConnection: vi.fn(),
  probeAgentConfigOptions: vi.fn().mockResolvedValue([]),
  getStorageStats: vi.fn().mockResolvedValue({
    dbPath: "/tmp/helix.db",
    dbBytes: 10 * 1024 * 1024,
    walBytes: 1024 * 1024,
    shmBytes: 0,
    totalDbBytes: 11 * 1024 * 1024,
    pageSize: 4096,
    pageCount: 2560,
    freelistCount: 0,
    freelistReclaimableBytes: 0,
    totalSessions: 5,
    totalMessages: 80,
    breakdown: {
      tool: { rowCount: 20, totalBytes: 4 * 1024 * 1024, prunedCount: 0 },
      changes: { rowCount: 10, totalBytes: 3 * 1024 * 1024, prunedCount: 0 },
      chat: { rowCount: 50, totalBytes: 2 * 1024 * 1024, prunedCount: 0 },
      inlineAttachments: 0,
      inlineAttachmentRows: 0,
      other: { rowCount: 0, totalBytes: 0, prunedCount: 0 },
    },
    attachments: {
      totalCount: 2,
      uniqueBlobCount: 2,
      totalBlobBytes: 1024 * 1024,
      totalThumbBytes: 0,
      rootDir: "/tmp/attachments",
    },
    totalBytes: 12 * 1024 * 1024,
  }),
  getStorageRetentionConfig: vi.fn().mockResolvedValue({
    enabled: true,
    retentionDays: 30,
    lastRunAt: null,
  }),
  updateStorageRetentionConfig: vi
    .fn()
    .mockImplementation(async (enabled: boolean, retentionDays: number) => ({
      enabled,
      retentionDays,
      lastRunAt: null,
    })),
  previewStorageCleanup: vi.fn().mockResolvedValue({
    operation: "prune_tool_payloads",
    affectedSessions: 0,
    affectedMessages: 0,
    affectedAttachmentRows: 0,
    affectedAttachmentFiles: 0,
    skippedActiveSessions: 0,
    estimatedReclaimableBytes: 0,
  }),
  runStorageCleanup: vi.fn(),
  compactDatabase: vi.fn(),
  listMessagingConnectors: vi.fn().mockResolvedValue([]),
  listConnectorStatuses: vi.fn().mockResolvedValue([]),
  onConnectorStatusChanged: vi.fn().mockResolvedValue(() => {}),
  onConnectorEventLogged: vi.fn().mockResolvedValue(() => {}),
  onConnectorUpdated: vi.fn().mockResolvedValue(() => {}),
  getServerUpdateConfig: vi.fn().mockResolvedValue({
    autoUpdateEnabled: false,
    checkIntervalMinutes: 60,
    selfUpdateSupported: true,
    autoUpdateSupported: false,
    target: "desktop",
  }),
  updateServerUpdateConfig: vi.fn().mockImplementation(
    async (autoUpdateEnabled: boolean, checkIntervalMinutes = 60) => ({
      autoUpdateEnabled,
      checkIntervalMinutes,
      selfUpdateSupported: true,
      autoUpdateSupported: true,
      target: "server",
    }),
  ),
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
    const agentScopedNote = screen.getByText(
      "Agent connections are saved automatically",
    );
    expect(agentScopedNote).toBeInTheDocument();
    expect(agentScopedNote.className).toContain("hidden");
    expect(agentScopedNote.className).toContain("md:inline");
    expect(agentScopedNote.className.split(" ")).not.toContain("truncate");

    await user.click(screen.getByRole("tab", { name: "Worker Nodes" }));
    const workerScopedNote = await screen.findByText(
      "Worker nodes are saved automatically",
    );
    expect(workerScopedNote.className).toContain("hidden");
    expect(workerScopedNote.className).toContain("md:inline");
    expect(screen.getByText("All changes saved")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();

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

  it("hides the saved footer when automations fail to load and restores it after refresh", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAutomations).mockRejectedValueOnce(new Error("automation load failed"));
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

    await user.click(screen.getByRole("tab", { name: "Automations" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/automation load failed/);
    await waitFor(() => {
      expect(screen.queryByText("All changes saved")).not.toBeInTheDocument();
    });
    expect(screen.queryByText("No automations configured yet")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("No automations configured yet")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("All changes saved")).toBeInTheDocument();
    });
  });

  it("saves a new Hindsight API key to the Secrets Vault via SecretFieldInput", async () => {
    const user = userEvent.setup();
    vi.mocked(api.upsertSecret).mockResolvedValueOnce({
      id: "sec-new",
      name: "hindsight-api-key",
      description: "",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    });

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

    await user.type(keyInput, "hs_live_secret_token");
    await user.click(screen.getByRole("button", { name: /Save to Vault/i }));

    await waitFor(() => {
      expect(api.upsertSecret).toHaveBeenCalledWith(
        "hindsight-api-key",
        "hs_live_secret_token",
      );
      expect(api.updateMemoryConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          hindsightApiKey: "{{secret:hindsight-api-key}}",
        }),
      );
    });
  });

  it("loads and persists the opt-in AI agent app shell control and workspace actions toggles in Chat settings", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getAppControlConfig).mockResolvedValueOnce({
      enabled: false,
      workspaceActionsEnabled: false,
    });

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
    const workspaceToggle = screen.getByRole("switch", {
      name: "Allow session & workspace actions",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(workspaceToggle).toHaveAttribute("id", "setting-app-control-workspace-enabled");
    expect(workspaceToggle).toHaveAttribute("aria-checked", "false");
    expect(workspaceToggle).toBeDisabled();

    await user.click(toggle);
    expect(api.updateAppControlConfig).toHaveBeenCalledWith({
      enabled: true,
      workspaceActionsEnabled: false,
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(workspaceToggle).not.toBeDisabled();

    await user.click(workspaceToggle);
    expect(api.updateAppControlConfig).toHaveBeenCalledWith({
      enabled: true,
      workspaceActionsEnabled: true,
    });
    expect(workspaceToggle).toHaveAttribute("aria-checked", "true");

    unmount();

    // Remount with backend returning persisted enabled=true & workspaceActionsEnabled=true
    vi.mocked(api.getAppControlConfig).mockResolvedValueOnce({
      enabled: true,
      workspaceActionsEnabled: true,
    });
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
      expect(
        screen.getByRole("switch", {
          name: "Allow session & workspace actions",
        }),
      ).toHaveAttribute("aria-checked", "true");
    });

    await user.click(
      screen.getByRole("switch", {
        name: "Allow AI agents to control app shell",
      }),
    );
    expect(api.updateAppControlConfig).toHaveBeenCalledWith({
      enabled: false,
      workspaceActionsEnabled: true,
    });
    expect(
      screen.getByRole("switch", {
        name: "Allow session & workspace actions",
      }),
    ).toBeDisabled();

    // Switching to About tab must not render a duplicate Shell Control toggle
    await user.click(screen.getByRole("tab", { name: "About" }));
    expect(
      screen.queryByRole("switch", {
        name: "Allow AI agents to control app shell",
      }),
    ).not.toBeInTheDocument();
    expect(document.getElementById("setting-app-control-enabled")).toBeNull();
    expect(
      document.getElementById("setting-app-control-workspace-enabled"),
    ).toBeNull();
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

  it("hides the Voice tab and dictation shortcut when running in a web browser", async () => {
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

      expect(screen.queryByRole("tab", { name: "Voice" })).not.toBeInTheDocument();
      // Falls back to Chat tab when initialTab="voice" on web
      expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute(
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

  it("renders the Storage tab and supports opening directly with initialTab='storage'", async () => {
    const user = userEvent.setup();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="storage"
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const storageTab = screen.getByRole("tab", { name: "Storage" });
    expect(storageTab).toHaveAttribute("aria-selected", "true");
    expect(
      await screen.findByText("Storage & Database"),
    ).toBeInTheDocument();
    expect(screen.getByText("Changes apply immediately")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: /Reset (chat settings|appearance|to defaults)/i,
      }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.getByText("Chat Window")).toBeInTheDocument();
  });

  it("loads secrets on Memory tab, supports SecretFieldInput vault selection, debounced blur save, error banner, and Hindsight controls", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listSecrets).mockResolvedValue([
      {
        id: "sec-1",
        name: "hindsight-api-key",
        description: "Hindsight API key",
        used_by: [],
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.getMemoryConfig).mockResolvedValueOnce({
      provider: "hindsight",
      retrievalMode: "mcp",
      autoRetain: false,
      autoRetainEveryNTurns: 10,
      maxRecallItems: 5,
      hindsightBaseUrl: "http://localhost:8888",
      hindsightApiKey: "",
      hindsightDefaultBank: "helix-global",
      hindsightScoping: "tagged",
      hindsightRecallBudget: "low",
      hindsightRecallMaxTokens: 1024,
      hindsightTimeouts: {
        requestSecs: 15,
        recallSecs: 60,
        retainSecs: 60,
        reflectSecs: 120,
      },
    });

    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="memory"
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(api.listSecrets).toHaveBeenCalled();
      expect(
        screen.getByRole("button", {
          name: /Select existing secret for API Key/i,
        }),
      ).toBeInTheDocument();
    });

    // Select an existing secret from the vault via SecretFieldInput
    await user.click(
      screen.getByRole("button", {
        name: /Select existing secret for API Key/i,
      }),
    );
    await user.click(
      screen.getByRole("option", { name: "hindsight-api-key" }),
    );
    await waitFor(() => {
      expect(api.updateMemoryConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          hindsightApiKey: "{{secret:hindsight-api-key}}",
        }),
      );
    });

    // Verify new Hindsight controls and collapsible Advanced timeouts
    expect(screen.getByLabelText("Max Recall Items")).toBeInTheDocument();
    expect(screen.getByLabelText("Project Scoping")).toBeInTheDocument();
    expect(screen.getByLabelText("Recall Budget")).toBeInTheDocument();
    expect(screen.getByLabelText("Recall Max Tokens")).toBeInTheDocument();

    const timeoutsToggle = screen.getByRole("button", {
      name: /Advanced timeouts/i,
    });
    expect(timeoutsToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(timeoutsToggle);
    expect(timeoutsToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByLabelText("Hindsight Request (s) timeout"),
    ).toBeInTheDocument();

    // Enable auto-retain and verify Auto-retain every N turns appears
    await user.click(
      screen.getByRole("switch", { name: "Auto-retain completed turns" }),
    );
    expect(
      screen.getByLabelText("Auto-retain every N turns"),
    ).toBeInTheDocument();

    // Debounced input commits once on blur (no duplicate save after debounce window)
    vi.mocked(api.updateMemoryConfig).mockClear();
    const bankInput = screen.getByLabelText("Default Bank ID");
    await user.clear(bankInput);
    await user.type(bankInput, "custom-bank");
    expect(api.updateMemoryConfig).not.toHaveBeenCalled();
    await user.tab(); // triggers onBlur
    await waitFor(() => {
      expect(api.updateMemoryConfig).toHaveBeenCalledTimes(1);
      expect(api.updateMemoryConfig).toHaveBeenCalledWith(
        expect.objectContaining({ hindsightDefaultBank: "custom-bank" }),
      );
    });
    await new Promise((r) => setTimeout(r, 450));
    expect(api.updateMemoryConfig).toHaveBeenCalledTimes(1);

    // Visible error banner when updateMemoryConfig rejects
    vi.mocked(api.updateMemoryConfig).mockRejectedValueOnce(
      new Error("Invalid Hindsight URL"),
    );
    await user.click(screen.getByLabelText("Recall Budget"));
    await user.click(screen.getByRole("option", { name: "High (Thorough)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Invalid Hindsight URL",
    );
  });

  it("renders Sound Alerts & Notifications controls with SearchableConfigSelect, volume slider, previews, and desktop notification permissions", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();
    vi.mocked(soundAlerts.playSoundAlert).mockClear();
    vi.mocked(desktopNotifications.isDesktopNotificationSupported).mockReturnValue(true);
    vi.mocked(desktopNotifications.getDesktopNotificationPermission).mockReturnValue("default");
    vi.mocked(desktopNotifications.requestDesktopNotificationPermission).mockResolvedValue("granted");

    const { container, rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // Ensure no native <select> elements exist anywhere in SettingsModal
    expect(container.querySelector("select")).toBeNull();

    // Per-event toggles & unfocused toggle
    await user.click(screen.getByRole("switch", { name: "Run finished" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({ soundAlertOnFinish: false });

    await user.click(screen.getByRole("switch", { name: "Run errored" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({ soundAlertOnError: false });

    await user.click(screen.getByRole("switch", { name: "Permission needed" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      soundAlertOnPermission: false,
    });

    await user.click(
      screen.getByRole("switch", {
        name: "Only when unfocused or in background tab",
      }),
    );
    expect(onUpdateSettings).toHaveBeenCalledWith({
      soundAlertOnlyWhenUnfocused: false,
    });

    // Sound preset picker via SearchableConfigSelect
    await user.click(screen.getByLabelText("Sound preset"));
    await user.click(screen.getByRole("option", { name: "Soft Chime" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      soundAlertPreset: "soft-chime",
    });

    // Volume slider
    const volumeSlider = screen.getByLabelText("Alert volume");
    fireEvent.change(volumeSlider, { target: { value: "80" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({ soundAlertVolume: 0.8 });

    // Preview buttons
    await user.click(
      screen.getByRole("button", { name: "Preview finished sound" }),
    );
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledWith("finished", {
      preset: "crisp-ping",
      volume: 0.5,
      preview: true,
    });

    await user.click(
      screen.getByRole("button", { name: "Preview error sound" }),
    );
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledWith("error", {
      preset: "crisp-ping",
      volume: 0.5,
      preview: true,
    });

    await user.click(
      screen.getByRole("button", { name: "Preview permission sound" }),
    );
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledWith("permission", {
      preset: "crisp-ping",
      volume: 0.5,
      preview: true,
    });

    // Master toggle disables dependent sound controls
    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, soundAlertsEnabled: false }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("switch", { name: "Run finished" }),
    ).toBeDisabled();
    expect(screen.getByLabelText("Sound preset")).toBeDisabled();
    expect(screen.getByLabelText("Alert volume")).toBeDisabled();

    // Native OS desktop notifications: granted
    onUpdateSettings.mockClear();
    await user.click(
      screen.getByRole("switch", { name: "Native OS desktop notifications" }),
    );
    await waitFor(() => {
      expect(
        desktopNotifications.requestDesktopNotificationPermission,
      ).toHaveBeenCalledTimes(1);
      expect(onUpdateSettings).toHaveBeenCalledWith({
        desktopNotificationsEnabled: true,
      });
    });

    // Native OS desktop notifications: denied shows clear hint
    onUpdateSettings.mockClear();
    vi.mocked(
      desktopNotifications.requestDesktopNotificationPermission,
    ).mockResolvedValueOnce("denied");
    await user.click(
      screen.getByRole("switch", { name: "Native OS desktop notifications" }),
    );
    await waitFor(() => {
      expect(onUpdateSettings).toHaveBeenCalledWith({
        desktopNotificationsEnabled: false,
      });
    });
    expect(screen.getByRole("status")).toHaveTextContent(/blocked/i);
  });

  it("toggles defaultUseWorktree in the Worktrees tab and notes Project Settings override", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();

    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="worktrees"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const worktreeSwitch = screen.getByRole("switch", {
      name: "Use Git worktree by default for new chats",
    });
    expect(worktreeSwitch).toHaveAttribute("id", "setting-worktree-default-new-chats");
    expect(worktreeSwitch).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByText(/Project Settings/i),
    ).toBeInTheDocument();

    await user.click(worktreeSwitch);
    expect(onUpdateSettings).toHaveBeenCalledWith({ defaultUseWorktree: true });

    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: true }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="worktrees"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const checkedSwitch = screen.getByRole("switch", {
      name: "Use Git worktree by default for new chats",
    });
    expect(checkedSwitch).toHaveAttribute("aria-checked", "true");

    await user.click(checkedSwitch);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      defaultUseWorktree: false,
    });
  });

  it("makes the desktop settings navigation rail vertically scrollable instead of overflowing behind the footer", () => {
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

    const nav = screen.getByRole("tablist", { name: "Settings sections" });
    expect(nav.className).toContain("sm:overflow-y-auto");
    expect(nav.className).toContain("sm:min-h-0");
    expect(nav.className).not.toContain("sm:overflow-visible");
  });

  it("toggles sidebar workspace navigation visibility in dedicated Navigation section (including Workflows) and records/clears/resets workspace shortcuts", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();
    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="navigation"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("tab", { name: "Navigation" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("Sidebar Navigation")).toBeInTheDocument();

    const mcToggle = screen.getByRole("switch", { name: "Show Mission Control" });
    expect(mcToggle).toHaveAttribute("aria-checked", "true");
    await user.click(mcToggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      showSidebarMissionControl: false,
    });

    const wfToggle = screen.getByRole("switch", { name: "Show Workflows" });
    expect(wfToggle).toHaveAttribute("aria-checked", "true");
    await user.click(wfToggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      showSidebarWorkflows: false,
    });

    // Sidebar Navigation is no longer under Appearance or Chat
    await user.click(screen.getByRole("tab", { name: "Appearance" }));
    expect(screen.queryByText("Sidebar Navigation")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Show Workflows" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.queryByText("Sidebar Navigation")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", { name: "Show Workflows" }),
    ).not.toBeInTheDocument();

    // Reset navigation button appears when any sidebar toggle is off and restores defaults
    rerender(
      <SettingsModal
        settings={{
          ...DEFAULT_SETTINGS,
          showSidebarWorkflows: false,
        }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="navigation"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("tab", { name: "Navigation" }));
    await user.click(screen.getByRole("button", { name: "Reset navigation" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      showSidebarMissionControl: true,
      showSidebarWorkflows: true,
      showSidebarInbox: true,
      showSidebarPullRequests: true,
      showSidebarIssues: true,
    });

    await user.click(screen.getByRole("tab", { name: "Shortcuts" }));
    const inboxRecorder = screen.getByRole("button", {
      name: "Configure Inbox shortcut",
    });
    expect(inboxRecorder).toHaveTextContent("Ctrl+Shift+I");

    await user.click(inboxRecorder);
    expect(inboxRecorder).toHaveTextContent("Press keys…");
    expect(inboxRecorder).toHaveAttribute("data-shortcut-recorder-active", "true");

    fireEvent.keyDown(window, {
      key: "2",
      code: "Digit2",
      altKey: true,
    });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      workspaceShortcuts: {
        ...DEFAULT_SETTINGS.workspaceShortcuts,
        inbox: "Alt+2",
      },
    });

    // Rerender with updated shortcut and verify Reset shortcuts button works
    rerender(
      <SettingsModal
        settings={{
          ...DEFAULT_SETTINGS,
          workspaceShortcuts: {
            ...DEFAULT_SETTINGS.workspaceShortcuts,
            inbox: "Alt+2",
          },
        }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="shortcuts"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Clear Inbox shortcut" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      workspaceShortcuts: {
        ...DEFAULT_SETTINGS.workspaceShortcuts,
        inbox: "",
      },
    });

    await user.click(screen.getByRole("button", { name: "Reset shortcuts" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      workspaceShortcuts: DEFAULT_SETTINGS.workspaceShortcuts,
    });
  });

  it("renders Phase 1 Workspace & Composer shortcut groups, records rebinding, and shows conflict warnings", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();

    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="shortcuts"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("Workspace & Panels")).toBeInTheDocument();
    expect(screen.getByText("Composer")).toBeInTheDocument();

    const sidebarRecorder = screen.getByRole("button", {
      name: "Configure Toggle Left Sidebar shortcut",
    });
    expect(sidebarRecorder).toHaveTextContent("Ctrl+B");

    await user.click(sidebarRecorder);
    fireEvent.keyDown(window, {
      key: "b",
      code: "KeyB",
      altKey: true,
    });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      workspaceShortcuts: {
        ...DEFAULT_SETTINGS.workspaceShortcuts,
        toggleSidebar: "Alt+B",
      },
    });

    // Rerender with two actions sharing the same chord and verify conflict warning appears
    rerender(
      <SettingsModal
        settings={{
          ...DEFAULT_SETTINGS,
          workspaceShortcuts: {
            ...DEFAULT_SETTINGS.workspaceShortcuts,
            toggleSidebar: "Ctrl+J",
            toggleTerminal: "Ctrl+J",
          },
        }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="shortcuts"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId("shortcut-conflict-toggleSidebar")).toHaveTextContent(
      "Conflicts with Toggle Terminal Panel",
    );
    expect(screen.getByTestId("shortcut-conflict-toggleTerminal")).toHaveTextContent(
      "Conflicts with Toggle Left Sidebar",
    );
  });

  it("mounts ConnectorsSettingsPanel under the Connectors tab", async () => {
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

    const connectorsTab = screen.getByRole("tab", { name: "Connectors" });
    await user.click(connectorsTab);
    expect(
      await screen.findByText("Messaging Connectors"),
    ).toBeInTheDocument();
  });

  it("organizes Settings sidebar into 5 logical groups on desktop and web while keeping Chat as default", () => {
    const { rerender } = render(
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

    const nav = screen.getByRole("tablist", { name: "Settings sections" });
    const groupEls = Array.from(nav.querySelectorAll("[data-settings-group]"));
    expect(groupEls.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Workspace & UI",
      "Agents & Orchestration",
      "Tools & Integrations",
      "Infrastructure & Security",
      "System",
    ]);

    const desktopTabLabels = screen
      .getAllByRole("tab")
      .map((el) => el.textContent?.trim());
    expect(desktopTabLabels).toEqual([
      "Appearance",
      "Navigation",
      "Chat",
      "Voice",
      "Shortcuts",
      "ACP Agents",
      "Captain",
      "Automations",
      "Skills",
      "Macros",
      "Source Control",
      "Worktrees",
      "Memory",
      "Browser",
      "Connectors",
      "Worker Nodes",
      "Secrets",
      "Storage",
      "About",
    ]);
    expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    try {
      rerender(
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
      const webTabLabels = screen
        .getAllByRole("tab")
        .map((el) => el.textContent?.trim());
      expect(webTabLabels).toEqual([
        "Appearance",
        "Navigation",
        "Chat",
        "Shortcuts",
        "ACP Agents",
        "Captain",
        "Automations",
        "Skills",
        "Macros",
        "Source Control",
        "Worktrees",
        "Memory",
        "Browser",
        "Connectors",
        "Worker Nodes",
        "Secrets",
        "Storage",
        "About",
      ]);
    } finally {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    }
  });

  it("filters sidebar categories and displays grouped search results when searching by category name", async () => {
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

    const searchInput = screen.getByRole("searchbox", {
      name: "Search settings",
    });
    await user.type(searchInput, "memory");

    const filteredTabs = screen
      .getAllByRole("tab")
      .map((el) => el.textContent?.trim());
    expect(filteredTabs).toContain("Memory");
    expect(filteredTabs).not.toContain("About");
    expect(filteredTabs).not.toContain("Appearance");

    expect(
      screen.getByRole("button", { name: "Open Memory" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Active Provider")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Open Memory" }));
    expect(searchInput).toHaveValue("");
    expect(screen.getByRole("tab", { name: "Memory" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getAllByRole("tab")).toHaveLength(19);
  });

  it("searches by individual setting title, description, and keyword and jumps/highlights the matched setting", async () => {
    const user = userEvent.setup();
    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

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

      const searchInput = screen.getByRole("searchbox", {
        name: "Search settings",
      });

      // Search by setting title ("thinking")
      await user.type(searchInput, "thinking");
      expect(
        screen.getAllByRole("tab").map((el) => el.textContent?.trim()),
      ).toEqual(["Chat"]);
      await user.click(
        screen.getByRole("button", { name: /Show thinking process/i }),
      );

      expect(searchInput).toHaveValue("");
      expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const thinkingRow = document.querySelector(
        '[data-setting-id="setting-show-thinking"]',
      );
      expect(thinkingRow).not.toBeNull();
      expect(thinkingRow).toHaveAttribute("data-setting-highlighted", "true");
      expect(scrollIntoViewMock).toHaveBeenCalled();

      // Search by description/title ("headless") -> matches Browser & About in IA order, jumps to Browser tab
      scrollIntoViewMock.mockClear();
      await user.type(searchInput, "headless");
      expect(
        screen.getAllByRole("tab").map((el) => el.textContent?.trim()),
      ).toEqual(["Browser", "About"]);
      await user.click(screen.getByRole("button", { name: /Headless mode/i }));

      expect(screen.getByRole("tab", { name: "Browser" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const headlessRow = document.querySelector(
        '[data-setting-id="setting-browser-headless"]',
      );
      expect(headlessRow).toHaveAttribute("data-setting-highlighted", "true");
      expect(scrollIntoViewMock).toHaveBeenCalled();

      // Search by keyword ("palette") -> jumps to Appearance tab
      scrollIntoViewMock.mockClear();
      await user.type(searchInput, "palette");
      await user.click(screen.getByRole("button", { name: /Theme preset/i }));
      expect(screen.getByRole("tab", { name: "Appearance" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const themePresetSection = document.querySelector(
        '[data-setting-id="setting-appearance-theme-preset"]',
      );
      expect(themePresetSection).toHaveAttribute(
        "data-setting-highlighted",
        "true",
      );
      expect(scrollIntoViewMock).toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("clears search with the × button, clears non-empty search on Escape before closing modal, and shows a clean empty state", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={onClose}
      />,
    );

    const searchInput = screen.getByRole("searchbox", {
      name: "Search settings",
    });
    expect(
      screen.queryByRole("button", { name: "Clear search" }),
    ).not.toBeInTheDocument();

    // Unmatched query renders empty state
    await user.type(searchInput, "xyznonexistent999");
    expect(screen.getByText("No settings found")).toBeInTheDocument();
    expect(screen.getByText(/xyznonexistent999/)).toBeInTheDocument();
    expect(screen.getByText("No matching categories")).toBeInTheDocument();

    // Header × clear button has no redundant title attribute (no doubled tooltips)
    const clearButtons = screen.getAllByRole("button", { name: "Clear search" });
    expect(clearButtons.length).toBeGreaterThanOrEqual(2);
    expect(clearButtons[0]).not.toHaveAttribute("title");

    // Clicking × button clears search and restores tabs
    await user.click(clearButtons[0]);
    expect(searchInput).toHaveValue("");
    expect(screen.queryByText("No settings found")).not.toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(19);

    // Pressing Escape when search is non-empty clears search instead of closing modal
    await user.type(searchInput, "worktree");
    expect(searchInput).toHaveValue("worktree");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(searchInput).toHaveValue("");
    expect(onClose).not.toHaveBeenCalled();

    // Pressing Escape when search is empty closes the modal
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders Workspace Mode control and invokes onChangeUiMode or falls back to onUpdateSettings", async () => {
    const user = userEvent.setup();
    const onChangeUiMode = vi.fn();
    const onUpdateSettings = vi.fn();

    const { rerender } = render(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onChangeUiMode={onChangeUiMode}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId("settings-ui-mode-toggle")).toBeInTheDocument();
    const simpleBtn = screen.getByTestId("settings-ui-mode-simple");
    const advancedBtn = screen.getByTestId("settings-ui-mode-advanced");
    expect(simpleBtn).toHaveAttribute("aria-pressed", "false");
    expect(advancedBtn).toHaveAttribute("aria-pressed", "true");

    await user.click(simpleBtn);
    expect(onChangeUiMode).toHaveBeenCalledWith("simple");
    expect(onUpdateSettings).not.toHaveBeenCalled();

    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onChangeUiMode={onChangeUiMode}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId("settings-ui-mode-simple")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("settings-ui-mode-advanced")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await user.click(screen.getByTestId("settings-ui-mode-advanced"));
    expect(onChangeUiMode).toHaveBeenCalledWith("advanced");
    expect(onUpdateSettings).not.toHaveBeenCalled();

    // Fallback to onUpdateSettings when onChangeUiMode is omitted
    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId("settings-ui-mode-simple"));
    expect(onUpdateSettings).toHaveBeenCalledWith({ uiMode: "simple" });

    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await user.click(screen.getByTestId("settings-ui-mode-advanced"));
    expect(onUpdateSettings).toHaveBeenCalledWith({ uiMode: "advanced" });
  });

  it("renders the autonomous wakeup loop-guard limit in the Captain tab and clamps updates", () => {
    const onUpdateSettings = vi.fn();
    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByLabelText(
      "Max consecutive autonomous wakeups",
    ) as HTMLInputElement;
    expect(input.value).toBe("10");

    fireEvent.change(input, { target: { value: "25" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      maxConsecutiveAutonomousWakeups: 25,
    });
    onUpdateSettings.mockClear();

    fireEvent.change(input, { target: { value: "5000" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      maxConsecutiveAutonomousWakeups: 1000,
    });
    onUpdateSettings.mockClear();

    fireEvent.change(input, { target: { value: "-5" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      maxConsecutiveAutonomousWakeups: 0,
    });

    rerender(
      <SettingsModal
        settings={{ ...DEFAULT_SETTINGS, maxConsecutiveAutonomousWakeups: 0 }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(input.value).toBe("0");
    expect(screen.getByText("Unlimited")).toBeInTheDocument();
  });

  it("renders Captain thin-router guardrail controls and clamps thresholds", () => {
    const onUpdateSettings = vi.fn();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const enabledToggle = screen.getByRole("switch", {
      name: "Thin-router guardrail",
    });
    expect(enabledToggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(enabledToggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterGuardrailEnabled: false,
    });
    onUpdateSettings.mockClear();

    const softInput = screen.getByLabelText(
      "Soft nudge threshold",
    ) as HTMLInputElement;
    expect(softInput.value).toBe("6");
    fireEvent.change(softInput, { target: { value: "12" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterSoftToolLimit: 12,
    });
    onUpdateSettings.mockClear();
    fireEvent.change(softInput, { target: { value: "999" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterSoftToolLimit: 100,
    });
    onUpdateSettings.mockClear();
    fireEvent.change(softInput, { target: { value: "0" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterSoftToolLimit: 1,
    });
    onUpdateSettings.mockClear();

    const hardInput = screen.getByLabelText(
      "Hard interrupt threshold",
    ) as HTMLInputElement;
    expect(hardInput.value).toBe("20");
    fireEvent.change(hardInput, { target: { value: "35" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterHardToolLimit: 35,
    });
    onUpdateSettings.mockClear();
    fireEvent.change(hardInput, { target: { value: "999" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterHardToolLimit: 200,
    });
    onUpdateSettings.mockClear();
    fireEvent.change(hardInput, { target: { value: "-5" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterHardToolLimit: 1,
    });
    onUpdateSettings.mockClear();

    const reminderOnlyToggle = screen.getByRole("switch", {
      name: "Delegation reminders only",
    });
    expect(reminderOnlyToggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(reminderOnlyToggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainThinRouterDelegationReminderOnly: true,
    });
  });

  it("renders child liveness heartbeat interval in the Captain tab and clamps values", () => {
    const onUpdateSettings = vi.fn();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByLabelText(
      "Child liveness heartbeat interval",
    ) as HTMLInputElement;
    expect(input.value).toBe("300");

    fireEvent.change(input, { target: { value: "600" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainHeartbeatIntervalSeconds: 600,
    });
    onUpdateSettings.mockClear();

    fireEvent.change(input, { target: { value: "1" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainHeartbeatIntervalSeconds: 5,
    });
    onUpdateSettings.mockClear();

    fireEvent.change(input, { target: { value: "999999" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainHeartbeatIntervalSeconds: 86400,
    });
  });

  it("renders Captain delegation preference selector, selects modes, and persists updates", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();
    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId(
      "setting-captain-delegation-preference",
    );
    expect(trigger).toHaveTextContent("Auto — Captain decides");
    expect(
      screen.getByText(
        /Default mode Captain uses when delegating work/,
      ),
    ).toBeInTheDocument();

    await user.click(trigger);
    await user.click(
      screen.getByRole("option", { name: /Prefer standard sessions/ }),
    );
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainDelegationPreference: "standard",
    });

    onUpdateSettings.mockClear();
    await user.click(trigger);
    await user.click(
      screen.getByRole("option", { name: /Prefer Agent Teamwork/ }),
    );
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainDelegationPreference: "teamwork",
    });
  });

  it("renders Resource Management & Concurrency controls in the Captain tab and updates clamped settings", () => {
    const onUpdateSettings = vi.fn();
    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const section = screen.getByTestId("settings-resource-management-section");
    expect(section).toBeInTheDocument();

    const maxConcurrentInput = screen.getByLabelText(
      "Max concurrent local workstreams",
    ) as HTMLInputElement;
    const ramInput = screen.getByLabelText(
      "RAM pressure threshold (%)",
    ) as HTMLInputElement;
    const cpuInput = screen.getByLabelText(
      "CPU pressure threshold (%)",
    ) as HTMLInputElement;

    expect(maxConcurrentInput.value).toBe("3");
    expect(ramInput.value).toBe("85");
    expect(cpuInput.value).toBe("90");

    fireEvent.change(maxConcurrentInput, { target: { value: "15" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      maxConcurrentLocalWorkstreams: 12,
    });

    fireEvent.change(ramInput, { target: { value: "0" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      resourceGuardMaxRamPercent: 0,
    });

    fireEvent.change(cpuInput, { target: { value: "75" } });
    expect(onUpdateSettings).toHaveBeenCalledWith({
      resourceGuardMaxCpuPercent: 75,
    });

    rerender(
      <SettingsModal
        settings={{
          ...DEFAULT_SETTINGS,
          resourceGuardMaxRamPercent: 0,
          resourceGuardMaxCpuPercent: 0,
        }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getAllByText("Disabled")).toHaveLength(2);
  });

  it("renders Worktree Storage & Auto-Cleanup UI, handles toggle/threshold updates, confirmation cleanup, and Settings search", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();
    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      vi.mocked(api.listWorktreeStorageSummary)
        .mockResolvedValueOnce({
          totalSizeBytes: 4 * 1024 * 1024 * 1024,
          worktreeCount: 3,
          cleanableCount: 2,
          cleanableSizeBytes: 3 * 1024 * 1024 * 1024,
          hostFreeDiskBytes: 10 * 1024 * 1024 * 1024,
          lowDiskSpaceWarningGb: 15,
          lowDiskWarning: true,
          projects: [
            {
              projectId: "proj-1",
              projectName: "helix-acp",
              workingDir: "C:\\dev\\helix-acp",
              sizeBytes: 4 * 1024 * 1024 * 1024,
              worktreeCount: 3,
              cleanableCount: 2,
              cleanableSizeBytes: 3 * 1024 * 1024 * 1024,
            },
          ],
          worktrees: [
            {
              projectId: "proj-1",
              projectName: "helix-acp",
              path: "C:\\dev\\helix-acp\\.helix-worktrees\\merged-a",
              branch: "feat/merged-a",
              sizeBytes: 2 * 1024 * 1024 * 1024,
              isDirty: false,
              isMerged: true,
              hasUnpushedCommits: false,
              sessionId: "s-1",
              sessionTitle: "Merged Feature A",
              canClean: true,
            },
            {
              projectId: "proj-1",
              projectName: "helix-acp",
              path: "C:\\dev\\helix-acp\\.helix-worktrees\\merged-b",
              branch: "feat/merged-b",
              sizeBytes: 1 * 1024 * 1024 * 1024,
              isDirty: false,
              isMerged: true,
              hasUnpushedCommits: false,
              sessionId: "s-2",
              sessionTitle: "Merged Feature B",
              canClean: true,
            },
            {
              projectId: "proj-1",
              projectName: "helix-acp",
              path: "C:\\dev\\helix-acp\\.helix-worktrees\\dirty-c",
              branch: "fix/dirty-c",
              sizeBytes: 1 * 1024 * 1024 * 1024,
              isDirty: true,
              isMerged: false,
              hasUnpushedCommits: true,
              sessionId: "s-3",
              sessionTitle: "Active Fix C",
              canClean: false,
            },
          ],
        })
        .mockResolvedValueOnce({
          totalSizeBytes: 1 * 1024 * 1024 * 1024,
          worktreeCount: 1,
          cleanableCount: 0,
          cleanableSizeBytes: 0,
          hostFreeDiskBytes: 13 * 1024 * 1024 * 1024,
          lowDiskSpaceWarningGb: 15,
          lowDiskWarning: true,
          projects: [
            {
              projectId: "proj-1",
              projectName: "helix-acp",
              workingDir: "C:\\dev\\helix-acp",
              sizeBytes: 1 * 1024 * 1024 * 1024,
              worktreeCount: 1,
              cleanableCount: 0,
              cleanableSizeBytes: 0,
            },
          ],
          worktrees: [
            {
              projectId: "proj-1",
              projectName: "helix-acp",
              path: "C:\\dev\\helix-acp\\.helix-worktrees\\dirty-c",
              branch: "fix/dirty-c",
              sizeBytes: 1 * 1024 * 1024 * 1024,
              isDirty: true,
              isMerged: false,
              hasUnpushedCommits: true,
              sessionId: "s-3",
              sessionTitle: "Active Fix C",
              canClean: false,
            },
          ],
        });

      render(
        <SettingsModal
          settings={DEFAULT_SETTINGS}
          appearance={TEST_APPEARANCE}
          systemPrefersDark={true}
          initialTab="worktrees"
          onUpdateSettings={onUpdateSettings}
          onResetSettings={vi.fn()}
          onUpdateAppearance={vi.fn()}
          onResetAppearance={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      const section = screen.getByTestId("settings-worktree-storage-section");
      expect(section).toBeInTheDocument();

      // Verify live summary renders
      expect(await screen.findByTestId("worktree-total-size")).toHaveTextContent("4.0 GB");
      expect(screen.getByTestId("worktree-cleanable-count")).toHaveTextContent("2 worktrees");
      expect(screen.getByTestId("worktree-host-free-disk")).toHaveTextContent("10.0 GB");
      expect(screen.getByTestId("low-disk-warning-badge")).toHaveTextContent("Low disk");

      // Refresh button uses data-tooltip without native title attribute (no doubled tooltips)
      const refreshBtn = screen.getByRole("button", {
        name: "Refresh worktree storage",
      });
      expect(refreshBtn).not.toHaveAttribute("title");

      // Toggle auto-cleanup
      const autoCleanupSwitch = screen.getByRole("switch", {
        name: /Auto-remove clean worktrees when PR merges or workstream finishes/i,
      });
      expect(autoCleanupSwitch).toHaveAttribute("aria-checked", "true");
      await user.click(autoCleanupSwitch);
      expect(onUpdateSettings).toHaveBeenCalledWith({
        autoCleanupMergedWorktrees: false,
      });

      // Adjust low disk threshold via stepper and number input
      await user.click(
        screen.getByRole("button", {
          name: "Increase low disk space warning threshold",
        }),
      );
      expect(onUpdateSettings).toHaveBeenCalledWith({
        lowDiskSpaceWarningGb: 16,
      });

      const thresholdInput = screen.getByLabelText(
        "Low disk space warning threshold (GB)",
      ) as HTMLInputElement;
      fireEvent.change(thresholdInput, { target: { value: "1500" } });
      expect(onUpdateSettings).toHaveBeenCalledWith({
        lowDiskSpaceWarningGb: 1000,
      });

      // 1-click Clean merged worktrees -> confirmation dialog -> execute -> feedback banner
      await user.click(screen.getByTestId("clean-merged-worktrees-button"));
      expect(
        screen.getByRole("dialog", { name: "Clean merged worktrees" }),
      ).toBeInTheDocument();
      await user.click(screen.getByTestId("confirm-clean-merged-worktrees"));

      await waitFor(() => {
        expect(api.cleanupMergedWorktrees).toHaveBeenCalledTimes(1);
      });
      const resultBanner = await screen.findByTestId("worktree-cleanup-result");
      expect(resultBanner).toHaveTextContent("Removed 2 merged worktrees and reclaimed 3.0 GB.");
      expect(resultBanner).toHaveTextContent("Skipped 1 worktree with uncommitted or unpushed changes.");

      // Verify Settings search finds the new worktree storage & auto-cleanup entries
      const searchInput = screen.getByRole("searchbox", {
        name: "Search settings",
      });
      await user.type(searchInput, "low disk");
      const lowDiskMatch = screen.getByRole("button", {
        name: /Low disk space warning threshold \(GB\)/i,
      });
      await user.click(lowDiskMatch);
      const lowDiskRow = document.querySelector(
        '[data-setting-id="setting-low-disk-space-warning-gb"]',
      );
      expect(lowDiskRow).toHaveAttribute("data-setting-highlighted", "true");
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("uses tightened mobile (< sm) spacing and horizontally scrollable category tabs without breaking desktop layout", () => {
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

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog.className).toContain("p-1.5");
    expect(dialog.className).toContain("sm:p-4");

    const tablist = screen.getByRole("tablist", { name: "Settings sections" });
    expect(tablist.className).toContain("overflow-x-auto");
    expect(tablist.className).toContain("sm:flex-col");
    expect(tablist.className).toContain("p-1.5");
    expect(tablist.className).toContain("sm:p-2");
  });

  it("moves Captain Mode to its dedicated tab, Sidebar Navigation to Navigation, Worktrees defaults to Worktrees, and updates search jump targets", async () => {
    const user = userEvent.setup();
    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;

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
          onOpenOnboardingWizard={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      // Chat tab no longer includes moved sections
      expect(screen.queryByText("Sidebar Navigation")).not.toBeInTheDocument();
      expect(screen.queryByText("Captain Mode")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("switch", {
          name: "Use Git worktree by default for new chats",
        }),
      ).not.toBeInTheDocument();

      const searchInput = screen.getByRole("searchbox", {
        name: "Search settings",
      });

      // Searching "mission control" jumps to Navigation -> Sidebar Navigation
      await user.type(searchInput, "mission control");
      await user.click(
        screen.getByRole("button", { name: /Show Mission Control/i }),
      );
      expect(screen.getByRole("tab", { name: "Navigation" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(
        document.querySelector(
          '[data-setting-id="setting-show-sidebar-mission-control"]',
        ),
      ).toHaveAttribute("data-setting-highlighted", "true");

      // Searching "workflows" jumps to Navigation -> Show Workflows
      await user.type(searchInput, "workflows");
      await user.click(
        screen.getByRole("button", { name: /Show Workflows/i }),
      );
      expect(screen.getByRole("tab", { name: "Navigation" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(
        document.querySelector(
          '[data-setting-id="setting-show-sidebar-workflows"]',
        ),
      ).toHaveAttribute("data-setting-highlighted", "true");

      // Searching "resource guard" jumps to Captain -> Resource Management & Concurrency
      await user.type(searchInput, "resource guard");
      await user.click(
        screen.getByRole("button", { name: /RAM pressure threshold/i }),
      );
      expect(screen.getByRole("tab", { name: "Captain" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByText("Captain Mode")).toBeInTheDocument();
      expect(
        screen.getByTestId("reopen-onboarding-wizard-button"),
      ).toBeInTheDocument();
      expect(
        document.querySelector(
          '[data-setting-id="setting-resource-guard-max-ram-percent"]',
        ),
      ).toHaveAttribute("data-setting-highlighted", "true");

      // Searching "checkpoints" jumps to Worktrees
      await user.type(searchInput, "checkpoints");
      await user.click(
        screen.getByRole("button", {
          name: /Automatic per-turn worktree checkpoints/i,
        }),
      );
      expect(screen.getByRole("tab", { name: "Worktrees" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(
        document.querySelector(
          '[data-setting-id="setting-worktree-checkpoints-enabled"]',
        ),
      ).toHaveAttribute("data-setting-highlighted", "true");
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("switches interface language live from Settings -> Appearance and updates document lang", async () => {
    const user = userEvent.setup();
    window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    await setLanguagePreference("en");

    try {
      render(
        <SettingsModal
          settings={DEFAULT_SETTINGS}
          appearance={TEST_APPEARANCE}
          systemPrefersDark={true}
          initialTab="appearance"
          onUpdateSettings={vi.fn()}
          onResetSettings={vi.fn()}
          onUpdateAppearance={vi.fn()}
          onResetAppearance={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument();
      const languageTrigger = screen.getByLabelText("Interface language");
      await user.click(languageTrigger);
      await user.click(
        screen.getByRole("option", { name: "简体中文" }),
      );

      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
      });
      expect(screen.getByRole("tab", { name: "外观" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByRole("button", { name: "关闭" })).toBeInTheDocument();
      expect(screen.getByText("所有更改已保存")).toBeInTheDocument();
      expect(document.documentElement.lang).toBe("zh-CN");
      expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("zh-CN");

      // Switch to Spanish
      await user.click(screen.getByLabelText("界面语言"));
      await user.click(screen.getByRole("option", { name: "Español" }));
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Configuración" })).toBeInTheDocument();
      });
      expect(document.documentElement.lang).toBe("es");

      // Switch to German
      await user.click(screen.getByLabelText("Idioma de la interfaz"));
      await user.click(screen.getByRole("option", { name: "Deutsch" }));
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Einstellungen" })).toBeInTheDocument();
      });
      expect(document.documentElement.lang).toBe("de");

      // Switch to French
      await user.click(screen.getByLabelText("Oberflächensprache"));
      await user.click(screen.getByRole("option", { name: "Français" }));
      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Paramètres" })).toBeInTheDocument();
      });
      expect(document.documentElement.lang).toBe("fr");

      // Switch back to English
      await user.click(screen.getByLabelText("Langue de l'interface"));
      await user.click(screen.getByRole("option", { name: "English" }));

      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument();
      });
      expect(document.documentElement.lang).toBe("en");
      expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("en");
    } finally {
      window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
      await setLanguagePreference("en");
    }
  });

  it("renders Import External Sessions in Storage tab, indexes it in Settings search, and triggers onOpenImportSessions", async () => {
    const user = userEvent.setup();
    const onOpenImportSessions = vi.fn();

    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="storage"
        onUpdateSettings={vi.fn()}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onOpenImportSessions={onOpenImportSessions}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText("Storage & Database")).toBeInTheDocument();
    expect(screen.getByText("Import External Sessions")).toBeInTheDocument();
    const importBtn = screen.getByTestId("settings-import-sessions-button");
    expect(importBtn).toHaveTextContent("Import Sessions…");

    await user.click(importBtn);
    expect(onOpenImportSessions).toHaveBeenCalledTimes(1);

    // Also discoverable via Settings search
    const searchInput = screen.getByLabelText("Search settings");
    await user.type(searchInput, "codex");
    expect(
      await screen.findByText("Import External Sessions"),
    ).toBeInTheDocument();
  });

  it("renders Child Session Defaults under Captain settings, probes options, and updates settings", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();

    vi.mocked(api.listAgentConnections).mockResolvedValueOnce([
      {
        id: "agent-1",
        name: "Claude Code",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "agent-2",
        name: "Codex CLI",
        transport: "stdio",
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "claude-sonnet-4",
        options: [
          { value: "claude-sonnet-4", name: "Claude Sonnet 4" },
          { value: "claude-opus-4", name: "Claude Opus 4" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ]);

    const { rerender } = render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(
      await screen.findByTestId("settings-captain-child-defaults-section"),
    ).toBeInTheDocument();
    expect(screen.getByText("Child Session Defaults")).toBeInTheDocument();

    // Default agent picker starts at "Inherit from Captain" and probes the default agent
    const agentSelect = screen.getByLabelText("Default child agent");
    expect(agentSelect).toHaveTextContent("Inherit from Captain");
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    // Probed Model & Thinking Level selects appear
    const modelSelect = await screen.findByLabelText("Model");
    await user.click(modelSelect);
    await user.click(screen.getByRole("option", { name: "Claude Opus 4" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainDefaultChildConfigOptions: { model: "claude-opus-4" },
    });

    // Selecting a specific child agent resets saved config options so stale options don't linger
    await user.click(agentSelect);
    await user.click(screen.getByRole("option", { name: "Codex CLI" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainDefaultChildAgentId: "agent-2",
      captainDefaultChildConfigOptions: {},
    });

    // Re-render with configured defaults and click "Reset to Inherit"
    rerender(
      <SettingsModal
        settings={{
          ...DEFAULT_SETTINGS,
          captainDefaultChildAgentId: "agent-2",
          captainDefaultChildConfigOptions: { model: "claude-opus-4" },
        }}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const resetBtn = await screen.findByTestId(
      "reset-captain-child-defaults-button",
    );
    await user.click(resetBtn);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      captainDefaultChildAgentId: null,
      captainDefaultChildConfigOptions: {},
    });
  });

  it("handles remote desktop updates cleanly in Settings -> About without standalone auto-update toggle", async () => {
    const user = userEvent.setup();
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-desktop-1",
      name: "My Windows PC",
      url: "http://192.168.1.50:7878",
      token: "tok",
    });
    vi.mocked(api.getServerUpdateConfig).mockResolvedValue({
      autoUpdateEnabled: false,
      checkIntervalMinutes: 60,
      selfUpdateSupported: true,
      autoUpdateSupported: false,
      target: "desktop",
    });

    const installSpy = vi.fn(
      async (
        onProgress?: (pct: number | null) => void,
        onStatus?: (status: updater.UpdateInstallStatus) => void,
      ) => {
        onProgress?.(100);
        onStatus?.({ stage: "restarting", percent: 100 });
      },
    );
    const checkSpy = vi
      .spyOn(updater, "checkForAppUpdate")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        version: "0.1.139",
        currentVersion: "0.1.138",
        notes: "Remote 1-click desktop update",
        date: "2026-12-29T00:00:00Z",
        target: "desktop",
        install: installSpy,
      });
    const onUpdateFound = vi.fn();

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
          onUpdateFound={onUpdateFound}
          onClose={vi.fn()}
        />,
      );

      // Desktop remote mode shows "Updates" (not "Server Updates") and hides standalone auto-update toggle
      await waitFor(() => {
        expect(api.getServerUpdateConfig).toHaveBeenCalled();
      });
      expect(
        screen.queryByText(/Automatic server updates/i),
      ).not.toBeInTheDocument();

      // 1st check: up to date
      await user.click(
        screen.getByRole("button", { name: /check for updates/i }),
      );
      expect(await screen.findByText(/you're up to date/i)).toBeInTheDocument();

      // 2nd check: update available -> shows "Helix v0.1.139 is available." and "Update & Restart"
      await user.click(
        screen.getByRole("button", { name: /check for updates/i }),
      );
      expect(
        await screen.findByText(/Helix v0\.1\.139 is available\./i),
      ).toBeInTheDocument();
      expect(onUpdateFound).toHaveBeenCalledTimes(1);

      const updateBtn = screen.getByRole("button", {
        name: /update & restart/i,
      });
      await user.click(updateBtn);
      expect(installSpy).toHaveBeenCalledTimes(1);
      expect(
        await screen.findByText(
          /Restarting & waiting for Helix to come back online/i,
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /restarting…/i }),
      ).toBeDisabled();
    } finally {
      checkSpy.mockRestore();
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(backend.isLocalBackend).mockReturnValue(true);
      vi.mocked(backend.getActiveRemoteBackend).mockReturnValue(null);
    }
  });

  it("shows standalone server auto-update toggle when connected to headless helix-server", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-headless-1",
      name: "Linux Server",
      url: "http://192.168.1.90:7878",
      token: "tok",
    });
    vi.mocked(api.getServerUpdateConfig).mockResolvedValue({
      autoUpdateEnabled: false,
      checkIntervalMinutes: 60,
      selfUpdateSupported: true,
      autoUpdateSupported: true,
      target: "server",
    });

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

      expect(
        await screen.findByText(/Automatic server updates \(when idle\)/i),
      ).toBeInTheDocument();
      expect(screen.getByText("Server Updates")).toBeInTheDocument();
    } finally {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(backend.isLocalBackend).mockReturnValue(true);
      vi.mocked(backend.getActiveRemoteBackend).mockReturnValue(null);
    }
  });

  it("toggles autoResumeInterruptedSessions in Captain settings", async () => {
    const user = userEvent.setup();
    const onUpdateSettings = vi.fn();

    render(
      <SettingsModal
        settings={DEFAULT_SETTINGS}
        appearance={TEST_APPEARANCE}
        systemPrefersDark={true}
        initialTab="captain"
        onUpdateSettings={onUpdateSettings}
        onResetSettings={vi.fn()}
        onUpdateAppearance={vi.fn()}
        onResetAppearance={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: /auto-resume interrupted sessions on startup/i,
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    await user.click(toggle);
    expect(onUpdateSettings).toHaveBeenCalledWith({
      autoResumeInterruptedSessions: true,
    });
  });
});
