import { vi } from "vitest";
import type * as ApiModule from "./api";
import type * as BackendModule from "./backend";
import type * as UpdaterModule from "./updater";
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

export interface LatestTabBarProps {
  sessionActivity?: Record<string, SessionActivity>;
  focusedSessionId?: string | null;
}

export interface LatestCommandPaletteProps {
  onJumpToNextAttentionTab?: () => void;
  attentionTabCount?: number;
  attentionShortcutLabel?: string;
}

export const appTestState: {
  latestTabBarProps: LatestTabBarProps | null;
  latestCommandPaletteProps: LatestCommandPaletteProps | null;
} = {
  latestTabBarProps: null,
  latestCommandPaletteProps: null,
};

export function createAppApiMock() {
  return {
    createMessage: vi.fn(),
    listTeamPresets: vi.fn().mockResolvedValue([]),
    listWorkerNodes: vi.fn().mockResolvedValue([]),
    probeWorkerNode: vi.fn().mockResolvedValue({ ok: true, os: "linux", agents: [] }),
    listProjectNodeMappings: vi.fn().mockResolvedValue([]),
    createTeamPreset: vi.fn(),
    updateTeamPreset: vi.fn(),
    deleteTeamPreset: vi.fn(),
    startTeamworkRun: vi.fn(),
    listWorkflows: vi.fn().mockResolvedValue([]),
    listWorkerAgentConnections: vi.fn().mockResolvedValue([]),
    previewWorkflowRun: vi.fn().mockResolvedValue({
      policy: "strict",
      bindingReport: [],
      bindingWarnings: [],
      errors: [],
      requiresFallbackConfirmation: false,
    }),
    getWorkflow: vi.fn().mockResolvedValue(null),
    validateWorkflow: vi.fn().mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: null,
    }),
    saveWorkflow: vi.fn(),
    deleteWorkflow: vi.fn().mockResolvedValue(undefined),
    forkWorkflow: vi.fn(),
    generateWorkflowWithAi: vi.fn().mockResolvedValue({
      rawContent:
        "apiVersion: helix.workflow/v1\nid: ai-generated-workflow\nname: AI Generated Workflow\nversion: 1\ncategory: shipping\nmode: strict\nstages:\n  - id: verify\n    name: Verify\n    steps:\n      - id: run_checks\n        kind: check\n        title: Run Checks\n        command: pnpm test\n        expect: exit_0\n",
      format: "yaml",
      definition: null,
      diagnostics: [],
      valid: true,
      summary: "Generated a workflow draft.",
      repairAttempts: 0,
      stackSignals: [],
      outcome: "generated",
      suggestions: [],
    }),
    startWorkflowRun: vi.fn(),
    resolveWorkflowGate: vi.fn().mockResolvedValue({
      runId: "",
      taskId: "",
      taskKey: "",
      decision: "approve",
      resetTaskKeys: [],
      alreadyResolved: false,
      taskStatus: "completed",
      runStatus: "running",
    }),
    onWorkflowGateAwaiting: vi.fn().mockResolvedValue(() => {}),
    onWorkflowGateResolved: vi.fn().mockResolvedValue(() => {}),
    onWorkflowAiProgress: vi.fn().mockResolvedValue(() => {}),
    createWorkflowWebhookEndpoint: vi.fn(),
    listWorkflowWebhookEndpoints: vi.fn().mockResolvedValue([]),
    updateWorkflowWebhookEndpoint: vi.fn(),
    deleteWorkflowWebhookEndpoint: vi.fn().mockResolvedValue(undefined),
    rotateWorkflowWebhookSecret: vi.fn(),
    listWorkflowWebhookDeliveries: vi.fn().mockResolvedValue([]),
    getWorkflowWebhookDelivery: vi.fn().mockResolvedValue(null),
    replayWorkflowWebhookDelivery: vi.fn(),
    createWorkflowOutboundWebhook: vi.fn(),
    listWorkflowOutboundWebhooks: vi.fn().mockResolvedValue([]),
    updateWorkflowOutboundWebhook: vi.fn(),
    deleteWorkflowOutboundWebhook: vi.fn().mockResolvedValue(undefined),
    rotateWorkflowOutboundSecret: vi.fn(),
    listWorkflowOutboundDeliveries: vi.fn().mockResolvedValue([]),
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
    getSessionGitDiffView: vi.fn().mockResolvedValue({
      scope: "workingTree",
      branch: null,
      baseBranch: null,
      mergeBase: null,
      hasWorktree: false,
      isGit: true,
      files: [],
    }),
    getSessionWorktreeGitDiffView: vi.fn().mockResolvedValue({
      scope: "workingTree",
      branch: null,
      baseBranch: null,
      mergeBase: null,
      hasWorktree: true,
      isGit: true,
      files: [],
      worktrees: [],
    }),
    getSessionWorktreeGitFileDiff: vi.fn().mockResolvedValue(null),
    listActiveSessions: vi.fn().mockResolvedValue(null),
    listInterruptedSessions: vi.fn().mockResolvedValue([]),
    resumeInterruptedSessions: vi.fn().mockResolvedValue({
      resumedCount: 0,
      queuedCount: 0,
      skippedCount: 0,
      items: [],
    }),
    dismissInterruptedSessions: vi.fn().mockResolvedValue(0),
    onInterruptedSessionsUpdated: vi.fn().mockResolvedValue(() => {}),
    onWorkstreamQueueUpdated: vi.fn().mockResolvedValue(() => {}),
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
    searchSessions: vi.fn().mockResolvedValue([]),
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
    listActedCaptainCards: vi.fn().mockResolvedValue([]),
    markCaptainCardActed: vi.fn().mockResolvedValue(null),
    onCaptainCardActed: vi.fn().mockResolvedValue(() => {}),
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
      osUser: "DEVBOX\\user",
      userProfile: "C:\\Users\\user",
      runningAsSystem: false,
    }),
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
    getUsageReport: vi.fn(),
    getProviderQuotas: vi.fn(),
    getAutostartEnabled: vi.fn(),
    setAutostartEnabled: vi.fn(),
    updateSessionProject: vi.fn(),
    updateSessionTitle: vi.fn(),
    connectAcpSession: vi.fn(),
  };
}

export function resetAppMocks(deps: {
  api: typeof ApiModule;
  backend: typeof BackendModule;
  updater: typeof UpdaterModule;
  listen: unknown;
}) {
  const { api, backend, updater, listen } = deps;
  vi.clearAllMocks();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  appTestState.latestTabBarProps = null;
  appTestState.latestCommandPaletteProps = null;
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
  vi.mocked(listen as (...args: unknown[]) => Promise<() => void>).mockResolvedValue(() => {});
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
  vi.mocked(api.getUsageReport).mockResolvedValue({
    timeframe: "7d",
    totalSessions: 0,
    totalTurns: 0,
    totalSteps: 0,
    totalLlmMs: 0,
    totalToolMs: 0,
    avgTtftMs: null,
    avgTps: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    totalTokens: 0,
    cacheHitPercent: null,
    daily: [],
    byAgent: [],
    topSessions: [],
  });
  vi.mocked(api.getProviderQuotas).mockResolvedValue({
    providers: [],
    updatedAt: "2026-12-22T12:00:00Z",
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
}
