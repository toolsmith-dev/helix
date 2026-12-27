import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import {
  clearNativeBrowserCacheForTest,
  hasPendingBrowserAutoOpen,
} from "./components/BrowserPanel";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";
import * as soundAlerts from "./utils/soundAlerts";
import * as desktopNotifications from "./utils/desktopNotifications";
import type { Project, Session } from "./types";
import {
  DEFAULT_SETTINGS,
  PINNED_SESSIONS_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
} from "./settings";
import {
  APPEARANCE_STORAGE_KEY,
  CUSTOM_THEMES_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  LEGACY_THEME_STORAGE_KEY,
} from "./themes";
import type { SessionActivity } from "./components/ProjectSidebar";

let latestTabBarProps: {
  sessionActivity?: Record<string, SessionActivity>;
  focusedSessionId?: string | null;
} | null = null;

let latestCommandPaletteProps: {
  onJumpToNextAttentionTab?: () => void;
  attentionTabCount?: number;
  attentionShortcutLabel?: string;
} | null = null;

vi.mock("./utils/soundAlerts", () => ({
  SOUND_ALERT_COOLDOWN_MS: 800,
  playSoundAlert: vi.fn(() => true),
  resetSoundAlertState: vi.fn(),
}));

vi.mock("./utils/desktopNotifications", () => ({
  isDesktopNotificationSupported: vi.fn(() => true),
  getDesktopNotificationPermission: vi.fn(() => "granted"),
  requestDesktopNotificationPermission: vi.fn().mockResolvedValue("granted"),
  focusHelixWindow: vi.fn().mockResolvedValue(undefined),
  showSessionNotification: vi.fn(() => null),
}));

vi.mock("./components/SessionTabBar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/SessionTabBar")>();
  const Actual = actual.default;
  const WrappedSessionTabBar: typeof Actual = (props) => {
    latestTabBarProps = {
      sessionActivity: props.sessionActivity,
      focusedSessionId: props.focusedSessionId,
    };
    return React.createElement(Actual, props);
  };
  return {
    ...actual,
    default: WrappedSessionTabBar,
  };
});

vi.mock("./components/CommandPalette", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/CommandPalette")>();
  const Actual = actual.default;
  const WrappedCommandPalette: typeof Actual = (props) => {
    latestCommandPaletteProps = {
      onJumpToNextAttentionTab: props.onJumpToNextAttentionTab,
      attentionTabCount: props.attentionTabCount,
      attentionShortcutLabel: props.attentionShortcutLabel,
    };
    return React.createElement(Actual, props);
  };
  return {
    ...actual,
    default: WrappedCommandPalette,
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("./backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: vi.fn(() => "local"),
    getActiveRemoteBackend: vi.fn(() => null),
    pairRemoteBackend: vi.fn(),
  };
});

vi.mock("./updater", () => ({
  FALLBACK_APP_VERSION: "0.1.1",
  getAppVersion: vi.fn().mockResolvedValue("0.1.1"),
  checkForAppUpdate: vi.fn(),
}));

vi.mock("./api", () => ({
  createMessage: vi.fn(),
  listTeamPresets: vi.fn().mockResolvedValue([]),
  listWorkerNodes: vi.fn().mockResolvedValue([]),
  probeWorkerNode: vi.fn().mockResolvedValue({ ok: true, os: "linux", agents: [] }),
  listProjectNodeMappings: vi.fn().mockResolvedValue([]),
  createTeamPreset: vi.fn(),
  updateTeamPreset: vi.fn(),
  deleteTeamPreset: vi.fn(),
  startTeamworkRun: vi.fn(),
  listTeamworkRunsForSession: vi.fn().mockResolvedValue([]),
  getTeamworkRunSnapshot: vi.fn(),
  getCaptainLiveState: vi.fn().mockResolvedValue(null),
  listCaptainWorkstreams: vi.fn().mockResolvedValue([]),
  cancelCaptainWorkstream: vi.fn().mockResolvedValue(undefined),
  dismissCaptainWorkstream: vi.fn().mockResolvedValue(undefined),
  listCaptainInternalMessages: vi.fn().mockResolvedValue([]),
  approveTeamworkRun: vi.fn(),
  resumeTeamworkRun: vi.fn(),
  cancelTeamworkRun: vi.fn(),
  listRemoteDelegations: vi.fn().mockResolvedValue([]),
  upsertTeamworkTask: vi.fn(),
  updateTeamworkTask: vi.fn(),
  deleteTeamworkTask: vi.fn(),
  retryTeamworkTask: vi.fn(),
  skipTeamworkTask: vi.fn(),
  addTeamworkNote: vi.fn(),
  mergeTeamworkTaskWorktree: vi.fn(),
  createProject: vi.fn(),
  createSession: vi.fn(),
  disconnectSessionAcp: vi.fn().mockResolvedValue(undefined),
  openSessionWindow: vi.fn().mockResolvedValue(undefined),
  openWorkspaceWindow: vi.fn().mockResolvedValue(undefined),
  focusSessionWindow: vi.fn().mockResolvedValue(false),
  reattachSessionWindow: vi.fn().mockResolvedValue(undefined),
  reattachWorkspaceWindow: vi.fn().mockResolvedValue(undefined),
  deleteSession: vi.fn(),
  getSession: vi.fn(),
  getSessionGitBranch: vi.fn().mockResolvedValue(null),
  listActiveSessions: vi.fn().mockResolvedValue(null),
  listProjects: vi.fn(),
  listSessionsForProject: vi.fn(),
  listStandaloneSessions: vi.fn(),
  listSkillsForProject: vi.fn(),
  getMemoryConfig: vi.fn().mockResolvedValue(null),
  updateMemoryConfig: vi.fn(),
  testMemoryConnection: vi.fn(),
  getQuickChatPermissionPolicy: vi.fn().mockResolvedValue("ask"),
  updateQuickChatPermissionPolicy: vi.fn().mockResolvedValue("ask"),
  getTerminalConfig: vi.fn().mockResolvedValue({ preferredShell: "auto" }),
  updateTerminalConfig: vi.fn().mockResolvedValue({ preferredShell: "auto" }),
  getAppControlConfig: vi.fn().mockResolvedValue({ enabled: false }),
  updateAppControlConfig: vi.fn().mockImplementation(async (cfg) => cfg),
  getCustomThemes: vi.fn().mockResolvedValue([]),
  saveCustomThemes: vi.fn().mockImplementation(async (themes) => themes),
  exportCustomThemes: vi.fn().mockResolvedValue({
    savedPath: "",
    fileName: "",
    sizeBytes: 0,
  }),
  exportSingleCustomTheme: vi.fn().mockResolvedValue({
    savedPath: "",
    fileName: "",
    sizeBytes: 0,
  }),
  previewCustomThemesImport: vi.fn().mockResolvedValue({ themes: [] }),
  importCustomThemes: vi.fn().mockImplementation(async (themes) => themes),
  getUiPreferences: vi.fn(),
  getUiSettings: vi.fn(),
  updateUiSettings: vi.fn().mockImplementation(async (s) => s),
  getUiAppearance: vi.fn(),
  updateUiAppearance: vi.fn().mockImplementation(async (a) => a),
  getPinnedSessions: vi.fn().mockResolvedValue([]),
  setPinnedSessions: vi.fn().mockImplementation(async (ids) => ids),
  togglePinSession: vi.fn().mockResolvedValue([]),
  getProjectActivityRollup: vi.fn().mockResolvedValue([]),
  getProjectActivitySummary: vi.fn().mockResolvedValue(null),
  listAllQueuedTasks: vi.fn().mockResolvedValue([]),
  getGlobalTaskQueueState: vi.fn().mockResolvedValue({ globalPaused: false }),
  pauseAllTaskQueues: vi.fn().mockResolvedValue({ globalPaused: true }),
  resumeAllTaskQueues: vi.fn().mockResolvedValue({ globalPaused: false }),
  setGlobalTaskQueuePaused: vi.fn().mockResolvedValue({ globalPaused: false }),
  onProjectActivityUpdated: vi.fn().mockResolvedValue(() => {}),
  onGlobalTaskQueueStateUpdated: vi.fn().mockResolvedValue(() => {}),
  getVoiceStatus: vi.fn().mockResolvedValue({
    modelId: "parakeet-tdt-0.6b-v3-int8",
    modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
    installed: false,
    loaded: false,
    downloading: false,
    downloadedBytes: 0,
    totalBytes: 0,
    modelDir: "",
    supported: true,
  }),
  voicePrewarm: vi.fn().mockResolvedValue(null),
  voiceStreamStart: vi.fn().mockResolvedValue({ streamId: "stream-1" }),
  voiceStreamChunk: vi.fn().mockResolvedValue(undefined),
  voiceStreamFinish: vi.fn().mockResolvedValue({ text: "", durationMs: 0 }),
  voiceStreamCancel: vi.fn().mockResolvedValue(undefined),
  onVoiceTranscriptPartial: vi.fn().mockResolvedValue(() => {}),
  updateProjectMetadata: vi.fn(),
  setProjectLifecycleStatus: vi.fn(),
  setProjectPinned: vi.fn(),
  setProjectGroup: vi.fn(),
  reorderProjects: vi.fn(),
  respondAppControl: vi.fn().mockResolvedValue(undefined),
  listAvailableShells: vi.fn().mockResolvedValue([]),
  listMessagesForSession: vi.fn(),
  listMcpServers: vi.fn().mockResolvedValue([]),
  listAgentSkills: vi.fn().mockResolvedValue([]),
  getAgentSkill: vi.fn(),
  saveAgentSkill: vi.fn(),
  deleteAgentSkill: vi.fn(),
  setAgentSkillEnabled: vi.fn(),
  getAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(false),
  setAgentSkillsCatalogInjectionEnabled: vi.fn().mockResolvedValue(undefined),
  listChatMacros: vi.fn().mockResolvedValue([]),
  createChatMacro: vi.fn(),
  updateChatMacro: vi.fn(),
  deleteChatMacro: vi.fn(),
  listIssues: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  listPullRequests: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  listAllPullRequests: vi.fn().mockResolvedValue({
    items: [],
    errors: [],
    configuredCount: 0,
    linkedProjects: [],
    unlinkedProjects: [],
  }),
  getIssue: vi.fn(),
  getPullRequest: vi.fn(),
  linkSessionSourceControlItem: vi.fn(),
  listSessionSourceControlLinks: vi.fn().mockResolvedValue([]),
  getProject: vi.fn().mockResolvedValue(null),
  getProjectGitBranches: vi.fn().mockResolvedValue({
    currentBranch: null,
    defaultBranch: null,
    branches: [],
  }),
  checkoutProjectGitBranch: vi.fn(),
  getProjectSourceControl: vi.fn().mockResolvedValue(null),
  detectProjectSourceControl: vi.fn().mockResolvedValue(null),
  updateProjectSourceControl: vi.fn(),
  deleteProjectSourceControl: vi.fn(),
  createPullRequest: vi.fn(),
  pushSessionGitBranch: vi.fn(),
  updateProjectMcpServers: vi.fn(),
  updateProjectMemory: vi.fn(),
  updateSessionMcpServers: vi.fn(),
  getBrowserConfig: vi.fn().mockResolvedValue({
    enabled: true,
    headless: true,
    executablePath: "",
    allowedDomains: [],
  }),
  updateBrowserConfig: vi.fn(),
  detectBrowserExecutable: vi.fn().mockResolvedValue(null),
  browserGetState: vi.fn().mockResolvedValue({
    url: "",
    title: "",
    screenshotBase64: null,
    elements: [],
    logs: [],
    isOpen: false,
    headless: true,
  }),
  screenGetStatus: vi.fn().mockResolvedValue({
    available: false,
    active: false,
  }),
  screenStart: vi.fn(),
  screenStop: vi.fn(),
  screenGetWsUrl: vi.fn(),
  browserOpen: vi.fn(),
  browserBack: vi.fn(),
  browserForward: vi.fn(),
  browserReload: vi.fn(),
  browserScreenshot: vi.fn(),
  browserScroll: vi.fn(),
  browserClickAt: vi.fn(),
  browserSendKey: vi.fn(),
  browserManualLogin: vi.fn(),
  browserClose: vi.fn(),
  browserPopoutWindow: vi.fn(),
  nativeBrowserOpen: vi.fn().mockResolvedValue(undefined),
  nativeBrowserSetBounds: vi.fn().mockResolvedValue(undefined),
  nativeBrowserHide: vi.fn().mockResolvedValue(undefined),
  nativeBrowserGetUrl: vi.fn().mockResolvedValue(null),
  nativeBrowserNav: vi.fn().mockResolvedValue(undefined),
  nativeBrowserClose: vi.fn().mockResolvedValue(undefined),
  listAgentConnections: vi.fn(),
  getInboxSummary: vi.fn().mockResolvedValue({
    actionNeededCount: 0,
    unreadNotificationsCount: 0,
    totalBadgeCount: 0,
    snoozedSessionsCount: 0,
    actionNeeded: [],
    snoozedSessions: [],
  }),
  listActionNeededItems: vi.fn().mockResolvedValue([]),
  listDismissedInboxActionItems: vi.fn().mockResolvedValue([]),
  dismissInboxActionItem: vi.fn().mockResolvedValue([]),
  restoreInboxActionItem: vi.fn().mockResolvedValue([]),
  clearDismissedInboxActionItems: vi.fn().mockResolvedValue(0),
  listNotifications: vi.fn().mockResolvedValue([]),
  resolvePermissionAction: vi.fn().mockResolvedValue(undefined),
  answerSessionQuestion: vi.fn().mockResolvedValue({
    sessionId: "",
    messageId: "",
    answered: true,
  }),
  replyToNotification: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn().mockResolvedValue(0),
  dismissNotification: vi.fn(),
  dismissAllNotifications: vi.fn().mockResolvedValue(0),
  snoozeSession: vi.fn(),
  unsnoozeSession: vi.fn(),
  onInboxUpdated: vi.fn().mockResolvedValue(() => {}),
  onNotificationCreated: vi.fn().mockResolvedValue(() => {}),
  onNotificationUpdated: vi.fn().mockResolvedValue(() => {}),
  onSessionSnoozeUpdated: vi.fn().mockResolvedValue(() => {}),
  listPermissionRules: vi.fn(),
  createAgentConnection: vi.fn(),
  updateAgentConnection: vi.fn(),
  deleteAgentConnection: vi.fn(),
  setDefaultAgentConnection: vi.fn(),
  detectAgentExecutable: vi.fn(),
  detectInstalledAgents: vi.fn().mockResolvedValue([]),
  bulkCreateAgentConnections: vi.fn().mockResolvedValue([]),
  listAgentAuthMethods: vi.fn().mockResolvedValue([]),
  startAgentAuth: vi.fn(),
  submitAgentAuthResponse: vi.fn(),
  cancelAgentAuth: vi.fn().mockResolvedValue(undefined),
  pickExecutableFile: vi.fn(),
  testAgentConnection: vi.fn(),
  checkSessionAgentAuth: vi.fn(),
  sessionSupportsImages: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
  cancelPrompt: vi.fn(),
  listSessionWorkspaceDirectory: vi.fn().mockResolvedValue([]),
  listSessionWorkspaceFiles: vi.fn(),
  readSessionWorkspaceFile: vi.fn(),
  sendPrompt: vi.fn(),
  getSessionStats: vi.fn(),
  getAutostartEnabled: vi.fn(),
  setAutostartEnabled: vi.fn(),
  updateSessionProject: vi.fn(),
  updateSessionTitle: vi.fn(),
  connectAcpSession: vi.fn(),
}));

describe("App", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    latestTabBarProps = null;
    latestCommandPaletteProps = null;
    localStorage.removeItem("helix_open_workspace_local");
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, onboardingCompleted: true }),
    );
    localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    localStorage.removeItem(LEGACY_THEME_STORAGE_KEY);
    localStorage.removeItem(CUSTOM_THEMES_STORAGE_KEY);
    localStorage.removeItem(PINNED_SESSIONS_STORAGE_KEY);
    localStorage.removeItem("helix_last_new_chat_project_id");
    localStorage.setItem("helix_sidebar_expanded_projects", JSON.stringify(["p1"]));
    localStorage.setItem("helix_sidebar_quick_chats_expanded", "true");
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(backend.getActiveBackendId).mockReturnValue("local");
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue(null);
    vi.mocked(listen).mockResolvedValue(() => {});
    vi.mocked(api.listActiveSessions).mockResolvedValue({
      promptSessionIds: [],
      teamworkSessionIds: [],
      pendingPermissionSessionIds: [],
    });
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
    vi.mocked(api.listSkillsForProject).mockResolvedValue([]);
    vi.mocked(api.listPermissionRules).mockResolvedValue([]);
    vi.mocked(api.deleteSession).mockResolvedValue(undefined);
    vi.mocked(api.connectAcpSession).mockResolvedValue([]);
    vi.mocked(api.sessionSupportsImages).mockResolvedValue(false);
    vi.mocked(api.getAutostartEnabled).mockResolvedValue(false);
    vi.mocked(api.setAutostartEnabled).mockImplementation(async (v) => v);
    vi.mocked(api.getSessionStats).mockResolvedValue({
      turns: 0,
      steps: 0,
      llmMs: 0,
      toolMs: 0,
      ttftSumMs: 0,
      ttftCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      totalTokens: 0,
      contextUsed: null,
      contextSize: null,
    });
    vi.mocked(api.getCustomThemes).mockResolvedValue([]);
    vi.mocked(api.saveCustomThemes).mockImplementation(async (themes) => themes);
    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: { ...DEFAULT_SETTINGS },
      hasSavedSettings: false,
      appearance: { ...DEFAULT_APPEARANCE },
      hasSavedAppearance: false,
      customThemes: [],
      hasSavedCustomThemes: false,
      pinnedSessionIds: [],
      hasSavedPinnedSessions: false,
    });
    vi.mocked(api.getUiSettings).mockResolvedValue({ ...DEFAULT_SETTINGS });
    vi.mocked(api.updateUiSettings).mockImplementation(async (s) => s);
    vi.mocked(api.getUiAppearance).mockResolvedValue({ ...DEFAULT_APPEARANCE });
    vi.mocked(api.updateUiAppearance).mockImplementation(async (a) => a);
    let mockPinnedIds: string[] = [];
    vi.mocked(api.getPinnedSessions).mockImplementation(async () => [...mockPinnedIds]);
    vi.mocked(api.setPinnedSessions).mockImplementation(async (ids) => {
      mockPinnedIds = [...ids];
      return [...mockPinnedIds];
    });
    vi.mocked(api.togglePinSession).mockImplementation(async (sessionId) => {
      mockPinnedIds = mockPinnedIds.includes(sessionId)
        ? mockPinnedIds.filter((id) => id !== sessionId)
        : [sessionId, ...mockPinnedIds];
      return [...mockPinnedIds];
    });
    vi.mocked(updater.checkForAppUpdate).mockResolvedValue(null);
  });

  it("renders empty state and opens ACP Agents tab inside Settings", async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    expect(screen.getByText(/Welcome to Helix/i)).toBeInTheDocument();
    expect(screen.getByText("Connect an ACP Agent")).toBeInTheDocument();
    expect(
      screen.getByText("Start a Quick Chat or Multi-Agent Team"),
    ).toBeInTheDocument();
    // Step 2 is a circled number (not a checkmark) and drops DAG jargon
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.queryByText(/DAG/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(/run a multi-agent team/i),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Configure your first ACP agent" }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Settings" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("tab", { name: "ACP Agents" }),
      ).toHaveAttribute("aria-selected", "true");
      expect(screen.getByText("Saved agents")).toBeInTheDocument();
    });
  });

  it("supports tiling multiple sessions side-by-side", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s1",
        project_id: "p1",
        title: "Chat One",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "s2",
        project_id: "p1",
        title: "Chat Two",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Chat One")).toBeInTheDocument();
    });

    await user.click(screen.getByText("Chat One"));
    await user.click(screen.getByRole("button", { name: "Tile Chat Two" }));

    // Mission Control tab remains open so the tab strip stays visible until it is closed
    expect(screen.getByTestId("tab-mission-control")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Close tab Mission Control" }),
    );

    // Both sessions are visible simultaneously in split view; redundant tab strip is hidden
    expect(
      screen.queryByRole("button", { name: "Close tab Chat One" }),
    ).not.toBeInTheDocument();

    // Tiling Chat Two focuses it: Chat Two has full composer, Chat One has compact reply bar
    const chatTwoInput = screen.getByPlaceholderText("Type a message...");
    const chatOneReply = screen.getByPlaceholderText("Reply to Chat One...");
    expect(chatTwoInput).toBeInTheDocument();
    expect(chatOneReply).toBeInTheDocument();

    const headingsBefore = screen.getAllByRole("heading", { level: 2 });
    const chatOneTile = headingsBefore[0].closest("[class*='min-h-0']")!
      .parentElement!;
    const chatTwoTile = headingsBefore[1].closest("[class*='min-h-0']")!
      .parentElement!;
    expect(chatTwoTile.className).toContain("border-primary/45");
    expect(chatOneTile.className).toContain("border-transparent");

    // Clicking the unfocused tile's reply bar focuses it and keeps tiles in their original slots
    await user.click(chatOneReply);
    expect(screen.getByPlaceholderText("Type a message...")).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText("Reply to Chat Two..."),
    ).toBeInTheDocument();
    const headings = screen.getAllByRole("heading", { level: 2 });
    expect(headings.map((h) => h.textContent)).toEqual([
      "Chat One",
      "Chat Two",
    ]);

    // Dragging Chat One's header onto Chat Two swaps their tile positions
    const tileOne = headings[0].closest("[data-tile-session-id]") as HTMLElement;
    const tileTwo = headings[1].closest("[data-tile-session-id]") as HTMLElement;
    const tileOneHeader = headings[0].closest("[class*='border-b']") as HTMLElement;

    vi.spyOn(tileOne, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 400,
      top: 0,
      bottom: 600,
      width: 400,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    vi.spyOn(tileTwo, "getBoundingClientRect").mockReturnValue({
      left: 400,
      right: 800,
      top: 0,
      bottom: 600,
      width: 400,
      height: 600,
      x: 400,
      y: 0,
      toJSON: () => {},
    });

    fireEvent.pointerDown(tileOneHeader, { button: 0, clientX: 80, clientY: 16 });
    fireEvent.pointerMove(window, { clientX: 520, clientY: 100 });
    fireEvent.pointerUp(window, { clientX: 520, clientY: 100 });

    const swappedHeadings = screen.getAllByRole("heading", { level: 2 });
    expect(swappedHeadings.map((h) => h.textContent)).toEqual([
      "Chat Two",
      "Chat One",
    ]);

    // Expanding a tile switches to single-pane mode and restores the tab strip
    const expandButtons = screen.getAllByRole("button", { name: "Expand tile" });
    expect(expandButtons).toHaveLength(2);
    await user.click(expandButtons[1]);
    expect(
      screen.getByRole("button", { name: "Close tab Chat One" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Expand tile" }),
    ).not.toBeInTheDocument();

    // Deleting a chat from the sidebar removes it from both sidebar and open tiles
    await user.click(screen.getByRole("button", { name: "Delete Chat One" }));
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("s1");
      expect(screen.queryByText("Chat One")).not.toBeInTheDocument();
    });
  });

  it("creates and opens a standalone quick chat not part of any project", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs1",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.createSession).mockResolvedValue(standalone);
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([standalone]);

    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "New chat" }));

    await waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith(null, "Quick chat");
      expect(
        screen.getByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();
    });
  });

  it("opens Command Palette via Ctrl+K", async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.keyboard("{Control>}k{/Control}");
    expect(
      screen.getByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("opens Settings modal from sidebar button", async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(
      screen.getByRole("dialog", { name: "Settings" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Show thinking process" }),
    ).toBeInTheDocument();
  });

  it("allows resizing the workspace sidebar by dragging its separator", async () => {
    localStorage.removeItem("helix_sidebar_width");
    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    const handle = screen.getByRole("separator", {
      name: "Resize workspace sidebar",
    });
    const sidebar = handle.previousElementSibling as HTMLElement;
    expect(sidebar.style.width).toBe("288px");

    fireEvent.mouseDown(handle, { clientX: 288 });
    fireEvent.mouseMove(window, { clientX: 360 });
    fireEvent.mouseUp(window);

    expect(sidebar.style.width).toBe("360px");
    expect(localStorage.getItem("helix_sidebar_width")).toBe("360");
  });

  it("renders sidebar as a slide-over drawer with backdrop on mobile viewports", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const { container } = render(<App />);
      await waitFor(() => {
        expect(api.listProjects).toHaveBeenCalled();
      });

      const rootEl = container.firstElementChild as HTMLElement;
      expect(rootEl.className).toContain("overflow-hidden");
      expect(rootEl.className).toContain("h-dvh");
      expect(rootEl.className).toContain("pt-[env(safe-area-inset-top)]");
      expect(rootEl.className).toContain("pb-[env(safe-area-inset-bottom)]");
      expect(rootEl.className).toContain("pl-[env(safe-area-inset-left)]");
      expect(rootEl.className).toContain("pr-[env(safe-area-inset-right)]");

      expect(
        screen.queryByRole("button", { name: "Settings" }),
      ).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Toggle sidebar" }));
      expect(
        screen.getByRole("button", { name: "Settings" }),
      ).toBeInTheDocument();
      const backdrop = screen.getByRole("button", {
        name: "Close sidebar backdrop",
      });
      const drawerWrapper = backdrop.previousElementSibling as HTMLElement;
      expect(drawerWrapper.className).toContain("bg-background");
      expect(drawerWrapper.className).toContain("max-w-[85vw]");
      const aside = drawerWrapper.querySelector("aside");
      expect(aside?.className).toContain("bg-card");

      // Opening Create Project from the mobile sidebar closes the drawer behind the modal
      await user.click(screen.getByRole("button", { name: "New project" }));
      expect(
        screen.getByRole("dialog", { name: "Create project" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Close sidebar backdrop" }),
      ).not.toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: "Close create project" }),
      );
      await user.click(screen.getByRole("button", { name: "Toggle sidebar" }));
      await user.click(
        screen.getByRole("button", { name: "Close sidebar backdrop" }),
      );
      expect(
        screen.queryByRole("button", { name: "Settings" }),
      ).not.toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("supports pointer-based resizing of the workspace sidebar separator", async () => {
    localStorage.removeItem("helix_sidebar_width");
    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    const handle = screen.getByRole("separator", {
      name: "Resize workspace sidebar",
    });
    expect(handle.className).toContain("touch-none");
    const sidebar = handle.previousElementSibling as HTMLElement;
    expect(sidebar.style.width).toBe("288px");

    fireEvent.pointerDown(handle, {
      clientX: 288,
      pointerId: 1,
      pointerType: "touch",
    });
    fireEvent.pointerMove(window, { clientX: 340, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 340, pointerId: 1 });

    expect(sidebar.style.width).toBe("340px");
    expect(localStorage.getItem("helix_sidebar_width")).toBe("340");
  });

  it("auto-pairs once when ?pair=CODE is present in web mode", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue(null);
    vi.mocked(backend.getActiveBackendId).mockReturnValue("");
    vi.mocked(backend.pairRemoteBackend).mockResolvedValue({
      id: "remote-1",
      name: "Remote",
      url: "http://localhost:3000",
      token: "tok",
    });

    const originalUrl = window.location.href;
    window.history.replaceState({}, "", "/?pair=AUTO-1234");
    try {
      render(<App />);
      await waitFor(() => {
        expect(backend.pairRemoteBackend).toHaveBeenCalledTimes(1);
      });
      expect(backend.pairRemoteBackend).toHaveBeenCalledWith(
        window.location.origin,
        "AUTO-1234",
        "Mobile / Web Browser",
      );
      expect(window.location.search).toBe("");
    } finally {
      window.history.replaceState({}, "", originalUrl);
    }
  });

  it("transitions from the pairing screen to the paired workspace without a hook-order crash", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.getActiveBackendId).mockReturnValue("");
    const remote = {
      id: "remote-1",
      name: "Remote",
      url: "http://localhost:3000",
      token: "tok",
    };
    let paired = false;
    vi.mocked(backend.getActiveRemoteBackend).mockImplementation(() =>
      paired ? remote : null,
    );
    vi.mocked(backend.pairRemoteBackend).mockImplementation(async () => {
      paired = true;
      return remote;
    });

    const originalUrl = window.location.href;
    window.history.replaceState({}, "", "/?pair=AUTO-5678");
    try {
      render(<App />);
      // Auto-pair flips the app into the paired workspace; hook order must stay
      // stable across this transition (regression for React error #310).
      expect(await screen.findByText("Welcome to Helix")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Servers \(Remote\)/i }),
      ).toBeInTheDocument();
    } finally {
      window.history.replaceState({}, "", originalUrl);
    }
  });

  it("opens a tiled BTW side session when submitting /btw from an open session", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const mainSession = {
      id: "s1",
      project_id: "p1",
      title: "Main Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const btwSession = {
      id: "s-btw",
      project_id: "p1",
      title: "BTW: What is 2+2?",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listMessagesForSession).mockImplementation(async (sid) => {
      if (sid === "s1") {
        return [
          {
            id: "m1",
            session_id: "s1",
            role: "user",
            content: "List URLs on example.com",
            created_at: "2026-01-01T00:00:00Z",
          },
          {
            id: "m2",
            session_id: "s1",
            role: "assistant",
            content: "Found https://iana.org/help/example-domains",
            created_at: "2026-01-01T00:00:01Z",
          },
        ];
      }
      return [];
    });
    vi.mocked(api.listSessionsForProject)
      .mockResolvedValueOnce([mainSession])
      .mockResolvedValue([mainSession, btwSession]);
    vi.mocked(api.createSession).mockResolvedValue(btwSession);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-btw",
      session_id: "s-btw",
      role: "user",
      content: "What is 2+2?",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<App />);

    await user.click(await screen.findByText("Main Chat"));
    await screen.findByText(/example-domains/);
    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "/btw What is 2+2?");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.createSession).toHaveBeenCalledWith(
        "p1",
        "BTW: What is 2+2?",
        "a1",
      );
      expect(api.createMessage).toHaveBeenCalledWith(
        "s-btw",
        "user",
        "What is 2+2?",
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s-btw",
        expect.stringContaining('Context from the parent conversation "Main Chat"'),
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s-btw",
        expect.stringContaining("Assistant: Found https://iana.org/help/example-domains"),
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s-btw",
        expect.stringContaining("Side question:\nWhat is 2+2?"),
      );
    });

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "BTW: What is 2+2?",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Main Chat" }),
    ).toBeInTheDocument();
  });

  it("opens a tiled BTW side session pre-loaded with a quote badge when clicking Side Question", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const mainSession = {
      id: "s1",
      project_id: "p1",
      title: "Main Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sideSession = {
      id: "s-side",
      project_id: "p1",
      title: "BTW: PKCE login flow",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listMessagesForSession).mockImplementation(async (sid) => {
      if (sid === "s1") {
        return [
          {
            id: "m1",
            session_id: "s1",
            role: "assistant",
            content: "Uses PKCE login flow on port 9119.",
            created_at: "2026-01-01T00:00:00Z",
          },
        ];
      }
      return [];
    });
    vi.mocked(api.listSessionsForProject)
      .mockResolvedValueOnce([mainSession])
      .mockResolvedValue([mainSession, sideSession]);
    vi.mocked(api.createSession).mockResolvedValue(sideSession);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-side",
      session_id: "s-side",
      role: "user",
      content: "> PKCE login flow\n\nWhy is port 9119 used?",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<App />);

    await user.click(await screen.findByText("Main Chat"));
    const msgEl = await screen.findByText(
      "Uses PKCE login flow on port 9119.",
    );

    const selSpy = vi.spyOn(window, "getSelection").mockImplementation(() => {
      const liveEl = screen.queryByText("Uses PKCE login flow on port 9119.");
      if (!liveEl) return null;
      return {
        isCollapsed: false,
        rangeCount: 1,
        toString: () => "PKCE login flow",
        anchorNode: liveEl,
        focusNode: liveEl,
        getRangeAt: () =>
          ({
            commonAncestorContainer: liveEl,
            getBoundingClientRect: () => ({
              left: 80,
              right: 220,
              top: 100,
              bottom: 120,
              width: 140,
              height: 20,
            }),
          }) as unknown as Range,
        removeAllRanges: vi.fn(),
      } as unknown as Selection;
    });

    try {
      fireEvent.mouseUp(msgEl);
      await user.click(screen.getByRole("button", { name: /Side Question/i }));

      expect(
        await screen.findByRole("heading", {
          level: 2,
          name: "BTW: PKCE login flow",
        }),
      ).toBeInTheDocument();
      expect(api.sendPrompt).not.toHaveBeenCalled();

      expect(await screen.findByText("PKCE login flow")).toBeInTheDocument();
      const inputs = screen.getAllByPlaceholderText("Type a message...");
      const sideInput = inputs[inputs.length - 1];
      await user.type(sideInput, "Why is port 9119 used?");
      const sendButtons = screen.getAllByRole("button", { name: "Send" });
      await user.click(sendButtons[sendButtons.length - 1]);

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s-side",
          expect.stringContaining('Context from the parent conversation "Main Chat"'),
          undefined,
        );
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s-side",
          expect.stringContaining("Side question:\n> PKCE login flow\n\nWhy is port 9119 used?"),
          undefined,
        );
      });
    } finally {
      selSpy.mockRestore();
    }
  });

  it("opens a BTW side question side-by-side with its parent in split view (not grid) when 3+ tabs are open, and restores single view on close", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const s1 = {
      id: "s1",
      project_id: "p1",
      title: "Chat One",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "s2",
      project_id: "p1",
      title: "Chat Two",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s3 = {
      id: "s3",
      project_id: "p1",
      title: "Chat Three",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const btwSession = {
      id: "s-btw",
      project_id: "p1",
      title: "BTW: Why split?",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listSessionsForProject)
      .mockResolvedValueOnce([s1, s2, s3])
      .mockResolvedValue([s1, s2, s3, btwSession]);
    vi.mocked(api.createSession).mockResolvedValue(btwSession);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-btw",
      session_id: "s-btw",
      role: "user",
      content: "Why split?",
      created_at: "2026-01-01T00:00:01Z",
    });

    render(<App />);
    await user.click(await screen.findByText("Chat One"));
    await user.click(await screen.findByText("Chat Two"));
    await user.click(await screen.findByText("Chat Three"));
    // Focus middle tab (Chat Two) in single view
    await user.click(screen.getAllByText("Chat Two")[0]);

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "/btw Why split?");
    await user.click(screen.getByRole("button", { name: "Send" }));

    // Should switch to split view showing [Chat Two, BTW: Why split?] — NOT grid
    await waitFor(() => {
      const headings = screen.getAllByRole("heading", { level: 2 });
      expect(headings.map((h) => h.textContent)).toEqual([
        "Chat Two",
        "BTW: Why split?",
      ]);
    });

    // Tab order should insert the BTW tab right after its parent (s2)
    await waitFor(() => {
      const saved = JSON.parse(
        localStorage.getItem("helix_open_workspace_local") ?? "null",
      );
      expect(saved.layoutMode).toBe("split");
      expect(saved.openSessionIds).toEqual(["s1", "s2", "s-btw", "s3"]);
      expect(saved.focusedSessionId).toBe("s-btw");
    });

    // Closing the BTW tab restores single view focused on the parent (Chat Two)
    await user.click(
      screen.getByRole("button", { name: "Close tab BTW: Why split?" }),
    );
    await waitFor(() => {
      const headings = screen.getAllByRole("heading", { level: 2 });
      expect(headings.map((h) => h.textContent)).toEqual(["Chat Two"]);
    });
    await waitFor(() => {
      const saved = JSON.parse(
        localStorage.getItem("helix_open_workspace_local") ?? "null",
      );
      expect(saved.layoutMode).toBe("single");
      expect(saved.focusedSessionId).toBe("s2");
    });
  });

  it("stays in grid view when opening a BTW side question while already in grid view", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const s1 = {
      id: "s1",
      project_id: "p1",
      title: "Chat One",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "s2",
      project_id: "p1",
      title: "Chat Two",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s3 = {
      id: "s3",
      project_id: "p1",
      title: "Chat Three",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const btwSession = {
      id: "s-btw",
      project_id: "p1",
      title: "BTW: Grid check",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listSessionsForProject)
      .mockResolvedValueOnce([s1, s2, s3])
      .mockResolvedValue([s1, s2, s3, btwSession]);
    vi.mocked(api.createSession).mockResolvedValue(btwSession);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-btw",
      session_id: "s-btw",
      role: "user",
      content: "Grid check",
      created_at: "2026-01-01T00:00:01Z",
    });

    render(<App />);
    await user.click(await screen.findByText("Chat One"));
    await user.click(await screen.findByText("Chat Two"));
    await user.click(await screen.findByText("Chat Three"));
    await user.click(screen.getByRole("button", { name: "Grid view" }));

    await waitFor(() => {
      const headings = screen.getAllByRole("heading", { level: 2 });
      expect(headings.map((h) => h.textContent)).toEqual([
        "Chat One",
        "Chat Two",
        "Chat Three",
      ]);
    });

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "/btw Grid check");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      const headings = screen.getAllByRole("heading", { level: 2 });
      expect(headings.map((h) => h.textContent)).toEqual([
        "Chat One",
        "Chat Two",
        "Chat Three",
        "BTW: Grid check",
      ]);
    });
    await waitFor(() => {
      const saved = JSON.parse(
        localStorage.getItem("helix_open_workspace_local") ?? "null",
      );
      expect(saved.layoutMode).toBe("grid");
    });
  });

  it("does not auto-restore single view on close if layout mode was manually changed", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const s1 = {
      id: "s1",
      project_id: "p1",
      title: "Chat One",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "s2",
      project_id: "p1",
      title: "Chat Two",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const btwSession = {
      id: "s-btw",
      project_id: "p1",
      title: "BTW: Keep split",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listSessionsForProject)
      .mockResolvedValueOnce([s1, s2])
      .mockResolvedValue([s1, s2, btwSession]);
    vi.mocked(api.createSession).mockResolvedValue(btwSession);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-btw",
      session_id: "s-btw",
      role: "user",
      content: "Keep split",
      created_at: "2026-01-01T00:00:01Z",
    });

    render(<App />);
    await user.click(await screen.findByText("Chat One"));
    await user.click(await screen.findByText("Chat Two"));

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "/btw Keep split");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      const headings = screen.getAllByRole("heading", { level: 2 });
      expect(headings.map((h) => h.textContent)).toEqual([
        "Chat Two",
        "BTW: Keep split",
      ]);
    });

    // Manually click Split view to affirm split layout
    await user.click(screen.getByRole("button", { name: "Split view" }));
    await user.click(
      screen.getByRole("button", { name: "Close tab BTW: Keep split" }),
    );

    await waitFor(() => {
      const saved = JSON.parse(
        localStorage.getItem("helix_open_workspace_local") ?? "null",
      );
      expect(saved.layoutMode).toBe("split");
      expect(saved.openSessionIds).toEqual(["s1", "s2"]);
    });
  });

  it("renders flush tiled chat panes with a draggable resize splitter", async () => {
    const user = userEvent.setup();
    localStorage.removeItem("helix_split_col_ratio");
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s1",
        project_id: "p1",
        title: "Pane One",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "s2",
        project_id: "p1",
        title: "Pane Two",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<App />);

    await user.click(await screen.findByText("Pane One"));
    await user.click(screen.getByRole("button", { name: "Tile Pane Two" }));

    const separator = await screen.findByRole("separator", {
      name: "Resize chat panes",
    });
    const gridContainer = separator.parentElement as HTMLElement;
    const leftPane = gridContainer.querySelector(
      '[data-tile-session-id="s1"]',
    ) as HTMLElement;
    expect(leftPane).not.toHaveClass("rounded-xl");
    expect(gridContainer.style.gridTemplateColumns).toBe(
      "minmax(0, 50fr) 4px minmax(0, 50fr)",
    );

    // In jsdom, container width falls back to 1000px when rect width is 0, so +150px => +15%
    fireEvent.mouseDown(separator, { clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 650 });
    fireEvent.mouseUp(window);

    expect(gridContainer.style.gridTemplateColumns).toBe(
      "minmax(0, 65fr) 4px minmax(0, 35fr)",
    );
    expect(localStorage.getItem("helix_split_col_ratio")).toBe("65");

    fireEvent.doubleClick(separator);
    expect(gridContainer.style.gridTemplateColumns).toBe(
      "minmax(0, 50fr) 4px minmax(0, 50fr)",
    );
    expect(localStorage.getItem("helix_split_col_ratio")).toBe("50");
  });

  it("keeps existing chat panes mounted without refetching when tile count changes (1 -> 2 -> 3 -> 2 -> 1)", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s1",
        project_id: "p1",
        title: "Pane One",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "s2",
        project_id: "p1",
        title: "Pane Two",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "s3",
        project_id: "p1",
        title: "Pane Three",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const { container } = render(<App />);

    // 1 pane: open Pane One
    await user.click(await screen.findByText("Pane One"));
    await waitFor(() => {
      expect(container.querySelector('[data-tile-session-id="s1"]')).not.toBeNull();
    });
    const s1TileEl = container.querySelector('[data-tile-session-id="s1"]');
    const s1InitialFetches = vi
      .mocked(api.listMessagesForSession)
      .mock.calls.filter(([id]) => id === "s1").length;
    expect(s1InitialFetches).toBeGreaterThanOrEqual(1);

    // 1 -> 2 panes: tile Pane Two
    await user.click(screen.getByRole("button", { name: "Tile Pane Two" }));
    await waitFor(() => {
      expect(container.querySelector('[data-tile-session-id="s2"]')).not.toBeNull();
    });
    const s2TileEl = container.querySelector('[data-tile-session-id="s2"]');
    expect(container.querySelector('[data-tile-session-id="s1"]')).toBe(s1TileEl);
    expect(
      vi.mocked(api.listMessagesForSession).mock.calls.filter(([id]) => id === "s1")
        .length,
    ).toBe(s1InitialFetches);

    const s2InitialFetches = vi
      .mocked(api.listMessagesForSession)
      .mock.calls.filter(([id]) => id === "s2").length;
    expect(s2InitialFetches).toBeGreaterThanOrEqual(1);

    // 2 -> 3 panes: tile Pane Three
    await user.click(screen.getByRole("button", { name: "Tile Pane Three" }));
    await waitFor(() => {
      expect(container.querySelector('[data-tile-session-id="s3"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-tile-session-id="s1"]')).toBe(s1TileEl);
    expect(container.querySelector('[data-tile-session-id="s2"]')).toBe(s2TileEl);
    expect(
      vi.mocked(api.listMessagesForSession).mock.calls.filter(([id]) => id === "s1")
        .length,
    ).toBe(s1InitialFetches);
    expect(
      vi.mocked(api.listMessagesForSession).mock.calls.filter(([id]) => id === "s2")
        .length,
    ).toBe(s2InitialFetches);

    // 3 -> 2 panes: close Pane Three
    const s3TileEl = container.querySelector('[data-tile-session-id="s3"]') as HTMLElement;
    await user.click(within(s3TileEl).getByRole("button", { name: "Close session" }));
    await waitFor(() => {
      expect(container.querySelector('[data-tile-session-id="s3"]')).toBeNull();
    });
    expect(container.querySelector('[data-tile-session-id="s1"]')).toBe(s1TileEl);
    expect(container.querySelector('[data-tile-session-id="s2"]')).toBe(s2TileEl);
    expect(
      vi.mocked(api.listMessagesForSession).mock.calls.filter(([id]) => id === "s1")
        .length,
    ).toBe(s1InitialFetches);
    expect(
      vi.mocked(api.listMessagesForSession).mock.calls.filter(([id]) => id === "s2")
        .length,
    ).toBe(s2InitialFetches);

    // 2 -> 1 pane: close Pane Two
    await user.click(within(s2TileEl as HTMLElement).getByRole("button", { name: "Close session" }));
    await waitFor(() => {
      expect(container.querySelector('[data-tile-session-id="s2"]')).toBeNull();
    });
    expect(container.querySelector('[data-tile-session-id="s1"]')).toBe(s1TileEl);
    expect(
      vi.mocked(api.listMessagesForSession).mock.calls.filter(([id]) => id === "s1")
        .length,
    ).toBe(s1InitialFetches);
  });

  it("shows update banner and title bar button when an app update is available, keeping button after banner dismiss", async () => {
    const user = userEvent.setup();
    const install = vi.fn().mockResolvedValue(undefined);
    vi.mocked(updater.checkForAppUpdate).mockResolvedValue({
      version: "0.2.0",
      currentVersion: "0.1.1",
      install,
    });

    render(<App />);

    expect(
      await screen.findByText("Helix v0.2.0 is available"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Install update v0.2.0" }),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Dismiss update notification" }),
    );
    expect(
      screen.queryByText("Helix v0.2.0 is available"),
    ).not.toBeInTheDocument();

    const chromeBtn = screen.getByRole("button", {
      name: "Install update v0.2.0",
    });
    expect(chromeBtn).toBeInTheDocument();
    await user.click(chromeBtn);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("remembers and restores open sessions and tiled layout across restarts when enabled", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        working_dir: "C:/work",
        instructions: "",
        default_agent_connection_id: null,
        default_config_options: "",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s1",
        project_id: "p1",
        title: "Chat One",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "s2",
        project_id: "p1",
        title: "Chat Two",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const first = render(<App />);
    await user.click(await screen.findByText("Chat One"));
    await user.click(screen.getByRole("button", { name: "Tile Chat Two" }));

    await waitFor(() => {
      const saved = JSON.parse(
        localStorage.getItem("helix_open_workspace_local") ?? "null",
      );
      expect(saved).toEqual({
        openSessionIds: ["s1", "s2"],
        focusedSessionId: "s2",
        layoutMode: "split",
        openMissionControlTab: true,
        openInboxTab: false,
        focusedWorkspaceTab: null,
      });
    });

    first.unmount();

    // Re-open the app: both tiled sessions and focus are restored automatically
    const second = render(<App />);
    await waitFor(() => {
      const headings = screen.getAllByRole("heading", { level: 2 });
      expect(headings.map((h) => h.textContent)).toEqual([
        "Chat One",
        "Chat Two",
      ]);
    });
    expect(
      screen.getByPlaceholderText("Reply to Chat One..."),
    ).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Type a message...")).toBeInTheDocument();
    second.unmount();

    // When disabled in settings, persisted sessions are not restored on launch
    localStorage.setItem(
      "helix_settings",
      JSON.stringify({ rememberOpenSessions: false }),
    );
    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });
    expect(
      screen.queryByRole("heading", { level: 2, name: "Chat One" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 2, name: "Chat Two" }),
    ).not.toBeInTheDocument();
  });

  it("renders ready-state Bento cards and agent status footer when ACP agents are configured", async () => {
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: JSON.stringify({ command: "agy", args: ["acp"] }),
        default_config_options: "{}",
        is_default: true,
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<App />);

    expect(await screen.findByText("New Quick Chat")).toBeInTheDocument();
    expect(screen.getByText("Orchestrate a Team")).toBeInTheDocument();
    expect(screen.getByText("Workspace & Projects")).toBeInTheDocument();
    expect(
      screen.getByText(/Antigravity ready · 1 agent configured · Local/i),
    ).toBeInTheDocument();
    // Violet icon + kbd hint convey team semantics; no redundant badge
    expect(screen.queryByText(/^Team$/)).not.toBeInTheDocument();
    expect(screen.getByText("Ctrl+Shift+N")).toBeInTheDocument();
    expect(screen.queryByText(/^DAG$/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /manage servers/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Servers \(/i)).not.toBeInTheDocument();
  });

  it("hides an untouched Quick chat from the sidebar and deletes it when its tab is closed", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs-empty",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.createSession).mockResolvedValue(standalone);
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([standalone]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => {
      expect(
        screen.getByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();
    });

    // Empty quick chat must not appear in the Quick Chats / Recent sidebar list
    const sidebar = screen.getByRole("complementary");
    expect(within(sidebar).queryByText("Quick chat")).not.toBeInTheDocument();

    // Closing the untouched tab deletes the session
    await user.click(screen.getByRole("button", { name: "Close tab Quick chat" }));
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("qs-empty");
    });
    expect(within(sidebar).queryByText("Quick chat")).not.toBeInTheDocument();
  });

  it("promotes a Quick chat into the sidebar once the user types in it and keeps it on close", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs-typed",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.createSession).mockResolvedValue(standalone);
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([standalone]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "New chat" }));
    const composer = await screen.findByPlaceholderText("Type a message...");

    const sidebar = screen.getByRole("complementary");
    expect(within(sidebar).queryByText("Quick chat")).not.toBeInTheDocument();

    await user.type(composer, "Hello");
    await waitFor(() => {
      expect(within(sidebar).getByText("Quick chat")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Close tab Quick chat" }));
    expect(api.deleteSession).not.toHaveBeenCalledWith("qs-typed");
    expect(within(sidebar).getByText("Quick chat")).toBeInTheDocument();
  });

  it("shows teamwork sessions as Working in the sidebar and keeps status across tab switches", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const list = handlers.get(eventName) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(eventName, list);
      return () => {};
    });

    const project = {
      id: "p1",
      name: "Alpha",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\alpha",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      memory_bank_id: null,
      memory_enabled: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess1 = {
      id: "s1",
      project_id: "p1",
      title: "Team Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess2 = {
      id: "s2",
      project_id: "p1",
      title: "Other Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([sess1, sess2]);

    render(<App />);
    const sidebar = screen.getByRole("complementary");
    await within(sidebar).findByText("Team Chat");

    // Emit teamwork:run_updated (running) for Team Chat
    for (const cb of handlers.get("teamwork:run_updated") ?? []) {
      cb({
        payload: {
          id: "run-1",
          session_id: "s1",
          goal_prompt: "Build feature",
          status: "running",
          config_json: "{}",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    }

    await waitFor(() => {
      expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
      expect(within(sidebar).getAllByText("Working")).toHaveLength(2);
    });

    // Open Other Chat and switch tabs — Team Chat stays Working in sidebar
    await user.click(within(sidebar).getByText("Other Chat"));
    await screen.findByPlaceholderText("Type a message...");
    expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
    expect(within(sidebar).getAllByText("Working")).toHaveLength(2);

    // Emit teamwork:run_updated (completed) in background — Working clears
    for (const cb of handlers.get("teamwork:run_updated") ?? []) {
      cb({
        payload: {
          id: "run-1",
          session_id: "s1",
          goal_prompt: "Build feature",
          status: "completed",
          config_json: "{}",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    }

    await waitFor(() => {
      expect(within(sidebar).queryByTitle("Agent running")).not.toBeInTheDocument();
      expect(within(sidebar).queryByText("Working")).not.toBeInTheDocument();
    });
  });

  it("keeps streaming sessions marked as Working in the sidebar when switching tabs", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const list = handlers.get(eventName) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(eventName, list);
      return () => {};
    });

    const project = {
      id: "p1",
      name: "Alpha",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\alpha",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      memory_bank_id: null,
      memory_enabled: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess1 = {
      id: "s1",
      project_id: "p1",
      title: "Streaming Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess2 = {
      id: "s2",
      project_id: "p1",
      title: "Idle Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([sess1, sess2]);

    render(<App />);
    const sidebar = screen.getByRole("complementary");
    await within(sidebar).findByText("Streaming Chat");

    // Open Streaming Chat and start streaming
    await user.click(within(sidebar).getByText("Streaming Chat"));
    await screen.findByPlaceholderText("Type a message...");

    for (const cb of handlers.get("prompt-update") ?? []) {
      cb({ payload: { session_id: "s1", type: "delta", delta: "Working..." } });
    }

    await waitFor(() => {
      expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
      expect(within(sidebar).getAllByText("Working")).toHaveLength(2);
    });

    // Switch to Idle Chat — Streaming Chat stays Working in sidebar
    await user.click(within(sidebar).getByText("Idle Chat"));
    await screen.findByPlaceholderText("Type a message...");
    expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
    expect(within(sidebar).getAllByText("Working")).toHaveLength(2);

    // Background stop event clears Working
    for (const cb of handlers.get("prompt-update") ?? []) {
      cb({ payload: { session_id: "s1", type: "stop" } });
    }

    await waitFor(() => {
      expect(within(sidebar).queryByTitle("Agent running")).not.toBeInTheDocument();
      expect(within(sidebar).queryByText("Working")).not.toBeInTheDocument();
    });
  });

  it("prevents default browser context menu on app surfaces and opens custom Edit menu on inputs", async () => {
    render(<App />);

    const nonInputEvt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(nonInputEvt);
    expect(nonInputEvt.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu", { name: "Edit actions" })).not.toBeInTheDocument();

    const input = document.createElement("input");
    document.body.appendChild(input);
    fireEvent.contextMenu(input, { clientX: 40, clientY: 40 });
    expect(screen.getByRole("menu", { name: "Edit actions" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Paste/i })).toBeInTheDocument();
    input.remove();
  });

  it("allows native context menu with spellcheck enabled on the chat composer", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs-spell",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.createSession).mockResolvedValue(standalone);
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValue([standalone]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "New chat" }));
    const composer = await screen.findByPlaceholderText("Type a message...");
    expect(composer).toHaveAttribute("spellcheck", "true");
    expect(composer).toHaveAttribute("data-allow-native-context-menu", "true");

    const evt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 80,
      clientY: 80,
    });
    composer.dispatchEvent(evt);
    expect(evt.defaultPrevented).toBe(false);
    expect(
      screen.queryByRole("menu", { name: "Edit actions" }),
    ).not.toBeInTheDocument();
  });

  it("dispatches app-control-request events for theme, side panel, file viewer, settings, and invalid params", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event) ?? [];
        handlers.set(
          event,
          cur.filter((item) => item !== cb),
        );
      };
    });

    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      {
        id: "s-ctrl",
        project_id: null,
        title: "Controlled Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue([
      "src/App.tsx",
    ]);
    vi.mocked(api.readSessionWorkspaceFile).mockImplementation(
      async (_sessionId, filePath) => {
        if (filePath === "src/App.tsx") {
          return {
            path: "src/App.tsx",
            relativePath: "src/App.tsx",
            content: "export default function App() { return null; }\n",
            sizeBytes: 46,
            isBinary: false,
            truncated: false,
            language: "tsx",
          };
        }
        throw new Error(`No such file: ${filePath}`);
      },
    );

    render(<App />);
    const sidebar = screen.getByRole("complementary");
    await within(sidebar).findByText("Controlled Chat");
    await user.click(within(sidebar).getByText("Controlled Chat"));
    await screen.findByPlaceholderText("Type a message...");

    const emitAppControl = (payload: unknown) => {
      for (const cb of handlers.get("app-control-request") ?? []) {
        cb({ payload });
      }
    };

    // 1. Switch theme to light
    emitAppControl({
      requestId: "req-theme",
      sessionId: "s-ctrl",
      action: "app_set_theme",
      params: { theme: "light" },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-theme",
        true,
        { theme: "light", requested: "light", colorMode: "light" },
        null,
        null,
      );
      expect(document.documentElement.classList.contains("dark")).toBe(false);
    });

    // 2. Open side panel to files tab
    emitAppControl({
      requestId: "req-panel",
      sessionId: "s-ctrl",
      action: "app_set_side_panel",
      params: { tab: "files", width: 500 },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-panel",
        true,
        expect.objectContaining({
          sessionId: "s-ctrl",
          open: true,
          activeTab: "files",
          width: 500,
        }),
        null,
        null,
      );
    });

    // 3. Open an existing file with line range
    emitAppControl({
      requestId: "req-file",
      sessionId: "s-ctrl",
      action: "app_open_file",
      params: { path: "src/App.tsx", startLine: 5, endLine: 15 },
    });
    await waitFor(() => {
      expect(api.readSessionWorkspaceFile).toHaveBeenCalledWith(
        "s-ctrl",
        "src/App.tsx",
      );
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-file",
        true,
        {
          sessionId: "s-ctrl",
          path: "src/App.tsx",
          startLine: 5,
          endLine: 15,
        },
        null,
        null,
      );
    });

    // 3b. Missing file returns structured NOT_FOUND error without crashing
    emitAppControl({
      requestId: "req-file-missing",
      sessionId: "s-ctrl",
      action: "app_open_file",
      params: { path: "src/does-not-exist.ts" },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-file-missing",
        false,
        null,
        "NOT_FOUND",
        expect.stringContaining("src/does-not-exist.ts"),
      );
    });

    // 4. Update chat settings, then atomically resetToDefaults + override
    emitAppControl({
      requestId: "req-settings",
      sessionId: "s-ctrl",
      action: "app_update_settings",
      params: { showThinking: false },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-settings",
        true,
        expect.objectContaining({
          settings: expect.objectContaining({ showThinking: false }),
        }),
        null,
        null,
      );
    });

    emitAppControl({
      requestId: "req-settings-reset-override",
      sessionId: "s-ctrl",
      action: "app_update_settings",
      params: { resetToDefaults: true, compactMessages: true },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-settings-reset-override",
        true,
        expect.objectContaining({
          settings: expect.objectContaining({
            showThinking: true,
            compactMessages: true,
          }),
        }),
        null,
        null,
      );
    });

    // Confirm subsequent app_get_settings reflects the atomic reset + override
    emitAppControl({
      requestId: "req-settings-check",
      sessionId: "s-ctrl",
      action: "app_get_settings",
      params: {},
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-settings-check",
        true,
        expect.objectContaining({
          settings: expect.objectContaining({
            showThinking: true,
            compactMessages: true,
          }),
        }),
        null,
        null,
      );
    });

    // 5. Invalid params return structured error without crashing
    emitAppControl({
      requestId: "req-invalid",
      sessionId: "s-ctrl",
      action: "app_set_theme",
      params: { theme: "neon-purple" },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-invalid",
        false,
        null,
        "INVALID_PARAMS",
        expect.any(String),
      );
    });
  });

  it("refreshes projects, sessions, themes, and agents live on app-control-changed events", async () => {
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event) ?? [];
        handlers.set(
          event,
          cur.filter((item) => item !== cb),
        );
      };
    });

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([]);
    vi.mocked(api.getCustomThemes).mockResolvedValue([]);

    const observedWindowScopes: string[] = [];
    const onWindowChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ scope?: string }>).detail;
      if (detail?.scope) observedWindowScopes.push(detail.scope);
    };
    window.addEventListener("helix-app-control-changed", onWindowChanged);

    try {
      render(<App />);
      const sidebar = screen.getByRole("complementary");

      await waitFor(() => {
        expect((handlers.get("app-control-changed") ?? []).length).toBeGreaterThan(0);
      });

      const emitChanged = (scope: string) => {
        for (const cb of handlers.get("app-control-changed") ?? []) {
          cb({ payload: { scope } });
        }
      };

      // Projects live refresh
      vi.mocked(api.listProjects).mockResolvedValueOnce([
        {
          id: "p-ai",
          name: "AI Created Project",
          description: "",
          instructions: "",
          working_dir: "/tmp/ai-proj",
          default_agent_connection_id: null,
          default_config_options: "{}",
          permission_policy: "ask",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);
      vi.mocked(api.listSessionsForProject).mockResolvedValueOnce([]);
      emitChanged("projects");
      expect(
        await within(sidebar).findByText("AI Created Project"),
      ).toBeInTheDocument();

      // Sessions live refresh
      vi.mocked(api.listStandaloneSessions).mockResolvedValueOnce([
        {
          id: "s-ai",
          project_id: null,
          title: "AI Created Chat",
          agent_connection_id: null,
          acp_session_id: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);
      emitChanged("sessions");
      expect(
        await within(sidebar).findByText("AI Created Chat"),
      ).toBeInTheDocument();

      // Themes, agents, macros, mcp_servers, settings
      const themesCallsBefore = vi.mocked(api.getCustomThemes).mock.calls.length;
      const agentsCallsBefore = vi.mocked(api.listAgentConnections).mock.calls.length;
      emitChanged("themes");
      emitChanged("agents");
      emitChanged("macros");
      emitChanged("mcp_servers");
      emitChanged("settings");

      await waitFor(() => {
        expect(vi.mocked(api.getCustomThemes).mock.calls.length).toBeGreaterThan(
          themesCallsBefore,
        );
        expect(
          vi.mocked(api.listAgentConnections).mock.calls.length,
        ).toBeGreaterThan(agentsCallsBefore);
      });
      expect(observedWindowScopes).toEqual(
        expect.arrayContaining([
          "projects",
          "sessions",
          "themes",
          "agents",
          "macros",
          "mcp_servers",
          "settings",
        ]),
      );
    } finally {
      window.removeEventListener("helix-app-control-changed", onWindowChanged);
    }
  });

  it("updates session updated_at in Recent sidebar immediately on prompt-update activity", async () => {
    const listeners: Record<string, Array<(e: { payload: unknown }) => void>> =
      {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      (listeners[eventName] ??= []).push(
        cb as (e: { payload: unknown }) => void,
      );
      return () => {};
    });

    const olderIso = new Date(Date.now() - 15 * 60_000).toISOString();
    const newerIso = new Date(Date.now() - 5 * 60_000).toISOString();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "/tmp",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: olderIso,
        updated_at: olderIso,
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s-old",
        project_id: "p1",
        title: "Older Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: olderIso,
        updated_at: olderIso,
      },
      {
        id: "s-mid",
        project_id: "p1",
        title: "Middle Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: newerIso,
        updated_at: newerIso,
      },
    ]);

    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText("Older Chat")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Recent$/i }));
    expect(screen.getByText("15m")).toBeInTheDocument();

    for (const cb of listeners["prompt-update"] ?? []) {
      cb({
        payload: {
          session_id: "s-old",
          type: "stop",
          stop_reason: "end_turn",
        },
      });
    }

    await waitFor(() => {
      expect(screen.getByText("now")).toBeInTheDocument();
    });
    expect(screen.queryByText("15m")).toBeNull();
  });

  it("prevents duplicate Quick Chats on rapid clicks and reuses an untouched empty Quick Chat", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs-single",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    let resolveCreate!: (value: typeof standalone) => void;
    vi.mocked(api.createSession).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValue([standalone]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    const newChatBtn = screen.getByRole("button", { name: "New chat" });
    // Trigger two rapid clicks while the first createSession is still in flight
    fireEvent.click(newChatBtn);
    fireEvent.click(newChatBtn);

    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(newChatBtn).toBeDisabled();

    resolveCreate(standalone);

    const composer = await screen.findByPlaceholderText("Type a message...");
    await waitFor(() => {
      expect(composer).toHaveFocus();
    });

    // Clicking "New chat" again while the untouched empty Quick Chat is open reuses it
    await user.click(newChatBtn);
    expect(api.createSession).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(composer).toHaveFocus();
    });
  });

  it("prevents duplicate Team sessions on rapid clicks and ignores repeated Ctrl+Shift+N", async () => {
    const teamSession = {
      id: "team-single",
      project_id: null,
      title: "Team session",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "agent-1",
        name: "Antigravity",
        transport: "stdio",
        config: JSON.stringify({ command: "agy", args: ["acp"] }),
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    let resolveCreate!: (value: typeof teamSession) => void;
    vi.mocked(api.createSession).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValue([teamSession]);

    render(<App />);
    const teamBtn = await screen.findByRole("button", {
      name: /Orchestrate a Team/i,
    });

    // Double-click and key-repeat should not create multiple team sessions
    fireEvent.click(teamBtn);
    fireEvent.click(teamBtn);
    fireEvent.keyDown(window, {
      key: "N",
      ctrlKey: true,
      shiftKey: true,
      repeat: true,
    });

    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(api.createSession).toHaveBeenCalledWith(null, "Team session");

    resolveCreate(teamSession);

    const composer = await screen.findByPlaceholderText(
      /Describe a complex task for the team/i,
    );
    await waitFor(() => {
      expect(composer).toHaveFocus();
    });

    // Closing an untouched Team session cleans it up
    fireEvent.click(screen.getByRole("button", { name: "Close tab Team session" }));
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("team-single");
    });
  });

  it("focuses the chat composer when switching tabs and when the window regains focus, without stealing focus from modals or search", async () => {
    const user = userEvent.setup();
    const s1 = {
      id: "s-focus-1",
      project_id: null,
      title: "First Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "s-focus-2",
      project_id: null,
      title: "Second Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };

    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2]);

    render(<App />);

    // Open First Chat from sidebar
    const firstSidebarItem = await screen.findByText("First Chat");
    await user.click(firstSidebarItem);
    const composer1 = await screen.findByPlaceholderText("Type a message...");
    await waitFor(() => {
      expect(composer1).toHaveFocus();
    });

    // Open Second Chat from sidebar -> switches active chat and focuses composer
    await user.click(screen.getByText("Second Chat"));
    await waitFor(() => {
      expect(screen.getByPlaceholderText("Type a message...")).toHaveFocus();
    });

    // Switch back to First Chat via tab bar -> focuses composer
    const closeFirstTabBtn = screen.getByRole("button", {
      name: "Close tab First Chat",
    });
    const firstTab = within(closeFirstTabBtn.parentElement!).getByRole(
      "button",
      { name: "First Chat" },
    );
    await user.click(firstTab);
    await waitFor(() => {
      expect(screen.getByPlaceholderText("Type a message...")).toHaveFocus();
    });

    // Blur composer and simulate returning to the OS/browser window -> refocuses composer
    const activeComposer = screen.getByPlaceholderText("Type a message...");
    activeComposer.blur();
    expect(activeComposer).not.toHaveFocus();
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(activeComposer).toHaveFocus();
    });

    // Focusing another text input (e.g. sidebar rename) should NOT be stolen on window focus
    await user.click(screen.getByRole("button", { name: "Rename First Chat" }));
    const renameInput = screen.getByLabelText("Rename sidebar chat");
    expect(renameInput).toHaveFocus();
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 30));
    expect(renameInput).toHaveFocus();
    await user.keyboard("{Escape}");

    // Opening Command Palette (role="dialog") should NOT have focus stolen on window focus
    await user.keyboard("{Control>}k{/Control}");
    const dialog = screen.getByRole("dialog", { name: "Command palette" });
    expect(dialog).toBeInTheDocument();
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 30));
    expect(activeComposer).not.toHaveFocus();
  });

  it("detaches a session to a new window without disconnecting ACP, focuses it on sidebar click, and reattaches on event", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const s1 = {
      id: "s-detach-1",
      project_id: null,
      title: "Detachable Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1]);
    vi.mocked(api.openSessionWindow).mockResolvedValue(undefined);
    vi.mocked(api.focusSessionWindow).mockResolvedValue(true);

    render(<App />);

    // Open session in main window
    await user.click(await screen.findByText("Detachable Chat"));
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();

    // Detach via header button -> opens native window, removes tab, does NOT disconnect ACP
    await user.click(
      screen.getByRole("button", { name: "Pop out to window" }),
    );
    expect(api.openSessionWindow).toHaveBeenCalledWith(
      "s-detach-1",
      "Detachable Chat",
    );
    expect(api.disconnectSessionAcp).not.toHaveBeenCalledWith("s-detach-1");
    expect(
      screen.queryByPlaceholderText("Type a message..."),
    ).not.toBeInTheDocument();

    // Clicking the session in sidebar while detached focuses the detached window instead of re-opening
    await user.click(screen.getByText("Detachable Chat"));
    expect(api.focusSessionWindow).toHaveBeenCalledWith("s-detach-1");
    expect(
      screen.queryByPlaceholderText("Type a message..."),
    ).not.toBeInTheDocument();

    // Emitting session-reattach brings it back into the main window
    for (const cb of handlers.get("session-reattach") ?? []) {
      cb({ payload: { sessionId: "s-detach-1" } });
    }
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("popout-error-toast")).not.toBeInTheDocument();
  });

  it("keeps the source tab open and shows an error toast when pop-out window fails to open", async () => {
    const user = userEvent.setup();
    const consoleErrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const s1: Session = {
        id: "s-detach-fail",
        project_id: null,
        title: "Stay Open Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      };
      vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1]);
      vi.mocked(api.openSessionWindow).mockRejectedValue(
        new Error("WebView2 environment options mismatch"),
      );

      render(<App />);

      await user.click(await screen.findByText("Stay Open Chat"));
      expect(
        await screen.findByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: "Pop out to window" }),
      );

      expect(api.openSessionWindow).toHaveBeenCalledWith(
        "s-detach-fail",
        "Stay Open Chat",
      );

      // Error toast is displayed and the user stays on their chat (NOT dumped on Mission Control)
      const toast = await screen.findByTestId("popout-error-toast");
      expect(toast).toHaveTextContent(
        /Failed to open pop-out window: WebView2 environment options mismatch/i,
      );
      expect(
        screen.getByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();

      // Dismissing the error toast clears it while keeping the chat open
      await user.click(
        screen.getByRole("button", { name: "Dismiss pop-out error" }),
      );
      expect(
        screen.queryByTestId("popout-error-toast"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it("hides Pop out to new window on primary Captain chat in Simple Mode, but keeps it in Advanced Mode and for normal chats", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-simple-popout-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const normalChat: Session = {
      id: "norm-chat-popout-1",
      project_id: null,
      title: "Normal Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:04:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      workspaceCaptain,
      normalChat,
    ]);

    render(<App />);

    // Switch to Simple Mode -> lands on primary Workspace Captain
    await user.click(await screen.findByTestId("ui-mode-simple"));
    await waitFor(() => {
      expect(screen.getByTestId("simple-mode-bar")).toBeInTheDocument();
    });
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();

    // Pop out button MUST be hidden on primary Captain chat in Simple Mode
    expect(
      screen.queryByRole("button", { name: "Pop out to window" }),
    ).not.toBeInTheDocument();

    // Switch to Advanced Mode -> Pop out button IS visible on Captain chat
    await user.click(screen.getByTestId("ui-mode-advanced"));
    await waitFor(() => {
      expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Pop out to window" }),
    ).toBeInTheDocument();

    // Open a normal chat in Advanced Mode -> Pop out button IS visible
    await user.click(await screen.findByText("Normal Chat"));
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Pop out to window" }),
    ).toBeInTheDocument();
  });

  it("remembers the last-used project on New chat and switches projects from the context bar", async () => {
    const user = userEvent.setup();
    const project = {
      id: "p1",
      name: "helix-acp",
      description: "",
      instructions: "",
      working_dir: "/dev/helix-acp",
      default_agent_connection_id: "agent-1",
      default_config_options: "{}",
      permission_policy: "ask" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const quickSession = {
      id: "qs-1",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const movedSession = {
      ...quickSession,
      project_id: "p1",
      title: "New chat",
      agent_connection_id: "agent-1",
    };
    const secondProjectSession = {
      id: "ps-2",
      project_id: "p1",
      title: "New chat",
      agent_connection_id: "agent-1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.getProject).mockResolvedValue(project);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([]);
    vi.mocked(api.createSession)
      .mockResolvedValueOnce(quickSession)
      .mockResolvedValueOnce(secondProjectSession);
    vi.mocked(api.updateSessionProject).mockResolvedValue(movedSession);
    vi.mocked(api.getProjectGitBranches).mockResolvedValue({
      currentBranch: "main",
      defaultBranch: "main",
      branches: ["main", "feature/ux"],
    });

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    // Click New chat -> defaults to Quick chat when no previous choice is stored
    await user.click(screen.getByRole("button", { name: "New chat" }));
    const projectSelector = await screen.findByRole("button", {
      name: "Select project",
    });
    expect(projectSelector).toHaveTextContent("No Project");

    // Switch project to helix-acp from the new chat context bar
    await user.click(projectSelector);
    await user.click(screen.getByRole("menuitemradio", { name: "helix-acp" }));

    await waitFor(() => {
      expect(api.updateSessionProject).toHaveBeenCalledWith("qs-1", "p1", true);
    });
    expect(
      screen.getByRole("button", { name: "Select project" }),
    ).toHaveTextContent("helix-acp");

    // Closing the untouched ephemeral project chat deletes it
    await user.click(screen.getByRole("button", { name: "Close tab New chat" }));
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("qs-1");
    });

    // Clicking New chat in the sidebar again remembers helix-acp!
    const sidebar = screen.getByRole("complementary");
    await user.click(within(sidebar).getByRole("button", { name: "New chat" }));
    await waitFor(() => {
      expect(api.createSession).toHaveBeenLastCalledWith(
        "p1",
        "New chat",
        "agent-1",
      );
    });
  });

  it("tracks completionState for prompt stop/error, window focus/visibility, tab switching, new runs, tab close, and syncActiveSessions", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    const s1 = {
      id: "s-attn-1",
      project_id: null,
      title: "Alpha Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "s-attn-2",
      project_id: null,
      title: "Beta Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    const s3 = {
      id: "s-attn-3",
      project_id: null,
      title: "Gamma Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:02Z",
      updated_at: "2026-01-01T00:00:02Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2, s3]);

    render(<App />);
    await user.click(await screen.findByText("Alpha Chat"));
    await user.click(screen.getByText("Beta Chat"));
    await user.click(screen.getByText("Gamma Chat"));
    // Gamma Chat (s3) is now focused; s1 and s2 are background tabs.
    expect(latestTabBarProps?.focusedSessionId).toBe("s-attn-3");

    // 1. Focused tab in a focused window finishing does NOT set completionState
    emit("prompt-update", { session_id: "s-attn-3", type: "stop" });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState ??
          null,
      ).toBeNull();
    });

    // 2. Background tab finishing sets completionState="finished" with ~6000ms pulse
    const beforeStop = Date.now();
    emit("prompt-update", { session_id: "s-attn-1", type: "stop" });
    await waitFor(() => {
      const act1 = latestTabBarProps?.sessionActivity?.["s-attn-1"];
      expect(act1?.completionState).toBe("finished");
      expect(act1?.completionPulseUntil).toBeGreaterThanOrEqual(
        beforeStop + 5500,
      );
      expect(act1?.completionPulseUntil).toBeLessThanOrEqual(
        Date.now() + 6500,
      );
    });

    // 3. Background tab erroring sets completionState="error"
    emit("prompt-update", { session_id: "s-attn-2", type: "error" });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBe("error");
    });

    // 4. syncActiveSessions (via ws-reconnected) preserves unread completionState
    vi.mocked(api.listActiveSessions).mockResolvedValue({
      promptSessionIds: [],
      teamworkSessionIds: [],
      pendingPermissionSessionIds: [],
    });
    emit("ws-reconnected", {});
    await waitFor(() => {
      expect(api.listActiveSessions).toHaveBeenCalledTimes(2);
    });
    expect(
      latestTabBarProps?.sessionActivity?.["s-attn-1"]?.completionState,
    ).toBe("finished");
    expect(
      latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
    ).toBe("error");

    // 5. Focused tab finishing while window is blurred sets completionState, then clears on window focus
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    emit("prompt-update", { session_id: "s-attn-3", type: "stop" });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBe("finished");
    });

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBeNull();
    });
    // Background tabs remain unread after window focus
    expect(
      latestTabBarProps?.sessionActivity?.["s-attn-1"]?.completionState,
    ).toBe("finished");

    // 6. Focused tab erroring while document.visibilityState === "hidden" sets error, then clears on visibilitychange back to visible
    const origVisibility = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    emit("prompt-update", { session_id: "s-attn-3", type: "error" });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBe("error");
    });

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBeNull();
    });
    if (origVisibility) {
      Object.defineProperty(document, "visibilityState", origVisibility);
    }

    // 7. Starting a new run on a background tab clears its completionState
    emit("prompt-update", { session_id: "s-attn-2", type: "delta" });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBeNull();
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-2"]?.isLoading,
      ).toBe(true);
    });

    // 8. Switching to a background tab clears its completionState immediately
    const closeAlphaBtn = screen.getByRole("button", {
      name: "Close tab Alpha Chat",
    });
    const alphaTab = within(closeAlphaBtn.parentElement!).getByRole("button", {
      name: "Alpha Chat",
    });
    await user.click(alphaTab);
    await waitFor(() => {
      expect(latestTabBarProps?.focusedSessionId).toBe("s-attn-1");
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-1"]?.completionState,
      ).toBeNull();
    });

    // 9. Closing a tab clears its completionState
    emit("prompt-update", { session_id: "s-attn-2", type: "stop" });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBe("finished");
    });
    await user.click(
      screen.getByRole("button", { name: "Close tab Beta Chat" }),
    );
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBeNull();
    });
  });

  it("handles teamwork:run_updated working-to-terminal transitions and ignores non-working terminal events", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    const s1 = {
      id: "tw-1",
      project_id: null,
      title: "Team One",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "tw-2",
      project_id: null,
      title: "Team Two",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2]);

    render(<App />);
    await user.click(await screen.findByText("Team One"));
    await user.click(screen.getByText("Team Two"));
    // Team Two is focused; Team One is background

    // Terminal event without prior working state does NOT mark completion or play sound
    emit("teamwork:run_updated", {
      id: "r0",
      session_id: "tw-1",
      goal_prompt: "Test",
      status: "completed",
    });
    expect(
      latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState ?? null,
    ).toBeNull();
    expect(soundAlerts.playSoundAlert).not.toHaveBeenCalled();

    // Working -> completed marks finished and plays sound
    emit("teamwork:run_updated", {
      id: "r1",
      session_id: "tw-1",
      goal_prompt: "Test",
      status: "running",
    });
    emit("teamwork:run_updated", {
      id: "r1",
      session_id: "tw-1",
      goal_prompt: "Test",
      status: "completed",
    });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBe("finished");
    });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledWith("finished", {
      preset: DEFAULT_SETTINGS.soundAlertPreset,
      volume: DEFAULT_SETTINGS.soundAlertVolume,
    });

    // Starting a new teamwork run clears completionState; failing sets error
    emit("teamwork:run_updated", {
      id: "r2",
      session_id: "tw-1",
      goal_prompt: "Test 2",
      status: "planning",
    });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBeNull();
    });
    emit("teamwork:run_updated", {
      id: "r2",
      session_id: "tw-1",
      goal_prompt: "Test 2",
      status: "failed",
    });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBe("error");
    });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledWith("error", {
      preset: DEFAULT_SETTINGS.soundAlertPreset,
      volume: DEFAULT_SETTINGS.soundAlertVolume,
    });

    // Working -> cancelled also sets error
    emit("teamwork:run_updated", {
      id: "r3",
      session_id: "tw-1",
      goal_prompt: "Test 3",
      status: "synthesizing",
    });
    emit("teamwork:run_updated", {
      id: "r3",
      session_id: "tw-1",
      goal_prompt: "Test 3",
      status: "cancelled",
    });
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBe("error");
    });
  });

  it("triggers playSoundAlert and showSessionNotification according to settings and focuses tab on notification click", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        soundAlertsEnabled: true,
        soundAlertOnFinish: true,
        soundAlertOnError: false,
        soundAlertOnPermission: true,
        soundAlertOnlyWhenUnfocused: true,
        soundAlertPreset: "crisp-ping",
        soundAlertVolume: 0.75,
        desktopNotificationsEnabled: true,
      }),
    );

    const s1 = {
      id: "alert-1",
      project_id: null,
      title: "Background Session",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "alert-2",
      project_id: null,
      title: "Focused Session",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2]);

    render(<App />);
    await user.click(await screen.findByText("Background Session"));
    await user.click(screen.getByText("Focused Session"));
    expect(latestTabBarProps?.focusedSessionId).toBe("alert-2");

    // Focused tab in focused window: soundAlertOnlyWhenUnfocused suppresses sound; window focused suppresses desktop notification
    emit("prompt-update", { session_id: "alert-2", type: "stop" });
    expect(soundAlerts.playSoundAlert).not.toHaveBeenCalled();
    expect(
      desktopNotifications.showSessionNotification,
    ).not.toHaveBeenCalled();

    // Background tab in focused window: plays sound with preset/volume, does NOT show desktop notification while window is focused
    emit("prompt-update", { session_id: "alert-1", type: "stop" });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(1);
    expect(soundAlerts.playSoundAlert).toHaveBeenLastCalledWith("finished", {
      preset: "crisp-ping",
      volume: 0.75,
    });
    expect(
      desktopNotifications.showSessionNotification,
    ).not.toHaveBeenCalled();

    // Error toggle disabled (soundAlertOnError: false): no sound even on background tab
    emit("prompt-update", { session_id: "alert-1", type: "error" });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(1);

    // Permission request on background tab when window is blurred: plays sound AND shows desktop notification
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    emit("acp-permission-request", {
      requestId: "req-1",
      sessionId: "alert-1",
      toolTitle: "Run command",
      options: [],
    });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(2);
    expect(soundAlerts.playSoundAlert).toHaveBeenLastCalledWith("permission", {
      preset: "crisp-ping",
      volume: 0.75,
    });
    expect(desktopNotifications.showSessionNotification).toHaveBeenCalledTimes(
      1,
    );
    const notifArgs = vi.mocked(desktopNotifications.showSessionNotification)
      .mock.calls[0][0];
    expect(notifArgs.title).toBe("Permission required");
    expect(notifArgs.body).toBe("Background Session");

    // Clicking the notification focuses/selects that session tab
    act(() => {
      notifArgs.onClick?.();
    });
    await waitFor(() => {
      expect(latestTabBarProps?.focusedSessionId).toBe("alert-1");
    });
  });

  it("respects soundAlertOnlyWhenUnfocused=false and soundAlertsEnabled=false", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        soundAlertsEnabled: true,
        soundAlertOnFinish: true,
        soundAlertOnlyWhenUnfocused: false,
        soundAlertPreset: "subtle-pop",
        soundAlertVolume: 0.4,
      }),
    );

    const s1 = {
      id: "always-sound-1",
      project_id: null,
      title: "Always Alert Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1]);

    const { unmount } = render(<App />);
    await user.click(await screen.findByText("Always Alert Chat"));
    expect(latestTabBarProps?.focusedSessionId).toBe("always-sound-1");

    // Plays even on the focused tab in a focused window when soundAlertOnlyWhenUnfocused=false
    emit("prompt-update", { session_id: "always-sound-1", type: "stop" });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(1);
    expect(soundAlerts.playSoundAlert).toHaveBeenLastCalledWith("finished", {
      preset: "subtle-pop",
      volume: 0.4,
    });
    unmount();

    // Master switch off suppresses all sound alerts
    vi.mocked(soundAlerts.playSoundAlert).mockClear();
    handlers.clear();
    localStorage.removeItem("helix_open_workspace_local");
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        soundAlertsEnabled: false,
        soundAlertOnlyWhenUnfocused: false,
      }),
    );

    render(<App />);
    await user.click(await screen.findByText("Always Alert Chat"));
    emit("prompt-update", { session_id: "always-sound-1", type: "stop" });
    emit("prompt-update", { session_id: "always-sound-1", type: "error" });
    emit("acp-permission-request", {
      requestId: "req-muted",
      sessionId: "always-sound-1",
      toolTitle: "Read file",
      options: [],
    });
    expect(soundAlerts.playSoundAlert).not.toHaveBeenCalled();
  });

  it("jumps to next attention tab via Ctrl+Shift+A prioritizing permission -> error -> finished and passes props to CommandPalette", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    const sessions = [
      {
        id: "tab-a",
        project_id: null,
        title: "Tab A",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "tab-b",
        project_id: null,
        title: "Tab B",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:01Z",
        updated_at: "2026-01-01T00:00:01Z",
      },
      {
        id: "tab-c",
        project_id: null,
        title: "Tab C",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:02Z",
        updated_at: "2026-01-01T00:00:02Z",
      },
      {
        id: "tab-d",
        project_id: null,
        title: "Tab D",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:03Z",
        updated_at: "2026-01-01T00:00:03Z",
      },
    ];
    vi.mocked(api.listStandaloneSessions).mockResolvedValue(sessions);

    render(<App />);
    for (const s of sessions) {
      await user.click(await screen.findByText(s.title));
    }
    // Switch back to Tab A as the focused idle tab
    const closeTabABtn = screen.getByRole("button", {
      name: "Close tab Tab A",
    });
    await user.click(
      within(closeTabABtn.parentElement!).getByRole("button", {
        name: "Tab A",
      }),
    );
    expect(latestTabBarProps?.focusedSessionId).toBe("tab-a");

    // Set Tab B -> finished, Tab C -> error, Tab D -> pending permission
    emit("prompt-update", { session_id: "tab-b", type: "stop" });
    emit("prompt-update", { session_id: "tab-c", type: "error" });
    emit("acp-permission-request", {
      requestId: "req-d",
      sessionId: "tab-d",
      toolTitle: "Edit file",
      options: [],
    });

    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["tab-b"]?.completionState,
      ).toBe("finished");
      expect(
        latestTabBarProps?.sessionActivity?.["tab-c"]?.completionState,
      ).toBe("error");
      expect(
        latestTabBarProps?.sessionActivity?.["tab-d"]?.hasPendingPermission,
      ).toBe(true);
    });

    // Open CommandPalette and verify props passed
    await user.keyboard("{Control>}k{/Control}");
    expect(
      screen.getByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();
    expect(latestCommandPaletteProps?.attentionTabCount).toBe(3);
    expect(latestCommandPaletteProps?.attentionShortcutLabel).toBe(
      "Ctrl+Shift+A",
    );
    expect(typeof latestCommandPaletteProps?.onJumpToNextAttentionTab).toBe(
      "function",
    );
    await user.keyboard("{Escape}");

    // 1st Ctrl+Shift+A -> jumps to Tab D (permission, highest priority)
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(latestTabBarProps?.focusedSessionId).toBe("tab-d");
    });

    // 2nd Ctrl+Shift+A -> jumps to Tab C (error, next priority) and clears its error state
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(latestTabBarProps?.focusedSessionId).toBe("tab-c");
      expect(
        latestTabBarProps?.sessionActivity?.["tab-c"]?.completionState,
      ).toBeNull();
    });

    // Simulate permission on Tab D resolved via syncActiveSessions so only Tab B (finished) remains
    vi.mocked(api.listActiveSessions).mockResolvedValue({
      promptSessionIds: [],
      teamworkSessionIds: [],
      pendingPermissionSessionIds: [],
    });
    emit("ws-reconnected", {});
    await waitFor(() => {
      expect(
        latestTabBarProps?.sessionActivity?.["tab-d"]?.hasPendingPermission,
      ).toBe(false);
    });

    // 3rd Ctrl+Shift+A -> jumps to Tab B (finished) and clears its finished state
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(latestTabBarProps?.focusedSessionId).toBe("tab-b");
      expect(
        latestTabBarProps?.sessionActivity?.["tab-b"]?.completionState,
      ).toBeNull();
    });
  });

  it("closes native WebView on idle tab close and session delete, keeps busy tab WebView alive until idle, and defers background visible:true opens", async () => {
    clearNativeBrowserCacheForTest();
    const user = userEvent.setup();
    const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      const wrapped = cb as (event: { payload: unknown }) => void;
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
      };
    });
    const emit = (eventName: string, payload: unknown) => {
      act(() => {
        listeners.get(eventName)?.forEach((fn) => fn({ payload }));
      });
    };

    const sIdle = {
      id: "sess-idle",
      project_id: null,
      title: "Idle Browser Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sBusy = {
      id: "sess-busy",
      project_id: null,
      title: "Busy Browser Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sDelete = {
      id: "sess-delete",
      project_id: null,
      title: "Delete Browser Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      sIdle,
      sBusy,
      sDelete,
    ]);
    vi.mocked(api.deleteSession).mockResolvedValue(undefined);

    render(<App />);

    // Open all 3 sessions in single-tab mode (sDelete is focused, sIdle & sBusy are background tabs)
    await user.click(await screen.findByText("Idle Browser Chat"));
    await user.click(screen.getByText("Busy Browser Chat"));
    await user.click(screen.getByText("Delete Browser Chat"));

    // Background tab receives native-browser-agent-open with visible:true -> deferred via pending flag
    emit("native-browser-agent-open", {
      sessionId: "sess-idle",
      url: "https://deferred.example",
      visible: true,
    });
    expect(hasPendingBrowserAutoOpen("sess-idle")).toBe(true);

    // Background tab receives visible:false -> NOT marked pending
    emit("native-browser-agent-open", {
      sessionId: "sess-busy",
      url: "https://silent.example",
      visible: false,
    });
    expect(hasPendingBrowserAutoOpen("sess-busy")).toBe(false);

    // Mark sBusy as actively running via prompt-update delta
    emit("prompt-update", {
      session_id: "sess-busy",
      type: "delta",
      delta: "working...",
    });
    await waitFor(() => {
      expect(latestTabBarProps?.sessionActivity?.["sess-busy"]?.isLoading).toBe(
        true,
      );
    });

    vi.mocked(api.nativeBrowserClose).mockClear();
    vi.mocked(api.nativeBrowserHide).mockClear();

    // Closing IDLE tab calls nativeBrowserClose immediately and clears pending state
    await user.click(
      screen.getByRole("button", { name: "Close tab Idle Browser Chat" }),
    );
    expect(api.nativeBrowserClose).toHaveBeenCalledWith("sess-idle");
    expect(hasPendingBrowserAutoOpen("sess-idle")).toBe(false);

    // Closing BUSY tab hides WebView and keeps it alive (does NOT call nativeBrowserClose yet)
    await user.click(
      screen.getByRole("button", { name: "Close tab Busy Browser Chat" }),
    );
    expect(api.nativeBrowserClose).not.toHaveBeenCalledWith("sess-busy");
    expect(api.nativeBrowserHide).toHaveBeenCalledWith("sess-busy");

    // Once the busy agent finishes while the tab is still closed, nativeBrowserClose is called
    emit("prompt-update", {
      session_id: "sess-busy",
      type: "stop",
      stop_reason: "end_turn",
    });
    await waitFor(() => {
      expect(api.nativeBrowserClose).toHaveBeenCalledWith("sess-busy");
    });

    // Deleting a session always calls nativeBrowserClose
    await user.click(
      screen.getByRole("button", { name: "Delete Delete Browser Chat" }),
    );
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("sess-delete");
      expect(api.nativeBrowserClose).toHaveBeenCalledWith("sess-delete");
    });
  });

  it("survives a corrupted persisted remote backend URL on startup and allows recovery via Backends & Paired Devices", async () => {
    const user = userEvent.setup();
    const brokenRemote = {
      id: "remote-corrupt-1",
      name: "Broken Remote",
      url: "192.168.1.99:7878",
      token: "",
    };
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([brokenRemote]),
    );
    localStorage.setItem("helix_active_backend", "remote-corrupt-1");
    vi.mocked(backend.getActiveBackendId).mockImplementation(() => {
      return localStorage.getItem("helix_active_backend") || "local";
    });
    vi.mocked(backend.getActiveRemoteBackend).mockImplementation(() => {
      const id = localStorage.getItem("helix_active_backend");
      return (
        backend.listRemoteBackends().find((b) => b.id === id) ?? null
      );
    });
    vi.mocked(api.listProjects).mockRejectedValue(
      new Error("Invalid server URL"),
    );

    render(<App />);

    // App stays alive and shows the recovery banner instead of crashing to a blank screen
    expect(
      await screen.findByText(/Invalid server URL for/i),
    ).toBeInTheDocument();

    // User can open Backends & Paired Devices directly from the banner
    await user.click(
      screen.getByRole("button", { name: /Open Backends & Paired Devices/i }),
    );
    const backendsDialog = screen.getByRole("dialog", {
      name: "Backends & Paired Devices",
    });
    expect(backendsDialog).toBeInTheDocument();
    expect(within(backendsDialog).getByText("Broken Remote")).toBeInTheDocument();
    expect(within(backendsDialog).getByText("Invalid URL")).toBeInTheDocument();

    // Remove the corrupted server and recover back to Local
    await user.click(
      within(backendsDialog).getByRole("button", {
        name: "Remove Broken Remote",
      }),
    );

    expect(backend.listRemoteBackends()).toEqual([]);
    expect(
      screen.queryByText(/Invalid server URL for/i),
    ).not.toBeInTheDocument();
  });

  it("pins and unpins a chat from the open tab right-click menu in sync with the sidebar", async () => {
    const user = userEvent.setup();
    localStorage.removeItem("helix_pinned_sessions");
    localStorage.removeItem("helix_sidebar_view");
    const standaloneSession = {
      id: "sess-tab-pin",
      project_id: null,
      title: "Pin From Tab Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([standaloneSession]);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([]);

    render(<App />);

    // Open the chat from the sidebar so it appears in the tab bar
    await user.click(
      await screen.findByRole("button", { name: "Pin From Tab Chat" }),
    );

    const tabStrip = await screen.findByTestId("session-tab-strip");
    const tabButton = within(tabStrip).getByRole("button", {
      name: "Pin From Tab Chat",
    });

    expect(
      screen.queryByRole("button", { name: "Toggle Pinned" }),
    ).not.toBeInTheDocument();

    // Right-click tab -> Pin chat
    fireEvent.contextMenu(tabButton.parentElement!, {
      clientX: 100,
      clientY: 20,
    });
    await user.click(screen.getByRole("menuitem", { name: "Pin chat" }));

    expect(
      screen.getByRole("button", { name: "Toggle Pinned" }),
    ).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem("helix_pinned_sessions")!),
    ).toEqual(["sess-tab-pin"]);

    // Right-click tab again -> Unpin chat
    fireEvent.contextMenu(tabButton.parentElement!, {
      clientX: 100,
      clientY: 20,
    });
    await user.click(screen.getByRole("menuitem", { name: "Unpin chat" }));

    expect(
      screen.queryByRole("button", { name: "Toggle Pinned" }),
    ).not.toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem("helix_pinned_sessions")!),
    ).toEqual([]);
  });

  it("opens projects in tabs so users can switch between project settings and chats, and opens project settings from a project chat tab context menu", async () => {
    const user = userEvent.setup();
    const project = {
      id: "p1",
      name: "Helix",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\helix-acp",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const projectChat = {
      id: "s-proj-1",
      project_id: "p1",
      title: "Helix Feature Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const quickChat = {
      id: "s-quick-1",
      project_id: null,
      title: "Standalone Quick Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([projectChat]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([quickChat]);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([]);

    render(<App />);

    // Open both a project chat and a quick chat
    await user.click(
      await screen.findByRole("button", { name: "Helix Feature Chat" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Standalone Quick Chat" }),
    );

    const tabStrip = await screen.findByTestId("session-tab-strip");

    // Quick chat tab right-click menu should NOT show "Open project settings"
    const quickTabBtn = within(tabStrip).getByRole("button", {
      name: "Standalone Quick Chat",
    });
    fireEvent.contextMenu(quickTabBtn.parentElement!, {
      clientX: 100,
      clientY: 20,
    });
    expect(
      screen.queryByRole("menuitem", { name: "Open project settings" }),
    ).not.toBeInTheDocument();

    // Project chat tab right-click menu SHOULD show "Open project settings" and open a project tab
    const projChatTabBtn = within(tabStrip).getByRole("button", {
      name: "Helix Feature Chat",
    });
    fireEvent.contextMenu(projChatTabBtn.parentElement!, {
      clientX: 100,
      clientY: 20,
    });
    await user.click(
      screen.getByRole("menuitem", { name: "Open project settings" }),
    );

    // Project tab now exists in the tab bar alongside the chat tabs
    const projectTabBtn = within(tabStrip).getByRole("button", {
      name: "Helix",
    });
    expect(projectTabBtn).toBeInTheDocument();
    expect(
      await screen.findByRole("tab", { name: "Configuration" }),
    ).toBeInTheDocument();

    // Switching back to a chat tab keeps the project tab open
    await user.click(projChatTabBtn);
    await waitFor(() => {
      expect(
        screen.queryByRole("tab", { name: "Configuration" }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(tabStrip).getByRole("button", { name: "Helix" }),
    ).toBeInTheDocument();

    // Clicking the project tab switches back to project settings without losing it
    await user.click(
      within(tabStrip).getByRole("button", { name: "Helix" }),
    );
    expect(
      await screen.findByRole("tab", { name: "Configuration" }),
    ).toBeInTheDocument();

    // Closing the project tab removes it and returns to the active chat tab
    await user.click(
      within(tabStrip).getByRole("button", { name: "Close tab Helix" }),
    );
    await waitFor(() => {
      expect(
        within(tabStrip).queryByRole("button", { name: "Helix" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole("tab", { name: "Configuration" }),
    ).not.toBeInTheDocument();
  });

  it("hydrates UI preferences and pinned sessions from SQLite on startup", async () => {
    const customTheme = {
      id: "custom-aurora-1" as const,
      name: "Aurora",
      polarity: "dark" as const,
      basePresetId: "nord" as const,
      overrides: { primary: "180 80% 50%" },
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    };
    const remoteSettings = {
      ...DEFAULT_SETTINGS,
      compactMessages: true,
      soundAlertPreset: "soft-chime" as const,
    };
    const remoteAppearance = {
      ...DEFAULT_APPEARANCE,
      colorMode: "dark" as const,
      darkPreset: customTheme.id,
      fontSize: "comfortable" as const,
    };

    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: remoteSettings,
      hasSavedSettings: true,
      appearance: remoteAppearance,
      hasSavedAppearance: true,
      customThemes: [customTheme],
      hasSavedCustomThemes: true,
      pinnedSessionIds: ["s-pin-1"],
      hasSavedPinnedSessions: true,
    });

    render(<App />);

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-theme")).toBe(
        customTheme.id,
      );
      expect(document.documentElement.getAttribute("data-font-size")).toBe(
        "comfortable",
      );
    });

    // Hydrated values are mirrored to localStorage cache without overwriting SQLite
    expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}")).toMatchObject({
      compactMessages: true,
      soundAlertPreset: "soft-chime",
    });
    expect(JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) || "[]")).toEqual([
      "s-pin-1",
    ]);
    expect(api.updateUiSettings).not.toHaveBeenCalled();
    expect(api.updateUiAppearance).not.toHaveBeenCalled();
    expect(api.saveCustomThemes).not.toHaveBeenCalled();
    expect(api.setPinnedSessions).not.toHaveBeenCalled();
  });

  it("migrates existing localStorage preferences and pinned sessions to SQLite on first run", async () => {
    const localSettings = { ...DEFAULT_SETTINGS, defaultUseWorktree: true };
    const localAppearance = {
      ...DEFAULT_APPEARANCE,
      colorMode: "light" as const,
      lightPreset: "warm-alabaster" as const,
    };
    const localTheme = {
      id: "custom-local-1" as const,
      name: "Local Sunset",
      polarity: "dark" as const,
      basePresetId: "tokyo-night" as const,
      overrides: {},
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    };

    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(localSettings));
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(localAppearance));
    localStorage.setItem(
      CUSTOM_THEMES_STORAGE_KEY,
      JSON.stringify({ version: 1, themes: [localTheme] }),
    );
    localStorage.setItem(
      PINNED_SESSIONS_STORAGE_KEY,
      JSON.stringify(["s-local-1", "s-local-2"]),
    );

    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: { ...DEFAULT_SETTINGS },
      hasSavedSettings: false,
      appearance: { ...DEFAULT_APPEARANCE },
      hasSavedAppearance: false,
      customThemes: [],
      hasSavedCustomThemes: false,
      pinnedSessionIds: [],
      hasSavedPinnedSessions: false,
    });

    render(<App />);

    await waitFor(() => {
      expect(api.updateUiSettings).toHaveBeenCalledWith(localSettings);
      expect(api.updateUiAppearance).toHaveBeenCalledWith(localAppearance);
      expect(api.saveCustomThemes).toHaveBeenCalledWith([localTheme]);
      expect(api.setPinnedSessions).toHaveBeenCalledWith([
        "s-local-1",
        "s-local-2",
      ]);
    });
  });

  it("updates live on ui-preferences-updated events without echoing back to SQLite", async () => {
    localStorage.removeItem(SETTINGS_STORAGE_KEY);
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {
        listeners.delete(eventName);
      };
    });

    render(<App />);

    await waitFor(() => {
      expect(listeners.has("ui-preferences-updated")).toBe(true);
    });

    const emit = listeners.get("ui-preferences-updated")!;
    act(() => {
      emit({
        payload: {
          kind: "appearance",
          appearance: {
            ...DEFAULT_APPEARANCE,
            colorMode: "light",
            lightPreset: "catppuccin-latte",
            fontSize: "large",
          },
          updatedAt: "2026-12-22T19:30:00Z",
        },
      });
      emit({
        payload: {
          kind: "settings",
          settings: {
            ...DEFAULT_SETTINGS,
            compactMessages: true,
          },
          updatedAt: "2026-12-22T19:30:01Z",
        },
      });
      emit({
        payload: {
          kind: "pinned_sessions",
          pinnedSessionIds: ["s-live-1", "s-live-2"],
          updatedAt: "2026-12-22T19:30:02Z",
        },
      });
    });

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-theme")).toBe(
        "catppuccin-latte",
      );
      expect(document.documentElement.getAttribute("data-font-size")).toBe(
        "large",
      );
    });
    expect(
      JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}"),
    ).toMatchObject({ compactMessages: true });
    expect(
      JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) || "[]"),
    ).toEqual(["s-live-1", "s-live-2"]);

    // Live sync events must not echo back to SQLite
    expect(api.updateUiAppearance).not.toHaveBeenCalled();
    expect(api.updateUiSettings).not.toHaveBeenCalled();
    expect(api.setPinnedSessions).not.toHaveBeenCalled();
  });

  it("recovers cleanly from corrupt localStorage JSON on first run and applies live custom_themes events", async () => {
    localStorage.setItem(SETTINGS_STORAGE_KEY, "{corrupt-json");
    localStorage.setItem(APPEARANCE_STORAGE_KEY, "not-valid-json");
    localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, "{bad");
    localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, "{\"not\":\"an-array\"}");

    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {
        listeners.delete(eventName);
      };
    });

    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: { ...DEFAULT_SETTINGS },
      hasSavedSettings: false,
      appearance: { ...DEFAULT_APPEARANCE },
      hasSavedAppearance: false,
      customThemes: [],
      hasSavedCustomThemes: false,
      pinnedSessionIds: [],
      hasSavedPinnedSessions: false,
    });

    render(<App />);

    await waitFor(() => {
      expect(api.updateUiSettings).toHaveBeenCalledWith(DEFAULT_SETTINGS);
      expect(api.updateUiAppearance).toHaveBeenCalledWith(DEFAULT_APPEARANCE);
      expect(api.setPinnedSessions).toHaveBeenCalledWith([]);
    });

    vi.mocked(api.saveCustomThemes).mockClear();

    const liveTheme = {
      id: "custom-live-1" as const,
      name: "Live Synced Theme",
      polarity: "dark" as const,
      basePresetId: "nord" as const,
      overrides: { primary: "210 100% 50%" },
      createdAt: "2026-12-22T19:40:00Z",
      updatedAt: "2026-12-22T19:40:00Z",
    };

    const emit = listeners.get("ui-preferences-updated")!;
    act(() => {
      emit({
        payload: {
          kind: "custom_themes",
          customThemes: [liveTheme],
          updatedAt: "2026-12-22T19:40:00Z",
        },
      });
    });

    await waitFor(() => {
      const stored = JSON.parse(
        localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY) || "{}",
      );
      expect(stored.themes).toHaveLength(1);
      expect(stored.themes[0].id).toBe("custom-live-1");
    });
    expect(api.saveCustomThemes).not.toHaveBeenCalled();
  });

  it("displays live Sidebar Inbox badge, opens UnifiedInboxView, and handles Ctrl+Shift+A fallback to Inbox", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 1,
      totalBadgeCount: 2,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "notif:n-1",
          kind: "agent_notification",
          projectId: null,
          projectName: null,
          projectAccentColor: null,
          sessionId: null,
          sessionTitle: null,
          title: "Review deployment",
          subtitle: null,
          createdAt: "2026-12-23T12:00:00Z",
          payload: {
            notificationId: "n-1",
            kind: "agent_notify",
            urgency: "action_needed",
            title: "Review deployment",
            body: "Ready for approval",
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    const badge = await screen.findByTestId("inbox-unread-badge");
    expect(badge).toHaveTextContent("2");

    // Ctrl+Shift+A jumps to UnifiedInboxView when action item has no session
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    expect(
      within(screen.getByTestId("inbox-action-list")).getByText(
        "Review deployment",
      ),
    ).toBeInTheDocument();

    // Clicking Mission Control switches back, then clicking Inbox opens it again
    const nav = screen.getByTestId("sidebar-workspace-nav");
    await user.click(
      within(nav).getByRole("button", { name: /Mission Control/i }),
    );
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
  });

  it("focuses the target session tab without switching to tiled view when clicking Jump in Mission Control", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const sessionOne = {
      id: "s1",
      project_id: "p1",
      title: "First Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sessionTwo = {
      id: "s2",
      project_id: "p1",
      title: "Second Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      sessionOne,
      sessionTwo,
    ]);
    const jumpActionItem = {
      id: "notif:n-jump",
      kind: "agent_notification" as const,
      projectId: "p1",
      projectName: "Alpha",
      projectAccentColor: null,
      sessionId: "s2",
      sessionTitle: "Second Chat",
      title: "Ready for review",
      subtitle: null,
      createdAt: "2026-12-23T12:00:00Z",
      payload: {
        notificationId: "n-jump",
        kind: "agent_notify",
        urgency: "action_needed" as const,
        title: "Ready for review",
        body: "Please check this session",
      },
    };
    vi.mocked(api.listActionNeededItems).mockResolvedValue([jumpActionItem]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [jumpActionItem],
      snoozedSessions: [],
    });

    render(<App />);

    // Open First Chat so there is already 1 open tab in single layout mode
    await user.click(await screen.findByText("First Chat"));
    expect(
      await screen.findByRole("heading", { level: 2, name: "First Chat" }),
    ).toBeInTheDocument();

    // Switch to Mission Control and click Jump on the Needs You card for Second Chat
    await user.click(
      within(screen.getByTestId("sidebar-workspace-nav")).getByRole("button", {
        name: /Mission Control/i,
      }),
    );
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Jump" }));

    // Should focus Second Chat in single view (not tiled alongside First Chat)
    expect(
      await screen.findByRole("heading", { level: 2, name: "Second Chat" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 2, name: "First Chat" }),
    ).not.toBeInTheDocument();
  });

  it("syncs session tab Running/Finished state from task-queue-updated events", async () => {
    const user = userEvent.setup();
    const listeners = new Map<
      string,
      Set<(event: { payload: unknown }) => void>
    >();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const fn = cb as (event: { payload: unknown }) => void;
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName)!.add(fn);
      return () => {
        listeners.get(eventName)?.delete(fn);
      };
    });

    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "helix-acp",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s-task-35",
        project_id: "p1",
        title: "[Task] #35",
        agent_connection_id: "a1",
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<App />);

    await user.click(await screen.findByText("[Task] #35"));
    await waitFor(() => {
      expect((listeners.get("task-queue-updated")?.size ?? 0) > 0).toBe(true);
    });

    // Emit task-queue-updated running -> sidebar/tab should show Working/Running
    act(() => {
      for (const cb of listeners.get("task-queue-updated") ?? []) {
        cb({
          payload: {
            projectId: "p1",
            taskId: "t-35",
            status: "running",
            sessionId: "s-task-35",
          },
        });
      }
    });

    await waitFor(() => {
      expect(screen.getAllByText("Working").length).toBeGreaterThan(0);
    });

    // Emit task-queue-updated needs_review -> no longer Working
    act(() => {
      for (const cb of listeners.get("task-queue-updated") ?? []) {
        cb({
          payload: {
            projectId: "p1",
            taskId: "t-35",
            status: "needs_review",
            sessionId: "s-task-35",
          },
        });
      }
    });

    await waitFor(() => {
      expect(screen.queryAllByText("Working")).toHaveLength(0);
    });
  });

  it("hides disabled sidebar workspace nav items while keeping them accessible via configurable keyboard shortcuts", async () => {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        showSidebarMissionControl: false,
        showSidebarInbox: false,
        showSidebarPullRequests: false,
        showSidebarIssues: false,
        workspaceShortcuts: {
          missionControl: "Alt+1",
          inbox: "Alt+2",
          pullRequests: "Alt+3",
          issues: "Alt+4",
        },
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    // Sidebar workspace nav should be completely hidden when all 4 items are disabled
    expect(
      screen.queryByTestId("sidebar-workspace-nav"),
    ).not.toBeInTheDocument();

    // Custom shortcut Alt+2 still opens UnifiedInboxView
    fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    // Custom shortcut Alt+1 still opens MissionControlView
    fireEvent.keyDown(window, { key: "1", code: "Digit1", altKey: true });
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();
  });

  it("syncs Inbox & Mission Control sidebar badges with dismissedActionIds and standalone Quick Chat items, and skips dismissed items on Ctrl+Shift+A", async () => {
    const {
      DISMISSED_ACTION_ITEMS_KEY,
      saveDismissedActionItemIds,
    } = await import("./components/ActionNeededCard");
    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "perm:req-standalone",
          kind: "pending_permission",
          projectId: null,
          projectName: null,
          projectAccentColor: null,
          sessionId: "s-quick",
          sessionTitle: "Quick Chat",
          title: "run_command",
          subtitle: "Tool permission requested",
          createdAt: "2026-01-03T12:00:00Z",
          payload: {
            requestId: "req-standalone",
            sessionId: "s-quick",
            toolName: "run_command",
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    // Both Mission Control and Inbox sidebar badges should reflect the standalone Quick Chat item (1)
    const nav = await screen.findByTestId("sidebar-workspace-nav");
    await waitFor(() => {
      const mcBtn = within(nav).getByRole("button", { name: /Mission Control/i });
      const inboxBtn = within(nav).getByRole("button", { name: /Inbox/i });
      expect(mcBtn).toHaveTextContent("1");
      expect(inboxBtn).toHaveTextContent("1");
    });

    // Open Command Palette via Ctrl+K to verify attentionTabCount === 1
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(latestCommandPaletteProps?.attentionTabCount).toBe(1);
    });

    // Dismissing the action item should drop both badges and attentionTabCount to 0
    await act(async () => {
      saveDismissedActionItemIds(new Set(["perm:req-standalone"]));
    });

    await waitFor(() => {
      const mcBtn = within(nav).getByRole("button", { name: /Mission Control/i });
      const inboxBtn = within(nav).getByRole("button", { name: /Inbox/i });
      expect(mcBtn).not.toHaveTextContent("1");
      expect(inboxBtn).not.toHaveTextContent("1");
    });
    expect(latestCommandPaletteProps?.attentionTabCount).toBe(0);

    // Close Command Palette and trigger Ctrl+Shift+A -> should not jump to dismissed session or open empty Inbox
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    expect(api.getSession).not.toHaveBeenCalled();
    expect(screen.queryByTestId("unified-inbox-view")).not.toBeInTheDocument();

    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);
  });

  it("syncs sidebar Inbox badges and local dismissed IDs in real time when inbox:updated reflects cross-device dismissal and restore", async () => {
    const {
      DISMISSED_ACTION_ITEMS_KEY,
      loadDismissedActionItemIds,
    } = await import("./components/ActionNeededCard");
    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);

    let inboxHandler: (() => void) | null = null;
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () =>
        cb({
          reason: "action_item_dismissed",
          projectId: null,
          sessionId: null,
        });
      return () => {};
    });

    const standaloneItem = {
      id: "perm:req-cross-device",
      kind: "pending_permission" as const,
      projectId: null,
      projectName: null,
      projectAccentColor: null,
      sessionId: "s-quick",
      sessionTitle: "Quick Chat",
      title: "run_command",
      subtitle: "Tool permission requested",
      createdAt: "2026-01-03T12:00:00Z",
      payload: {
        requestId: "req-cross-device",
        sessionId: "s-quick",
        toolName: "run_command",
      },
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [standaloneItem],
      snoozedSessions: [],
      dismissedActionItemIds: [],
    });

    render(<App />);

    const nav = await screen.findByTestId("sidebar-workspace-nav");
    await waitFor(() => {
      expect(
        within(nav).getByRole("button", { name: /Inbox/i }),
      ).toHaveTextContent("1");
    });

    // Another device dismisses the item -> backend emits inbox:updated with authoritative filtered summary
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 0,
      unreadNotificationsCount: 0,
      totalBadgeCount: 0,
      snoozedSessionsCount: 0,
      actionNeeded: [],
      snoozedSessions: [],
      dismissedActionItemIds: ["perm:req-cross-device"],
    });
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    await waitFor(() => {
      expect(
        within(nav).getByRole("button", { name: /Inbox/i }),
      ).not.toHaveTextContent("1");
      expect(
        within(nav).getByRole("button", { name: /Mission Control/i }),
      ).not.toHaveTextContent("1");
    });
    expect(Array.from(loadDismissedActionItemIds())).toEqual([
      "perm:req-cross-device",
    ]);

    // Restoring on another device -> inbox:updated brings the badge back and clears localStorage
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [standaloneItem],
      snoozedSessions: [],
      dismissedActionItemIds: [],
    });
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    await waitFor(() => {
      expect(
        within(nav).getByRole("button", { name: /Inbox/i }),
      ).toHaveTextContent("1");
    });
    expect(Array.from(loadDismissedActionItemIds())).toEqual([]);

    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);
  });

  it("falls back to getSession(sessionId) when jumping from Inbox to an unloaded worker session, and opens filtered Task Queue for sessionless task_needs_review", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Payments",
        description: "",
        instructions: "",
        working_dir: "C:\\payments",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getSession).mockResolvedValue({
      id: "s-worker-99",
      project_id: "p1",
      title: "Teamwork Worker T2",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([
      {
        id: "qt-no-session",
        projectId: "p1",
        projectName: "Payments",
        projectLifecycleStatus: "active",
        projectAccentColor: null,
        title: "Sessionless Review Task",
        description: "",
        prompt: "Review",
        status: "needs_review",
        priority: 1,
        position: 0,
        executionMode: "prompt",
        configOptionsJson: "{}",
        useWorktree: false,
        sessionId: null,
        attemptCount: 1,
        maxRetries: 1,
        createdAt: "2026-01-03T10:00:00Z",
        updatedAt: "2026-01-03T11:30:00Z",
      },
    ]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 2,
      unreadNotificationsCount: 0,
      totalBadgeCount: 2,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "teamwork:t-w99",
          kind: "teamwork_blocked",
          projectId: "p1",
          projectName: "Payments",
          projectAccentColor: null,
          sessionId: "s-parent",
          sessionTitle: "Teamwork Run",
          title: "Worker blocked",
          subtitle: null,
          createdAt: "2026-01-03T12:00:00Z",
          payload: {
            runId: "run-99",
            taskId: "t-w99",
            taskKey: "T2",
            role: "backend",
            taskStatus: "blocked",
            runStatus: "paused",
            sessionId: "s-parent",
            workerSessionId: "s-worker-99",
            canRetry: true,
            canResume: true,
          },
        },
        {
          id: "task_review:qt-no-session",
          kind: "task_needs_review",
          projectId: "p1",
          projectName: "Payments",
          projectAccentColor: null,
          sessionId: null,
          sessionTitle: null,
          title: "Sessionless Review Task",
          subtitle: "Needs review",
          createdAt: "2026-01-03T11:50:00Z",
          payload: {
            taskId: "qt-no-session",
            title: "Sessionless Review Task",
            status: "needs_review",
            sessionId: null,
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    // Open Inbox
    const nav = await screen.findByTestId("sidebar-workspace-nav");
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    await screen.findByTestId("inbox-action-list");

    // 1. Jump on sessionless task_needs_review -> opens Mission Control Task Queue tab filtered to p1 + needs_review
    const reviewCard = screen.getByTestId(
      "action-needed-card-task_review:qt-no-session",
    );
    await user.click(within(reviewCard).getByRole("button", { name: /Jump/i }));
    expect(await screen.findByTestId("mc-task-queue-tab")).toBeInTheDocument();
    expect(screen.getByTestId("mc-task-item-qt-no-session")).toBeInTheDocument();

    // 2. Return to Inbox and Jump on worker session -> falls back to getSession("s-worker-99") and opens it
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    const twCard = await screen.findByTestId(
      "action-needed-card-teamwork:t-w99",
    );
    await user.click(within(twCard).getByRole("button", { name: /Jump/i }));
    await waitFor(() => {
      expect(api.getSession).toHaveBeenCalledWith("s-worker-99");
    });
    expect(
      await screen.findByRole("heading", { level: 2, name: "Teamwork Worker T2" }),
    ).toBeInTheDocument();
  });

  it("opens Mission Control and Inbox as tabs, switches between them and sessions, closes them with fallback, and persists across reloads", async () => {
    const user = userEvent.setup();
    const sessionA = {
      id: "sess-tab-mc-1",
      project_id: null,
      agent_connection_id: null,
      acp_session_id: null,
      title: "Chat Alpha",
      worktree_path: null,
      worktree_branch: null,
      worktree_base_branch: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([sessionA]);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      unreadNotificationsCount: 1,
      actionNeededCount: 1,
      totalBadgeCount: 2,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "notif:tab-test-1",
          kind: "agent_notification",
          projectId: null,
          projectName: null,
          projectAccentColor: null,
          sessionId: null,
          sessionTitle: null,
          title: "Needs attention",
          subtitle: "Quick check",
          createdAt: "2026-01-01T00:00:00Z",
          payload: {},
        },
      ],
      snoozedSessions: [],
    });

    const { unmount } = render(<App />);

    // Fresh launch automatically opens Mission Control tab
    expect(await screen.findByTestId("tab-mission-control")).toBeInTheDocument();
    expect(screen.queryByTestId("tab-inbox")).not.toBeInTheDocument();

    // Open a session from the sidebar -> Mission Control tab remains open alongside session tab
    await user.click(await screen.findByText("Chat Alpha"));
    expect(
      await screen.findByRole("heading", { level: 2, name: "Chat Alpha" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("tab-mission-control")).toBeInTheDocument();

    // Open Inbox from sidebar -> opens Inbox tab and focuses UnifiedInboxView
    const nav = screen.getByTestId("sidebar-workspace-nav");
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    expect(screen.getByTestId("tab-inbox")).toBeInTheDocument();
    expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("2");

    // Click Mission Control tab directly in tab bar -> switches to Mission Control
    await user.click(
      within(screen.getByTestId("tab-mission-control")).getByRole("button", {
        name: "Mission Control",
      }),
    );
    expect(screen.queryByTestId("unified-inbox-view")).not.toBeInTheDocument();

    // Close Mission Control tab -> falls back to Inbox tab
    await user.click(
      screen.getByRole("button", { name: "Close tab Mission Control" }),
    );
    expect(screen.queryByTestId("tab-mission-control")).not.toBeInTheDocument();
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    // Verify persisted workspace saved openInboxTab + focusedWorkspaceTab: "inbox"
    await waitFor(() => {
      const raw = window.localStorage.getItem("helix_open_workspace_local");
      expect(raw).toBeTruthy();
      const parsed = JSON.parse(raw!);
      expect(parsed.openInboxTab).toBe(true);
      expect(parsed.openMissionControlTab).toBe(false);
      expect(parsed.focusedWorkspaceTab).toBe("inbox");
    });

    // Reload app -> restores Inbox tab focused and Chat Alpha open, without Mission Control tab
    unmount();
    render(<App />);
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    expect(screen.getByTestId("tab-inbox")).toBeInTheDocument();
    expect(screen.queryByTestId("tab-mission-control")).not.toBeInTheDocument();

    // Close Inbox tab -> falls back to Chat Alpha session
    await user.click(screen.getByRole("button", { name: "Close tab Inbox" }));
    expect(screen.queryByTestId("tab-inbox")).not.toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Chat Alpha" }),
    ).toBeInTheDocument();

    // Close last session tab -> auto-opens Mission Control tab
    await user.click(
      screen.getByRole("button", { name: "Close tab Chat Alpha" }),
    );
    expect(await screen.findByTestId("tab-mission-control")).toBeInTheDocument();
  });

  it("propagates session-updated title changes for remote worker chats from New Chat in tab bar and sidebar", async () => {
    const user = userEvent.setup();
    const listeners = new Map<
      string,
      Set<(event: { payload: unknown }) => void>
    >();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const fn = cb as (event: { payload: unknown }) => void;
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName)!.add(fn);
      return () => {
        listeners.get(eventName)?.delete(fn);
      };
    });

    const remoteSession = {
      id: "s-remote-47",
      project_id: "p1",
      title: "New Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      worker_node_id: "w-linux-1",
      remote_working_dir: "~/repos/helix",
      created_at: "2026-01-03T10:00:00Z",
      updated_at: "2026-01-03T10:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "/tmp/alpha",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([remoteSession]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);

    render(<App />);

    // Open the remote worker session currently titled "New Chat"
    await user.click(await screen.findByText("New Chat"));
    await waitFor(() => {
      expect((listeners.get("session-updated")?.size ?? 0) > 0).toBe(true);
    });

    // Emit provisional session-updated event (as emitted on first remote turn)
    act(() => {
      for (const cb of listeners.get("session-updated") ?? []) {
        cb({
          payload: {
            ...remoteSession,
            title: "Investigate why Linux CI fails",
            updated_at: "2026-01-03T10:00:05Z",
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        screen.getAllByText("Investigate why Linux CI fails").length,
      ).toBeGreaterThanOrEqual(2);
    });

    // Emit refined LLM/ACP session-updated event after first response completes
    act(() => {
      for (const cb of listeners.get("session-updated") ?? []) {
        cb({
          payload: {
            ...remoteSession,
            title: "Linux CI Musl Build Fix",
            updated_at: "2026-01-03T10:00:12Z",
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        screen.getAllByText("Linux CI Musl Build Fix").length,
      ).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText("New Chat")).not.toBeInTheDocument();
    });
  });

  it("prunes child worker sessions and refreshes Inbox and project activity when deleting a Teamwork parent session", async () => {
    const user = userEvent.setup();
    const project: Project = {
      id: "p-del-tw",
      name: "Core",
      description: "",
      instructions: "",
      working_dir: "C:\\core",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const parentSess: Session = {
      id: "s-tw-parent",
      project_id: "p-del-tw",
      title: "Teamwork Parent",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const workerSess: Session = {
      id: "s-tw-worker",
      project_id: "p-del-tw",
      parent_session_id: "s-tw-parent",
      title: "[T1] Worker",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      parentSess,
      workerSess,
    ]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "teamwork:t-1",
          kind: "teamwork_blocked",
          projectId: "p-del-tw",
          projectName: "Core",
          projectAccentColor: null,
          sessionId: "s-tw-parent",
          sessionTitle: "Teamwork Parent",
          title: "Worker failed",
          subtitle: null,
          createdAt: "2026-01-01T00:00:02Z",
          payload: {
            runId: "run-1",
            taskId: "t-1",
            sessionId: "s-tw-parent",
            runStatus: "paused",
            taskStatus: "failed",
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    // Expand Core project in sidebar
    await user.click(await screen.findByRole("button", { name: "Toggle Core" }));
    expect(await screen.findByText("Teamwork Parent")).toBeInTheDocument();

    const inboxCallsBefore = vi.mocked(api.getInboxSummary).mock.calls.length;
    const rollupCallsBefore = vi.mocked(api.getProjectActivityRollup).mock.calls.length;

    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 0,
      unreadNotificationsCount: 0,
      totalBadgeCount: 0,
      snoozedSessionsCount: 0,
      actionNeeded: [],
      snoozedSessions: [],
    });

    await user.click(
      screen.getByRole("button", { name: "Delete Teamwork Parent" }),
    );

    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("s-tw-parent");
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        inboxCallsBefore,
      );
      expect(
        vi.mocked(api.getProjectActivityRollup).mock.calls.length,
      ).toBeGreaterThan(rollupCallsBefore);
    });
    expect(screen.queryByText("Teamwork Parent")).not.toBeInTheDocument();
    expect(screen.queryByText("[T1] Worker")).not.toBeInTheDocument();
  });

  it("refreshes Inbox summary and project activity rollup on project lifecycle change and ws-reconnected", async () => {
    const user = userEvent.setup();
    const localListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, handler) => {
      const set = localListeners.get(eventName) ?? new Set();
      set.add(handler as (event: { payload: unknown }) => void);
      localListeners.set(eventName, set);
      return () => {
        set.delete(handler as (event: { payload: unknown }) => void);
      };
    });
    const project: Project = {
      id: "p-life",
      name: "Billing",
      description: "",
      instructions: "",
      working_dir: "C:\\billing",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask",
      lifecycle_status: "active",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.setProjectLifecycleStatus).mockResolvedValue({
      ...project,
      lifecycle_status: "archived",
    });

    render(<App />);

    await screen.findByRole("button", { name: "Toggle Billing" });
    const inboxBeforeArchive = vi.mocked(api.getInboxSummary).mock.calls.length;
    const rollupBeforeArchive = vi.mocked(api.getProjectActivityRollup).mock.calls.length;

    // Open project actions menu and Archive
    await user.click(
      screen.getByRole("button", { name: "Project actions for Billing" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: /Archive project/i }),
    );

    await waitFor(() => {
      expect(api.setProjectLifecycleStatus).toHaveBeenCalledWith(
        "p-life",
        "archived",
      );
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        inboxBeforeArchive,
      );
      expect(
        vi.mocked(api.getProjectActivityRollup).mock.calls.length,
      ).toBeGreaterThan(rollupBeforeArchive);
    });

    // ws-reconnected should also refresh both inbox summary and project activity rollup
    const inboxBeforeReconnect = vi.mocked(api.getInboxSummary).mock.calls.length;
    const rollupBeforeReconnect = vi.mocked(api.getProjectActivityRollup).mock.calls.length;

    act(() => {
      for (const cb of localListeners.get("ws-reconnected") ?? []) {
        cb({ payload: undefined });
      }
    });

    await waitFor(() => {
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        inboxBeforeReconnect,
      );
      expect(
        vi.mocked(api.getProjectActivityRollup).mock.calls.length,
      ).toBeGreaterThan(rollupBeforeReconnect);
    });
  });

  it("removes deleted project from projects list and sidebar when inbox:updated arrives with reason project_deleted", async () => {
    const inboxListeners: Array<(evt: any) => void> = [];
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxListeners.push(cb);
      return () => {};
    });

    const projectA = {
      id: "p-keep",
      name: "Keep Project",
      description: "",
      instructions: "",
      working_dir: "",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      lifecycle_status: "active" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const projectB = {
      id: "p-gone",
      name: "Deleted Remotely",
      description: "",
      instructions: "",
      working_dir: "",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      lifecycle_status: "active" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([projectA, projectB]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);

    render(<App />);

    expect(
      await screen.findByRole("button", { name: "Toggle Deleted Remotely" }),
    ).toBeInTheDocument();

    act(() => {
      for (const cb of inboxListeners) {
        cb({ reason: "project_deleted", projectId: "p-gone", sessionId: null });
      }
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Toggle Deleted Remotely" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Toggle Keep Project" }),
    ).toBeInTheDocument();
  });

  it("switches cleanly between Advanced Mode and Simple Mode over shared state", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-ws-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);

    render(<App />);

    // Starts in Advanced Mode: sidebar toggle and tab bar are present, SimpleModeBar is absent
    expect(
      await screen.findByRole("button", { name: "Toggle sidebar" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();

    // Switch to Simple Mode from the top-bar segmented pill
    await user.click(screen.getByTestId("ui-mode-simple"));

    await waitFor(() => {
      expect(screen.getByTestId("simple-mode-bar")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: "Toggle sidebar" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );

    // Open Inbox in Simple Mode via the center view switcher and return to Captain in one click
    await user.click(screen.getByTestId("simple-view-inbox"));
    expect(await screen.findByTestId("simple-inbox-back")).toBeInTheDocument();
    await user.click(screen.getByTestId("simple-inbox-back"));
    await waitFor(() => {
      expect(screen.queryByTestId("simple-inbox-back")).not.toBeInTheDocument();
    });

    // Switch back to Advanced Mode
    await user.click(screen.getByTestId("ui-mode-advanced"));
    await waitFor(() => {
      expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Toggle sidebar" }),
    ).toBeInTheDocument();
  });

  it("auto-launches FirstRunWizardModal when onboardingCompleted is false and persists skip", async () => {
    const user = userEvent.setup();
    localStorage.removeItem(SETTINGS_STORAGE_KEY);

    render(<App />);

    expect(
      await screen.findByTestId("first-run-wizard-modal"),
    ).toBeInTheDocument();

    await user.click(screen.getByTestId("wizard-skip-button"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("first-run-wizard-modal"),
      ).not.toBeInTheDocument();
    });
    expect(
      JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}"),
    ).toMatchObject({ onboardingCompleted: true });
  });

  it("completes FirstRunWizardModal in Simple Mode, persists settings, and lands in Workspace Captain", async () => {
    const user = userEvent.setup();
    localStorage.removeItem(SETTINGS_STORAGE_KEY);

    const workspaceCaptain: Session = {
      id: "cap-wizard-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);

    render(<App />);

    await screen.findByTestId("first-run-wizard-modal");

    // Step 1 -> Step 2
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-2");
    expect(screen.getByTestId("wizard-mode-simple")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Step 2 -> Step 3
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-3");

    // Skip project and start in Workspace Captain
    await user.click(screen.getByTestId("wizard-skip-project"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("first-run-wizard-modal"),
      ).not.toBeInTheDocument();
    });
    expect(
      JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}"),
    ).toMatchObject({
      onboardingCompleted: true,
      uiMode: "simple",
    });
    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );
  });

  it("allows reopening the First-Run Setup Wizard from Settings", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Open Settings from sidebar button and navigate to Captain tab
    const settingsBtn = await screen.findByRole("button", { name: "Settings" });
    await user.click(settingsBtn);

    const captainTab = await screen.findByRole("tab", { name: "Captain" });
    await user.click(captainTab);

    const launchWizardBtn = await screen.findByTestId(
      "reopen-onboarding-wizard-button",
    );
    await user.click(launchWizardBtn);

    expect(
      await screen.findByTestId("first-run-wizard-modal"),
    ).toBeInTheDocument();
  });

  it("opens ProjectCreateModal from Command Palette New Project action in Standard Mode and Simple Mode", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-ws-new-proj",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);

    render(<App />);

    // Standard (Advanced) Mode: open Command Palette via Ctrl+K
    expect(
      await screen.findByRole("button", { name: "Toggle sidebar" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(
      await screen.findByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();

    const stdSearch = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(stdSearch, "create project");
    await user.click(screen.getByText("New Project"));

    // Palette closes and Create Project modal opens
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).not.toBeInTheDocument();
    });
    expect(
      await screen.findByRole("dialog", { name: "Create project" }),
    ).toBeInTheDocument();

    // Close Create Project modal
    await user.click(screen.getByRole("button", { name: "Close create project" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Create project" }),
      ).not.toBeInTheDocument();
    });

    // Switch to Simple Mode (sidebar hidden, SimpleModeBar visible)
    await user.click(screen.getByTestId("ui-mode-simple"));
    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Toggle sidebar" }),
    ).not.toBeInTheDocument();

    // Open Command Palette via Ctrl+K in Simple Mode
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(
      await screen.findByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();

    const simpleSearch = screen.getByLabelText(
      "Search commands, projects, and chats",
    );
    await user.type(simpleSearch, "add project");
    await user.click(screen.getByText("New Project"));

    // Palette closes and Create Project modal is rendered and accessible in Simple Mode
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).not.toBeInTheDocument();
    });
    expect(
      await screen.findByRole("dialog", { name: "Create project" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Create a Project")).toBeInTheDocument();
  });

  it("wires AdvancedModeBottomNav, MobileTabSwitcherSheet, MobileAdvancedMoreSheet, and mobile sidebar drawer in Advanced Mode", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    // Simulate a mobile portrait viewport (< 768px)
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const s1: Session = {
        id: "mob-s1",
        project_id: null,
        title: "Workspace Captain",
        agent_connection_id: null,
        acp_session_id: null,
        session_kind: "captain",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      };
      const s2: Session = {
        id: "mob-s2",
        project_id: null,
        title: "Mobile Refactor",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:06:00Z",
      };
      const newChatSession: Session = {
        id: "mob-s3",
        project_id: null,
        title: "Fresh Mobile Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:07:00Z",
      };

      vi.mocked(api.listProjects).mockResolvedValue([]);
      vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2]);
      vi.mocked(api.createSession).mockResolvedValue(newChatSession);

      render(<App />);

      // Bottom nav is present in Advanced Mode
      const bottomNav = await screen.findByTestId("advanced-mode-bottom-nav");
      expect(bottomNav).toBeInTheDocument();
      expect(bottomNav.className).toContain("md:hidden");

      // Open mobile sidebar drawer via bottom nav Sessions button and close via mobile-sidebar-close
      await user.click(screen.getByTestId("advanced-bottom-sessions"));
      const mobileCloseBtn = await screen.findByTestId("mobile-sidebar-close");
      expect(mobileCloseBtn).toBeInTheDocument();

      // Open a session from the mobile sidebar drawer
      await user.click(screen.getByText("Mobile Refactor"));
      await waitFor(() => {
        expect(
          screen.getByTestId("mobile-current-tab-trigger"),
        ).toHaveTextContent("Mobile Refactor");
      });

      // Re-open sidebar and dismiss via the mobile close button
      await user.click(screen.getByTestId("advanced-bottom-sessions"));
      await user.click(await screen.findByTestId("mobile-sidebar-close"));
      expect(
        screen.getByTestId("advanced-bottom-sessions"),
      ).toHaveAttribute("aria-pressed", "false");

      // Open MobileTabSwitcherSheet via TitleBar current-tab trigger and create a New Chat
      await user.click(screen.getByTestId("mobile-current-tab-trigger"));
      expect(
        await screen.findByTestId("mobile-tab-switcher-sheet"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("mobile-tab-item-session-mob-s2"),
      ).toBeInTheDocument();

      await user.click(screen.getByTestId("mobile-tab-switcher-new-chat"));
      await waitFor(() => {
        expect(api.createSession).toHaveBeenCalledTimes(1);
      });
      expect(
        screen.queryByTestId("mobile-tab-switcher-sheet"),
      ).not.toBeInTheDocument();

      // Open MobileTabSwitcherSheet via bottom nav Tabs button and close Mobile Refactor tab
      await user.click(screen.getByTestId("advanced-bottom-tabs"));
      const switcherSheet = await screen.findByTestId(
        "mobile-tab-switcher-sheet",
      );
      expect(switcherSheet).toBeInTheDocument();
      await user.click(
        within(switcherSheet).getByRole("button", {
          name: "Close tab Mobile Refactor",
        }),
      );
      await waitFor(() => {
        expect(
          screen.queryByTestId("mobile-tab-item-session-mob-s2"),
        ).not.toBeInTheDocument();
      });
      await user.click(
        within(switcherSheet).getByRole("button", {
          name: "Close tab switcher",
        }),
      );

      // Navigate to Board (Mission Control) and Inbox via bottom nav
      await user.click(screen.getByTestId("advanced-bottom-mission-control"));
      await waitFor(() => {
        expect(
          screen.getByTestId("advanced-bottom-mission-control"),
        ).toHaveAttribute("aria-current", "page");
      });

      await user.click(screen.getByTestId("advanced-bottom-inbox"));
      await waitFor(() => {
        expect(screen.getByTestId("advanced-bottom-inbox")).toHaveAttribute(
          "aria-current",
          "page",
        );
      });

      // Open MobileAdvancedMoreSheet and launch Settings
      await user.click(screen.getByTestId("advanced-bottom-more"));
      expect(
        await screen.findByTestId("mobile-advanced-more-sheet"),
      ).toBeInTheDocument();
      await user.click(screen.getByTestId("mobile-more-settings"));
      expect(
        await screen.findByRole("dialog", { name: /Settings/i }),
      ).toBeInTheDocument();
      await user.keyboard("{Escape}");

      // Switching to Simple Mode hides AdvancedModeBottomNav
      await user.click(screen.getByTestId("ui-mode-toggle-mobile"));
      await waitFor(() => {
        expect(
          screen.queryByTestId("advanced-mode-bottom-nav"),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByTestId("simple-mode-bar")).toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("unmounts Simple Mode session drawer on switching to Captain Chat so Captain Workstreams cards and buttons remain clickable", async () => {
    const user = userEvent.setup();
    const project = {
      id: "proj-simple-ws",
      name: "helix-acp",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\helix-acp",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const captainSession: Session = {
      id: "cap-simple-ws",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const workerSession: Session = {
      id: "ws-simple-1",
      project_id: "proj-simple-ws",
      title: "Fix drawer clicks",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "standard",
      parent_session_id: "cap-simple-ws",
      created_at: "2026-01-01T00:01:00Z",
      updated_at: "2026-01-01T00:04:00Z",
    };

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        uiMode: "simple",
      }),
    );

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([captainSession]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([workerSession]);
    vi.mocked(api.listCaptainWorkstreams).mockResolvedValue([
      {
        sessionId: "ws-simple-1",
        title: "Fix drawer clicks",
        projectId: "proj-simple-ws",
        projectName: "helix-acp",
        agentConnectionId: null,
        state: "ready",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        workstreamStatus: "ready",
        worktreeBranch: "fix/drawer-clicks",
        worktreePath: null,
        lastMessagePreview: "All checks passing",
        createdAt: "2026-01-01T00:01:00Z",
        updatedAt: "2026-01-01T00:04:00Z",
      },
    ]);
    vi.mocked(api.dismissCaptainWorkstream).mockResolvedValue(workerSession);

    render(<App />);

    // Wait for Simple Mode bar and Captain Chat
    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();

    // Open Workstreams from Captain Chat and open the workstream in the Simple Mode drawer
    const wsToggle = await screen.findByTestId("captain-workstreams-toggle");
    await user.click(wsToggle);
    const wsDrawer = await screen.findByTestId("captain-workstreams-drawer");
    await user.click(
      within(wsDrawer).getByRole("button", {
        name: "Open workstream Fix drawer clicks",
      }),
    );

    // Simple Mode session slide-over drawer opens above everything (z-[48])
    const simpleDrawer = await screen.findByTestId("simple-workstream-drawer");
    expect(simpleDrawer.className).toContain("z-[48]");

    // Open the side panel inside the Simple Mode drawer and verify Back to Chat works
    await user.click(
      within(simpleDrawer).getByTestId("simple-expand-controls-toggle"),
    );
    await user.click(
      within(simpleDrawer).getByRole("button", { name: "Toggle side panel" }),
    );
    const sidePanel = await within(simpleDrawer).findByRole("complementary", {
      name: "Side panel",
    });
    expect(sidePanel).toHaveAttribute("data-overlay-panel", "true");
    await user.click(
      within(sidePanel).getByRole("button", { name: "Back to chat" }),
    );
    await waitFor(() => {
      expect(
        within(simpleDrawer).queryByRole("complementary", {
          name: "Side panel",
        }),
      ).not.toBeInTheDocument();
    });

    // Switch back to Captain Chat via SimpleModeBar -> drawer cleanly unmounts
    await user.click(screen.getByTestId("simple-view-chat"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("simple-workstream-drawer"),
      ).not.toBeInTheDocument();
    });

    // Workstreams panel buttons are fully clickable
    const activeWsDrawer = await screen.findByTestId(
      "captain-workstreams-drawer",
    );
    const dismissBtn = within(activeWsDrawer).getByTestId(
      "captain-workstream-dismiss-ws-simple-1",
    );
    await user.click(dismissBtn);
    expect(api.dismissCaptainWorkstream).toHaveBeenCalledWith("ws-simple-1");
  });
});
