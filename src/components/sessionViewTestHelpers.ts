import { vi } from "vitest";
import { clearAllSessionDrafts } from "../utils/sessionDrafts";
import { clearPromptHistory } from "../utils/promptHistory";
import { clearAllSessionScrollStates } from "../utils/sessionScrollState";
import { clearAllCachedSessionMessages } from "../utils/sessionMessagesCache";
import { clearAllSessionSidePanelStates } from "../utils/sessionSidePanelState";
import { clearAllSessionTeamworkCanvasTabs } from "../utils/sessionTeamworkViewState";
import { clearPendingMessages } from "../utils/pendingMessages";
import type * as ApiModule from "../api";
import type { Session, SessionConfigOption } from "../types";

export function createSessionViewApiMock() {
  return {
    addTeamworkNote: vi.fn(),
    approveTeamworkRun: vi.fn(),
    browserBack: vi.fn(),
    cancelTeamworkRun: vi.fn(),
    checkAgentSupportsMcpHttp: vi.fn().mockResolvedValue(true),
    createTeamPreset: vi.fn(),
    deleteTeamPreset: vi.fn(),
    deleteTeamworkTask: vi.fn(),
    enqueuePendingMessage: vi.fn(),
    forkSession: vi.fn(),
    getPendingMessages: vi.fn(),
    getAgentProviderQuota: vi.fn().mockResolvedValue(null),
    generateTeamPreset: vi.fn(),
    getTeamworkRunSnapshot: vi.fn(),
    getWorkflow: vi.fn().mockResolvedValue(null),
    listTeamPresets: vi.fn().mockResolvedValue([]),
    listTeamworkRunsForSession: vi.fn().mockResolvedValue([]),
    listWorkflows: vi.fn().mockResolvedValue([]),
    listWorkerAgentConnections: vi.fn().mockResolvedValue([]),
    previewWorkflowRun: vi.fn().mockResolvedValue({
      policy: "strict",
      bindingReport: [],
      bindingWarnings: [],
      errors: [],
      requiresFallbackConfirmation: false,
    }),
    validateWorkflow: vi.fn().mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: null,
    }),
    saveWorkflow: vi.fn(),
    deleteWorkflow: vi.fn().mockResolvedValue(undefined),
    forkWorkflow: vi.fn(),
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
    listRemoteDelegations: vi.fn().mockResolvedValue([]),
    listWorkerNodes: vi.fn().mockResolvedValue([]),
    listCaptainInternalMessages: vi.fn().mockResolvedValue({
      items: [],
      hasMore: false,
      totalCount: 0,
      nextBeforeCreatedAt: null,
      nextBeforeId: null,
    }),
    getCaptainInternalMessage: vi.fn().mockResolvedValue(null),
    mergeTeamworkTaskWorktree: vi.fn(),
    refineTeamworkPlan: vi.fn(),
    resumeTeamworkRun: vi.fn(),
    retryTeamworkTask: vi.fn(),
    skipTeamworkTask: vi.fn(),
    startTeamworkRun: vi.fn(),
    startWorkflowRun: vi.fn().mockResolvedValue({
      id: "run-wf-1",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Run workflow",
      status: "running",
      config_json: "{}",
      error: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    }),
    updateTeamPreset: vi.fn(),
    updateTeamworkTask: vi.fn(),
    upsertTeamworkTask: vi.fn(),
    browserClickAt: vi.fn(),
    browserClose: vi.fn(),
    browserForward: vi.fn(),
    browserGetState: vi.fn(),
    screenGetStatus: vi.fn(),
    screenStart: vi.fn(),
    screenStop: vi.fn(),
    screenGetWsUrl: vi.fn(),
    browserManualLogin: vi.fn(),
    browserOpen: vi.fn(),
    browserPickElement: vi.fn(),
    browserPopoutWindow: vi.fn(),
    browserReload: vi.fn(),
    browserScreenshot: vi.fn(),
    browserScroll: vi.fn(),
    browserSendKey: vi.fn(),
    nativeBrowserClose: vi.fn().mockResolvedValue(undefined),
    nativeBrowserGetUrl: vi.fn().mockResolvedValue(null),
    nativeBrowserHide: vi.fn().mockResolvedValue(undefined),
    nativeBrowserNav: vi.fn().mockResolvedValue(undefined),
    nativeBrowserOpen: vi.fn().mockResolvedValue(undefined),
    nativeBrowserSetBounds: vi.fn().mockResolvedValue(undefined),
    cancelPrompt: vi.fn(),
    checkSessionAgentAuth: vi.fn(),
    checkoutProjectGitBranch: vi.fn(),
    commitSessionChanges: vi.fn(),
    connectAcpSession: vi.fn(),
    createMessage: vi.fn(),
    createPullRequest: vi.fn(),
    createSessionWorktree: vi.fn(),
    createWorktreeCheckpoint: vi.fn(),
    getWorktreeConfig: vi.fn().mockResolvedValue(null),
    listWorktreeCheckpoints: vi.fn().mockResolvedValue([]),
    previewWorktreeCheckpointRestore: vi.fn(),
    pruneWorktreeCheckpoints: vi.fn().mockResolvedValue(0),
    removeSessionWorktree: vi.fn(),
    restoreWorktreeCheckpoint: vi.fn(),
    runWorktreeSetupHooks: vi.fn(),
    setWorktreeRepoTrust: vi.fn(),
    clearCompletedCaptainWorkstreams: vi.fn().mockResolvedValue(0),
    dismissCaptainWorkstream: vi.fn().mockResolvedValue(undefined),
    getCaptainLiveState: vi.fn().mockResolvedValue(null),
    listCaptainWorkstreams: vi.fn().mockResolvedValue([]),
    restoreCaptainWorkstream: vi.fn().mockResolvedValue(undefined),
    getProject: vi.fn(),
    getProjectGitBranches: vi.fn().mockResolvedValue({
      currentBranch: null,
      defaultBranch: null,
      branches: [],
    }),
    getProjectSourceControl: vi.fn().mockResolvedValue(null),
    generateSessionHandoffSummary: vi.fn(),
    getIssue: vi.fn(),
    getPullRequest: vi.fn(),
    getPullRequestCheckFeedback: vi.fn(),
    getPullRequestReviewThreads: vi.fn(),
    getSession: vi.fn(),
    getSessionGitBranch: vi.fn().mockResolvedValue(null),
    getSessionGitDiff: vi.fn().mockResolvedValue([]),
    getSessionGitDiffView: vi.fn().mockResolvedValue({
      scope: "workingTree",
      branch: null,
      baseBranch: null,
      mergeBase: null,
      hasWorktree: false,
      isGit: true,
      files: [],
    }),
    getSessionGitFileDiff: vi.fn().mockResolvedValue(null),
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
    getSessionLiveState: vi.fn().mockResolvedValue(null),
    getSessionStats: vi.fn(),
    handoffSessionWorker: vi.fn(),
    importAcpSession: vi.fn(),
    listProjectNodeMappings: vi.fn().mockResolvedValue([]),
    probeWorkerAgentConfigOptions: vi.fn().mockResolvedValue([]),
    probeWorkerNode: vi.fn().mockResolvedValue({ online: true, capabilities: { agents: [] } }),
    browseRemoteWorkerDirectory: vi.fn().mockResolvedValue({ path: "/", entries: [] }),
    revertDiffFile: vi.fn(),
    revertDiffHunk: vi.fn(),
    linkSessionSourceControlItem: vi.fn(),
    listAgentAcpSessions: vi.fn(),
    listAgentConnections: vi.fn(),
    listAgentSkills: vi.fn().mockResolvedValue([]),
    listChatMacros: vi.fn().mockResolvedValue([]),
    listIssues: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
    listMcpServers: vi.fn(),
    listMessagesForSession: vi.fn(),
    listPullRequests: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
    listSessionSourceControlLinks: vi.fn().mockResolvedValue([]),
    probeAgentConfigOptions: vi.fn().mockResolvedValue([]),
    pushSessionGitBranch: vi.fn(),
    listSessionAvailableCommands: vi.fn(),
    listSessionWorkspaceDirectory: vi.fn().mockResolvedValue([]),
    listSessionWorkspaceFiles: vi.fn(),
    readSessionWorkspaceFile: vi.fn(),
    readSubagentActivity: vi.fn(),
    readSwarmMembers: vi.fn().mockResolvedValue([]),
    removePendingMessage: vi.fn(),
    respondPermission: vi.fn(),
    retainMemory: vi.fn(),
    sendPendingMessageNow: vi.fn(),
    sendPrompt: vi.fn(),
    sessionSupportsImages: vi.fn(),
    setPendingQueuePaused: vi.fn(),
    setSessionConfigOption: vi.fn(),
    switchSessionContext: vi.fn(),
    updateSessionAgent: vi.fn(),
    updateSessionMcpServers: vi.fn(),
    updateSessionTitle: vi.fn(),
    cancelVoiceDownload: vi.fn().mockResolvedValue(undefined),
    downloadVoiceModel: vi.fn().mockResolvedValue(undefined),
    getVoiceStatus: vi.fn().mockResolvedValue({
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
      installed: true,
      loaded: false,
      downloading: false,
      downloadedBytes: 670_000_000,
      totalBytes: 670_000_000,
      sizeOnDiskBytes: 670_000_000,
      modelDir: "/tmp/models",
    }),
    onVoiceTranscriptPartial: vi.fn().mockResolvedValue(() => {}),
    resetMicrophonePermission: vi.fn().mockResolvedValue(undefined),
    transcribeVoiceAudio: vi.fn().mockResolvedValue({ text: "", durationMs: 0 }),
    voicePrewarm: vi.fn().mockResolvedValue({
      modelId: "parakeet-tdt-0.6b-v3-int8",
      modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
      installed: true,
      loaded: true,
      downloading: false,
      downloadedBytes: 670_000_000,
      totalBytes: 670_000_000,
      sizeOnDiskBytes: 670_000_000,
      modelDir: "/tmp/models",
    }),
    voiceStreamCancel: vi.fn().mockResolvedValue(undefined),
    voiceStreamChunk: vi.fn().mockResolvedValue(undefined),
    voiceStreamFinish: vi.fn().mockResolvedValue({ text: "", durationMs: 0 }),
    voiceStreamStart: vi.fn().mockResolvedValue({ streamId: "stream-default" }),
  };
}

export const baseSession: Session = {
  id: "s1",
  project_id: "p1",
  title: "New chat",
  agent_connection_id: "a1",
  acp_session_id: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

export const sampleOptions: SessionConfigOption[] = [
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
      { value: "high", name: "High" },
    ],
  },
];

export function resetSessionViewMocks(
  api: typeof ApiModule,
  listenFn: unknown,
) {
  vi.clearAllMocks();
  clearPendingMessages();
  vi.mocked(listenFn as (...args: unknown[]) => Promise<() => void>).mockResolvedValue(() => {});
  vi.mocked(api.getSessionLiveState).mockResolvedValue(null);
  vi.mocked(api.getTeamworkRunSnapshot).mockReset();
  vi.mocked(api.listTeamworkRunsForSession).mockReset().mockResolvedValue([]);
  vi.mocked(api.getSessionGitBranch).mockReset().mockResolvedValue(null);
  vi.mocked(api.getSessionGitDiff).mockReset().mockResolvedValue([]);
  vi.mocked(api.getSessionGitDiffView).mockReset().mockResolvedValue({
    scope: "workingTree",
    branch: null,
    baseBranch: null,
    mergeBase: null,
    hasWorktree: false,
    isGit: true,
    files: [],
  });
  vi.mocked(api.getSessionGitFileDiff).mockReset().mockResolvedValue(null);
  if (api.getSessionWorktreeGitDiffView) {
    vi.mocked(api.getSessionWorktreeGitDiffView)
      .mockReset()
      .mockResolvedValue({
        scope: "workingTree",
        branch: null,
        baseBranch: null,
        mergeBase: null,
        hasWorktree: true,
        isGit: true,
        files: [],
        worktrees: [],
      });
  }
  if (api.getSessionWorktreeGitFileDiff) {
    vi.mocked(api.getSessionWorktreeGitFileDiff)
      .mockReset()
      .mockResolvedValue(null);
  }
  vi.mocked(api.getPendingMessages).mockReset();
  vi.mocked(api.enqueuePendingMessage).mockReset();
  vi.mocked(api.removePendingMessage).mockReset();
  vi.mocked(api.sendPendingMessageNow).mockReset();
  vi.mocked(api.setPendingQueuePaused).mockReset();
  vi.mocked(api.createMessage).mockResolvedValue({
    id: "m-default",
    session_id: "s1",
    role: "user",
    content: "",
    created_at: "2026-01-01T00:00:00Z",
  });
  vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
  clearAllSessionDrafts();
  clearPromptHistory();
  clearAllSessionScrollStates();
  clearAllCachedSessionMessages();
  clearAllSessionSidePanelStates();
  clearAllSessionTeamworkCanvasTabs();
  vi.mocked(api.listMcpServers).mockResolvedValue([]);
  if (api.listWorkflows && vi.isMockFunction(api.listWorkflows)) {
    vi.mocked(api.listWorkflows).mockReset().mockResolvedValue([]);
  }
  if (api.getWorkflow && vi.isMockFunction(api.getWorkflow)) {
    vi.mocked(api.getWorkflow).mockReset().mockResolvedValue(null as never);
  }
  if (api.previewWorkflowRun && vi.isMockFunction(api.previewWorkflowRun)) {
    vi.mocked(api.previewWorkflowRun)
      .mockReset()
      .mockResolvedValue({
        policy: "strict",
        bindingReport: [],
        bindingWarnings: [],
        errors: [],
        requiresFallbackConfirmation: false,
      });
  }
  if (api.startWorkflowRun && vi.isMockFunction(api.startWorkflowRun)) {
    vi.mocked(api.startWorkflowRun).mockReset().mockResolvedValue({
      id: "run-wf-1",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Run workflow",
      status: "running",
      config_json: "{}",
      error: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
  }
  vi.mocked(api.browserGetState).mockResolvedValue({
    url: "",
    title: "",
    screenshotBase64: null,
    elements: [],
    logs: [],
    isOpen: false,
    headless: true,
  });
  vi.mocked(api.screenGetStatus).mockResolvedValue({
    available: false,
    active: false,
  });
  vi.mocked(api.getProject).mockResolvedValue({
    id: "p1",
    name: "Project",
    description: "",
    instructions: "",
    working_dir: "",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    enabled_mcp_server_ids: "[]",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  });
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
  vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
  vi.mocked(api.checkSessionAgentAuth).mockResolvedValue(false);
  vi.mocked(api.sessionSupportsImages).mockResolvedValue(true);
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
  vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([]);
  vi.mocked(api.listAgentAcpSessions).mockResolvedValue([]);
  vi.mocked(api.readSubagentActivity).mockResolvedValue({
    conversationId: "conv-sub",
    status: "done",
    entries: [],
  });
  vi.mocked(api.retainMemory).mockResolvedValue({
    id: "mem-1",
    scope: "project",
    projectId: "p1",
    content: "Saved",
    tags: [],
    source: "chat",
    pinned: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });
}
