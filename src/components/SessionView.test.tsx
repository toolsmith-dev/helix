import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import { clearNativeBrowserCacheForTest } from "./BrowserPanel";
import {
  clearAllSessionDrafts,
  getSessionDraft,
  setSessionDraftAttachments,
} from "../utils/sessionDrafts";
import {
  addPromptHistoryEntry,
  clearPromptHistory,
} from "../utils/promptHistory";
import { clearAllSessionScrollStates } from "../utils/sessionScrollState";
import { clearAllSessionSidePanelStates } from "../utils/sessionSidePanelState";
import { clearAllSessionTeamworkCanvasTabs } from "../utils/sessionTeamworkViewState";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import * as backend from "../backend";
import {
  clearPendingMessages,
  getPendingQueueState,
} from "../utils/pendingMessages";
import { encodeChatBadgesForMessage } from "../utils/chatMessageBadges";
import type { Message, Session, SessionConfigOption } from "../types";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: () => "local",
    getActiveRemoteBackend: () => null,
  };
});

vi.mock("../api", () => ({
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
  listTeamPresets: vi.fn().mockResolvedValue([]),
  listTeamworkRunsForSession: vi.fn().mockResolvedValue([]),
  listRemoteDelegations: vi.fn().mockResolvedValue([]),
  listWorkerNodes: vi.fn().mockResolvedValue([]),
  mergeTeamworkTaskWorktree: vi.fn(),
  refineTeamworkPlan: vi.fn(),
  resumeTeamworkRun: vi.fn(),
  retryTeamworkTask: vi.fn(),
  skipTeamworkTask: vi.fn(),
  startTeamworkRun: vi.fn(),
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
}));

const baseSession: Session = {
  id: "s1",
  project_id: "p1",
  title: "New chat",
  agent_connection_id: "a1",
  acp_session_id: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleOptions: SessionConfigOption[] = [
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

describe("SessionView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPendingMessages();
    vi.mocked(listen).mockResolvedValue(() => {});
    vi.mocked(api.getSessionLiveState).mockResolvedValue(null);
    vi.mocked(api.getSessionGitBranch).mockReset().mockResolvedValue(null);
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
    clearAllSessionSidePanelStates();
    clearAllSessionTeamworkCanvasTabs();
    vi.mocked(api.listMcpServers).mockResolvedValue([]);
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
  });

  it("loads ACP config options and updates them on selection", async () => {
    const user = userEvent.setup();
    vi.mocked(api.setSessionConfigOption).mockResolvedValue([
      { ...sampleOptions[0], currentValue: "claude-sonnet-5-5" },
      sampleOptions[1],
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.connectAcpSession).toHaveBeenCalledWith("s1");
    });

    const modelTrigger = screen.getByRole("button", { name: "Model" });
    expect(modelTrigger).toHaveTextContent("Gemini 4 Neon");
    expect(modelTrigger).toHaveTextContent("High");

    await user.click(modelTrigger);
    await user.click(screen.getByRole("button", { name: "Claude Sonnet 5.5" }));

    expect(api.setSessionConfigOption).toHaveBeenCalledWith(
      "s1",
      "model",
      "claude-sonnet-5-5",
    );
  });

  it("renders a calm blank-pane starter with prompt chips and hides extras in compact tiles", async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    expect(
      screen.getByText("What would you like to work on?"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Explain this codebase" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Review recent changes" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Debug an issue" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Coordinate a multi-agent team/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Type \/ for commands · @ to mention files · ! for macros · \$ for skills/),
    ).toBeInTheDocument();

    // Starter chips populate the composer and enable Send.
    const sendBtn = screen.getByRole("button", { name: "Send" });
    expect(sendBtn).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Debug an issue" }));
    expect(sendBtn).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Explain this codebase" }),
    ).not.toBeInTheDocument();

    unmount();
    clearAllSessionDrafts();

    // Clicking macros / skills links in the empty-state hint opens the matching Settings tab.
    const onOpenSettingsTab = vi.fn();
    const { unmount: unmountLinks } = render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        onOpenSettingsTab={onOpenSettingsTab}
      />,
    );
    await user.click(screen.getByRole("button", { name: "macros" }));
    expect(onOpenSettingsTab).toHaveBeenCalledWith("macros");
    await user.click(screen.getByRole("button", { name: "skills" }));
    expect(onOpenSettingsTab).toHaveBeenCalledWith("skills");
    unmountLinks();

    // Compact tiles keep only the heading and the team CTA.
    render(<SessionView session={baseSession} compact onBack={vi.fn()} />);
    expect(
      screen.getByText("What would you like to work on?"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Explain this codebase" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Type \/ for commands/),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Coordinate a multi-agent team/i }),
    ).toBeInTheDocument();
  });

  it("displays project badge and supports inline chat renaming", async () => {
    const user = userEvent.setup();
    const onSessionUpdated = vi.fn();
    const onOpenProject = vi.fn();
    vi.mocked(api.updateSessionTitle).mockResolvedValue({
      ...baseSession,
      title: "Debug Session",
    });

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: null }}
        projectName="Alpha Project"
        onOpenProject={onOpenProject}
        onSessionUpdated={onSessionUpdated}
        onBack={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Alpha Project" }));
    expect(onOpenProject).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Rename chat" }));
    const renameInput = screen.getByLabelText("Rename chat");
    await user.clear(renameInput);
    await user.type(renameInput, "Debug Session{Enter}");

    await waitFor(() => {
      expect(api.updateSessionTitle).toHaveBeenCalledWith(
        "s1",
        "Debug Session",
      );
    });
    expect(onSessionUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s1", title: "Debug Session" }),
    );
  });

  it("handles local-only mode when no agent is selected", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m1",
      session_id: "s1",
      role: "user",
      content: "Hi",
      created_at: "2026-01-01T00:00:00Z",
    });

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: null }}
        onBack={vi.fn()}
      />,
    );

    await user.type(screen.getByPlaceholderText("Type a message..."), "Hi");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(api.createMessage).toHaveBeenCalledWith("s1", "user", "Hi");
    expect(api.createMessage).toHaveBeenCalledWith(
      "s1",
      "assistant",
      "Select an ACP agent from the dropdown to get a real response.",
    );
  });

  it("renders permission requests, tool calls, and ACP log drawer", async () => {
    const user = userEvent.setup();
    const handlers: Record<string, (event: { payload: unknown }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      handlers[eventName] = cb as (event: { payload: unknown }) => void;
      return () => {};
    });
    vi.mocked(api.respondPermission).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(handlers["acp-permission-request"]).toBeDefined();
    });

    act(() => {
      handlers["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "tc1",
          name: "run_command",
          title: "Get-ChildItem C:\\temp\\live-kill",
          status: "pending",
          kind: "execute",
        },
      });
      handlers["acp-permission-request"]({
        payload: {
          requestId: "req-1",
          sessionId: "s1",
          title: "Get-ChildItem C:\\temp\\live-kill",
          toolName: "run_command",
          kind: "execute",
          options: [
            { optionId: "allow", name: "Allow" },
            { optionId: "reject", name: "Reject" },
          ],
        },
      });
      handlers["acp-log"]({
        payload: {
          sessionId: "s1",
          timestamp: "2026-12-12T23:35:00Z",
          direction: "in",
          summary: "session/request_permission",
          raw: '{"method":"session/request_permission"}',
        },
      });
      handlers["acp-console"]({
        payload: {
          sessionId: "s1",
          timestamp: "2026-12-12T23:35:01Z",
          source: "command",
          title: "run_command",
          text: "$ Get-ChildItem C:\\temp\\live-kill",
        },
      });
      handlers["acp-console"]({
        payload: {
          sessionId: "s1",
          timestamp: "2026-12-12T23:35:02Z",
          source: "stdout",
          title: "run_command",
          text: "Protocol-Kill-Switch.exe",
        },
      });
      handlers["acp-console"]({
        payload: {
          sessionId: "s1",
          timestamp: "2026-12-12T23:35:03Z",
          source: "info",
          text: "Connected to Antigravity",
        },
      });
      handlers["acp-console"]({
        payload: {
          sessionId: "s1",
          timestamp: "2026-12-12T23:35:04Z",
          source: "thought",
          text: "Checking folder contents",
        },
      });
    });

    expect(
      screen.getByText("Permission requested (run_command)"),
    ).toBeInTheDocument();

    // Duplicate event with same requestId should not create a second card
    act(() => {
      handlers["acp-permission-request"]({
        payload: {
          requestId: "req-1",
          sessionId: "s1",
          title: "Get-ChildItem C:\\temp\\live-kill",
          toolName: "run_command",
          kind: "execute",
          options: [
            { optionId: "allow", name: "Allow" },
            { optionId: "reject", name: "Reject" },
          ],
        },
      });
    });
    expect(
      screen.getAllByText("Permission requested (run_command)"),
    ).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Allow once" }));
    expect(api.respondPermission).toHaveBeenCalledWith(
      "req-1",
      "allow",
      "once",
    );

    await user.click(screen.getByRole("button", { name: "Toggle side panel" }));
    const launcher = screen.getByLabelText("Side panel launcher");
    await user.click(within(launcher).getByRole("button", { name: /Console/i }));
    expect(
      screen.getByText("$ Get-ChildItem C:\\temp\\live-kill"),
    ).toBeInTheDocument();
    expect(screen.getByText("Protocol-Kill-Switch.exe")).toBeInTheDocument();
    expect(screen.getByText("Connected to Antigravity")).toBeInTheDocument();
    expect(screen.getByText("Checking folder contents")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add side panel tab" }));
    const launcherAgain = screen.getByLabelText("Side panel launcher");
    await user.click(
      within(launcherAgain).getByRole("button", { name: /ACP Log/i }),
    );
    expect(
      screen.getByText("session/request_permission"),
    ).toBeInTheDocument();
  });

  it("unsubscribes async listeners if unmounted before listen resolves and renders markdown", async () => {
    const unlistenSpy = vi.fn();
    let resolveListen!: (fn: () => void) => void;
    vi.mocked(listen).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve;
        }),
    );
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m1",
        session_id: "s1",
        role: "assistant",
        content: "**Bold** response\n\n| A | B |\n|---|---|\n| 1 | 2 |",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    const { unmount } = render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: null }}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Bold").tagName).toBe("STRONG");
    });
    expect(screen.getByRole("cell", { name: "2" })).toBeInTheDocument();

    unmount();
    act(() => {
      resolveListen(unlistenSpy);
    });
    await waitFor(() => {
      expect(unlistenSpy).toHaveBeenCalled();
    });
  });

  it("renders group headers in model config popover and allows selecting a grouped option", async () => {
    const user = userEvent.setup();
    vi.mocked(api.connectAcpSession).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "ds-flash",
        options: [
          {
            value: "ds-flash",
            name: "DeepSeek-V4.1-Flash",
            group: "DeepSeek Account",
          },
          {
            value: "kimi-k2",
            name: "Kimi-K2.7-Code-Inceptron",
            group: "Lite LLM",
          },
        ],
      },
    ]);
    vi.mocked(api.setSessionConfigOption).mockResolvedValue([]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("DeepSeek-V4.1-Flash")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Model" }));
    expect(screen.getByText("DeepSeek Account")).toBeInTheDocument();
    expect(screen.getByText("Lite LLM")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Kimi-K2.7-Code-Inceptron" }),
    );
    expect(api.setSessionConfigOption).toHaveBeenCalledWith(
      "s1",
      "model",
      "kimi-k2",
    );
  });

  it("supports Stop generation, collapsible Thinking block, / slash commands, and @file picker", async () => {
    const user = userEvent.setup();
    let resolvePrompt!: () => void;
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-user",
      session_id: "s1",
      role: "user",
      content: "hi",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    vi.mocked(api.cancelPrompt).mockResolvedValue(undefined);
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue([
      "src/App.tsx",
      "src/api.ts",
    ]);

    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(listeners["prompt-update"]).toBeDefined();
    });

    // Slash command autocomplete from availableCommands
    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "availableCommands",
          commands: [{ name: "compact", description: "Compact context" }],
        },
      });
    });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/com");
    expect(screen.getByText("/compact")).toBeInTheDocument();
    await user.click(screen.getByText("/compact"));
    expect(
      screen.getByRole("button", { name: "Remove command /compact" }),
    ).toBeInTheDocument();
    expect(input).toHaveValue("");

    // @file workspace picker
    await user.clear(input);
    await user.type(input, "Check @App");
    await waitFor(() => {
      expect(api.listSessionWorkspaceFiles).toHaveBeenCalledWith("s1", "App");
      expect(screen.getByText("src/App.tsx")).toBeInTheDocument();
    });
    await user.click(screen.getByText("src/App.tsx"));
    expect(input).toHaveValue("Check @src/App.tsx ");

    // Send prompt -> shows Stop button and collapsible Thinking block
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop generation" }),
      ).toBeInTheDocument();
    });

    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "thoughtDelta",
          delta: "Analyzing files...",
        },
      });
    });

    expect(screen.getAllByText("Thinking…")).toHaveLength(1);
    const thinkingBtn = screen.getByRole("button", { name: "Thinking…" });
    expect(thinkingBtn).toBeInTheDocument();
    await user.click(thinkingBtn);
    expect(screen.getByText("Analyzing files...")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Stop generation" }));
    expect(api.cancelPrompt).toHaveBeenCalledWith("s1");

    await act(async () => {
      resolvePrompt();
    });
  });

  it("transitions Thinking indicator cleanly to Thought process + Running tool, Working, and Responding without reverting to Thinking", async () => {
    const user = userEvent.setup();
    let resolvePrompt!: () => void;
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((res) => {
          resolvePrompt = res;
        }),
    );
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-phase-1",
      session_id: "s1",
      role: "user",
      content: "Run checks",
      created_at: "2026-01-01T00:00:00Z",
    });

    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Run checks");
    await user.click(screen.getByRole("button", { name: "Send" }));

    // Initial thinking phase
    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "thoughtDelta",
          delta: "Planning tool calls...",
        },
      });
    });
    expect(screen.getByRole("button", { name: "Thinking…" })).toBeInTheDocument();

    // Tool call starts -> Thought card settles into static "Thought process" and live pill shows "Running tool…"
    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "tc-phase-1",
          name: "run_command",
          title: "Run tests",
          status: "in_progress",
        },
      });
    });
    expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Thought process" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Running tool…")).toBeInTheDocument();

    // Tool completes -> holds "Running tool…" briefly to prevent flicker, then settles to "Working…" without reverting to "Thinking…"
    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "tc-phase-1",
          name: "run_command",
          title: "Run tests",
          status: "completed",
        },
      });
    });
    expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();
    expect(screen.getByText("Running tool…")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("Working…")).toBeInTheDocument();
    });
    expect(screen.queryByText("Thinking…")).not.toBeInTheDocument();

    // Assistant text streams -> status shows "Responding…"
    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "delta",
          delta: "All tests passed!",
        },
      });
    });
    expect(screen.getByText("Responding…")).toBeInTheDocument();

    await act(async () => {
      resolvePrompt();
    });
  });

  it("updates config options live on configOptions event and triggers /login when auth is required", async () => {
    vi.mocked(api.checkSessionAgentAuth).mockResolvedValue(true);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-login",
      session_id: "s1",
      role: "user",
      content: "/login",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith("s1", "/login");
    });

    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "configOptions",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "devin-opus",
              options: [{ value: "devin-opus", name: "Devin Opus" }],
            },
          ],
        },
      });
    });

    expect(screen.getByText("Devin Opus")).toBeInTheDocument();
  });

  it("renders attached images as compact clickable badges that open preview lightbox", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-img",
        session_id: "s1",
        role: "user",
        content: "what in the task manager",
        attachments: JSON.stringify([
          {
            kind: "image",
            data: "AQID",
            mimeType: "image/png",
            name: "taskmgr.png",
          },
        ]),
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: null }}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Preview taskmgr.png" }),
      ).toBeInTheDocument();
      expect(screen.getByText("what in the task manager")).toBeInTheDocument();
    });

    await user.click(
      screen.getByRole("button", { name: "Preview taskmgr.png" }),
    );
    expect(
      screen.getByRole("dialog", { name: "taskmgr.png" }),
    ).toBeInTheDocument();
  });

  it("shows busy indicator while loading and expands merged tool call details with color-coded status", async () => {
    const user = userEvent.setup();
    let resolvePrompt!: () => void;
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-u",
      session_id: "s1",
      role: "user",
      content: "run check",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(listeners["prompt-update"]).toBeDefined();
    });

    await user.type(screen.getByPlaceholderText("Type a message..."), "run check");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(
        screen.getByRole("status", { name: "Agent is working" }),
      ).toBeInTheDocument();
    });

    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "tc-1",
          name: "run_command",
          title: "Run tests",
          status: "in_progress",
          kind: "execute",
          command: "npm test",
        },
      });
    });
    expect(screen.getByText("Running tool…")).toBeInTheDocument();

    // Minimal update with generic title "Tool call" should preserve "run_command: Run tests" & command
    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "tc-1",
          title: "Tool call",
          status: "failed",
          output: "Permission denied",
        },
      });
    });

    const toggleBtn = screen.getByRole("button", {
      name: /run_command: Run tests/i,
    });
    expect(screen.getByText("failed").className).toContain("text-destructive");

    await user.click(toggleBtn);
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.getByText("Permission denied")).toBeInTheDocument();

    await act(async () => {
      resolvePrompt();
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("status", { name: "Agent is working" }),
      ).not.toBeInTheDocument();
    });
  });

  it("keeps file attach enabled when agent does not support native images and renders persisted tool/error messages", async () => {
    const user = userEvent.setup();
    vi.mocked(api.sessionSupportsImages).mockResolvedValue(false);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-tool",
        session_id: "s1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-saved",
          name: "read_file",
          title: "Read Cargo.toml",
          status: "completed",
          command: "Cargo.toml",
          output: "[package]",
        }),
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "m-err",
        session_id: "s1",
        role: "error",
        content: "agent error: sandbox blocked",
        created_at: "2026-01-01T00:00:01Z",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      const attachBtn = screen.getByRole("button", { name: "Attach files" });
      expect(attachBtn).not.toBeDisabled();
      expect(attachBtn).toHaveAttribute(
        "title",
        "Attach files (this agent does not support native image vision)",
      );
    });

    expect(screen.getByText("agent error: sandbox blocked")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /read_file: Read Cargo\.toml/i }),
    );
    expect(screen.getByText("[package]")).toBeInTheDocument();
  });

  it("renders persisted changes summary card and opens Changes diff panel on Review", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-changes",
        session_id: "s1",
        role: "changes",
        content: JSON.stringify([
          {
            path: "src/App.tsx",
            status: "modified",
            added: 3,
            removed: 1,
            diff: "@@ -1,2 +1,4 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;",
          },
        ]),
        created_at: "2026-01-01T00:00:02Z",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("1 file changed")).toBeInTheDocument();
    });
    expect(screen.queryByText("App.tsx")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /1 file changed/i }));
    expect(screen.getByText("App.tsx")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Review/i }));

    await waitFor(() => {
      expect(screen.getByText("Changes (1)")).toBeInTheDocument();
      expect(screen.getByText("-const a = 1;")).toBeInTheDocument();
      expect(screen.getByText("+const b = 3;")).toBeInTheDocument();
    });
  });

  it("respects settings to hide tool calls, file diffs, and thinking blocks", async () => {
    let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "prompt-update") {
        promptUpdateHandler = cb as (event: { payload: unknown }) => void;
      }
      return () => {};
    });

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-tool",
        session_id: "s1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-hidden",
          name: "read_file",
          title: "Read hidden.txt",
          status: "completed",
        }),
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "m-changes",
        session_id: "s1",
        role: "changes",
        content: JSON.stringify([
          {
            path: "src/hidden.ts",
            status: "modified",
            added: 1,
            removed: 0,
            diff: "@@ -1,0 +1,1 @@\n+export const x = 1;",
          },
        ]),
        created_at: "2026-01-01T00:00:01Z",
      },
      {
        id: "m-assistant",
        session_id: "s1",
        role: "assistant",
        content: "All done",
        created_at: "2026-01-01T00:00:02Z",
      },
    ]);

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        settings={{
          ...DEFAULT_SETTINGS,
          showThinking: false,
          showToolCalls: false,
          showFileDiffs: false,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("All done")).toBeInTheDocument();
    });

    expect(screen.queryByText(/Read hidden\.txt/i)).not.toBeInTheDocument();
    expect(screen.queryByText("1 file changed")).not.toBeInTheDocument();

    act(() => {
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "thoughtDelta",
          delta: "Secret reasoning",
        },
      });
    });

    expect(screen.queryByText(/Thought process/i)).not.toBeInTheDocument();
  });

  it("supports keyboard navigation and search filtering in @file mention popup", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue([
      "src/App.tsx",
      "src/settings.ts",
      "README.md",
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "Check @");

    await waitFor(() => {
      expect(screen.getByRole("option", { name: "src/App.tsx" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

    await user.keyboard("{ArrowDown}{Enter}");
    expect(input).toHaveValue("Check @src/settings.ts ");
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Now test filtering via search box inside the popup
    await user.type(input, "and @");
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: "Filter workspace files" }),
      ).toBeInTheDocument();
    });

    const filterInput = screen.getByRole("textbox", {
      name: "Filter workspace files",
    });
    await user.type(filterInput, "readme");
    expect(
      screen.queryByRole("option", { name: "src/App.tsx" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "README.md" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.keyboard("{Enter}");
    expect(input).toHaveValue("Check @src/settings.ts and @README.md ");
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("supports keyboard navigation in / slash command popup without submitting form", async () => {
    const user = userEvent.setup();
    let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "prompt-update") {
        promptUpdateHandler = cb as (event: { payload: unknown }) => void;
      }
      return () => {};
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(promptUpdateHandler).toBeDefined();
    });

    act(() => {
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "availableCommands",
          commands: [
            { name: "plan", description: "Create a plan" },
            { name: "review", description: "Review code" },
          ],
        },
      });
    });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/");

    expect(screen.getByRole("option", { name: /\/plan/i })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.keyboard("{ArrowDown}{Enter}");
    expect(
      screen.getByRole("button", { name: "Remove command /review" }),
    ).toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("populates slash commands via listSessionAvailableCommands on connect", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
      { name: "goal", description: "Run until finished" },
      { name: "compact", description: "Compact conversation" },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.listSessionAvailableCommands).toHaveBeenCalledWith("s1");
    });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/");

    expect(screen.getByRole("option", { name: /\/goal/i })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/compact/i })).toBeInTheDocument();
  });

  it("renders interactive question choices from ask_question tool call and submits selected option", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-q",
        session_id: "s1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-q",
          name: "ask_question",
          title: "Run ask_question",
          status: "completed",
          command: JSON.stringify({
            questions: [
              {
                question: "Which mode should we add?",
                is_multi_select: false,
                options: ["(Recommended) 2P Local", "Tournament"],
              },
            ],
          }),
        }),
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-reply",
      session_id: "s1",
      role: "user",
      content: "Tournament",
      created_at: "2026-01-01T00:00:01Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Which mode should we add?")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Tournament" }));
    await user.click(screen.getByRole("button", { name: "Submit answer" }));

    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledWith(
        "s1",
        "user",
        "Tournament",
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "Tournament",
        undefined,
      );
    });
  });

  it("stops spinning answered ask_question tool groups and renders answered questions in AnsweredQuestionCard", async () => {
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-t1-a",
        session_id: "s1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-read-1",
          name: "read_file",
          title: "Read config.ts",
          status: "completed",
        }),
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "m-t1-q",
        session_id: "s1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-q1",
          name: "ask_question",
          title: "Run ask_question",
          status: "in_progress",
          command: JSON.stringify({
            questions: [
              {
                question: "Who can run commands?",
                is_multi_select: false,
                options: [
                  "(Recommended) Any paired sender",
                  "Admins only",
                ],
              },
            ],
          }),
        }),
        created_at: "2026-01-01T00:00:01Z",
      },
      {
        id: "m-u1",
        session_id: "s1",
        role: "user",
        content: "(Recommended) Any paired sender",
        created_at: "2026-01-01T00:00:02Z",
      },
      {
        id: "m-a2",
        session_id: "s1",
        role: "assistant",
        content: "Great, I will allow any paired sender.",
        created_at: "2026-01-01T00:00:03Z",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("answered-question-card")).toBeInTheDocument();
    });

    // Answered ask_question tool group must be completed, not spinning "Executing tools / running"
    expect(screen.getByText("Used 2 tools")).toBeInTheDocument();
    expect(screen.queryByText("Executing tools")).not.toBeInTheDocument();
    expect(screen.queryByText("running")).not.toBeInTheDocument();

    // AnsweredQuestionCard renders the question and chosen option cleanly
    const card = screen.getByTestId("answered-question-card");
    expect(card).toHaveTextContent("Who can run commands?");
    expect(card).toHaveTextContent("Any paired sender");
    expect(card).toHaveTextContent("Answered");
  });

  it("renders Background Tasks / Subagents bar and opens Subagents inspector panel", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-sub",
        session_id: "s1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-sub",
          name: "invoke_subagent",
          title: "Run invoke_subagent",
          status: "completed",
          command: JSON.stringify({
            Role: "Worker A",
            TypeName: "self",
            Prompt: "Run 30s test",
          }),
          output: JSON.stringify({
            conversationId: "11111111-1111-1111-1111-111111111111",
          }),
        }),
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.readSubagentActivity).mockResolvedValue({
      conversationId: "11111111-1111-1111-1111-111111111111",
      status: "done",
      entries: [
        {
          stepIndex: 1,
          kind: "output",
          status: "DONE",
          timestamp: "2026-12-13T03:00:02Z",
          title: "GENERIC",
          text: "Worker A step 1",
        },
      ],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("1 subagent")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /1 subagent/i }));
    await user.click(screen.getByRole("button", { name: /Worker A/i }));

    await waitFor(() => {
      expect(screen.getByText("Subagents (1)")).toBeInTheDocument();
      expect(screen.getByText("Worker A step 1")).toBeInTheDocument();
    });
  });

  it("supports creating a git worktree and delegating to another agent", async () => {
    const user = userEvent.setup();
    const onSessionUpdated = vi.fn();
    const onDelegateToAgent = vi.fn().mockResolvedValue(undefined);
    vi.mocked(api.createSessionWorktree).mockResolvedValue({
      ...baseSession,
      worktree_path: "C:\\dev\\.helix-worktrees\\helix-s1",
      worktree_branch: "helix/s1",
    });

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        onSessionUpdated={onSessionUpdated}
        onDelegateToAgent={onDelegateToAgent}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Create git worktree" }),
    );
    await waitFor(() => {
      expect(api.createSessionWorktree).toHaveBeenCalledWith("s1");
      expect(onSessionUpdated).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "Delegate to agent" }));
    expect(
      screen.getByRole("dialog", { name: "Delegate task to agent" }),
    ).toBeInTheDocument();

    await user.type(
      screen.getByLabelText("Task Prompt"),
      "Write unit tests in parallel",
    );
    await user.click(
      screen.getByRole("button", { name: "Launch delegated session" }),
    );

    await waitFor(() => {
      expect(onDelegateToAgent).toHaveBeenCalledWith({
        agentConnectionId: "a1",
        prompt: "Write unit tests in parallel",
        useWorktree: true,
      });
    });
  });

  it("saves assistant message to memory when Remember button is clicked", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-asst",
        session_id: "s1",
        role: "assistant",
        content: "Key architectural decision",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByText("Key architectural decision"),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Remember message" }));
    expect(api.retainMemory).toHaveBeenCalledWith(
      { scope: "project", projectId: "p1" },
      "Key architectural decision",
      [],
      "chat",
      false,
    );
  });

  it("allows toggling MCP servers per session and resetting to default", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMcpServers).mockResolvedValue([
      {
        id: "m1",
        name: "filesystem",
        transport: "stdio",
        config: '{"command":"npx"}',
        enabled_by_default: true,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.updateSessionMcpServers).mockResolvedValue({
      ...baseSession,
      enabled_mcp_server_ids: '["m1"]',
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const mcpBtn = await screen.findByRole("button", {
      name: "Session MCP servers",
    });
    expect(mcpBtn).toHaveTextContent("");

    await user.click(mcpBtn);
    const checkbox = screen.getByRole("checkbox");
    await user.click(checkbox);

    await waitFor(() => {
      expect(api.updateSessionMcpServers).toHaveBeenCalledWith("s1", ["m1"]);
    });
    expect(mcpBtn).toHaveTextContent("MCP (1)");

    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() => {
      expect(api.updateSessionMcpServers).toHaveBeenCalledWith("s1", null);
    });
  });

  it("renders compact header buttons when compact and updates Browser tab on browser-update events", async () => {
    const user = userEvent.setup();
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });

    render(
      <SessionView
        session={baseSession}
        compact={true}
        onDelegateToAgent={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const panelBtn = await screen.findByRole("button", { name: "Toggle side panel" });
    expect(panelBtn.textContent?.trim()).toBe("");

    // Emitting a browser-update event for a different sessionId must be ignored
    act(() => {
      listeners.get("browser-update")?.({
        payload: {
          sessionId: "other-chat-id",
          url: "https://evil.example",
          title: "Other Chat Page",
          screenshotBase64: "iVBORw0KGgoAAAANSUhEUg==",
          elements: [],
          logs: [],
          isOpen: true,
          headless: true,
        },
      });
    });
    expect(screen.queryByAltText("Other Chat Page")).not.toBeInTheDocument();

    // Emitting a browser-update event with matching sessionId auto-opens the side panel on Browser tab
    act(() => {
      listeners.get("browser-update")?.({
        payload: {
          sessionId: baseSession.id,
          url: "https://helix.dev",
          title: "Helix Live",
          screenshotBase64: "iVBORw0KGgoAAAANSUhEUg==",
          elements: [],
          logs: [],
          isOpen: true,
          headless: true,
        },
      });
    });

    expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
    expect(screen.getByAltText("Helix Live")).toBeInTheDocument();

    // Clicking the header side panel button toggles the panel closed and back open
    const panelHeaderBtn = screen.getByRole("button", { name: "Toggle side panel" });
    await user.click(panelHeaderBtn);
    await waitFor(() => {
      expect(screen.queryByLabelText("Browser URL")).not.toBeInTheDocument();
    });
    await user.click(panelHeaderBtn);
    expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
  });

  it("allows resizing the right side panel by dragging its separator", async () => {
    const user = userEvent.setup();
    localStorage.removeItem("helix_side_panel_width");
    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: "Toggle side panel" }));

    const handle = screen.getByRole("separator", { name: "Resize side panel" });
    const aside = handle.nextElementSibling as HTMLElement;
    expect(aside.style.getPropertyValue("--side-panel-width")).toBe("420px");

    fireEvent.mouseDown(handle, { clientX: 600 });
    fireEvent.mouseMove(window, { clientX: 480 });
    fireEvent.mouseUp(window);

    expect(aside.style.getPropertyValue("--side-panel-width")).toBe("540px");
    expect(localStorage.getItem("helix_side_panel_width")).toBe("540");
  });

  it("does not auto-open Browser panel on browser-update when autoOpenBrowserPanel is false", async () => {
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });

    render(
      <SessionView
        session={baseSession}
        settings={{ ...DEFAULT_SETTINGS, autoOpenBrowserPanel: false }}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: "Toggle side panel" });

    act(() => {
      listeners.get("browser-update")?.({
        payload: {
          url: "https://helix.dev",
          title: "Helix Silent",
          screenshotBase64: "iVBORw0KGgoAAAANSUhEUg==",
          elements: [],
          logs: [],
          isOpen: true,
          headless: true,
        },
      });
    });

    expect(screen.queryByLabelText("Browser URL")).not.toBeInTheDocument();
  });

  it("handles /browse locally without sending to ACP", async () => {
    const user = userEvent.setup();
    vi.mocked(api.browserOpen).mockResolvedValue({
      url: "https://google.com",
      title: "Google",
      screenshotBase64: null,
      elements: [],
      logs: [],
      isOpen: true,
      headless: true,
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "/browse google.com");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.browserOpen).toHaveBeenCalledWith("https://google.com", "s1");
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();
    expect(api.createMessage).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
  });

  it("yields /browse to ACP agent when agent advertises browse, keeping /helix:browse local", async () => {
    const user = userEvent.setup();
    vi.mocked(api.browserOpen).mockResolvedValue({
      url: "https://example.com",
      title: "Example",
      screenshotBase64: null,
      elements: [],
      logs: [],
      isOpen: true,
      headless: true,
    });
    vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
      { name: "browse", description: "Agent browse" },
    ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-cmd",
      session_id: "s2",
      role: "user",
      content: "/browse something",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(
      <SessionView
        session={{ ...baseSession, id: "s2" }}
        onBack={vi.fn()}
      />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await waitFor(() => {
      expect(api.listSessionAvailableCommands).toHaveBeenCalledWith("s2");
    });
    // Wait a tick for availableCommands state to flush
    await user.type(input, "/");
    expect(await screen.findByText("Agent browse")).toBeInTheDocument();
    await user.clear(input);

    await user.type(input, "/browse something");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s2",
        "/browse something",
        undefined,
      );
    });
    expect(api.browserOpen).not.toHaveBeenCalled();

    await user.type(input, "/helix:browse example.com");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(api.browserOpen).toHaveBeenCalledWith("https://example.com", "s2");
    });
  });

  it("supports /browse <url> <follow-up prompt> by opening the URL and forwarding the prompt to the agent", async () => {
    const user = userEvent.setup();
    vi.mocked(api.browserOpen).mockResolvedValue({
      url: "https://example.com",
      title: "Example Domain",
      screenshotBase64: null,
      elements: [],
      logs: [],
      isOpen: true,
      headless: true,
    });
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-browse-prompt",
      session_id: "s1",
      role: "user",
      content: "/browse example.com list all the links on the page",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "/browse example.com list all the links on the page");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.browserOpen).toHaveBeenCalledWith("https://example.com", "s1");
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "I have opened https://example.com in the integrated browser. list all the links on the page",
        undefined,
      );
    });
  });

  it("expands terminal tool call cards to show $ command and output", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-term",
        session_id: "s1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "t-term",
          name: "terminal",
          title: "Ran git status --short",
          kind: "execute",
          status: "completed",
          command: "git status --short",
          output: "M src/App.tsx",
        }),
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const cardBtn = await screen.findByRole("button", {
      name: /terminal: Ran git status --short/i,
    });
    expect(screen.queryByText("M src/App.tsx")).not.toBeInTheDocument();

    await user.click(cardBtn);
    expect(screen.getByText("git status --short")).toBeInTheDocument();
    expect(screen.getByText("M src/App.tsx")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeInTheDocument();
  });

  it("handles /btw locally without interrupting an in-flight prompt", async () => {
    const user = userEvent.setup();
    const onBtwQuestion = vi.fn().mockResolvedValue(undefined);
    let resolvePrompt!: () => void;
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
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-prior",
        session_id: "s1",
        role: "assistant",
        content: "Postgres defaults to port 5432.",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-busy",
      session_id: "s1",
      role: "user",
      content: "Long task",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
        onBtwQuestion={onBtwQuestion}
      />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "Long task");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop generation" }),
      ).toBeInTheDocument();
    });

    const busyInput = screen.getByPlaceholderText(
      /Working… type \/btw <question> for a side chat/i,
    );
    expect(busyInput).not.toBeDisabled();

    await user.type(busyInput, "/btw what port does postgres use?");
    await user.click(screen.getByRole("button", { name: "Ask side question" }));

    await waitFor(() => {
      expect(onBtwQuestion).toHaveBeenCalledWith({
        question: "what port does postgres use?",
        agentConnectionId: "a1",
        context: "Assistant: Postgres defaults to port 5432.",
      });
    });
    expect(api.cancelPrompt).not.toHaveBeenCalled();
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);

    resolvePrompt();
  });

  it("yields /btw to ACP agent when agent advertises btw, keeping /helix:btw local", async () => {
    const user = userEvent.setup();
    const onBtwQuestion = vi.fn().mockResolvedValue(undefined);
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
    vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
      { name: "btw", description: "Native agent side question" },
    ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-native",
      session_id: "s1",
      role: "user",
      content: "/btw native question",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
        onBtwQuestion={onBtwQuestion}
      />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await waitFor(() => {
      expect(api.listSessionAvailableCommands).toHaveBeenCalledWith("s1");
    });

    await user.type(input, "/");
    expect(
      screen.getByRole("option", { name: /\/helix:btw/i }),
    ).toBeInTheDocument();
    await user.keyboard("{Escape}");

    await user.clear(input);
    await user.type(input, "/btw native question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "/btw native question",
        undefined,
      );
    });
    expect(onBtwQuestion).not.toHaveBeenCalled();

    const readyInput = await screen.findByPlaceholderText("Type a message...");
    await user.type(readyInput, "/helix:btw local side question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(onBtwQuestion).toHaveBeenCalledWith({
        question: "local side question",
        agentConnectionId: "a1",
        context: undefined,
      });
    });
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("shows floating Quote (Ctrl+L) and Side Question (Ctrl+E) actions that add quote badges and open side questions", async () => {
    const user = userEvent.setup();
    const onBtwQuestion = vi.fn().mockResolvedValue(undefined);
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
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-sel",
        session_id: "s1",
        role: "assistant",
        content: "Hermes gateway uses PKCE login on port 9119.",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-q",
      session_id: "s1",
      role: "user",
      content: "> PKCE login on port 9119\n\nExplain how PKCE works",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
        onBtwQuestion={onBtwQuestion}
      />,
    );

    const msgEl = await screen.findByText(
      "Hermes gateway uses PKCE login on port 9119.",
    );

    const removeAllRanges = vi.fn();
    const selSpy = vi.spyOn(window, "getSelection").mockImplementation(() => {
      const liveEl = screen.queryByText(
        "Hermes gateway uses PKCE login on port 9119.",
      );
      if (!liveEl) return null;
      return {
        isCollapsed: false,
        rangeCount: 1,
        toString: () => "PKCE login on port 9119",
        anchorNode: liveEl,
        focusNode: liveEl,
        getRangeAt: () =>
          ({
            commonAncestorContainer: liveEl,
            getBoundingClientRect: () => ({
              left: 100,
              right: 260,
              top: 120,
              bottom: 140,
              width: 160,
              height: 20,
            }),
          }) as unknown as Range,
        removeAllRanges,
      } as unknown as Selection;
    });

    try {
      fireEvent.mouseUp(msgEl);

      const toolbar = screen.getByRole("toolbar", {
        name: "Text selection actions",
      });
      expect(toolbar).toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: /Quote\s*Ctrl\+L/i }));
      const input = screen.getByPlaceholderText("Type a message...");
      expect(input).toHaveValue("");
      expect(screen.getByText("PKCE login on port 9119")).toBeInTheDocument();
      expect(
        screen.queryByRole("toolbar", { name: "Text selection actions" }),
      ).not.toBeInTheDocument();

      await user.type(input, "Explain how PKCE works");
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s1",
          "> PKCE login on port 9119\n\nExplain how PKCE works",
          undefined,
        );
      });

      fireEvent.mouseUp(
        screen.getByText("Hermes gateway uses PKCE login on port 9119."),
      );
      await user.click(
        await screen.findByRole("button", { name: /Side Question/i }),
      );
      expect(onBtwQuestion).toHaveBeenCalledWith({
        question: "",
        quote: "PKCE login on port 9119",
        agentConnectionId: "a1",
        context: "Assistant: Hermes gateway uses PKCE login on port 9119.",
      });
      expect(
        screen.queryByRole("toolbar", { name: "Text selection actions" }),
      ).not.toBeInTheDocument();

      fireEvent.mouseUp(
        screen.getByText("Hermes gateway uses PKCE login on port 9119."),
      );
      fireEvent.keyDown(window, { key: "l", ctrlKey: true });
      expect(screen.getByRole("button", { name: "Remove quote" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Remove quote" }));
      expect(
        screen.queryByRole("button", { name: "Remove quote" }),
      ).not.toBeInTheDocument();

      fireEvent.mouseUp(
        screen.getByText("Hermes gateway uses PKCE login on port 9119."),
      );
      fireEvent.keyDown(window, { key: "e", ctrlKey: true });
      expect(onBtwQuestion).toHaveBeenCalledTimes(2);
    } finally {
      selSpy.mockRestore();
    }
  });

  it("pre-loads initialQuote and initialParentContext in a new BTW side session", async () => {
    const user = userEvent.setup();
    const onConsumeInitialDraft = vi.fn();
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
    vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
    clearAllSessionDrafts();
    clearPromptHistory();
    clearAllSessionScrollStates();
    clearAllSessionSidePanelStates();
    clearAllSessionTeamworkCanvasTabs();
    const expectedPersistedQuote = encodeChatBadgesForMessage(
      { quotes: [{ text: "PKCE login on port 9119" }] },
      "Why PKCE?",
    );
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-side",
      session_id: "s1",
      role: "user",
      content: expectedPersistedQuote,
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
        initialQuote="PKCE login on port 9119"
        initialParentContext={{
          title: "Main Chat",
          context: "Assistant: Hermes gateway uses PKCE login on port 9119.",
        }}
        onConsumeInitialDraft={onConsumeInitialDraft}
      />,
    );

    expect(await screen.findByText("PKCE login on port 9119")).toBeInTheDocument();
    expect(onConsumeInitialDraft).toHaveBeenCalled();

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "Why PKCE?");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledWith(
        "s1",
        "user",
        expectedPersistedQuote,
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        expect.stringContaining('Context from the parent conversation "Main Chat"'),
        undefined,
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        expect.stringContaining("Side question:\n> PKCE login on port 9119\n\nWhy PKCE?"),
        undefined,
      );
    });
  });

  it("supports Quote message and Start side chat hover icon buttons on assistant messages", async () => {
    const user = userEvent.setup();
    const onBtwQuestion = vi.fn().mockResolvedValue(undefined);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-hover",
        session_id: "s1",
        role: "assistant",
        content: "C: drive has 22.04 GB free.",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
        onBtwQuestion={onBtwQuestion}
      />,
    );

    await screen.findByText("C: drive has 22.04 GB free.");

    await user.click(screen.getByRole("button", { name: "Quote message" }));
    expect(screen.getAllByText("C: drive has 22.04 GB free.")).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Remove quote" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Start side chat" }));
    expect(onBtwQuestion).toHaveBeenCalledWith({
      question: "",
      quote: "C: drive has 22.04 GB free.",
      agentConnectionId: "a1",
      context: "Assistant: C: drive has 22.04 GB free.",
    });
  });

  it("shows live elapsed time while working and response time once completed", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-u1",
        session_id: "s1",
        role: "user",
        content: "Hello",
        created_at: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "m-a1",
        session_id: "s1",
        role: "assistant",
        content: "Historical reply",
        created_at: "2026-01-01T00:00:02.500Z",
      },
    ]);

    let resolvePrompt!: () => void;
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
      />,
    );

    const userPromptEl = await screen.findByText("Hello");
    const userBubble = userPromptEl.parentElement!;
    expect(userBubble.className).toContain("bg-secondary");
    expect(userBubble.className).not.toContain("bg-blue-600");

    expect(screen.getByTestId("reading-column").className).toContain(
      "max-w-[840px]",
    );
    expect(screen.getByTestId("composer-column").className).toContain(
      "max-w-[840px]",
    );

    const replyEl = await screen.findByText("Historical reply");
    expect(replyEl.closest(".group")!.className).not.toContain(
      "border-neutral-800",
    );
    expect(screen.getByLabelText("Response time: 2.5s")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeInTheDocument();
    const rememberBtn = screen.getByRole("button", { name: "Remember message" });
    expect(rememberBtn).not.toHaveAttribute("title");
    const rememberTooltip = rememberBtn.querySelector('[role="tooltip"]')!;
    expect(rememberTooltip).toHaveTextContent("Save to memory");
    expect(rememberTooltip.className).toContain("bg-popover");
    expect(rememberTooltip.className).toContain("border-border");

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "Next question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    const workingPill = await screen.findByRole("status", {
      name: "Agent is working",
    });
    expect(workingPill).toHaveTextContent("0s");

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-u1",
        session_id: "s1",
        role: "user",
        content: "Hello",
        created_at: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "m-a1",
        session_id: "s1",
        role: "assistant",
        content: "Historical reply",
        created_at: "2026-01-01T00:00:02.500Z",
      },
      {
        id: "m-u2",
        session_id: "s1",
        role: "user",
        content: "Next question",
        created_at: "2026-01-01T00:01:00.000Z",
      },
      {
        id: "m-a2",
        session_id: "s1",
        role: "assistant",
        content: "Fresh reply",
        created_at: "2026-01-01T00:01:01.200Z",
      },
    ]);

    resolvePrompt();

    await screen.findByText("Fresh reply");
    await waitFor(() => {
      expect(
        screen.queryByRole("status", { name: "Agent is working" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getAllByLabelText(/^Response time:/).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("supports /model inline picker, direct /model <query>, /model with no args, and /effort <level>", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "OMP",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.connectAcpSession).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "lite/gpt-4o-mini",
        options: [
          { value: "lite/gpt-4o-mini", name: "GPT-4o mini" },
          { value: "lite/Kimi-K2.7", name: "Kimi K2.7" },
        ],
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "auto",
        options: [
          { value: "auto", name: "Auto" },
          { value: "high", name: "High" },
        ],
      },
    ]);
    vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
      { name: "model", description: "Show current model selection" },
      { name: "switch", description: "Switch model for this session only" },
      { name: "effort", description: "Set reasoning effort" },
      { name: "compact", description: "Compact conversation" },
    ]);
    vi.mocked(api.setSessionConfigOption).mockImplementation(
      async (_sessionId, configId, value) => [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: configId === "model" ? value : "lite/gpt-4o-mini",
          options: [
            { value: "lite/gpt-4o-mini", name: "GPT-4o mini" },
            { value: "lite/Kimi-K2.7", name: "Kimi K2.7" },
          ],
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: configId === "thinking" ? value : "auto",
          options: [
            { value: "auto", name: "Auto" },
            { value: "high", name: "High" },
          ],
        },
      ],
    );

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: "a1" }}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: "Model" });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/mo");

    const slashList = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    expect(slashList).toHaveTextContent("/model");
    expect(slashList).toHaveTextContent("Config");
    expect(slashList).not.toHaveTextContent("/switch");

    await user.click(screen.getByRole("option", { name: /\/model/ }));

    const modelOptionsList = await screen.findByRole("listbox", {
      name: "Model options",
    });
    expect(modelOptionsList).toHaveTextContent("Kimi K2.7");
    await user.click(screen.getByRole("option", { name: /Kimi K2\.7/ }));

    await waitFor(() => {
      expect(api.setSessionConfigOption).toHaveBeenCalledWith(
        "s1",
        "model",
        "lite/Kimi-K2.7",
      );
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Direct /model <query>
    await user.type(input, "/model gpt-4o");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.setSessionConfigOption).toHaveBeenCalledWith(
        "s1",
        "model",
        "lite/gpt-4o-mini",
      );
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // /effort high -> thought_level config option
    await user.type(input, "/effort high");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.setSessionConfigOption).toHaveBeenCalledWith(
        "s1",
        "thinking",
        "high",
      );
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // /model with no args opens the Model dropdown menu
    await user.type(input, "/model");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("Kimi K2.7")).toBeInTheDocument();
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("supports local /rename, /new, and /copy slash commands without calling sendPrompt", async () => {
    const user = userEvent.setup();
    const onNewSession = vi.fn();
    const onSessionUpdated = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m1",
        session_id: "s1",
        role: "assistant",
        content: "Last assistant answer",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.updateSessionTitle).mockResolvedValue({
      ...baseSession,
      title: "Custom Title",
    });

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        onSessionUpdated={onSessionUpdated}
        onNewSession={onNewSession}
      />,
    );

    await screen.findByText("Last assistant answer");
    const input = screen.getByPlaceholderText("Type a message...");

    await user.type(input, "/rename Custom Title");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(api.updateSessionTitle).toHaveBeenCalledWith("s1", "Custom Title");
      expect(onSessionUpdated).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Custom Title" }),
      );
    });

    await user.type(input, "/copy");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Last assistant answer");
    });

    await user.type(input, "/new");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(onNewSession).toHaveBeenCalled();
    });

    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("filters model options via the search bar in the model selection popup", async () => {
    const user = userEvent.setup();
    vi.mocked(api.connectAcpSession).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "lite/gpt-4o-mini",
        options: [
          { value: "lite/gpt-4o-mini", name: "GPT-4o mini", group: "Lite" },
          { value: "lite/Kimi-K2.7", name: "Kimi K2.7", group: "Lite" },
          { value: "llamacpp/Qwen4-35B", name: "Qwen4 35B", group: "Local" },
        ],
      },
    ]);
    vi.mocked(api.setSessionConfigOption).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "llamacpp/Qwen4-35B",
        options: [
          { value: "lite/gpt-4o-mini", name: "GPT-4o mini", group: "Lite" },
          { value: "lite/Kimi-K2.7", name: "Kimi K2.7", group: "Lite" },
          { value: "llamacpp/Qwen4-35B", name: "Qwen4 35B", group: "Local" },
        ],
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const modelBtn = await screen.findByRole("button", { name: "Model" });
    await user.click(modelBtn);

    const searchInput = screen.getByLabelText("Search models");
    expect(searchInput).toBeInTheDocument();

    await user.type(searchInput, "nonexistent-model");
    expect(screen.getByText("No matching models.")).toBeInTheDocument();

    await user.clear(searchInput);
    await user.type(searchInput, "qwen");

    expect(screen.getByText("Qwen4 35B")).toBeInTheDocument();
    expect(screen.queryByText("Kimi K2.7")).not.toBeInTheDocument();

    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(api.setSessionConfigOption).toHaveBeenCalledWith(
        "s1",
        "model",
        "llamacpp/Qwen4-35B",
      );
    });
    expect(
      screen.queryByLabelText("Search models"),
    ).not.toBeInTheDocument();
  });

  it("supports /resume inline session picker and direct /resume <query>", async () => {
    const user = userEvent.setup();
    const onResumeSession = vi.fn();
    const prevSession = {
      ...baseSession,
      id: "s-prev",
      title: "Fix OAuth flow",
      updated_at: "2026-02-01T12:00:00Z",
    };
    const otherSession = {
      ...baseSession,
      id: "s-other",
      project_id: "p2",
      title: "Database schema",
      updated_at: "2026-01-15T12:00:00Z",
    };

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        resumableSessions={[baseSession, prevSession, otherSession]}
        onResumeSession={onResumeSession}
      />,
    );

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/res");

    const slashList = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    expect(slashList).toHaveTextContent("/resume");
    await user.click(screen.getByRole("option", { name: /\/resume/ }));

    const resumeList = await screen.findByRole("listbox", {
      name: "Resume sessions",
    });
    expect(resumeList).toHaveTextContent("Fix OAuth flow");
    expect(resumeList).toHaveTextContent("Current project");
    expect(resumeList).toHaveTextContent("Database schema");

    await user.click(screen.getByRole("option", { name: /Fix OAuth flow/ }));
    expect(onResumeSession).toHaveBeenCalledWith(prevSession);
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Direct /resume <query>
    await user.type(input, "/resume schema");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onResumeSession).toHaveBeenCalledWith(otherSession);
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("lists and imports external ACP sessions via /resume", async () => {
    const user = userEvent.setup();
    const onResumeSession = vi.fn();
    const importedSession = {
      ...baseSession,
      id: "s-imported",
      title: "CLI Session",
      acp_session_id: "acp-cli-1",
    };

    vi.mocked(api.listAgentAcpSessions).mockResolvedValue([
      {
        sessionId: "acp-cli-1",
        cwd: "C:\\dev\\helix-acp",
        title: "CLI Session",
        updatedAt: "2026-12-13T17:04:00Z",
      },
    ]);
    vi.mocked(api.importAcpSession).mockResolvedValue(importedSession);

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        resumableSessions={[baseSession]}
        onResumeSession={onResumeSession}
      />,
    );

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "/resume ");

    const resumeList = await screen.findByRole("listbox", {
      name: "Resume sessions",
    });
    expect(resumeList).toHaveTextContent("CLI Session");
    expect(resumeList).toHaveTextContent("Antigravity");

    await user.click(screen.getByRole("option", { name: /CLI Session/ }));

    await waitFor(() => {
      expect(api.importAcpSession).toHaveBeenCalledWith({
        projectId: "p1",
        agentConnectionId: "a1",
        acpSessionId: "acp-cli-1",
        title: "CLI Session",
        cwd: "C:\\dev\\helix-acp",
      });
      expect(onResumeSession).toHaveBeenCalledWith(importedSession);
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();
  });

  it("tracks and displays session statistics with turns, steps, tokens, cache hit, and context %", async () => {
    const user = userEvent.setup();
    let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "prompt-update") {
        promptUpdateHandler = cb as (event: { payload: unknown }) => void;
      }
      return () => {};
    });

    let resolvePrompt!: () => void;
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-u1",
      session_id: "s1",
      role: "user",
      content: "Analyze repo",
      created_at: "2026-01-01T00:00:00Z",
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(promptUpdateHandler).toBeDefined();
    });

    const input = screen.getByPlaceholderText("Type a message...");
    await user.type(input, "Analyze repo");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalled();
    });

    act(() => {
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "tc-1",
          title: "Read file",
          status: "in_progress",
        },
      });
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "tc-1",
          title: "Read file",
          status: "completed",
        },
      });
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "delta",
          delta: "Done!",
        },
      });
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "usage",
          usage: {
            inputTokens: 1000,
            outputTokens: 200,
            cachedReadTokens: 950,
            totalTokens: 1200,
            used: 4000,
            size: 100000,
          },
        },
      });
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "stop",
          stop_reason: "end_turn",
          steps: 2,
          llmMs: 2000,
          toolMs: 500,
          ttftMs: 300,
        },
      });
    });

    resolvePrompt();

    const statsBtn = await screen.findByRole("button", {
      name: "Session statistics",
    });
    expect(statsBtn).toHaveTextContent("1 turn 2 steps · 118 tok/s");
    expect(screen.getByText(/1\.2K tok/)).toBeInTheDocument();
    expect(screen.getByText(/Cache hit 95%/)).toBeInTheDocument();
    expect(screen.getByText("4%")).toBeInTheDocument();

    await user.click(statsBtn);
    expect(screen.getByText("LLM time")).toBeInTheDocument();
    expect(screen.getByText("2.0s")).toBeInTheDocument();
    expect(screen.getByText("Tool time")).toBeInTheDocument();
    expect(screen.getByText("0.5s")).toBeInTheDocument();
    expect(
      screen.getByText("Avg time to first token (TTFT)"),
    ).toBeInTheDocument();
    expect(screen.getByText("0.3s")).toBeInTheDocument();
    expect(screen.getByText("Cache hit")).toBeInTheDocument();
    expect(screen.getByText("95%")).toBeInTheDocument();
  });

  it("uploads arbitrary files via file input and sends them to createMessage and sendPrompt", async () => {
    const user = userEvent.setup();
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-file",
      session_id: "s1",
      role: "user",
      content: "[File: notes.txt] [File: report.pdf]",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    expect(fileInput.getAttribute("accept")).toBeNull();

    const txtFile = new File(["hello world"], "notes.txt", {
      type: "text/plain",
    });
    const pdfFile = new File(["%PDF-1.4"], "report.pdf", {
      type: "application/pdf",
    });

    await user.upload(fileInput, [txtFile, pdfFile]);

    await waitFor(() => {
      expect(screen.getByText("notes.txt")).toBeInTheDocument();
      expect(screen.getByText("report.pdf")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledWith(
        "s1",
        "user",
        "[File: notes.txt] [File: report.pdf]",
        [
          expect.objectContaining({
            kind: "file",
            mimeType: "text/plain",
            name: "notes.txt",
            size: 11,
          }),
          expect.objectContaining({
            kind: "file",
            mimeType: "application/pdf",
            name: "report.pdf",
            size: 8,
          }),
        ],
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "",
        [
          expect.objectContaining({
            kind: "file",
            mimeType: "text/plain",
            name: "notes.txt",
            size: 11,
          }),
          expect.objectContaining({
            kind: "file",
            mimeType: "application/pdf",
            name: "report.pdf",
            size: 8,
          }),
        ],
      );
    });
  });

  it("renders persisted non-image file attachments as downloadable badges alongside images", async () => {
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-mixed",
        session_id: "s1",
        role: "user",
        content: "see attached",
        attachments: JSON.stringify([
          {
            kind: "image",
            data: "AQID",
            mimeType: "image/png",
            name: "shot.png",
            size: 3,
          },
          {
            kind: "file",
            data: "JVBERi0=",
            mimeType: "application/pdf",
            name: "report.pdf",
            size: 2048,
          },
        ]),
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: null }}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Preview shot.png" }),
      ).toBeInTheDocument();
      const downloadBtn = screen.getByRole("button", {
        name: "Download report.pdf",
      });
      expect(downloadBtn).toBeInTheDocument();
      expect(downloadBtn).toHaveTextContent("2.0 KB");
    });
  });

  it("rejects files larger than 20 MB with an error message", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const hugeFile = new File(["x"], "huge.bin", {
      type: "application/octet-stream",
    });
    Object.defineProperty(hugeFile, "size", { value: 21 * 1024 * 1024 });

    await user.upload(fileInput, hugeFile);

    await waitFor(() => {
      expect(
        screen.getByText("File too large (max 20 MB): huge.bin"),
      ).toBeInTheDocument();
    });
  });

  it("attaches dropped files onto the composer", async () => {
    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const form = container.querySelector("form") as HTMLFormElement;
    const csvFile = new File(["a,b\n1,2\n"], "data.csv", {
      type: "text/csv",
    });

    fireEvent.dragOver(form, {
      dataTransfer: { types: ["Files"] },
    });
    fireEvent.drop(form, {
      dataTransfer: { files: [csvFile] },
    });

    await waitFor(() => {
      expect(screen.getByText("data.csv")).toBeInTheDocument();
    });
  });

  it("reloads persisted session statistics when switching to another chat and back", async () => {
    const emptyStats = {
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
    };
    const s1Stats = {
      turns: 2,
      steps: 5,
      llmMs: 3000,
      toolMs: 700,
      ttftSumMs: 600,
      ttftCount: 2,
      inputTokens: 1200,
      outputTokens: 400,
      cachedReadTokens: 600,
      totalTokens: 1600,
      contextUsed: 12000,
      contextSize: 200000,
    };
    vi.mocked(api.getSessionStats).mockImplementation(async (sid) =>
      sid === "s1" ? s1Stats : emptyStats,
    );

    const otherSession: Session = {
      ...baseSession,
      id: "s2",
      title: "Other chat",
    };

    const { rerender } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const statsBtn = await screen.findByRole("button", {
      name: "Session statistics",
    });
    expect(statsBtn).toHaveTextContent("2 turns 5 steps");
    expect(screen.getByText(/1\.6K tok/)).toBeInTheDocument();
    expect(screen.getByText("6%")).toBeInTheDocument();

    // Switch to another chat with no stats
    rerender(<SessionView session={otherSession} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Session statistics" }),
      ).not.toBeInTheDocument();
    });

    // Switch back to the original chat -> persisted stats are reloaded
    rerender(<SessionView session={baseSession} onBack={vi.fn()} />);
    const restoredBtn = await screen.findByRole("button", {
      name: "Session statistics",
    });
    expect(restoredBtn).toHaveTextContent("2 turns 5 steps");
    expect(screen.getByText(/1\.6K tok/)).toBeInTheDocument();
    expect(screen.getByText("6%")).toBeInTheDocument();
  });

  it("renders live and persisted ACP plan task checklists", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-plan-saved",
        session_id: "s1",
        role: "plan",
        content: JSON.stringify([
          { content: "Saved step 1", status: "completed" },
          { content: "Saved step 2", status: "completed" },
        ]),
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "prompt-update") {
        promptUpdateHandler = cb as (event: { payload: unknown }) => void;
      }
      return () => {};
    });

    let resolvePrompt!: () => void;
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-u-plan",
      session_id: "s1",
      role: "user",
      content: "build it",
      created_at: "2026-01-01T00:00:01Z",
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    expect(await screen.findByText("Saved step 1")).toBeInTheDocument();
    expect(screen.getByText("2/2 completed")).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText("Type a message..."), "build it");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalled();
    });

    act(() => {
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "plan",
          entries: [
            { content: "Live step 1", status: "completed" },
            { content: "Live step 2", status: "in_progress" },
            { content: "Live step 3", status: "pending" },
          ],
        },
      });
    });

    expect(screen.getByText("Live step 1")).toBeInTheDocument();
    expect(screen.getByText("Live step 2")).toBeInTheDocument();
    expect(screen.getByText("1/3 completed")).toBeInTheDocument();

    resolvePrompt();
  });

  it("collapses inactive tiled composer, flattens assistant cards, and moves actions to overflow menu when narrow", async () => {
    const user = userEvent.setup();
    const onExpandTile = vi.fn();
    const OriginalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m1",
        session_id: "s1",
        role: "user",
        content: "Hi",
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "m2",
        session_id: "s1",
        role: "assistant",
        content: "Flat tiled response",
        created_at: "2026-01-01T00:00:05Z",
      },
    ]);

    try {
      render(
        <SessionView
          session={baseSession}
          compact={true}
          isFocused={false}
          onExpandTile={onExpandTile}
          onDelegateToAgent={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      expect(
        await screen.findByPlaceholderText(`Reply to ${baseSession.title}...`),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Select agent" }),
      ).not.toBeInTheDocument();

      // Assistant message card is flattened (no bordered dark card wrapper)
      const msgText = screen.getByText("Flat tiled response");
      const msgWrapper = msgText.closest(".group");
      expect(msgWrapper).not.toBeNull();
      expect(msgWrapper!.className).not.toContain("border-border");
      expect(screen.getByLabelText("Response time: 5.0s")).toHaveAttribute(
        "title",
        "Response time: 5.0s",
      );

      // Expand button invokes onExpandTile
      await user.click(screen.getByRole("button", { name: "Expand tile" }));
      expect(onExpandTile).toHaveBeenCalledTimes(1);

      // Simulate narrow pane (< 650px) via ResizeObserver
      act(() => {
        resizeCallback?.(
          [{ contentRect: { width: 500 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });

      const moreBtn = await screen.findByRole("button", {
        name: "More tile actions",
      });
      expect(
        screen.queryByRole("button", { name: "Delegate to agent" }),
      ).not.toBeInTheDocument();

      await user.click(moreBtn);
      expect(
        screen.getByRole("menuitem", { name: "Delegate to agent" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Terminal" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Side panel" }),
      ).toBeInTheDocument();
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("shows Team Board toggle in header toolbar only for teamwork sessions and toggles Teamwork drawer", async () => {
    const user = userEvent.setup();

    // Normal session without teamwork run: no Team Board button
    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
    const { unmount } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );
    await waitFor(() => {
      expect(api.listTeamworkRunsForSession).toHaveBeenCalledWith("s1");
    });
    expect(
      screen.queryByRole("button", { name: "Team Board" }),
    ).not.toBeInTheDocument();
    unmount();

    // Teamwork session: Team Board button appears in header toolbar and toggles drawer
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
      tasks: [],
      notes: [],
      stats: {
        runId: "tw-run-1",
        totalTurns: 1,
        totalSteps: 1,
        inputTokens: 100,
        outputTokens: 50,
        cachedReadTokens: 0,
        totalTokens: 150,
        totalLlmMs: 500,
        totalToolMs: 0,
        plannerTokens: 150,
        byTask: {},
      },
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const teamBoardBtn = await screen.findByRole("button", {
      name: "Team Board",
    });
    // Below lg the text label collapses to icon-only so the title keeps width
    expect(teamBoardBtn.textContent?.trim()).toBe("");
    expect(
      screen.queryByRole("complementary", { name: "Teamwork drawer" }),
    ).not.toBeInTheDocument();

    await user.click(teamBoardBtn);
    expect(
      screen.getByRole("complementary", { name: "Teamwork drawer" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close teamwork board" }),
    ).toBeInTheDocument();

    await user.click(teamBoardBtn);
    expect(
      screen.queryByRole("complementary", { name: "Teamwork drawer" }),
    ).not.toBeInTheDocument();
  });

  it("resumes an interrupted teamwork run from MissionCard and refreshes snapshot state", async () => {
    const user = userEvent.setup();
    const pausedRun = {
      id: "tw-run-paused",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build resilient teamwork",
      status: "paused" as const,
      config_json: "{}",
      error: "Interrupted by app close or restart. Click Resume to continue.",
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:05:00Z",
    };
    const runningRun = {
      ...pausedRun,
      status: "running" as const,
      error: null,
      updated_at: "2026-12-14T00:06:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([pausedRun]);
    vi.mocked(api.getTeamworkRunSnapshot)
      .mockResolvedValueOnce({
        run: pausedRun,
        tasks: [],
        notes: [],
      })
      .mockResolvedValueOnce({
        run: runningRun,
        tasks: [],
        notes: [],
      });
    vi.mocked(api.resumeTeamworkRun).mockResolvedValueOnce(runningRun);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    expect(
      await screen.findByText("Teamwork session interrupted"),
    ).toBeInTheDocument();

    const resumeBtn = screen.getByRole("button", { name: /^resume$/i });
    await user.click(resumeBtn);

    await waitFor(() => {
      expect(api.resumeTeamworkRun).toHaveBeenCalledWith("tw-run-paused");
    });
    await waitFor(() => {
      expect(api.getTeamworkRunSnapshot).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText("running")).toBeInTheDocument();
    expect(
      screen.queryByText("Teamwork session interrupted"),
    ).not.toBeInTheDocument();
  });

  it("opens TeamPresetModal from empty state and sends follow-up questions as normal chat after completion", async () => {
    const user = userEvent.setup();
    const planningRun = {
      id: "run-new",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build timer app",
      status: "planning" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T18:00:00Z",
      updated_at: "2026-12-14T18:00:00Z",
    };

    const listeners: Record<string, (e: { payload: any }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners[eventName] = cb as (e: { payload: any }) => void;
      return () => {};
    });

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce(planningRun);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    // Enable Team mode from empty state -> opens shared TeamPresetModal (no left sidebar)
    const teamToggle = await screen.findByRole("button", { name: /team/i });
    await user.click(teamToggle);
    expect(
      screen.getByRole("dialog", { name: /create team preset/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("complementary", { name: /team setup & guardrails/i }),
    ).not.toBeInTheDocument();

    // Close modal to launch with default/auto team
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Context-aware submit CTA for a new team run
    expect(
      screen.getByRole("button", { name: "Launch Team" }),
    ).toBeInTheDocument();

    // Submitting a goal starts teamwork run
    const composer = screen.getByPlaceholderText(
      /describe a complex task for the team/i,
    );
    await user.type(composer, "Build timer app{Enter}");

    await waitFor(() => {
      expect(api.startTeamworkRun).toHaveBeenCalledTimes(1);
    });

    // Simulate teamwork:run_updated -> completed
    act(() => {
      listeners["teamwork:run_updated"]?.({
        payload: { ...planningRun, status: "completed" },
      });
    });

    // Composer disarms Team mode so follow-up question goes to normal orchestrator chat
    const followUpInput = await screen.findByPlaceholderText(
      /Ask a follow-up question/i,
    );
    expect(
      screen.getByRole("button", { name: "Team Board" }),
    ).toBeInTheDocument();

    await user.type(followUpInput, "How do I run the tests?{Enter}");

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "How do I run the tests?",
        undefined,
      );
    });
    expect(api.startTeamworkRun).toHaveBeenCalledTimes(1);
  });

  it("prompts for confirmation before overwriting an existing teamwork run when Team mode is on", async () => {
    const user = userEvent.setup();
    const awaitingRun = {
      id: "run-await",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Initial goal",
      status: "awaiting_approval" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T18:00:00Z",
      updated_at: "2026-12-14T18:00:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      awaitingRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: awaitingRun,
      tasks: [],
      notes: [],
    });
    vi.mocked(api.refineTeamworkPlan).mockResolvedValueOnce(awaitingRun);
    vi.mocked(api.cancelTeamworkRun).mockResolvedValueOnce({
      ...awaitingRun,
      status: "cancelled",
    });
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
      ...awaitingRun,
      id: "run-2",
      status: "planning",
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const composer = await screen.findByPlaceholderText(/follow up with team/i);
    await user.type(composer, "Split T1 into two tasks{Enter}");

    // Confirmation dialog appears instead of immediately calling startTeamworkRun
    expect(api.startTeamworkRun).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    expect(dialog).toBeInTheDocument();

    // Cancel restores the typed text in the composer
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Confirm new teamwork run" }),
    ).not.toBeInTheDocument();
    expect(composer).toHaveValue("Split T1 into two tasks");

    // Submit again and click Refine Current Plan
    await user.type(composer, "{Enter}");
    const dialog2 = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    await user.click(
      within(dialog2).getByRole("button", { name: "Refine Current Plan" }),
    );
    await waitFor(() => {
      expect(api.refineTeamworkPlan).toHaveBeenCalledWith(
        "run-await",
        "Split T1 into two tasks",
      );
    });
    expect(api.startTeamworkRun).not.toHaveBeenCalled();

    // Submit a new goal and confirm Start New Run
    await user.type(composer, "Start fresh goal{Enter}");
    const dialog3 = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    await user.click(
      within(dialog3).getByRole("button", { name: "Start New Run" }),
    );
    await waitFor(() => {
      expect(api.cancelTeamworkRun).toHaveBeenCalledWith("run-await");
      expect(api.startTeamworkRun).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "s1",
          goalPrompt: "Start fresh goal",
        }),
      );
    });
  });

  it("dismisses the teamwork run confirmation modal with Escape and restores composer text", async () => {
    const user = userEvent.setup();
    const awaitingRun = {
      id: "run-await",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Initial goal",
      status: "awaiting_approval" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T18:00:00Z",
      updated_at: "2026-12-14T18:00:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      awaitingRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: awaitingRun,
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const composer = await screen.findByPlaceholderText(/follow up with team/i);
    await user.type(composer, "Replace the plan{Enter}");

    const dialog = screen.getByRole("dialog", {
      name: "Confirm new teamwork run",
    });
    expect(dialog).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Confirm new teamwork run" }),
    ).not.toBeInTheDocument();
    expect(composer).toHaveValue("Replace the plan");
    expect(api.startTeamworkRun).not.toHaveBeenCalled();
  });

  it("exposes Chat and Execution Graph as tabs with aria-selected state", async () => {
    const user = userEvent.setup();

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: {
        id: "tw-run-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Build app",
        status: "completed",
        config_json: "{}",
        error: null,
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:00:00Z",
      },
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const tablist = await screen.findByRole("tablist", {
      name: "Session views",
    });
    const dagTab = await within(tablist).findByRole("tab", {
      name: /^(execution )?graph$/i,
    });
    expect(within(tablist).getAllByRole("tab")).toHaveLength(2);

    const chatTab = within(tablist).getByRole("tab", { name: /^chat$/i });
    expect(chatTab).toHaveAttribute("aria-selected", "true");
    expect(dagTab).toHaveAttribute("aria-selected", "false");

    await user.click(dagTab);
    expect(dagTab).toHaveAttribute("aria-selected", "true");
    expect(chatTab).toHaveAttribute("aria-selected", "false");
  });

  it("remembers selected Chat / Execution Graph view per session when switching tabs", async () => {
    const user = userEvent.setup();

    const makeTeamworkRun = (id: string, sessionId: string) => ({
      id,
      session_id: sessionId,
      preset_id: null,
      goal_prompt: "Build app",
      status: "running" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    });

    const runS1 = makeTeamworkRun("tw-run-s1", "s1");
    const runS2 = makeTeamworkRun("tw-run-s2", "s2");

    vi.mocked(api.listTeamworkRunsForSession).mockImplementation(async (sid) => {
      if (sid === "s1") return [runS1];
      if (sid === "s2") return [runS2];
      return [];
    });
    vi.mocked(api.getTeamworkRunSnapshot).mockImplementation(async (runId) => ({
      run: runId === "tw-run-s2" ? runS2 : runS1,
      tasks: [],
      notes: [],
    }));

    const otherSession = {
      ...baseSession,
      id: "s2",
      title: "Other Teamwork Session",
    };

    try {
      // Mount session s1 and switch to Execution Graph
      const firstMount = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      const firstTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      const firstDagTab = await within(firstTablist).findByRole("tab", {
        name: /^(execution )?graph$/i,
      });
      const firstChatTab = within(firstTablist).getByRole("tab", {
        name: /^chat$/i,
      });
      expect(firstChatTab).toHaveAttribute("aria-selected", "true");

      await user.click(firstDagTab);
      expect(firstDagTab).toHaveAttribute("aria-selected", "true");
      expect(firstChatTab).toHaveAttribute("aria-selected", "false");

      // Switch away to session s2 (unmount/remount) — s2 should default to Chat
      firstMount.unmount();
      const secondMount = render(
        <SessionView session={otherSession} onBack={vi.fn()} />,
      );
      const secondTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      expect(
        within(secondTablist).getByRole("tab", { name: /^chat$/i }),
      ).toHaveAttribute("aria-selected", "true");
      expect(
        within(secondTablist).getByRole("tab", { name: /^(execution )?graph$/i }),
      ).toHaveAttribute("aria-selected", "false");

      // Switch back to session s1 — Execution Graph should be remembered
      secondMount.unmount();
      const thirdMount = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      const thirdTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      const thirdDagTab = within(thirdTablist).getByRole("tab", {
        name: /^(execution )?graph$/i,
      });
      const thirdChatTab = within(thirdTablist).getByRole("tab", {
        name: /^chat$/i,
      });
      expect(thirdDagTab).toHaveAttribute("aria-selected", "true");
      expect(thirdChatTab).toHaveAttribute("aria-selected", "false");

      // In-place session prop switch to s2 and back to s1 also preserves each tab
      thirdMount.rerender(
        <SessionView session={otherSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        const tablist = screen.getByRole("tablist", { name: "Session views" });
        expect(
          within(tablist).getByRole("tab", { name: /^chat$/i }),
        ).toHaveAttribute("aria-selected", "true");
      });

      thirdMount.rerender(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        const tablist = screen.getByRole("tablist", { name: "Session views" });
        expect(
          within(tablist).getByRole("tab", { name: /^(execution )?graph$/i }),
        ).toHaveAttribute("aria-selected", "true");
      });

      // Switching s1 back to Chat is also remembered on remount
      await user.click(
        within(screen.getByRole("tablist", { name: "Session views" })).getByRole(
          "tab",
          { name: /^chat$/i },
        ),
      );
      thirdMount.unmount();

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      const fourthTablist = await screen.findByRole("tablist", {
        name: "Session views",
      });
      expect(
        within(fourthTablist).getByRole("tab", { name: /^chat$/i }),
      ).toHaveAttribute("aria-selected", "true");
      expect(
        within(fourthTablist).getByRole("tab", { name: /^(execution )?graph$/i }),
      ).toHaveAttribute("aria-selected", "false");
    } finally {
      vi.mocked(api.listTeamworkRunsForSession).mockReset();
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([]);
      vi.mocked(api.getTeamworkRunSnapshot).mockReset();
    }
  });

  it("switches to the DAG view and closes the board drawer when clicking Open DAG on TeamworkMissionCard", async () => {
    const user = userEvent.setup();

    const completedRun = {
      id: "tw-run-open-dag",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build app",
      status: "completed" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      completedRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: completedRun,
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const openBoardBtn = await screen.findByRole("button", {
      name: /open board/i,
    });
    await user.click(openBoardBtn);
    expect(
      await screen.findByRole("complementary", { name: "Teamwork drawer" }),
    ).toBeInTheDocument();

    const openDagBtn = screen.getByRole("button", { name: /open dag/i });
    await user.click(openDagBtn);

    const tablist = screen.getByRole("tablist", { name: "Session views" });
    const dagTab = within(tablist).getByRole("tab", {
      name: /^(execution )?graph$/i,
    });
    const chatTab = within(tablist).getByRole("tab", { name: /^chat$/i });
    expect(dagTab).toHaveAttribute("aria-selected", "true");
    expect(chatTab).toHaveAttribute("aria-selected", "false");
    expect(
      screen.queryByRole("complementary", { name: "Teamwork drawer" }),
    ).not.toBeInTheDocument();
  });

  it("scrolls chat to the bottom when submitting a Teamwork prompt with existing history", async () => {
    const user = userEvent.setup();

    vi.mocked(api.listMessagesForSession).mockResolvedValueOnce([
      {
        id: "m-hist-1",
        session_id: "s1",
        role: "user",
        content: "Earlier question",
        created_at: "2026-12-14T00:00:00Z",
      },
      {
        id: "m-hist-2",
        session_id: "s1",
        role: "assistant",
        content: "Earlier answer",
        created_at: "2026-12-14T00:01:00Z",
      },
    ]);
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
      id: "tw-run-scroll",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Plan and build feature",
      status: "planning",
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:02:00Z",
      updated_at: "2026-12-14T00:02:00Z",
    });

    render(
      <SessionView
        session={baseSession}
        initialTeamwork={true}
        onBack={vi.fn()}
      />,
    );

    expect(await screen.findByText("Earlier answer")).toBeInTheDocument();

    const readingCol = screen.getByTestId("reading-column");
    const viewport = readingCol.parentElement?.parentElement as HTMLDivElement;
    let currentScrollTop = 100;
    Object.defineProperty(viewport, "scrollHeight", {
      value: 1800,
      configurable: true,
    });
    Object.defineProperty(viewport, "clientHeight", {
      value: 500,
      configurable: true,
    });
    Object.defineProperty(viewport, "scrollTop", {
      get: () => currentScrollTop,
      set: (val: number) => {
        currentScrollTop = val;
      },
      configurable: true,
    });
    fireEvent.scroll(viewport);
    expect(currentScrollTop).toBe(100);

    const composer = screen.getByPlaceholderText(
      "Describe a complex task for the team to coordinate on...",
    );
    await user.type(composer, "Plan and build feature");
    await user.click(screen.getByRole("button", { name: "Launch Team" }));

    expect(
      await screen.findByLabelText("Agent teamwork mission"),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(currentScrollTop).toBe(1800);
    });
  });

  it("switches from DAG view back to Chat and scrolls to the bottom when submitting a prompt", async () => {
    const user = userEvent.setup();

    const runningRun = {
      id: "tw-run-dag-switch",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build app",
      status: "running" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-14T00:00:00Z",
      updated_at: "2026-12-14T00:00:00Z",
    };

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-dag-1",
        session_id: "s1",
        role: "user",
        content: "Initial prompt",
        created_at: "2026-12-14T00:00:00Z",
      },
    ]);
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
      runningRun,
    ]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: runningRun,
      tasks: [],
      notes: [],
    });
    vi.mocked(api.createMessage).mockResolvedValueOnce({
      id: "m-dag-2",
      session_id: "s1",
      role: "user",
      content: "Check status from DAG",
      created_at: "2026-12-14T00:02:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValueOnce(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const tablist = await screen.findByRole("tablist", {
      name: "Session views",
    });
    const dagTab = within(tablist).getByRole("tab", {
      name: /^(execution )?graph$/i,
    });
    const chatTab = within(tablist).getByRole("tab", { name: /^chat$/i });

    await user.click(dagTab);
    expect(dagTab).toHaveAttribute("aria-selected", "true");
    expect(chatTab).toHaveAttribute("aria-selected", "false");

    const scrollIntoViewSpy = vi.spyOn(
      window.HTMLElement.prototype,
      "scrollIntoView",
    );

    try {
      const composer = screen.getByPlaceholderText(/message|goal|prompt/i);
      await user.type(composer, "Check status from DAG");
      await user.keyboard("{Enter}");

      await waitFor(() => {
        expect(chatTab).toHaveAttribute("aria-selected", "true");
        expect(dagTab).toHaveAttribute("aria-selected", "false");
      });

      await waitFor(() => {
        expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: "auto" });
      });
    } finally {
      scrollIntoViewSpy.mockRestore();
    }
  });

  it("keeps the unified model picker open when switching ACP agents", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "agent-1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "",
      },
      {
        id: "agent-2",
        name: "Claude Code",
        transport: "stdio",
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "",
      },
    ]);
    vi.mocked(api.updateSessionAgent).mockResolvedValue({
      ...baseSession,
      agent_connection_id: "agent-2",
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const modelTrigger = await screen.findByRole("button", { name: "Model" });
    await user.click(modelTrigger);
    expect(
      screen.getByRole("dialog", { name: "Agent and model selector" }),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "Agent Claude Code" }),
    );
    await waitFor(() => {
      expect(api.updateSessionAgent).toHaveBeenCalledWith("s1", "agent-2");
    });
    expect(
      screen.getByRole("dialog", { name: "Agent and model selector" }),
    ).toBeInTheDocument();
  });

  it("centers the composer on a new empty chat and docks it to the bottom after sending", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession)
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          id: "m-new",
          session_id: "s1",
          role: "user",
          content: "Hello",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-new",
      session_id: "s1",
      role: "user",
      content: "Hello",
      created_at: "2026-01-01T00:00:00Z",
    });

    render(
      <SessionView
        session={{ ...baseSession, agent_connection_id: null }}
        onBack={vi.fn()}
      />,
    );

    const composerWrapper = screen
      .getByTestId("composer-column")
      .closest("[data-centered]") as HTMLElement;
    expect(composerWrapper).toHaveAttribute("data-centered", "true");

    await user.type(screen.getByPlaceholderText("Type a message..."), "Hello");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(composerWrapper).toHaveAttribute("data-centered", "false");
    });
  });

  it("invokes onTeamworkStarted when submitting the first teamwork prompt", async () => {
    const user = userEvent.setup();
    const onTeamworkStarted = vi.fn();
    vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
      id: "tw-1",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build feature",
      status: "planning",
      config_json: "{}",
      error: null,
      created_at: "2026-12-15T00:00:00Z",
      updated_at: "2026-12-15T00:00:00Z",
    });

    render(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        initialTeamwork={true}
        onTeamworkStarted={onTeamworkStarted}
      />,
    );

    expect(
      screen.queryByRole("complementary", { name: /team setup & guardrails/i }),
    ).not.toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText(
        "Describe a complex task for the team to coordinate on...",
      ),
      "Build feature",
    );
    await user.click(screen.getByRole("button", { name: "Launch Team" }));

    expect(onTeamworkStarted).toHaveBeenCalledTimes(1);
  });

  it("uses a multiline textarea composer where Shift+Enter inserts a newline and Enter submits", async () => {
    const user = userEvent.setup();
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.connectAcpSession).toHaveBeenCalled();
    });

    const composer = screen.getByPlaceholderText("Type a message...");
    expect(composer.tagName).toBe("TEXTAREA");

    await user.type(composer, "Line 1{Shift>}{Enter}{/Shift}Line 2");
    expect(composer).toHaveValue("Line 1\nLine 2");
    expect(api.sendPrompt).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "Line 1\nLine 2",
        undefined,
      );
    });
  });

  it("allows typing while ACP agent is connecting and keeps Send disabled until ready", async () => {
    const user = userEvent.setup();
    let resolveConnect!: (opts: SessionConfigOption[]) => void;
    vi.mocked(api.connectAcpSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        }),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const composer = screen.getByPlaceholderText("Type a message...");
    expect(composer).not.toBeDisabled();

    await user.type(composer, "Draft while loading");
    expect(composer).toHaveValue("Draft while loading");

    const sendBtn = screen.getByRole("button", { name: "Send" });
    expect(sendBtn).toBeDisabled();

    await act(async () => {
      resolveConnect(sampleOptions);
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Send" })).not.toBeDisabled();
    });
  });

  it("opens clicked file references in the right-hand side panel without leaving chat", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-files",
        session_id: "s1",
        role: "assistant",
        content: "Updated `src/App.tsx` with the fix.",
        created_at: "2026-12-15T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue(["src/App.tsx"]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "C:\\dev\\helix-acp\\src\\App.tsx",
      relativePath: "src/App.tsx",
      content: "export function App() { return null; }\n",
      sizeBytes: 39,
      truncated: false,
      isBinary: false,
      language: "tsx",
      imageDataUrl: null,
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const fileChip = await screen.findByRole("button", { name: "src/App.tsx" });
    await user.click(fileChip);

    await waitFor(() => {
      expect(api.readSessionWorkspaceFile).toHaveBeenCalledWith(
        "s1",
        "src/App.tsx",
      );
    });

    const sidePanel = screen.getByRole("complementary");
    expect(within(sidePanel).getByText("App.tsx")).toBeInTheDocument();
    expect(
      within(sidePanel).getByText(/export function App\(\)/),
    ).toBeInTheDocument();

    // Chat message and composer remain visible side-by-side
    expect(screen.getByPlaceholderText("Type a message...")).toBeVisible();
    expect(fileChip).toBeVisible();

    // Selecting text inside the viewed file offers Quote and adds [filePath] snippet to composer
    const codeEl = within(sidePanel).getByText(/export function App\(\)/);
    const selSpy = vi.spyOn(window, "getSelection").mockImplementation(() => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "return null;",
      anchorNode: codeEl,
      focusNode: codeEl,
      getRangeAt: () =>
        ({
          commonAncestorContainer: codeEl,
          getBoundingClientRect: () => ({
            left: 100,
            right: 220,
            top: 120,
            bottom: 140,
            width: 120,
            height: 20,
          }),
        }) as unknown as Range,
      removeAllRanges: vi.fn(),
    }) as unknown as Selection);

    try {
      fireEvent.mouseUp(codeEl);
      const toolbar = screen.getByRole("toolbar", {
        name: "File selection actions",
      });
      await user.click(within(toolbar).getByRole("button", { name: /Quote/i }));
      expect(
        screen.getByText("[src/App.tsx] return null;"),
      ).toBeInTheDocument();
    } finally {
      selSpy.mockRestore();
    }
  });

  it("opens side panel on launcher with no pre-loaded tabs, adds tabs via +, and closes tabs", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listSessionWorkspaceDirectory).mockResolvedValue([
      {
        name: "README.md",
        path: "README.md",
        isDir: false,
        isSymlink: false,
        isIgnored: false,
      },
    ]);
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue(["README.md"]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const toggleBtn = await screen.findByRole("button", {
      name: "Toggle side panel",
    });
    expect(toggleBtn.textContent?.trim()).toBe("");
    await user.click(toggleBtn);

    const sidePanel = screen.getByRole("complementary");
    expect(
      within(sidePanel).getByLabelText("Side panel launcher"),
    ).toBeInTheDocument();
    expect(
      within(sidePanel).queryByRole("button", { name: /Close .* tab/ }),
    ).not.toBeInTheDocument();
    expect(
      within(sidePanel).queryByRole("button", { name: "Add side panel tab" }),
    ).not.toBeInTheDocument();

    // Pick Files from launcher -> opens Files tab
    await user.click(
      within(
        within(sidePanel).getByLabelText("Side panel launcher"),
      ).getByRole("button", { name: /Files/i }),
    );
    expect(
      await within(sidePanel).findByText("README.md"),
    ).toBeInTheDocument();
    expect(
      within(sidePanel).getByRole("button", { name: "Close Files tab" }),
    ).toBeInTheDocument();

    // Click + to open launcher and add Console tab alongside Files
    await user.click(
      within(sidePanel).getByRole("button", { name: "Add side panel tab" }),
    );
    await user.click(
      within(
        within(sidePanel).getByLabelText("Side panel launcher"),
      ).getByRole("button", { name: /Console/i }),
    );
    expect(
      within(sidePanel).getByRole("button", { name: "Close Files tab" }),
    ).toBeInTheDocument();
    expect(
      within(sidePanel).getByRole("button", { name: "Close ACP Console (0) tab" }),
    ).toBeInTheDocument();

    // Closing ACP Console tab removes it and falls back to Files tab
    await user.click(
      within(sidePanel).getByRole("button", { name: "Close ACP Console (0) tab" }),
    );
    expect(
      within(sidePanel).queryByRole("button", {
        name: "Close ACP Console (0) tab",
      }),
    ).not.toBeInTheDocument();
    expect(within(sidePanel).getByText("README.md")).toBeVisible();
  });

  it("distinguishes the session close button tooltip from the side panel collapse button", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    const { rerender } = render(
      <SessionView session={baseSession} onBack={vi.fn()} onClose={onClose} />,
    );

    const closeSessionBtn = await screen.findByRole("button", {
      name: "Close session",
    });
    expect(closeSessionBtn).toHaveAttribute("title", "Close chat");

    await user.click(
      screen.getByRole("button", { name: "Toggle side panel" }),
    );
    const sidePanel = screen.getByRole("complementary");
    const collapseBtn = within(sidePanel).getByRole("button", {
      name: "Collapse side panel",
    });
    expect(collapseBtn).toHaveAttribute("title", "Collapse side panel");

    await user.click(collapseBtn);
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <SessionView
        session={baseSession}
        onBack={vi.fn()}
        onClose={onClose}
        onExpandTile={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Close session" }),
    ).toHaveAttribute("title", "Close pane");
  });

  it("hydrates live mid-turn streaming state on mount and re-syncs on ws-reconnected", async () => {
    let reconnectCb: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "ws-reconnected") {
        reconnectCb = cb as (event: { payload: unknown }) => void;
      }
      return () => {};
    });

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m1",
        session_id: "s1",
        role: "user",
        content: "Keep working while I close my browser",
        created_at: "2026-12-15T19:00:00Z",
      },
    ]);
    vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
      sessionId: "s1",
      isRunning: true,
      startedAtMs: 1700000000000,
      streamingText: "Still streaming from server...",
      streamingThought: "Checking server state",
      toolCalls: [
        {
          toolCallId: "tc-live-1",
          title: "Running cargo test",
          status: "running",
        },
      ],
      plan: [],
      subagents: [],
      pendingPermissions: [
        {
          requestId: "perm-hydrated-1",
          sessionId: "s1",
          title: "Run Get-ChildItem",
          toolName: "run_command",
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          ],
        },
      ],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    expect(
      await screen.findByText("Still streaming from server..."),
    ).toBeInTheDocument();
    expect(screen.getByText("Run Get-ChildItem")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Allow once" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Stop generation" }),
    ).toBeInTheDocument();

    // Simulate task finishing while disconnected and ws-reconnected firing
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m1",
        session_id: "s1",
        role: "user",
        content: "Keep working while I close my browser",
        created_at: "2026-12-15T19:00:00Z",
      },
      {
        id: "m2",
        session_id: "s1",
        role: "assistant",
        content: "Final completed answer from server.",
        created_at: "2026-12-15T19:01:00Z",
      },
    ]);
    vi.mocked(api.getSessionLiveState).mockResolvedValueOnce(null);

    await act(async () => {
      reconnectCb?.({ payload: { backendId: "b1" } });
    });

    expect(
      await screen.findByText("Final completed answer from server."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Allow once" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop generation" }),
    ).not.toBeInTheDocument();
  });

  it("hydrates buffered console and ACP logs on late join and syncs on ws-connected and remote turn start", async () => {
    const handlers: Record<string, (event: { payload: unknown }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      handlers[eventName] = cb as (event: { payload: unknown }) => void;
      return () => {};
    });

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-initial",
        session_id: "s1",
        role: "user",
        content: "Started on desktop",
        created_at: "2026-12-15T19:00:00Z",
      },
    ]);
    vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
      sessionId: "s1",
      isRunning: true,
      startedAtMs: 1700000000000,
      streamingText: "Desktop in-flight reply",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      consoleEntries: [
        {
          sessionId: "s1",
          timestamp: "2026-12-15T19:00:01Z",
          source: "info",
          title: "Agent",
          text: "Hydrated desktop console line",
        },
      ],
      acpLogs: [
        {
          sessionId: "s1",
          timestamp: "2026-12-15T19:00:01Z",
          direction: "out",
          summary: "Hydrated ACP prompt frame",
          raw: "{\"method\":\"session/prompt\"}",
        },
      ],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    expect(
      await screen.findByText("Desktop in-flight reply"),
    ).toBeInTheDocument();

    // Open the side panel Console and ACP Log tabs to verify hydrated entries
    fireEvent.click(screen.getByRole("button", { name: "Toggle side panel" }));
    const launcher = screen.getByLabelText("Side panel launcher");
    fireEvent.click(within(launcher).getByRole("button", { name: /Console/i }));
    expect(
      await screen.findByText("Hydrated desktop console line"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add side panel tab" }));
    const launcherAgain = screen.getByLabelText("Side panel launcher");
    fireEvent.click(
      within(launcherAgain).getByRole("button", { name: /ACP Log/i }),
    );
    expect(
      await screen.findByText("Hydrated ACP prompt frame"),
    ).toBeInTheDocument();

    // Switch back to ACP Console tab and verify subsequent live console entry appends cleanly
    fireEvent.click(screen.getByRole("button", { name: /^ACP Console/i }));
    await act(async () => {
      handlers["acp-console"]?.({
        payload: {
          sessionId: "s1",
          timestamp: "2026-12-15T19:00:02Z",
          source: "info",
          title: "Agent",
          text: "Live streamed console line",
        },
      });
    });
    expect(
      await screen.findByText("Live streamed console line"),
    ).toBeInTheDocument();

    // Initial ws-connected triggers syncSessionState to close any handshake race gap
    vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
      sessionId: "s1",
      isRunning: false,
      startedAtMs: 0,
      streamingText: "",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      consoleEntries: [
        {
          sessionId: "s1",
          timestamp: "2026-12-15T19:00:03Z",
          source: "info",
          title: "Agent",
          text: "Synced after ws-connected",
        },
      ],
      acpLogs: [],
    });

    await act(async () => {
      handlers["ws-connected"]?.({ payload: { backendId: "b1" } });
    });
    expect(
      await screen.findByText("Synced after ws-connected"),
    ).toBeInTheDocument();

    // When another device starts a new turn while this viewer is idle, receiving a delta
    // refreshes persisted messages so the remote user prompt appears alongside the live stream
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-initial",
        session_id: "s1",
        role: "user",
        content: "Started on desktop",
        created_at: "2026-12-15T19:00:00Z",
      },
      {
        id: "m-remote-2",
        session_id: "s1",
        role: "user",
        content: "Follow-up sent from desktop",
        created_at: "2026-12-15T19:02:00Z",
      },
    ]);

    await act(async () => {
      handlers["prompt-update"]?.({
        payload: {
          session_id: "s1",
          type: "delta",
          delta: "Second turn live chunk",
        },
      });
    });

    expect(
      await screen.findByText("Follow-up sent from desktop"),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("Second turn live chunk"),
    ).toBeInTheDocument();
  });

  it("routes main chat messages to sendPrompt (live orchestrator) when teamwork run is running", async () => {
    const user = userEvent.setup();
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);
    const runningRun = {
      id: "run-live",
      session_id: "s1",
      preset_id: null,
      goal_prompt: "Build and test app",
      status: "running" as const,
      config_json: "{}",
      error: null,
      created_at: "2026-12-15T00:00:00Z",
      updated_at: "2026-12-15T00:00:00Z",
    };
    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([runningRun]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: runningRun,
      tasks: [],
      notes: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(api.connectAcpSession).toHaveBeenCalled();
    });

    const composer = await screen.findByPlaceholderText(
      "Message the orchestrator (e.g. restart QA, adjust tasks, check progress)...",
    );
    await user.type(composer, "Hey get QA step to start again{Enter}");

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "Hey get QA step to start again",
        undefined,
      );
    });
    expect(api.addTeamworkNote).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: "Confirm new teamwork run" }),
    ).not.toBeInTheDocument();
  });

  it("queues messages while a turn is in progress, renders above the chat box, and auto-drains FIFO on completion", async () => {
    const user = userEvent.setup();
    const resolvers: Array<() => void> = [];
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    vi.mocked(api.createMessage).mockImplementation(async (sessionId, role, content) => ({
      id: `m-${Math.random()}`,
      session_id: sessionId,
      role,
      content,
      created_at: "2026-01-01T00:00:00Z",
    }));

    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "First task");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop generation" }),
      ).toBeInTheDocument();
    });
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    expect(api.sendPrompt).toHaveBeenNthCalledWith(1, "s1", "First task", undefined);

    // Composer and attach button stay enabled while loading
    const busyInput = screen.getByPlaceholderText(
      /Working… type a message to queue it/i,
    );
    expect(busyInput).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Attach files" })).not.toBeDisabled();

    // Queue two follow-up messages
    await user.type(busyInput, "Second queued message");
    await user.click(screen.getByRole("button", { name: "Queue message" }));

    await user.type(busyInput, "Third queued message");
    await user.keyboard("{Enter}");

    // Active turn is untouched and not cancelled
    expect(api.cancelPrompt).not.toHaveBeenCalled();
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);

    // Pending bar renders directly above the composer <form>
    const pendingBar = screen.getByTestId("pending-messages-bar");
    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    expect(pendingBar.nextElementSibling).toBe(form);
    expect(within(pendingBar).getByText("2 pending messages")).toBeInTheDocument();
    expect(within(pendingBar).getByText("Second queued message")).toBeInTheDocument();
    expect(within(pendingBar).getByText("Third queued message")).toBeInTheDocument();

    // Complete first turn -> second message auto-drains FIFO
    await act(async () => {
      resolvers[0]();
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(
      2,
      "s1",
      "Second queued message",
      undefined,
    );
    expect(
      within(screen.getByTestId("pending-messages-bar")).getByText("1 pending message"),
    ).toBeInTheDocument();

    // Complete second turn -> third message auto-drains FIFO
    await act(async () => {
      resolvers[1]();
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(3);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(
      3,
      "s1",
      "Third queued message",
      undefined,
    );
    expect(screen.queryByTestId("pending-messages-bar")).not.toBeInTheDocument();

    await act(async () => {
      resolvers[2]();
    });
  });

  it("removes a pending message without affecting the running turn or other queued items", async () => {
    const user = userEvent.setup();
    const resolvers: Array<() => void> = [];
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "Initial turn{Enter}");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stop generation" })).toBeInTheDocument();
    });

    const busyInput = screen.getByPlaceholderText(/Working…/i);
    await user.type(busyInput, "Remove me{Enter}");
    await user.type(busyInput, "Keep me{Enter}");

    const pendingBar = screen.getByTestId("pending-messages-bar");
    const removeButtons = within(pendingBar).getAllByRole("button", {
      name: "Remove pending message",
    });
    await user.click(removeButtons[0]);

    expect(api.cancelPrompt).not.toHaveBeenCalled();
    expect(within(pendingBar).queryByText("Remove me")).not.toBeInTheDocument();
    expect(within(pendingBar).getByText("Keep me")).toBeInTheDocument();

    // Finish initial turn -> only "Keep me" sends
    await act(async () => {
      resolvers[0]();
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(2, "s1", "Keep me", undefined);

    await act(async () => {
      resolvers[1]();
    });
  });

  it("supports Send now while running by cancelling cleanly, waiting for settlement, and preserving remaining queue order", async () => {
    const user = userEvent.setup();
    const resolvers: Array<() => void> = [];
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    vi.mocked(api.cancelPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "Active turn{Enter}");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stop generation" })).toBeInTheDocument();
    });

    const busyInput = screen.getByPlaceholderText(/Working…/i);
    await user.type(busyInput, "Queued A{Enter}");
    await user.type(busyInput, "Queued B{Enter}");
    await user.type(busyInput, "Queued C{Enter}");

    // Click "Send now" on Queued B (index 1)
    const pendingBar = screen.getByTestId("pending-messages-bar");
    const sendNowButtons = within(pendingBar).getAllByRole("button", {
      name: /send now/i,
    });
    await user.click(sendNowButtons[1]);

    await waitFor(() => {
      expect(api.cancelPrompt).toHaveBeenCalledWith("s1");
    });
    // Must NOT overlap: sendPrompt still only called once until active turn settles
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);

    // Active turn settles cleanly -> Queued B dispatches immediately
    await act(async () => {
      resolvers[0]();
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(2, "s1", "Queued B", undefined);

    // Remaining items [Queued A, Queued C] stay in order
    const items = within(screen.getByTestId("pending-messages-bar")).getAllByTestId(
      "pending-message-item",
    );
    expect(items[0]).toHaveTextContent("Queued A");
    expect(items[1]).toHaveTextContent("Queued C");

    // When Queued B finishes, Queued A auto-drains next
    await act(async () => {
      resolvers[1]();
    });
    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(3);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(3, "s1", "Queued A", undefined);

    await act(async () => {
      resolvers[2]();
    });
    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(4);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(4, "s1", "Queued C", undefined);

    await act(async () => {
      resolvers[3]();
    });
  });

  it("pauses auto-drain on Stop and resumes when clicking Send now while idle", async () => {
    const user = userEvent.setup();
    const resolvers: Array<() => void> = [];
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    vi.mocked(api.cancelPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "Turn 1{Enter}");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stop generation" })).toBeInTheDocument();
    });

    const busyInput = screen.getByPlaceholderText(/Working…/i);
    await user.type(busyInput, "Queued 1{Enter}");
    await user.type(busyInput, "Queued 2{Enter}");

    // Manual Stop pauses auto-drain
    await user.click(screen.getByRole("button", { name: "Stop generation" }));
    expect(api.cancelPrompt).toHaveBeenCalledWith("s1");

    await act(async () => {
      resolvers[0]();
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Stop generation" }),
      ).not.toBeInTheDocument();
    });
    // Neither queued message auto-fired after manual stop
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    const pendingBar = screen.getByTestId("pending-messages-bar");
    expect(within(pendingBar).getByText("Paused")).toBeInTheDocument();

    // Clicking Send now on Queued 2 sends it immediately and resumes auto-drain
    const sendNowButtons = within(pendingBar).getAllByRole("button", {
      name: /send now/i,
    });
    await user.click(sendNowButtons[1]);

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(2);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(2, "s1", "Queued 2", undefined);

    // Once Queued 2 completes normally, Queued 1 auto-drains
    await act(async () => {
      resolvers[1]();
    });
    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(3);
    });
    expect(api.sendPrompt).toHaveBeenNthCalledWith(3, "s1", "Queued 1", undefined);

    await act(async () => {
      resolvers[2]();
    });
  });

  it("scopes pending messages per session and preserves them across session switches", async () => {
    const user = userEvent.setup();
    let resolveTurn!: () => void;
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveTurn = resolve;
        }),
    );

    const session2: Session = {
      ...baseSession,
      id: "s2",
      title: "Second chat",
    };

    const { rerender } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "Long turn{Enter}");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stop generation" })).toBeInTheDocument();
    });

    const busyInput = screen.getByPlaceholderText(/Working…/i);
    await user.type(busyInput, "Saved for s1{Enter}");
    expect(screen.getByText("Saved for s1")).toBeInTheDocument();

    // Switch to s2 -> pending bar disappears
    rerender(<SessionView session={session2} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(screen.queryByTestId("pending-messages-bar")).not.toBeInTheDocument();
    });

    // Switch back to s1 -> pending message is still there
    rerender(<SessionView session={baseSession} onBack={vi.fn()} />);
    expect(await screen.findByText("Saved for s1")).toBeInTheDocument();

    await act(async () => {
      resolveTurn();
    });
  });

  it("auto-drains queued messages when a remote turn finishes with a stop event", async () => {
    const user = userEvent.setup();
    let promptUpdateCb:
      | ((event: { payload: Record<string, unknown> }) => void)
      | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "prompt-update") {
        promptUpdateCb = cb as unknown as typeof promptUpdateCb;
      }
      return () => {};
    });
    vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
      sessionId: "s1",
      startedAtMs: 1700000000000,
      isRunning: true,
      streamingText: "Working remotely...",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      pendingPermissions: [],
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stop generation" })).toBeInTheDocument();
    });

    const busyInput = screen.getByPlaceholderText(/Working…/i);
    await user.type(busyInput, "Queued after remote turn{Enter}");
    expect(screen.getByText("Queued after remote turn")).toBeInTheDocument();
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Remote turn finishes via "stop" event -> queued message auto-drains
    await act(async () => {
      promptUpdateCb?.({
        payload: { session_id: "s1", type: "stop" },
      });
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "s1",
        "Queued after remote turn",
        undefined,
      );
    });
  });

  it("does not drain queued messages from an unmounted SessionView when its in-flight turn resolves", async () => {
    const user = userEvent.setup();
    let resolveTurn!: () => void;
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveTurn = resolve;
        }),
    );

    const { unmount } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "In-flight turn{Enter}");
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop generation" }),
      ).toBeInTheDocument();
    });
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);

    const busyInput = screen.getByPlaceholderText(/Working…/i);
    await user.type(busyInput, "Queued before unmount{Enter}");
    expect(screen.getByText("Queued before unmount")).toBeInTheDocument();

    // Unmount SessionView (simulating switching sessions in App.tsx where tiles are keyed by session id)
    unmount();

    // Resolve the in-flight turn after unmount and flush microtasks
    await act(async () => {
      resolveTurn();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Unmounted instance must NOT drain or dispatch the queued message
    expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    const remaining = getPendingQueueState("s1");
    expect(remaining.items).toHaveLength(1);
    expect(remaining.items[0].text).toBe("Queued before unmount");
  });

  it("queues a concurrent submit arriving during the async createMessage gap before sendPrompt starts", async () => {
    const user = userEvent.setup();
    let resolveFirstCreate!: (msg: {
      id: string;
      session_id: string;
      role: "user";
      content: string;
      created_at: string;
    }) => void;
    let createCallCount = 0;
    vi.mocked(api.createMessage).mockImplementation((sessionId, role, content) => {
      createCallCount += 1;
      if (createCallCount === 1) {
        return new Promise((resolve) => {
          resolveFirstCreate = resolve;
        });
      }
      return Promise.resolve({
        id: `m-${createCallCount}`,
        session_id: sessionId,
        role: role as "user",
        content,
        created_at: new Date().toISOString(),
      });
    });

    let resolveFirstPrompt!: () => void;
    let promptCallCount = 0;
    vi.mocked(api.sendPrompt).mockImplementation(() => {
      promptCallCount += 1;
      if (promptCallCount === 1) {
        return new Promise<void>((resolve) => {
          resolveFirstPrompt = resolve;
        });
      }
      return Promise.resolve();
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const input = await screen.findByPlaceholderText("Type a message...");
    await user.type(input, "First message{Enter}");

    // First send() is currently suspended at await createMessage(...)
    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledTimes(1);
    });
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Submitting a second message during this async gap must queue it instead of overlapping send()
    await user.type(input, "Second during gap{Enter}");
    expect(await screen.findByText("Second during gap")).toBeInTheDocument();
    expect(api.createMessage).toHaveBeenCalledTimes(1);
    expect(api.sendPrompt).not.toHaveBeenCalled();

    // Now finish the first createMessage -> first sendPrompt starts
    await act(async () => {
      resolveFirstCreate({
        id: "m-1",
        session_id: "s1",
        role: "user",
        content: "First message",
        created_at: new Date().toISOString(),
      });
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);
      expect(api.sendPrompt).toHaveBeenNthCalledWith(
        1,
        "s1",
        "First message",
        undefined,
      );
    });

    // Complete first turn -> queued second message drains cleanly in order
    await act(async () => {
      resolveFirstPrompt();
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(2);
      expect(api.sendPrompt).toHaveBeenNthCalledWith(
        2,
        "s1",
        "Second during gap",
        undefined,
      );
    });
  });

  describe("backend pending message queue sync and reactive idle-drain fallback", () => {
    it("hydrates from backend RPCs, delegates enqueue/remove/send-now/pause, surfaces cancel errors, and avoids double-sending", async () => {
      const user = userEvent.setup();
      let promptUpdateCb:
        | ((event: { payload: Record<string, unknown> }) => void)
        | undefined;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateCb = cb as unknown as typeof promptUpdateCb;
        }
        return () => {};
      });

      const initialItem = {
        id: "backend-1",
        text: "Hydrated queued task",
        persistedUserContent: "Hydrated queued task",
        promptText: "Hydrated queued task",
        attachments: [],
        quotedSnippets: [],
        browserComments: [],
        diffComments: [],
        createdAt: 1700000000001,
      };
      const secondItem = {
        id: "backend-2",
        text: "Second backend task",
        persistedUserContent: "Second backend task",
        promptText: "Second backend task",
        attachments: [],
        quotedSnippets: [],
        browserComments: [],
        diffComments: [],
        createdAt: 1700000000002,
      };

      vi.mocked(api.getSessionLiveState).mockResolvedValue({
        sessionId: "s1",
        startedAtMs: 1700000000000,
        isRunning: true,
        streamingText: "Working...",
        streamingThought: "",
        toolCalls: [],
        plan: [],
        subagents: [],
        pendingPermissions: [],
      });
      vi.mocked(api.getPendingMessages).mockResolvedValue({
        items: [initialItem],
        paused: false,
        priorityId: null,
      });
      vi.mocked(api.enqueuePendingMessage).mockResolvedValue({
        items: [initialItem, secondItem],
        paused: false,
        priorityId: null,
      });
      vi.mocked(api.removePendingMessage).mockResolvedValue({
        items: [secondItem],
        paused: false,
        priorityId: null,
      });
      vi.mocked(api.setPendingQueuePaused).mockResolvedValue({
        items: [secondItem],
        paused: true,
        priorityId: null,
      });
      vi.mocked(api.cancelPrompt).mockResolvedValue(undefined);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      // Hydrates from getPendingMessages on mount
      const pendingBar = await screen.findByTestId("pending-messages-bar");
      expect(api.getPendingMessages).toHaveBeenCalledWith("s1");
      expect(
        within(pendingBar).getByText("Hydrated queued task"),
      ).toBeInTheDocument();

      // Enqueue while busy sends persistedUserContent & promptText to backend RPC
      const busyInput = screen.getByPlaceholderText(/Working…/i);
      await user.type(busyInput, "Second backend task{Enter}");

      await waitFor(() => {
        expect(api.enqueuePendingMessage).toHaveBeenCalledWith(
          "s1",
          expect.objectContaining({
            text: "Second backend task",
            persistedUserContent: "Second backend task",
            promptText: "Second backend task",
          }),
        );
      });
      expect(
        await within(pendingBar).findByText("Second backend task"),
      ).toBeInTheDocument();

      // Remove delegates to removePendingMessage RPC
      const removeButtons = within(pendingBar).getAllByRole("button", {
        name: "Remove pending message",
      });
      await user.click(removeButtons[0]);
      await waitFor(() => {
        expect(api.removePendingMessage).toHaveBeenCalledWith("s1", "backend-1");
      });
      expect(
        within(pendingBar).queryByText("Hydrated queued task"),
      ).not.toBeInTheDocument();

      // Send now failure (#34) surfaces error and preserves queued item
      vi.mocked(api.sendPendingMessageNow).mockRejectedValueOnce(
        new Error("Agent failed to cancel"),
      );
      vi.mocked(api.getPendingMessages).mockResolvedValueOnce({
        items: [secondItem],
        paused: false,
        priorityId: null,
      });
      await user.click(
        within(pendingBar).getByRole("button", { name: /send now/i }),
      );
      await waitFor(() => {
        expect(api.sendPendingMessageNow).toHaveBeenCalledWith("s1", "backend-2");
      });
      expect(
        await within(pendingBar).findByTestId("pending-cancel-error"),
      ).toHaveTextContent("Agent failed to cancel");
      expect(
        within(pendingBar).getByText("Second backend task"),
      ).toBeInTheDocument();

      // Stop delegates pause to setPendingQueuePaused RPC
      await user.click(screen.getByRole("button", { name: "Stop generation" }));
      await waitFor(() => {
        expect(api.setPendingQueuePaused).toHaveBeenCalledWith("s1", true);
      });
      expect(within(pendingBar).getByText("Paused")).toBeInTheDocument();

      // When turn stops while backend queue is active, frontend does NOT double-send via sendPrompt
      await act(async () => {
        promptUpdateCb?.({ payload: { session_id: "s1", type: "stop" } });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.sendPrompt).not.toHaveBeenCalled();
    });

    it("handles pending-messages-updated events, reloads messages on dispatch, and re-hydrates on ws-reconnected", async () => {
      let pendingUpdatedCb:
        | ((event: { payload: Record<string, unknown> }) => void)
        | undefined;
      let reconnectCb: (() => void) | undefined;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "pending-messages-updated") {
          pendingUpdatedCb = cb as unknown as typeof pendingUpdatedCb;
        } else if (eventName === "ws-reconnected") {
          reconnectCb = cb as unknown as typeof reconnectCb;
        }
        return () => {};
      });
      vi.mocked(api.getPendingMessages).mockResolvedValue({
        items: [],
        paused: false,
        priorityId: null,
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(api.getPendingMessages).toHaveBeenCalledWith("s1");
      });
      expect(
        screen.queryByTestId("pending-messages-bar"),
      ).not.toBeInTheDocument();

      // Ignores events for other sessions
      await act(async () => {
        pendingUpdatedCb?.({
          payload: {
            sessionId: "other-session",
            items: [
              {
                id: "other-1",
                text: "Other session item",
                attachments: [],
                quotedSnippets: [],
                browserComments: [],
                diffComments: [],
                createdAt: 1700000000010,
              },
            ],
            paused: false,
            priorityId: null,
            dispatched: false,
          },
        });
      });
      expect(
        screen.queryByTestId("pending-messages-bar"),
      ).not.toBeInTheDocument();

      // Applies update for matching session
      await act(async () => {
        pendingUpdatedCb?.({
          payload: {
            sessionId: "s1",
            items: [
              {
                id: "p-live-1",
                text: "Live queued item",
                attachments: [],
                quotedSnippets: [],
                browserComments: [],
                diffComments: [],
                createdAt: 1700000000011,
              },
            ],
            paused: false,
            priorityId: null,
            dispatched: false,
          },
        });
      });
      expect(await screen.findByText("Live queued item")).toBeInTheDocument();

      // Dispatch event clears item and reloads messages from backend
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-dispatched",
          session_id: "s1",
          role: "user",
          content: "Live queued item",
          created_at: "2026-01-01T00:01:00Z",
        },
      ]);
      const callsBeforeDispatch = vi.mocked(api.listMessagesForSession).mock.calls
        .length;

      await act(async () => {
        pendingUpdatedCb?.({
          payload: {
            sessionId: "s1",
            items: [],
            paused: false,
            priorityId: null,
            dispatched: true,
            dispatchedMessageId: "m-dispatched",
          },
        });
      });

      await waitFor(() => {
        expect(
          vi.mocked(api.listMessagesForSession).mock.calls.length,
        ).toBeGreaterThan(callsBeforeDispatch);
      });
      expect(
        screen.queryByTestId("pending-messages-bar"),
      ).not.toBeInTheDocument();
      expect(await screen.findByText("Live queued item")).toBeInTheDocument();

      // Reconnect re-hydrates pending queue from backend
      const pendingCallsBeforeReconnect = vi.mocked(api.getPendingMessages).mock
        .calls.length;
      vi.mocked(api.getPendingMessages).mockResolvedValueOnce({
        items: [
          {
            id: "p-reconnected",
            text: "Rehydrated after reconnect",
            attachments: [],
            quotedSnippets: [],
            browserComments: [],
            diffComments: [],
            createdAt: 1700000000012,
          },
        ],
        paused: false,
        priorityId: null,
      });

      await act(async () => {
        reconnectCb?.();
      });

      await waitFor(() => {
        expect(
          vi.mocked(api.getPendingMessages).mock.calls.length,
        ).toBeGreaterThan(pendingCallsBeforeReconnect);
      });
      expect(
        await screen.findByText("Rehydrated after reconnect"),
      ).toBeInTheDocument();
    });

    it("allows dismissing error banners and clears stale errors on backend-drained turns", async () => {
      const user = userEvent.setup();
      let promptUpdateCb:
        | ((event: { payload: Record<string, unknown> }) => void)
        | undefined;
      let pendingUpdatedCb:
        | ((event: { payload: Record<string, unknown> }) => void)
        | undefined;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateCb = cb as unknown as typeof promptUpdateCb;
        } else if (eventName === "pending-messages-updated") {
          pendingUpdatedCb = cb as unknown as typeof pendingUpdatedCb;
        }
        return () => {};
      });
      vi.mocked(api.getPendingMessages).mockResolvedValue({
        items: [],
        paused: false,
        priorityId: null,
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(promptUpdateCb).toBeDefined();
        expect(pendingUpdatedCb).toBeDefined();
      });

      // 1. Error banner can be dismissed manually
      await act(async () => {
        promptUpdateCb?.({
          payload: {
            session_id: "s1",
            type: "error",
            message: "Transient agent error",
          },
        });
      });

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Transient agent error",
      );
      await user.click(screen.getByRole("button", { name: /dismiss error/i }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // 2. Error banner clears automatically when backend dispatches a pending message
      await act(async () => {
        promptUpdateCb?.({
          payload: {
            session_id: "s1",
            type: "error",
            message: "Stale error before dispatch",
          },
        });
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Stale error before dispatch",
      );

      await act(async () => {
        pendingUpdatedCb?.({
          payload: {
            sessionId: "s1",
            items: [],
            paused: false,
            priorityId: null,
            dispatched: true,
            dispatchedMessageId: "m-dispatched-clear",
          },
        });
      });
      await waitFor(() => {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      });

      // 3. Error banner clears automatically when a remote/backend turn begins streaming
      await act(async () => {
        promptUpdateCb?.({
          payload: {
            session_id: "s1",
            type: "error",
            message: "Stale error before stream",
          },
        });
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Stale error before stream",
      );

      await act(async () => {
        promptUpdateCb?.({
          payload: {
            session_id: "s1",
            type: "delta",
            delta: "Next turn response",
          },
        });
      });
      await waitFor(() => {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      });

      // 4. Error banner clears automatically when a backend turn starts with a toolCall
      await act(async () => {
        promptUpdateCb?.({
          payload: {
            session_id: "s1",
            type: "error",
            message: "Stale error before tool call",
          },
        });
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Stale error before tool call",
      );

      await act(async () => {
        promptUpdateCb?.({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId: "tc-clear-err",
            title: "Inspect files",
            status: "running",
          },
        });
      });
      await waitFor(() => {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      });

      // 5. Error banner clears automatically when the user submits a new prompt
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);
      await act(async () => {
        promptUpdateCb?.({
          payload: {
            session_id: "s1",
            type: "error",
            message: "Stale error before user send",
          },
        });
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Stale error before user send",
      );

      const input = screen.getByPlaceholderText(/Ask anything|Message/i);
      fireEvent.change(input, { target: { value: "Follow-up prompt" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() => {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      });
    });

    it("recovers and auto-drains queued messages in fallback mode when reconnect reports session is idle", async () => {
      const user = userEvent.setup();
      let reconnectCb: (() => void) | undefined;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "ws-reconnected") {
          reconnectCb = cb as unknown as typeof reconnectCb;
        }
        return () => {};
      });
      vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
        sessionId: "s1",
        startedAtMs: 1700000000000,
        isRunning: true,
        streamingText: "Working remotely...",
        streamingThought: "",
        toolCalls: [],
        plan: [],
        subagents: [],
        pendingPermissions: [],
      });
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Stop generation" }),
        ).toBeInTheDocument();
      });

      const busyInput = screen.getByPlaceholderText(/Working…/i);
      await user.type(busyInput, "Queued before reconnect idle{Enter}");
      expect(
        await screen.findByText("Queued before reconnect idle"),
      ).toBeInTheDocument();
      expect(api.sendPrompt).not.toHaveBeenCalled();

      // Reconnect reports turn is no longer running (missed stop event) -> reactive fallback drains queue
      vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
        sessionId: "s1",
        startedAtMs: 1700000000000,
        isRunning: false,
        streamingText: "",
        streamingThought: "",
        toolCalls: [],
        plan: [],
        subagents: [],
        pendingPermissions: [],
      });

      await act(async () => {
        reconnectCb?.();
      });

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s1",
          "Queued before reconnect idle",
          undefined,
        );
      });
    });

    it("auto-drains queued messages after remounting once a previously running turn has finished", async () => {
      const user = userEvent.setup();
      let resolveTurn!: () => void;
      let promptCalls = 0;
      vi.mocked(api.sendPrompt).mockImplementation(() => {
        promptCalls += 1;
        if (promptCalls === 1) {
          return new Promise<void>((resolve) => {
            resolveTurn = resolve;
          });
        }
        return Promise.resolve();
      });

      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );

      const input = await screen.findByPlaceholderText("Type a message...");
      await user.type(input, "Initial turn{Enter}");
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Stop generation" }),
        ).toBeInTheDocument();
      });

      const busyInput = screen.getByPlaceholderText(/Working…/i);
      await user.type(busyInput, "Queued across unmount{Enter}");
      expect(
        await screen.findByText("Queued across unmount"),
      ).toBeInTheDocument();

      // Unmount while turn is running and finish turn while unmounted
      unmount();
      await act(async () => {
        resolveTurn();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);

      // Remount when backend reports session is idle -> reactive idle-drain dispatches queued message
      vi.mocked(api.getSessionLiveState).mockResolvedValueOnce(null);
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledTimes(2);
      });
      expect(api.sendPrompt).toHaveBeenNthCalledWith(
        2,
        "s1",
        "Queued across unmount",
        undefined,
      );
    });

    it("does not auto-drain paused queued messages on remount until Send now is clicked", async () => {
      const user = userEvent.setup();
      let resolveTurn!: () => void;
      let promptCalls = 0;
      vi.mocked(api.sendPrompt).mockImplementation(() => {
        promptCalls += 1;
        if (promptCalls === 1) {
          return new Promise<void>((resolve) => {
            resolveTurn = resolve;
          });
        }
        return Promise.resolve();
      });
      vi.mocked(api.cancelPrompt).mockResolvedValue(undefined);

      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );

      const input = await screen.findByPlaceholderText("Type a message...");
      await user.type(input, "First turn{Enter}");
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Stop generation" }),
        ).toBeInTheDocument();
      });

      const busyInput = screen.getByPlaceholderText(/Working…/i);
      await user.type(busyInput, "Paused queued item{Enter}");
      await user.click(screen.getByRole("button", { name: "Stop generation" }));

      await act(async () => {
        resolveTurn();
      });
      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Stop generation" }),
        ).not.toBeInTheDocument();
      });
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);

      // Unmount and remount while paused -> must remain paused and NOT auto-drain
      unmount();
      vi.mocked(api.getSessionLiveState).mockResolvedValueOnce(null);
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const pendingBar = await screen.findByTestId("pending-messages-bar");
      expect(within(pendingBar).getByText("Paused")).toBeInTheDocument();
      expect(
        within(pendingBar).getByText("Paused queued item"),
      ).toBeInTheDocument();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);

      // Clicking Send now explicitly dispatches the paused item
      await user.click(
        within(pendingBar).getByRole("button", { name: /send now/i }),
      );
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledTimes(2);
      });
      expect(api.sendPrompt).toHaveBeenNthCalledWith(
        2,
        "s1",
        "Paused queued item",
        undefined,
      );
    });

    it("recovers from stuck Sending... via backend-queue watchdog timeout when active turn remains busy", async () => {
      vi.useFakeTimers();
      try {
        const queuedItem = {
          id: "stuck-1",
          text: "Preempt busy turn",
          persistedUserContent: "Preempt busy turn",
          promptText: "Preempt busy turn",
          attachments: [],
          quotedSnippets: [],
          browserComments: [],
          diffComments: [],
          createdAt: 1700000000100,
        };
        vi.mocked(api.getSessionLiveState).mockResolvedValue({
          sessionId: "s1",
          startedAtMs: 1700000000000,
          isRunning: true,
          streamingText: "Still running...",
          streamingThought: "",
          toolCalls: [],
          plan: [],
          subagents: [],
          pendingPermissions: [],
        });
        vi.mocked(api.getPendingMessages).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: null,
        });
        vi.mocked(api.sendPendingMessageNow).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: "stuck-1",
        });

        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        const pendingBar = screen.getByTestId("pending-messages-bar");
        const sendNowBtn = within(pendingBar).getByTestId(
          "pending-send-now-btn",
        );
        expect(sendNowBtn).toHaveTextContent("Send now");
        expect(sendNowBtn).not.toBeDisabled();

        // Backend keeps reporting priorityId: "stuck-1" while turn stays busy
        vi.mocked(api.getPendingMessages).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: "stuck-1",
        });

        await act(async () => {
          fireEvent.click(sendNowBtn);
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(api.sendPendingMessageNow).toHaveBeenCalledWith("s1", "stuck-1");
        expect(
          within(pendingBar).getByTestId("pending-send-now-btn"),
        ).toHaveTextContent("Sending…");
        expect(
          within(pendingBar).getByTestId("pending-send-now-btn"),
        ).toBeDisabled();

        // Advance past the 15s backend-queue watchdog without receiving pending-messages-updated
        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
          await Promise.resolve();
          await Promise.resolve();
        });

        const recoveredBtn = within(pendingBar).getByTestId(
          "pending-send-now-btn",
        );
        expect(recoveredBtn).toHaveTextContent("Send now");
        expect(recoveredBtn).not.toBeDisabled();
        expect(
          within(pendingBar).getByTestId("pending-cancel-error"),
        ).toHaveTextContent(
          "Timed out waiting for the active turn to stop. Click Send now to retry.",
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries backend Send now when watchdog finds the turn already finished after a missed event", async () => {
      vi.useFakeTimers();
      try {
        const queuedItem = {
          id: "missed-1",
          text: "Dispatch after missed stop",
          persistedUserContent: "Dispatch after missed stop",
          promptText: "Dispatch after missed stop",
          attachments: [],
          quotedSnippets: [],
          browserComments: [],
          diffComments: [],
          createdAt: 1700000000101,
        };
        vi.mocked(api.getSessionLiveState).mockResolvedValue({
          sessionId: "s1",
          startedAtMs: 1700000000000,
          isRunning: true,
          streamingText: "Working...",
          streamingThought: "",
          toolCalls: [],
          plan: [],
          subagents: [],
          pendingPermissions: [],
        });
        vi.mocked(api.getPendingMessages).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: null,
        });
        vi.mocked(api.sendPendingMessageNow)
          .mockResolvedValueOnce({
            items: [queuedItem],
            paused: false,
            priorityId: "missed-1",
          })
          .mockResolvedValueOnce({
            items: [],
            paused: false,
            priorityId: null,
          });

        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        const pendingBar = screen.getByTestId("pending-messages-bar");
        await act(async () => {
          fireEvent.click(
            within(pendingBar).getByTestId("pending-send-now-btn"),
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(
          within(pendingBar).getByTestId("pending-send-now-btn"),
        ).toHaveTextContent("Sending…");

        // Turn finishes on backend, but pending-messages-updated event was missed
        vi.mocked(api.getPendingMessages).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: "missed-1",
        });
        vi.mocked(api.getSessionLiveState).mockResolvedValue({
          sessionId: "s1",
          startedAtMs: 0,
          isRunning: false,
          streamingText: "",
          streamingThought: "",
          toolCalls: [],
          plan: [],
          subagents: [],
          pendingPermissions: [],
        });

        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(api.sendPendingMessageNow).toHaveBeenCalledTimes(2);
        expect(api.sendPendingMessageNow).toHaveBeenNthCalledWith(
          2,
          "s1",
          "missed-1",
        );
        expect(
          screen.queryByTestId("pending-messages-bar"),
        ).not.toBeInTheDocument();
        expect(
          screen.queryByTestId("pending-cancel-error"),
        ).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("preempts a busy Captain session via Send now, clears Sending... on dispatch, and cancels the watchdog", async () => {
      vi.useFakeTimers();
      try {
        let pendingUpdatedCb:
          | ((event: { payload: Record<string, unknown> }) => void)
          | undefined;
        vi.mocked(listen).mockImplementation(async (eventName, cb) => {
          if (eventName === "pending-messages-updated") {
            pendingUpdatedCb = cb as unknown as typeof pendingUpdatedCb;
          }
          return () => {};
        });

        const captainSession: Session = {
          ...baseSession,
          id: "captain-1",
          title: "Captain",
          session_kind: "captain",
        };
        const queuedItem = {
          id: "cap-msg-1",
          text: "Direct user preemption message",
          persistedUserContent: "Direct user preemption message",
          promptText: "Direct user preemption message",
          attachments: [],
          quotedSnippets: [],
          browserComments: [],
          diffComments: [],
          createdAt: 1700000000102,
        };

        vi.mocked(api.getSessionLiveState).mockResolvedValue({
          sessionId: "captain-1",
          startedAtMs: 1700000000000,
          isRunning: true,
          streamingText: "Autonomous Captain check-in...",
          streamingThought: "",
          toolCalls: [],
          plan: [],
          subagents: [],
          pendingPermissions: [],
        });
        vi.mocked(api.getPendingMessages).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: null,
        });
        vi.mocked(api.sendPendingMessageNow).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: "cap-msg-1",
        });

        render(<SessionView session={captainSession} onBack={vi.fn()} />);

        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        const pendingBar = screen.getByTestId("pending-messages-bar");
        await act(async () => {
          fireEvent.click(
            within(pendingBar).getByTestId("pending-send-now-btn"),
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(api.sendPendingMessageNow).toHaveBeenCalledWith(
          "captain-1",
          "cap-msg-1",
        );
        expect(
          within(pendingBar).getByTestId("pending-send-now-btn"),
        ).toHaveTextContent("Sending…");

        const listCallsBeforeDispatch = vi.mocked(api.listMessagesForSession)
          .mock.calls.length;

        // Backend cancels/force-cancels the Captain turn and dispatches the user message
        await act(async () => {
          pendingUpdatedCb?.({
            payload: {
              sessionId: "captain-1",
              items: [],
              paused: false,
              priorityId: null,
              dispatched: true,
              dispatchedMessageId: "cap-msg-1",
            },
          });
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(
          screen.queryByTestId("pending-messages-bar"),
        ).not.toBeInTheDocument();
        expect(
          vi.mocked(api.listMessagesForSession).mock.calls.length,
        ).toBeGreaterThan(listCallsBeforeDispatch);

        // Watchdog should have been cancelled — advancing timers must not trigger timeout errors or retries
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
          await Promise.resolve();
        });

        expect(api.sendPendingMessageNow).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("cancels the watchdog and clears Sending... when backend emits priorityId: null safety-net update", async () => {
      vi.useFakeTimers();
      try {
        let pendingUpdatedCb:
          | ((event: { payload: Record<string, unknown> }) => void)
          | undefined;
        vi.mocked(listen).mockImplementation(async (eventName, cb) => {
          if (eventName === "pending-messages-updated") {
            pendingUpdatedCb = cb as unknown as typeof pendingUpdatedCb;
          }
          return () => {};
        });

        const queuedItem = {
          id: "safety-1",
          text: "Safety net queued message",
          persistedUserContent: "Safety net queued message",
          promptText: "Safety net queued message",
          attachments: [],
          quotedSnippets: [],
          browserComments: [],
          diffComments: [],
          createdAt: 1700000000103,
        };

        vi.mocked(api.getSessionLiveState).mockResolvedValue({
          sessionId: "s1",
          startedAtMs: 1700000000000,
          isRunning: true,
          streamingText: "Working...",
          streamingThought: "",
          toolCalls: [],
          plan: [],
          subagents: [],
          pendingPermissions: [],
        });
        vi.mocked(api.getPendingMessages).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: null,
        });
        vi.mocked(api.sendPendingMessageNow).mockResolvedValue({
          items: [queuedItem],
          paused: false,
          priorityId: "safety-1",
        });

        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        const pendingBar = screen.getByTestId("pending-messages-bar");
        await act(async () => {
          fireEvent.click(
            within(pendingBar).getByTestId("pending-send-now-btn"),
          );
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(
          within(pendingBar).getByTestId("pending-send-now-btn"),
        ).toHaveTextContent("Sending…");

        // Backend safety net clears priorityId without dispatching
        await act(async () => {
          pendingUpdatedCb?.({
            payload: {
              sessionId: "s1",
              items: [queuedItem],
              paused: false,
              priorityId: null,
              dispatched: false,
            },
          });
          await Promise.resolve();
        });

        const btn = within(pendingBar).getByTestId("pending-send-now-btn");
        expect(btn).toHaveTextContent("Send now");
        expect(btn).not.toBeDisabled();

        // Watchdog should have been cleared — advancing timers must not show a timeout error
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
          await Promise.resolve();
        });

        expect(
          within(pendingBar).queryByTestId("pending-cancel-error"),
        ).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears Sending... on sendPendingMessageNow rejection even if refreshed queue still reports stale priorityId", async () => {
      const user = userEvent.setup();
      const queuedItem = {
        id: "err-1",
        text: "Rejected send now message",
        persistedUserContent: "Rejected send now message",
        promptText: "Rejected send now message",
        attachments: [],
        quotedSnippets: [],
        browserComments: [],
        diffComments: [],
        createdAt: 1700000000104,
      };
      vi.mocked(api.getSessionLiveState).mockResolvedValue({
        sessionId: "s1",
        startedAtMs: 1700000000000,
        isRunning: true,
        streamingText: "Working...",
        streamingThought: "",
        toolCalls: [],
        plan: [],
        subagents: [],
        pendingPermissions: [],
      });
      vi.mocked(api.getPendingMessages).mockResolvedValueOnce({
        items: [queuedItem],
        paused: false,
        priorityId: null,
      });
      vi.mocked(api.sendPendingMessageNow).mockRejectedValueOnce(
        new Error("Cancel transport closed"),
      );
      vi.mocked(api.getPendingMessages).mockResolvedValueOnce({
        items: [queuedItem],
        paused: false,
        priorityId: "err-1",
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const pendingBar = await screen.findByTestId("pending-messages-bar");
      await user.click(within(pendingBar).getByTestId("pending-send-now-btn"));

      expect(
        await within(pendingBar).findByTestId("pending-cancel-error"),
      ).toHaveTextContent("Cancel transport closed");
      const btn = within(pendingBar).getByTestId("pending-send-now-btn");
      expect(btn).toHaveTextContent("Send now");
      expect(btn).not.toBeDisabled();
    });
  });

  describe("mobile compact composer", () => {
    const originalMatchMedia = window.matchMedia;

    function mockMobileViewport(matches: boolean) {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("767px") ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }

    beforeEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it("starts in compact mode on mobile viewports and expands on tap/focus", async () => {
      mockMobileViewport(true);
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;
        expect(form).toHaveAttribute("data-composer-compact", "true");
        expect(screen.queryByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Collapse composer" })).not.toBeInTheDocument();

        const expandBtn = screen.getByRole("button", { name: "Expand composer" });
        fireEvent.click(expandBtn);

        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(document.activeElement).toBe(textarea);
        expect(screen.getByRole("button", { name: "Attach files" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Session MCP servers" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Collapse composer" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("stays expanded with draft content or open popover and collapses when empty", async () => {
      mockMobileViewport(true);
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;
        expect(form).toHaveAttribute("data-composer-compact", "true");

        // Focusing textarea expands composer
        fireEvent.focus(textarea);
        expect(form).toHaveAttribute("data-composer-compact", "false");

        // Typing draft content keeps it expanded even after blur
        fireEvent.change(textarea, { target: { value: "Draft message" } });
        fireEvent.blur(textarea, { relatedTarget: document.body });
        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(screen.getByRole("button", { name: "Collapse composer" })).toBeDisabled();

        // Clearing draft and opening MCP menu keeps composer expanded on blur
        fireEvent.change(textarea, { target: { value: "" } });
        fireEvent.click(screen.getByRole("button", { name: "Session MCP servers" }));
        expect(screen.getByText("Chat MCP Servers")).toBeInTheDocument();
        fireEvent.blur(textarea, { relatedTarget: document.body });
        expect(form).toHaveAttribute("data-composer-compact", "false");

        // Clicking explicit Collapse button closes menu and collapses back to compact
        fireEvent.click(screen.getByRole("button", { name: "Collapse composer" }));
        expect(form).toHaveAttribute("data-composer-compact", "true");
        expect(screen.queryByRole("button", { name: "Attach files" })).not.toBeInTheDocument();

        // Re-expanding and blurring while empty collapses cleanly
        fireEvent.focus(textarea);
        expect(form).toHaveAttribute("data-composer-compact", "false");
        fireEvent.blur(textarea, { relatedTarget: document.body });
        expect(form).toHaveAttribute("data-composer-compact", "true");
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("keeps full composer expanded on desktop and preserves inactive tile behavior", async () => {
      mockMobileViewport(false);
      try {
        const { unmount } = render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;
        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(screen.getByRole("button", { name: "Attach files" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Expand composer" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Collapse composer" })).not.toBeInTheDocument();

        unmount();

        // Split-pane inactive tile remains unaffected
        render(
          <SessionView
            session={baseSession}
            compact={true}
            isFocused={false}
            onBack={vi.fn()}
          />,
        );
        const tileTextarea = await screen.findByPlaceholderText("Reply to New chat...");
        const tileForm = tileTextarea.closest("form")!;
        expect(tileForm).toHaveAttribute("data-composer-compact", "false");
        expect(screen.queryByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Expand composer" })).not.toBeInTheDocument();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });
  });

  describe("mobile full-page side panel and touch/pointer resize", () => {
    const originalMatchMedia = window.matchMedia;

    function mockMobileViewport(matches: boolean) {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("767px") ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }

    beforeEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it("renders full-page mobile side panel with safe-area classes, scrollable tabs, and Back-to-chat navigation", async () => {
      mockMobileViewport(true);
      try {
        const user = userEvent.setup();
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        // On mobile header, side panel toggle is inside the overflow menu
        const moreBtn = await screen.findByRole("button", {
          name: "More tile actions",
        });
        await user.click(moreBtn);
        await user.click(screen.getByRole("menuitem", { name: "Side panel" }));

        const aside = screen.getByRole("complementary", { name: "Side panel" });
        expect(aside).toHaveAttribute("data-mobile-fullscreen", "true");
        expect(aside.className).toContain("fixed");
        expect(aside.className).toContain("inset-0");
        expect(aside.className).toContain("h-dvh");
        expect(aside.className).toContain("pt-[env(safe-area-inset-top)]");
        expect(aside.className).toContain("pb-[env(safe-area-inset-bottom)]");

        // Switch from launcher to ACP Console tab and verify scrollable tab strip
        await user.click(screen.getByRole("button", { name: "ACP Console" }));
        const consoleTabBtn = screen.getByRole("button", { name: "ACP Console (0)" });
        expect(consoleTabBtn.closest(".overflow-x-auto")).not.toBeNull();

        // Back-to-chat button closes the full-page side panel
        const backBtn = screen.getByRole("button", { name: "Back to chat" });
        await user.click(backBtn);
        expect(
          screen.queryByRole("complementary", { name: "Side panel" }),
        ).not.toBeInTheDocument();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("supports touch/pointer dragging on the docked resize separator with touch-action: none", async () => {
      mockMobileViewport(false);
      try {
        const user = userEvent.setup();
        localStorage.removeItem("helix_side_panel_width");
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        await user.click(
          await screen.findByRole("button", { name: "Toggle side panel" }),
        );

        const handle = screen.getByRole("separator", {
          name: "Resize side panel",
        });
        expect(handle.className).toContain("touch-none");
        expect(handle).toHaveAttribute("aria-valuenow", "420");

        const aside = screen.getByRole("complementary", { name: "Side panel" });
        expect(aside).toHaveAttribute("data-mobile-fullscreen", "false");

        fireEvent.pointerDown(handle, {
          clientX: 700,
          pointerId: 1,
          pointerType: "touch",
        });
        fireEvent.pointerMove(window, {
          clientX: 550,
          pointerId: 1,
          pointerType: "touch",
        });
        fireEvent.pointerUp(window, {
          pointerId: 1,
          pointerType: "touch",
        });

        expect(aside.style.getPropertyValue("--side-panel-width")).toBe("570px");
        expect(localStorage.getItem("helix_side_panel_width")).toBe("570");
        expect(handle).toHaveAttribute("aria-valuenow", "570");
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("shows Jump to latest button when scrolled up and pauses auto-scroll while reading", async () => {
      const manyMessages = Array.from({ length: 90 }, (_, i) => ({
        id: `m-${i}`,
        session_id: "s1",
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Message number ${i}`,
        attachments: "[]",
        created_at: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      }));
      vi.mocked(api.listMessagesForSession).mockResolvedValue(manyMessages);

      render(<SessionView session={baseSession} />);

      // Progressive windowing hides earliest 10 of 90 messages initially
      expect(
        await screen.findByRole("button", {
          name: /Show earlier messages \(10 hidden\)/i,
        }),
      ).toBeInTheDocument();
      expect(screen.queryByText("Message number 0")).not.toBeInTheDocument();
      expect(screen.getByText("Message number 89")).toBeInTheDocument();

      // Simulate scrolling up in the messages viewport
      const readingCol = screen.getByTestId("reading-column");
      const viewport = readingCol.parentElement?.parentElement as HTMLDivElement;
      Object.defineProperty(viewport, "scrollHeight", {
        value: 2000,
        configurable: true,
      });
      Object.defineProperty(viewport, "clientHeight", {
        value: 500,
        configurable: true,
      });
      Object.defineProperty(viewport, "scrollTop", {
        value: 200,
        writable: true,
        configurable: true,
      });
      viewport.scrollTo = vi.fn();

      fireEvent.scroll(viewport);

      const jumpBtn = await screen.findByRole("button", {
        name: "Jump to latest messages",
      });
      expect(jumpBtn).toHaveTextContent("Jump to latest");

      // Clicking Jump to latest scrolls to bottom and hides the button
      fireEvent.click(jumpBtn);
      expect(viewport.scrollTo).toHaveBeenCalledWith({
        top: 2000,
        behavior: "smooth",
      });
      expect(
        screen.queryByRole("button", { name: "Jump to latest messages" }),
      ).not.toBeInTheDocument();

      // Clicking Show earlier messages reveals the hidden messages
      fireEvent.click(
        screen.getByRole("button", {
          name: /Show earlier messages \(10 hidden\)/i,
        }),
      );
      expect(await screen.findByText("Message number 0")).toBeInTheDocument();
    });

    it("preserves typed composer draft text when switching to another chat and back", async () => {
      const user = userEvent.setup();
      const sessionA: Session = {
        ...baseSession,
        id: "draft-s1",
        title: "Chat A",
      };
      const sessionB: Session = {
        ...baseSession,
        id: "draft-s2",
        title: "Chat B",
      };

      const { unmount } = render(<SessionView session={sessionA} />);
      const composerA = screen.getByPlaceholderText("Type a message...");
      await user.type(composerA, "Unsent note for Chat A");
      expect(composerA).toHaveValue("Unsent note for Chat A");

      // Switch to Chat B (unmounting Chat A)
      unmount();
      const viewB = render(<SessionView session={sessionB} />);
      const composerB = screen.getByPlaceholderText("Type a message...");
      expect(composerB).toHaveValue("");
      await user.type(composerB, "Different text in Chat B");
      expect(composerB).toHaveValue("Different text in Chat B");

      // Switch back to Chat A — its draft should be restored
      viewB.unmount();
      render(<SessionView session={sessionA} />);
      const restoredComposerA = screen.getByPlaceholderText("Type a message...");
      expect(restoredComposerA).toHaveValue("Unsent note for Chat A");

      // Sending clears the persisted draft
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Send" })).not.toBeDisabled();
      });
      await user.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => {
        expect(restoredComposerA).toHaveValue("");
      });
    });

    it("remembers scroll position when switching to another chat and back", async () => {
      const sessionA: Session = {
        ...baseSession,
        id: "scroll-s1",
        title: "Scroll Chat A",
      };
      const sessionB: Session = {
        ...baseSession,
        id: "scroll-s2",
        title: "Scroll Chat B",
      };
      const messagesA = Array.from({ length: 12 }, (_, i) => ({
        id: `sm-a-${i}`,
        session_id: sessionA.id,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Chat A message ${i}`,
        attachments: "[]",
        created_at: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
      }));
      const messagesB = [
        {
          id: "sm-b-0",
          session_id: sessionB.id,
          role: "assistant",
          content: "Chat B greeting",
          attachments: "[]",
          created_at: "2026-01-01T00:00:00Z",
        },
      ];
      vi.mocked(api.listMessagesForSession).mockImplementation(async (sid) =>
        sid === sessionA.id ? messagesA : messagesB,
      );

      const configureViewportMetrics = (viewport: HTMLDivElement) => {
        Object.defineProperty(viewport, "scrollHeight", {
          value: 2000,
          configurable: true,
        });
        Object.defineProperty(viewport, "clientHeight", {
          value: 500,
          configurable: true,
        });
        let top = 1500;
        Object.defineProperty(viewport, "scrollTop", {
          get: () => top,
          set: (v: number) => {
            top = v;
          },
          configurable: true,
        });
        viewport.scrollTo = vi.fn((opts?: ScrollToOptions | number) => {
          if (typeof opts === "number") top = opts;
          else if (opts && typeof opts.top === "number") top = opts.top;
        }) as typeof viewport.scrollTo;
      };

      const viewA1 = render(<SessionView session={sessionA} />);
      expect(await screen.findByText("Chat A message 11")).toBeInTheDocument();

      const viewportA1 = screen.getByTestId("reading-column").parentElement
        ?.parentElement as HTMLDivElement;
      configureViewportMetrics(viewportA1);
      viewportA1.scrollTop = 240;
      fireEvent.scroll(viewportA1);

      expect(
        await screen.findByRole("button", { name: "Jump to latest messages" }),
      ).toBeInTheDocument();

      // Switch to Chat B (unmounting Chat A)
      viewA1.unmount();
      const viewB = render(<SessionView session={sessionB} />);
      expect(await screen.findByText("Chat B greeting")).toBeInTheDocument();

      // Switch back to Chat A — scrollTop should be restored to 240
      viewB.unmount();
      render(<SessionView session={sessionA} />);
      expect(await screen.findByText("Chat A message 11")).toBeInTheDocument();

      const viewportA2 = screen.getByTestId("reading-column").parentElement
        ?.parentElement as HTMLDivElement;
      expect(viewportA2.scrollTop).toBe(240);
    });
  });

  describe("conversation compaction timeline and context meter", () => {
    it("renders persisted compaction messages and updates context percentage on live compactionUpdate", async () => {
      let promptUpdateHandler: ((event: { payload: unknown }) => void) | null =
        null;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateHandler = cb as (event: { payload: unknown }) => void;
        }
        return () => {};
      });
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-compact-1",
          session_id: "s1",
          role: "compaction",
          content: JSON.stringify({
            compactionId: "persisted-1",
            status: "completed",
            beforeTokens: 90000,
            afterTokens: 12000,
            summary: "Earlier summary",
          }),
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} />);

      expect(
        await screen.findByRole("separator", {
          name: /Context compacted 90K to 12K tokens/i,
        }),
      ).toBeInTheDocument();

      await act(async () => {
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "usage",
            usage: { used: 160000, size: 200000 },
          },
        });
      });
      expect(screen.getByText("80%")).toBeInTheDocument();

      await act(async () => {
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "compactionUpdate",
            compaction: {
              compactionId: "live-1",
              status: "completed",
              beforeTokens: 160000,
              afterTokens: 20000,
            },
          },
        });
      });

      expect(
        screen.getByRole("separator", {
          name: /Context compacted 160K to 20K tokens/i,
        }),
      ).toBeInTheDocument();
      expect(screen.getByText("10%")).toBeInTheDocument();
    });
  });

  describe("source control /link, /pr, and !macros", () => {
    it("autocompletes and links an issue via /link", async () => {
      const user = userEvent.setup();
      vi.mocked(api.getProjectSourceControl).mockResolvedValue({
        projectId: "p1",
        provider: "github",
        host: "github.com",
        repoPath: "org/repo",
        issueScope: "org/repo",
        defaultBranch: "main",
        autoDetected: true,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00Z",
      });
      vi.mocked(api.listIssues).mockResolvedValue({
        items: [
          {
            provider: "github",
            key: "42",
            displayKey: "#42",
            title: "Fix sidebar timestamp",
            state: "open",
            stateCategory: "open",
            url: "https://github.com/org/repo/issues/42",
            author: { login: "alice" },
            assignees: [],
            labels: [],
            commentCount: 0,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
        hasMore: false,
        capabilities: {
          create: true,
          comment: true,
          setState: true,
          labels: true,
          workItemTypes: false,
          linkedPullRequests: true,
        },
      });
      vi.mocked(api.listPullRequests).mockResolvedValue({
        items: [],
        hasMore: false,
        capabilities: {
          create: true,
          comment: true,
          review: true,
          merge: true,
          diff: true,
          checks: true,
          draft: true,
        },
      });
      vi.mocked(api.linkSessionSourceControlItem).mockResolvedValue({
        id: "link-1",
        sessionId: "s1",
        linkType: "issue",
        provider: "github",
        host: "github.com",
        scope: "org/repo",
        itemKey: "42",
        title: "Fix sidebar timestamp",
        url: "https://github.com/org/repo/issues/42",
        state: "open",
        linkSource: "manual",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      });

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);

      await user.type(input, "/link side");
      const option = await screen.findByRole("option", {
        name: /#42.*Fix sidebar timestamp/i,
      });
      await user.click(option);

      await waitFor(() => {
        expect(api.linkSessionSourceControlItem).toHaveBeenCalledWith(
          "s1",
          "issue",
          "github",
          "github.com",
          "org/repo",
          "42",
          "Fix sidebar timestamp",
          "https://github.com/org/repo/issues/42",
          "open",
        );
      });
      expect(
        await screen.findByText(/Linked #42: Fix sidebar timestamp/i),
      ).toBeInTheDocument();
    });

    it("creates a pull request via /pr and includes linked issue Closes line", async () => {
      const user = userEvent.setup();
      vi.mocked(api.pushSessionGitBranch).mockResolvedValue("feat/my-branch");
      vi.mocked(api.getProjectSourceControl).mockResolvedValue({
        projectId: "p1",
        provider: "github",
        host: "github.com",
        repoPath: "org/repo",
        issueScope: "org/repo",
        defaultBranch: "main",
        autoDetected: true,
        enabled: true,
        updatedAt: "2026-01-01T00:00:00Z",
      });
      vi.mocked(api.listSessionSourceControlLinks).mockResolvedValue([
        {
          id: "l1",
          sessionId: "s1",
          linkType: "issue",
          provider: "github",
          host: "github.com",
          scope: "org/repo",
          itemKey: "7",
          title: "Issue 7",
          url: "https://github.com/org/repo/issues/7",
          state: "open",
          linkSource: "manual",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ]);
      vi.mocked(api.createPullRequest).mockResolvedValue({
        provider: "github",
        number: 99,
        title: "Add slash PR command",
        state: "open",
        isDraft: false,
        headBranch: "feat/my-branch",
        baseBranch: "main",
        url: "https://github.com/org/repo/pull/99",
        author: { login: "alice" },
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      });

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);

      await user.type(input, "/pr Add slash PR command{Enter}");

      await waitFor(() => {
        expect(api.createPullRequest).toHaveBeenCalledWith(
          "p1",
          {
            title: "Add slash PR command",
            body: "Closes #7",
            headBranch: "feat/my-branch",
            baseBranch: "main",
            isDraft: false,
          },
          "s1",
        );
      });
      expect(
        await screen.findByText(/Created PR #99: Add slash PR command/i),
      ).toBeInTheDocument();
    });

    it("attaches !macro as a chip and expands it with appended text on send", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listChatMacros).mockResolvedValue([
        {
          id: "m1",
          trigger: "mergerelease",
          description: "Merge & tag",
          template: "commit merge and tag for release",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);

      await user.type(input, "!merge");
      expect(
        await screen.findByRole("option", { name: /!mergerelease/i }),
      ).toBeInTheDocument();

      // Selecting from autocomplete with Tab attaches a compact chip and keeps focus in composer
      await user.keyboard("{Tab}");
      expect(
        screen.getByRole("button", { name: /Remove macro !mergerelease/i }),
      ).toBeInTheDocument();
      expect(input).toHaveValue("");
      expect(input).toHaveFocus();

      // User can immediately continue typing without clicking back into the input
      await user.keyboard("for v0.1.46{Enter}");

      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalledWith(
          "s1",
          "user",
          expect.stringContaining("<!--HELIX_CHAT_BADGES:"),
        );
      });
      const calls = vi.mocked(api.createMessage).mock.calls;
      const persistedArg = calls[calls.length - 1]?.[2];
      expect(persistedArg).toContain('"trigger":"mergerelease"');
      expect(persistedArg).toContain(
        '"expandedText":"commit merge and tag for release\\n\\nfor v0.1.46"',
      );
      expect(persistedArg?.endsWith("\nfor v0.1.46")).toBe(true);
    });

    it("keeps focus in the composer (not Attach files) after Tab-selecting a macro or slash command, even on repeated Tab", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listChatMacros).mockResolvedValue([
        {
          id: "m1",
          trigger: "mergerelease",
          description: "Merge & tag",
          template: "commit merge and tag for release",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} />);
      const input = await screen.findByPlaceholderText(/Message/i);
      const attachBtn = screen.getByRole("button", { name: "Attach files" });

      await user.type(input, "!merge");
      expect(
        await screen.findByRole("option", { name: /!mergerelease/i }),
      ).toBeInTheDocument();

      // Accept macro with Tab, then immediately fire a repeat/double Tab
      await user.keyboard("{Tab}{Tab}");
      expect(
        screen.getByRole("button", { name: /Remove macro !mergerelease/i }),
      ).toBeInTheDocument();
      expect(input).toHaveFocus();
      expect(attachBtn).not.toHaveFocus();

      // Pressing Enter immediately sends the message rather than triggering Attach files
      await user.keyboard("{Enter}");
      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalled();
      });

      // Slash command Tab completion also keeps focus inside the composer
      await user.type(input, "/ren");
      expect(
        await screen.findByRole("option", { name: /\/rename/i }),
      ).toBeInTheDocument();
      await user.keyboard("{Tab}");
      expect(input).toHaveValue("/rename ");
      expect(input).toHaveFocus();
      expect(attachBtn).not.toHaveFocus();
    });

    it("groups consecutive persisted tool calls into a single expandable line", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-u1",
          session_id: "s1",
          role: "user",
          content: "commit changes and tag for release",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "m-t1",
          session_id: "s1",
          role: "tool",
          content: JSON.stringify({
            toolCallId: "tc-1",
            name: "run_command",
            title: "git status",
            kind: "execute",
            status: "completed",
            command: "git status",
            output: "clean",
          }),
          created_at: "2026-01-01T00:00:01Z",
        },
        {
          id: "m-t2",
          session_id: "s1",
          role: "tool",
          content: JSON.stringify({
            toolCallId: "tc-2",
            name: "read_file",
            title: "package.json",
            kind: "read",
            status: "completed",
            command: "package.json",
            output: '{"version":"1.0.0"}',
          }),
          created_at: "2026-01-01T00:00:02Z",
        },
        {
          id: "m-t3",
          session_id: "s1",
          role: "tool",
          content: JSON.stringify({
            toolCallId: "tc-3",
            name: "edit_file",
            title: "Cargo.toml",
            kind: "edit",
            status: "completed",
            command: "Cargo.toml",
            output: "updated",
          }),
          created_at: "2026-01-01T00:00:03Z",
        },
        {
          id: "m-a1",
          session_id: "s1",
          role: "assistant",
          content: "All changes committed and tagged.",
          created_at: "2026-01-01T00:00:04Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      // Collapsed by default: shows generic group count, hides individual calls
      const groupBtn = await screen.findByRole("button", {
        name: /Used 3 tools/i,
      });
      expect(screen.queryByText(/run_command: git status/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/read_file: package\.json/i)).not.toBeInTheDocument();

      // Expanding reveals individual tool calls
      await user.click(groupBtn);
      const firstToolBtn = screen.getByRole("button", {
        name: /run_command: git status/i,
      });
      expect(firstToolBtn).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /read_file: package\.json/i }),
      ).toBeInTheDocument();

      // Expanding an individual tool call shows its command & output
      await user.click(firstToolBtn);
      expect(screen.getByText("clean")).toBeInTheDocument();
    });
  });

  describe("Agent Skills $ picker and sent chat chips", () => {
    it("opens dedicated $ picker, attaches a skill chip, sends /skill args, and renders compact chips in feed", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listAgentSkills).mockResolvedValue([
        {
          skillKey: "project:agents:code-review",
          name: "code-review",
          description: "Review pull request diffs carefully",
          scope: "project",
          source: "agents",
          isWritable: true,
          enabled: true,
          shadowedBy: null,
          filePath: "/repo/.agents/skills/code-review/SKILL.md",
          baseDir: "/repo/.agents/skills/code-review",
          paths: [],
          metadata: {},
          disableModelInvocation: false,
          resources: { scripts: [], references: [], assets: [] },
          warnings: [],
        },
        {
          skillKey: "global:agents:disabled-one",
          name: "disabled-one",
          description: "Should not appear",
          scope: "global",
          source: "agents",
          isWritable: true,
          enabled: false,
          shadowedBy: null,
          filePath: "/home/.agents/skills/disabled-one/SKILL.md",
          baseDir: "/home/.agents/skills/disabled-one",
          paths: [],
          metadata: {},
          disableModelInvocation: false,
          resources: { scripts: [], references: [], assets: [] },
          warnings: [],
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = await screen.findByPlaceholderText(
        "Type a message...",
      );
      await user.type(textarea, "$code");

      const skillOption = await screen.findByRole("option", {
        name: /\$code-review/i,
      });
      expect(within(skillOption).getByText("Project")).toBeInTheDocument();
      expect(
        screen.queryByRole("option", { name: /\$disabled-one/i }),
      ).not.toBeInTheDocument();

      await user.click(skillOption);
      expect(
        screen.getByRole("button", { name: /Remove skill \$code-review/i }),
      ).toBeInTheDocument();
      expect(textarea).toHaveValue("");

      await user.type(textarea, "check auth.rs{Enter}");

      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalledWith(
          "s1",
          "user",
          expect.stringContaining('"name":"code-review"'),
        );
      });
      const calls = vi.mocked(api.createMessage).mock.calls;
      const persisted = calls[calls.length - 1]?.[2];
      expect(persisted?.endsWith("\ncheck auth.rs")).toBe(true);
    });

    it("renders sent macro and skill chips cleanly and expands macro text on click", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-badges-1",
          session_id: "s1",
          role: "user",
          content:
            '<!--HELIX_CHAT_BADGES:{"skill":{"name":"code-review","description":"Review diffs"},"macros":[{"trigger":"tellmeajoke","description":"Tell a funny joke","expandedText":"Tell me a very long funny joke about south africa"}]}-->\nsouth africa',
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      expect(await screen.findByText("$code-review")).toBeInTheDocument();
      const macroBtn = screen.getByRole("button", { name: /!tellmeajoke/i });
      expect(macroBtn).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByText("south africa")).toBeInTheDocument();
      // Full expanded macro template is hidden until clicked
      expect(
        screen.queryByText(
          "Tell me a very long funny joke about south africa",
        ),
      ).not.toBeInTheDocument();

      await user.click(macroBtn);
      expect(macroBtn).toHaveAttribute("aria-expanded", "true");
      expect(
        screen.getByText("Tell me a very long funny joke about south africa"),
      ).toBeInTheDocument();
    });

    it("opens / slash autocomplete when prepending to existing text, attaches a command pill, and renders it as a pill when sent", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listSessionAvailableCommands).mockResolvedValue([
        { name: "swarm", description: "Launch parallel workers" },
        { name: "plan", description: "Create a plan first" },
      ]);
      const storedMessages: Array<{
        id: string;
        session_id: string;
        role: "user" | "assistant";
        content: string;
        created_at: string;
      }> = [];
      vi.mocked(api.listMessagesForSession).mockImplementation(
        async () => [...storedMessages],
      );
      vi.mocked(api.createMessage).mockImplementation(
        async (_sid, role, content) => {
          const msg = {
            id: `msg-${storedMessages.length + 1}`,
            session_id: "s1",
            role: role as "user" | "assistant",
            content,
            created_at: "2026-01-01T00:00:00Z",
          };
          storedMessages.push(msg);
          return msg;
        },
      );

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      // Wait for availableCommands to load
      await waitFor(() => {
        expect(api.listSessionAvailableCommands).toHaveBeenCalled();
      });

      // User already typed a prompt, then moves cursor to the beginning and types "/sw "
      await user.type(composer, "Audit this repository");
      composer.setSelectionRange(0, 0);
      fireEvent.click(composer);
      await user.type(composer, "/sw", { initialSelectionStart: 0, initialSelectionEnd: 0 });

      const swarmOption = await screen.findByRole("option", {
        name: /\/swarm/i,
      });
      await user.click(swarmOption);

      // /swarm is attached as a removable pill and the existing prompt text is preserved
      expect(
        screen.getByRole("button", { name: "Remove command /swarm" }),
      ).toBeInTheDocument();
      expect(composer.value).toBe("Audit this repository");

      // Send the message -> ACP receives "/swarm Audit this repository" and bubble renders /swarm pill
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s1",
          "/swarm Audit this repository",
          undefined,
        );
      });

      // Persisted user message renders the /swarm pill and clean prompt text
      expect(await screen.findByText("/swarm")).toBeInTheDocument();
      expect(screen.getByText("Audit this repository")).toBeInTheDocument();
    });

    it("opens the image preview lightbox when clicking a pasted image attachment in the composer before sending", async () => {
      const user = userEvent.setup();
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = await screen.findByPlaceholderText("Type a message...");
      const file = new File([new Uint8Array([137, 80, 78, 71])], "pasted.png", {
        type: "image/png",
      });

      fireEvent.paste(composer, {
        clipboardData: {
          items: [
            {
              kind: "file",
              type: "image/png",
              getAsFile: () => file,
            },
          ],
        },
      });

      const previewBtn = await screen.findByRole("button", {
        name: "Preview pasted.png",
      });
      await user.click(previewBtn);

      const dialog = await screen.findByRole("dialog", {
        name: "pasted.png",
      });
      expect(dialog).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: "Close image preview" }),
      );
      expect(
        screen.queryByRole("dialog", { name: "pasted.png" }),
      ).not.toBeInTheDocument();
    });

    it("clears running liveSubagents and stops loading activity when sendPrompt rejects with no persisted error message", async () => {
      const user = userEvent.setup();
      let promptUpdateHandler: ((event: { payload: Record<string, unknown> }) => void) | null =
        null;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateHandler = cb as unknown as (event: {
            payload: Record<string, unknown>;
          }) => void;
        }
        return () => {};
      });

      let rejectPrompt!: (err: Error) => void;
      vi.mocked(api.sendPrompt).mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectPrompt = reject;
          }),
      );
      vi.mocked(api.getSessionLiveState).mockResolvedValue({
        sessionId: "s1",
        isRunning: false,
        startedAtMs: 0,
        streamingText: "",
        streamingThought: "",
        toolCalls: [],
        subagents: [],
        plan: [],
        compactions: [],
      });
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "u1",
          session_id: "s1",
          role: "user",
          content: "Spawn helper",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

      const onActivityChange = vi.fn();
      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          onActivityChange={onActivityChange}
        />,
      );

      const composer = await screen.findByPlaceholderText("Type a message...");
      await user.type(composer, "Spawn helper");
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalled();
      });

      // Emit a running subagent update during the turn
      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "subagentUpdate",
            subagent: {
              sessionId: "child-err-1",
              title: "Helper",
              status: "running",
            },
          },
        });
      });

      // Reject sendPrompt without an error/assistant message in DB
      await act(async () => {
        rejectPrompt(new Error("Transport closed"));
      });

      await waitFor(() => {
        const lastCall =
          onActivityChange.mock.calls[onActivityChange.mock.calls.length - 1]?.[0];
        expect(lastCall).toMatchObject({
          isLoading: false,
          isPromptLoading: false,
        });
      });
    });

    it("preserves completed tool call status when a partial tool_call_update arrives without status", async () => {
      let promptUpdateHandler: ((event: { payload: Record<string, unknown> }) => void) | null =
        null;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptUpdateHandler = cb as unknown as (event: {
            payload: Record<string, unknown>;
          }) => void;
        }
        return () => {};
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await screen.findByPlaceholderText("Type a message...");

      act(() => {
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId: "tc-partial-1",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            status: "completed",
            command: JSON.stringify({
              Role: "Audit Worker",
              TypeName: "research",
              Prompt: "Check files",
            }),
          },
        });
        // Out-of-order / partial update with empty status and pending status
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId: "tc-partial-1",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            status: "",
          },
        });
        promptUpdateHandler?.({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId: "tc-partial-1",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            status: "pending",
          },
        });
      });

      // The subagent status indicator should NOT show any running count
      await waitFor(() => {
        expect(screen.queryByText(/1 running/i)).not.toBeInTheDocument();
      });
    });

    it("stops polling readSwarmMembers when idle and all swarm members are waiting or completed", async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(api.listMessagesForSession).mockResolvedValue([
          {
            id: "m-swarm",
            session_id: "s1",
            role: "tool",
            content: JSON.stringify({
              toolCallId: "tc-swarm-idle",
              name: "swarm",
              title: "swarm",
              status: "completed",
              command: JSON.stringify({
                action: "add",
                name: "backend",
                brief: "Audit",
              }),
            }),
            created_at: "2026-01-01T00:00:00Z",
          },
        ]);
        vi.mocked(api.readSwarmMembers).mockResolvedValue([
          {
            name: "backend",
            role: "worker",
            conversationId: "conv-backend-1",
            status: "waiting",
          },
        ]);

        render(
          <SessionView
            session={{ ...baseSession, acp_session_id: "acp-root-idle" }}
            onBack={vi.fn()}
          />,
        );

        // Flush initial effects & microtasks
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        const initialCalls = vi.mocked(api.readSwarmMembers).mock.calls.length;
        expect(initialCalls).toBeGreaterThanOrEqual(1);

        // Advance past the single 1500ms post-idle late-flush re-poll
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2000);
        });
        const afterLateFlushCalls =
          vi.mocked(api.readSwarmMembers).mock.calls.length;

        // Advancing another 15s should NOT trigger any further polling
        await act(async () => {
          await vi.advanceTimersByTimeAsync(15000);
        });
        expect(vi.mocked(api.readSwarmMembers).mock.calls.length).toBe(
          afterLateFlushCalls,
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("voice dictation visibility", () => {
    it("shows the voice input button in the desktop app and hides it in a web browser", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      expect(
        await screen.findByRole("button", { name: "Voice input" }),
      ).toBeInTheDocument();
      unmount();

      vi.mocked(backend.isTauriEnv).mockReturnValue(false);
      const origMediaDevices = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: undefined,
      });
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);
        await screen.findByRole("textbox");
        expect(
          screen.queryByRole("button", { name: "Voice input" }),
        ).not.toBeInTheDocument();
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMediaDevices,
        });
        vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      }
    });

    it("unlocks voice on Mobile/Web PWA when getUserMedia is available and backend voice is enabled", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(false);
      const getUserMediaMock = vi.fn();
      const origMediaDevices = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: getUserMediaMock },
      });
      vi.mocked(api.getVoiceStatus).mockResolvedValueOnce({
        modelId: "parakeet-tdt-0.6b-v3-int8",
        modelName: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
        installed: true,
        loaded: false,
        downloading: false,
        downloadedBytes: 670_000_000,
        totalBytes: 670_000_000,
        sizeOnDiskBytes: 670_000_000,
        modelDir: "/tmp/models",
      });
      vi.mocked(api.voicePrewarm).mockClear();

      try {
        const { unmount } = render(
          <SessionView session={baseSession} onBack={vi.fn()} />,
        );
        expect(
          await screen.findByRole("button", { name: "Voice input" }),
        ).toBeInTheDocument();
        await waitFor(() => {
          expect(api.voicePrewarm).toHaveBeenCalledTimes(1);
        });
        // Prewarm must never touch the microphone or trigger downloads
        expect(getUserMediaMock).not.toHaveBeenCalled();
        expect(api.downloadVoiceModel).not.toHaveBeenCalled();
        unmount();

        // When backend voice is unavailable, stay hidden
        vi.mocked(api.getVoiceStatus).mockRejectedValueOnce(
          new Error("voice disabled"),
        );
        render(<SessionView session={baseSession} onBack={vi.fn()} />);
        await screen.findByRole("textbox");
        await waitFor(() => {
          expect(api.getVoiceStatus).toHaveBeenCalled();
        });
        expect(
          screen.queryByRole("button", { name: "Voice input" }),
        ).not.toBeInTheDocument();
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMediaDevices,
        });
        vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      }
    });

    it("prewarms voice once on composer mount without touching microphone or downloading", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(api.voicePrewarm).mockClear();
      vi.mocked(api.downloadVoiceModel).mockClear();

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await screen.findByRole("button", { name: "Voice input" });

      await waitFor(() => {
        expect(api.voicePrewarm).toHaveBeenCalledTimes(1);
      });
      expect(api.downloadVoiceModel).not.toHaveBeenCalled();
    });

    it("renders non-destructive live transcript preview, cancels cleanly on Esc, and inserts final transcript at saved cursor on stop", async () => {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      const origMediaDevices = navigator.mediaDevices;
      const origAudioContext = window.AudioContext;

      const stopTrack = vi.fn();
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: vi.fn().mockResolvedValue({
            getTracks: () => [{ stop: stopTrack }],
          }),
        },
      });

      class MockAudioContext {
        sampleRate = 16000;
        state = "running";
        destination = {};
        audioWorklet = undefined;
        resume = vi.fn().mockResolvedValue(undefined);
        close = vi.fn().mockResolvedValue(undefined);
        createMediaStreamSource = vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
        }));
        createGain = vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }));
        createScriptProcessor = vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
          onaudioprocess: null,
        }));
      }
      vi.stubGlobal("AudioContext", MockAudioContext);

      let partialHandler:
        | ((event: {
            sessionId: string;
            streamId: string;
            revision: number;
            committed: string;
            tentative: string;
          }) => void)
        | null = null;
      vi.mocked(api.onVoiceTranscriptPartial).mockImplementation(async (cb) => {
        partialHandler = cb;
        return () => {
          partialHandler = null;
        };
      });
      vi.mocked(api.voiceStreamStart)
        .mockResolvedValueOnce({ streamId: "stream-esc" })
        .mockResolvedValueOnce({ streamId: "stream-insert" });
      vi.mocked(api.voiceStreamCancel).mockResolvedValue(undefined);
      vi.mocked(api.voiceStreamFinish).mockResolvedValue({
        text: "amazing",
        durationMs: 400,
      });

      try {
        render(
          <SessionView
            session={baseSession}
            onBack={vi.fn()}
            settings={{ ...DEFAULT_SETTINGS, voiceLiveStreaming: true }}
          />,
        );
        const textarea = (await screen.findByRole(
          "textbox",
        )) as HTMLTextAreaElement;

        // Seed existing draft and place cursor after "Hello" (index 5)
        fireEvent.change(textarea, { target: { value: "Hello world" } });
        textarea.setSelectionRange(5, 5);
        fireEvent.click(textarea);

        // Start recording (first session — test Esc cancel)
        fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
        await screen.findByRole("button", { name: "Stop recording" });

        // Emit live partial transcript
        await act(async () => {
          partialHandler?.({
            sessionId: baseSession.id,
            streamId: "stream-esc",
            revision: 1,
            committed: "dear",
            tentative: "friend",
          });
        });

        expect(
          screen.getByTestId("live-transcript-committed"),
        ).toHaveTextContent("dear");
        expect(
          screen.getByTestId("live-transcript-tentative"),
        ).toHaveTextContent("friend");
        // Textarea draft MUST NOT be mutated while recording
        expect(textarea.value).toBe("Hello world");

        // Press Escape to cancel cleanly
        fireEvent.keyDown(window, { key: "Escape" });
        await waitFor(() => {
          expect(api.voiceStreamCancel).toHaveBeenCalledWith("stream-esc");
          expect(
            screen.queryByTestId("live-transcript-preview"),
          ).not.toBeInTheDocument();
        });
        expect(textarea.value).toBe("Hello world");

        // Start recording again and stop to insert at saved cursor position (index 5)
        fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
        await screen.findByRole("button", { name: "Stop recording" });

        await act(async () => {
          partialHandler?.({
            sessionId: baseSession.id,
            streamId: "stream-insert",
            revision: 1,
            committed: "amazing",
            tentative: "",
          });
        });
        expect(textarea.value).toBe("Hello world");

        fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
        await waitFor(() => {
          expect(api.voiceStreamFinish).toHaveBeenCalledWith("stream-insert");
          expect(textarea.value).toBe("Hello amazing world");
        });
      } finally {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: origMediaDevices,
        });
        vi.stubGlobal("AudioContext", origAudioContext);
      }
    });
  });

  describe("context transfer and handoff on ACP / model switch", () => {
    const twoAgents = [
      {
        id: "a1",
        name: "Claude Code",
        transport: "stdio" as const,
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "a2",
        name: "Gemini CLI",
        transport: "stdio" as const,
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    const nonEmptyMessages = [
      {
        id: "m1",
        session_id: "s1",
        role: "user",
        content: "Please build the context handoff modal.",
        created_at: "2026-01-01T00:00:01Z",
      },
      {
        id: "m2",
        session_id: "s1",
        role: "assistant",
        content: "Sure, I will implement ContextTransferModal and HandoffDivider.",
        created_at: "2026-01-01T00:00:02Z",
      },
    ];

    it("bypasses ContextTransferModal on empty chat and calls updateSessionAgent directly", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
      vi.mocked(api.updateSessionAgent).mockResolvedValue({
        ...baseSession,
        agent_connection_id: "a2",
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const modelTrigger = await screen.findByRole("button", { name: "Model" });
      fireEvent.click(modelTrigger);
      fireEvent.click(await screen.findByRole("button", { name: "Agent Gemini CLI" }));

      await waitFor(() => {
        expect(api.updateSessionAgent).toHaveBeenCalledWith("s1", "a2");
      });
      expect(api.switchSessionContext).not.toHaveBeenCalled();
      expect(screen.queryByRole("heading", { name: "Switch Agent" })).not.toBeInTheDocument();
    });

    it("opens ContextTransferModal on non-empty ACP switch, renders HandoffDivider, and shows pending-context indicator", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(nonEmptyMessages);
      vi.mocked(api.switchSessionContext).mockResolvedValue({
        session: {
          ...baseSession,
          agent_connection_id: "a2",
          pending_context_mode: "recent",
          pending_context_payload: null,
        },
        configOptions: sampleOptions,
        handoffMessage: {
          id: "m-handoff-1",
          session_id: "s1",
          role: "handoff",
          content: JSON.stringify({
            handoffId: "h-1",
            fromAgentName: "Claude Code",
            toAgentName: "Gemini CLI",
            mode: "recent",
            messageCount: 2,
            estimatedTokens: 30,
          }),
          created_at: "2026-01-01T00:00:03Z",
        },
        usedNativeCompact: false,
      });

      const onSessionUpdated = vi.fn();
      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          onSessionUpdated={onSessionUpdated}
        />,
      );

      expect(
        await screen.findByText("Please build the context handoff modal."),
      ).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(await screen.findByRole("button", { name: "Agent Gemini CLI" }));

      expect(
        await screen.findByRole("heading", { name: "Switch Agent" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByText("Transfer recent context"));
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));

      await waitFor(() => {
        expect(api.switchSessionContext).toHaveBeenCalledWith({
          sessionId: "s1",
          targetAgentConnectionId: "a2",
          targetModelConfigId: null,
          targetModelValue: null,
          mode: "recent",
          summaryOverride: null,
        });
      });

      expect(onSessionUpdated).toHaveBeenCalled();
      expect(await screen.findByText("Switched to Gemini CLI")).toBeInTheDocument();
      expect(screen.getByTestId("pending-context-indicator")).toHaveTextContent(
        "Recent context transfer queued for next message",
      );
    });

    it("applies saved contextTransferDefault directly without opening modal", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(nonEmptyMessages);
      vi.mocked(api.switchSessionContext).mockResolvedValue({
        session: {
          ...baseSession,
          agent_connection_id: "a2",
          pending_context_mode: "fresh",
          pending_context_payload: null,
        },
        configOptions: sampleOptions,
        handoffMessage: {
          id: "m-handoff-fresh",
          session_id: "s1",
          role: "handoff",
          content: JSON.stringify({
            handoffId: "h-fresh",
            fromAgentName: "Claude Code",
            toAgentName: "Gemini CLI",
            mode: "fresh",
            messageCount: 2,
            estimatedTokens: 30,
          }),
          created_at: "2026-01-01T00:00:03Z",
        },
        usedNativeCompact: false,
      });

      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          settings={{
            ...DEFAULT_SETTINGS,
            contextTransferDefault: "fresh",
          }}
        />,
      );

      expect(
        await screen.findByText("Please build the context handoff modal."),
      ).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(await screen.findByRole("button", { name: "Agent Gemini CLI" }));

      await waitFor(() => {
        expect(api.switchSessionContext).toHaveBeenCalledWith({
          sessionId: "s1",
          targetAgentConnectionId: "a2",
          targetModelConfigId: null,
          targetModelValue: null,
          mode: "fresh",
          summaryOverride: null,
        });
      });
      expect(screen.queryByRole("heading", { name: "Switch Agent" })).not.toBeInTheDocument();
      expect(await screen.findByText("Fresh start")).toBeInTheDocument();
    });

    it("keeps normal model click instant and opens modal on opt-in model handoff trigger", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(nonEmptyMessages);
      vi.mocked(api.setSessionConfigOption).mockResolvedValue(sampleOptions);
      vi.mocked(api.switchSessionContext).mockResolvedValue({
        session: {
          ...baseSession,
          pending_context_mode: null,
          pending_context_payload: null,
        },
        configOptions: [
          {
            ...sampleOptions[0],
            currentValue: "claude-sonnet-5-5",
          },
          sampleOptions[1],
        ],
        handoffMessage: {
          id: "m-handoff-model",
          session_id: "s1",
          role: "handoff",
          content: JSON.stringify({
            handoffId: "h-model",
            fromAgentName: "Claude Code",
            toAgentName: "Claude Code",
            fromModel: "gemini-4-neon",
            toModel: "claude-sonnet-5-5",
            mode: "compacted",
            messageCount: 2,
            estimatedTokens: 30,
            summary: "Compacted brief",
          }),
          created_at: "2026-01-01T00:00:04Z",
        },
        usedNativeCompact: true,
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      expect(
        await screen.findByText("Please build the context handoff modal."),
      ).toBeInTheDocument();

      // Normal click -> instant setSessionConfigOption
      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Claude Sonnet 5.5" }),
      );
      await waitFor(() => {
        expect(api.setSessionConfigOption).toHaveBeenCalledWith(
          "s1",
          "model",
          "claude-sonnet-5-5",
        );
      });
      expect(api.switchSessionContext).not.toHaveBeenCalled();

      // Opt-in handoff button -> opens ContextTransferModal in model mode
      fireEvent.click(
        screen.getByRole("button", {
          name: "Switch to Claude Sonnet 5.5 with handoff",
        }),
      );
      expect(
        await screen.findByRole("heading", { name: "Switch Model with Handoff" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));

      await waitFor(() => {
        expect(api.switchSessionContext).toHaveBeenCalledWith({
          sessionId: "s1",
          targetAgentConnectionId: "a1",
          targetModelConfigId: "model",
          targetModelValue: "claude-sonnet-5-5",
          mode: "compacted",
          summaryOverride: null,
        });
      });
      expect(
        await screen.findByText("Switched to claude-sonnet-5-5"),
      ).toBeInTheDocument();
    });

    it("renders persisted handoff messages and safely ignores malformed handoff JSON", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        ...nonEmptyMessages,
        {
          id: "m-bad-handoff",
          session_id: "s1",
          role: "handoff",
          content: "{malformed",
          created_at: "2026-01-01T00:00:03Z",
        },
        {
          id: "m-good-handoff",
          session_id: "s1",
          role: "handoff",
          content: JSON.stringify({
            handoffId: "h-persisted",
            fromAgentName: "Claude Code",
            toAgentName: "Gemini CLI",
            mode: "compacted",
            messageCount: 12,
            estimatedTokens: 4500,
            summary: "Persisted handoff summary body",
          }),
          created_at: "2026-01-01T00:00:04Z",
        },
      ]);

      render(
        <SessionView
          session={{
            ...baseSession,
            pending_context_mode: "compacted",
          }}
          onBack={vi.fn()}
        />,
      );

      expect(await screen.findByText("Switched to Gemini CLI")).toBeInTheDocument();
      expect(screen.getByTestId("pending-context-indicator")).toHaveTextContent(
        "Compacted handoff summary queued for next message",
      );
      fireEvent.click(screen.getByRole("button", { name: /Summary/i }));
      expect(
        screen.getByText("Persisted handoff summary body"),
      ).toBeInTheDocument();
    });

    it("updating settings.contextTransferDefault back to 'ask' overrides a prior 'Remember my choice as default'", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(nonEmptyMessages);
      vi.mocked(api.switchSessionContext).mockResolvedValue({
        session: {
          ...baseSession,
          agent_connection_id: "a2",
          pending_context_mode: "recent",
          pending_context_payload: null,
        },
        configOptions: sampleOptions,
        handoffMessage: {
          id: "m-handoff-remember",
          session_id: "s1",
          role: "handoff",
          content: JSON.stringify({
            handoffId: "h-remember",
            fromAgentName: "Claude Code",
            toAgentName: "Gemini CLI",
            mode: "recent",
            messageCount: 2,
            estimatedTokens: 30,
          }),
          created_at: "2026-01-01T00:00:03Z",
        },
        usedNativeCompact: false,
      });

      const baseSettings = {
        ...DEFAULT_SETTINGS,
        contextTransferDefault: "ask" as const,
      };
      const onUpdateSettings = vi.fn();

      const { rerender } = render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          settings={baseSettings}
          onUpdateSettings={onUpdateSettings}
        />,
      );

      expect(
        await screen.findByText("Please build the context handoff modal."),
      ).toBeInTheDocument();

      // Switch to Gemini CLI and check "Remember my choice as default"
      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Agent Gemini CLI" }),
      );
      expect(
        await screen.findByRole("heading", { name: "Switch Agent" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByText("Transfer recent context"));
      fireEvent.click(
        screen.getByRole("checkbox", { name: /Remember my choice as default/i }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));

      await waitFor(() => {
        expect(onUpdateSettings).toHaveBeenCalledWith({
          contextTransferDefault: "recent",
        });
      });

      // Parent updates settings to "recent", then user resets it to "ask" in SettingsModal
      rerender(
        <SessionView
          session={{ ...baseSession, agent_connection_id: "a2" }}
          onBack={vi.fn()}
          settings={{ ...baseSettings, contextTransferDefault: "recent" }}
          onUpdateSettings={onUpdateSettings}
        />,
      );
      rerender(
        <SessionView
          session={{ ...baseSession, agent_connection_id: "a2" }}
          onBack={vi.fn()}
          settings={{ ...baseSettings, contextTransferDefault: "ask" }}
          onUpdateSettings={onUpdateSettings}
        />,
      );

      // Switching back to Claude Code should open the modal again instead of auto-applying "recent"
      vi.mocked(api.switchSessionContext).mockClear();
      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Agent Claude Code" }),
      );

      expect(
        await screen.findByRole("heading", { name: "Switch Agent" }),
      ).toBeInTheDocument();
      expect(api.switchSessionContext).not.toHaveBeenCalled();
    });

    it("does not persist rememberAsDefault when switchSessionContext fails", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(nonEmptyMessages);
      vi.mocked(api.switchSessionContext).mockRejectedValueOnce(
        new Error("Outgoing agent disconnected"),
      );

      const onUpdateSettings = vi.fn();
      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          onUpdateSettings={onUpdateSettings}
        />,
      );

      expect(
        await screen.findByText("Please build the context handoff modal."),
      ).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Agent Gemini CLI" }),
      );
      expect(
        await screen.findByRole("heading", { name: "Switch Agent" }),
      ).toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("checkbox", { name: /Remember my choice as default/i }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));

      expect(
        await screen.findByText(/Outgoing agent disconnected/i),
      ).toBeInTheDocument();
      expect(onUpdateSettings).not.toHaveBeenCalled();

      // Cancel and re-trigger switch: modal should still open (no failed mode remembered)
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(
        screen.queryByRole("heading", { name: "Switch Agent" }),
      ).not.toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Agent Gemini CLI" }),
      );
      expect(
        await screen.findByRole("heading", { name: "Switch Agent" }),
      ).toBeInTheDocument();
    });

    it("clears pending-context indicator pill immediately when switching to Local", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(nonEmptyMessages);
      vi.mocked(api.updateSessionAgent).mockResolvedValue({
        ...baseSession,
        agent_connection_id: null,
      });

      render(
        <SessionView
          session={{
            ...baseSession,
            pending_context_mode: "recent",
          }}
          onBack={vi.fn()}
        />,
      );

      expect(
        await screen.findByTestId("pending-context-indicator"),
      ).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(await screen.findByRole("button", { name: "Local only" }));

      await waitFor(() => {
        expect(api.updateSessionAgent).toHaveBeenCalledWith("s1", null);
      });
      expect(
        screen.queryByTestId("pending-context-indicator"),
      ).not.toBeInTheDocument();
    });
  });

  describe("drag and drop file attachments", () => {
    it("shows drop overlay on file drag and attaches dropped files to the chat composer", async () => {
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = await screen.findByPlaceholderText("Type a message...");
      const file = new File(["hello world"], "readme.txt", {
        type: "text/plain",
      });

      const dragData = {
        types: ["Files"],
        files: [file],
        dropEffect: "none",
      };

      fireEvent.dragEnter(composer, { dataTransfer: dragData });
      fireEvent.dragOver(composer, { dataTransfer: dragData });

      expect(screen.getByTestId("chat-file-drop-overlay")).toBeInTheDocument();
      expect(dragData.dropEffect).toBe("copy");

      fireEvent.drop(composer, { dataTransfer: dragData });

      expect(
        screen.queryByTestId("chat-file-drop-overlay"),
      ).not.toBeInTheDocument();
      expect(await screen.findByText("readme.txt")).toBeInTheDocument();
    });

    it("ignores non-file drags and shows an error when a folder is dropped", async () => {
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const composer = await screen.findByPlaceholderText("Type a message...");

      // Plain text drag should not show the file drop overlay
      fireEvent.dragEnter(composer, {
        dataTransfer: { types: ["text/plain"], files: [] },
      });
      expect(
        screen.queryByTestId("chat-file-drop-overlay"),
      ).not.toBeInTheDocument();

      // Dropping a directory should report a friendly error
      fireEvent.drop(composer, {
        dataTransfer: {
          types: ["Files"],
          items: [
            {
              kind: "file",
              webkitGetAsEntry: () => ({ isDirectory: true, name: "src" }),
              getAsFile: () => new File([], "src"),
            },
          ],
          files: [],
        },
      });

      expect(
        await screen.findByText(/Folders cannot be attached directly: src/i),
      ).toBeInTheDocument();
    });

    it("preserves draft attachments when switching to another chat tab and back", async () => {
      const sessionA: Session = {
        ...baseSession,
        id: "draft-att-s1",
        title: "Chat A",
      };
      const sessionB: Session = {
        ...baseSession,
        id: "draft-att-s2",
        title: "Chat B",
      };

      const { unmount } = render(<SessionView session={sessionA} />);
      const composerA = await screen.findByPlaceholderText("Type a message...");

      const file1 = new File(["one"], "spec.md", { type: "text/markdown" });
      const file2 = new File(["two"], "diagram.png", { type: "image/png" });
      fireEvent.drop(composerA, {
        dataTransfer: { types: ["Files"], files: [file1, file2] },
      });

      expect(await screen.findByText("spec.md")).toBeInTheDocument();
      expect(await screen.findByText("diagram.png")).toBeInTheDocument();

      // Switch away to Chat B (unmounting Chat A)
      unmount();
      const viewB = render(<SessionView session={sessionB} />);
      await screen.findByPlaceholderText("Type a message...");
      expect(screen.queryByText("spec.md")).not.toBeInTheDocument();
      expect(screen.queryByText("diagram.png")).not.toBeInTheDocument();

      // Switch back to Chat A — both attachments should still be there
      viewB.unmount();
      const restoredA = render(<SessionView session={sessionA} />);
      expect(await screen.findByText("spec.md")).toBeInTheDocument();
      expect(await screen.findByText("diagram.png")).toBeInTheDocument();

      // Removing one attachment updates the persisted draft across rerender switches
      fireEvent.click(screen.getByRole("button", { name: "Remove spec.md" }));
      expect(screen.queryByText("spec.md")).not.toBeInTheDocument();

      restoredA.rerender(<SessionView session={sessionB} />);
      expect(screen.queryByText("diagram.png")).not.toBeInTheDocument();

      restoredA.rerender(<SessionView session={sessionA} />);
      expect(screen.queryByText("spec.md")).not.toBeInTheDocument();
      expect(await screen.findByText("diagram.png")).toBeInTheDocument();
    });
  });

  it("clears Responding state and live tool calls on prompt-update stop and legacy done events", async () => {
    let promptUpdateHandler: ((event: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "prompt-update") {
        promptUpdateHandler = cb as (event: { payload: unknown }) => void;
      }
      return () => {};
    });

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-user-remote",
        session_id: "s1",
        role: "user",
        content: "Run cargo test",
        created_at: "2026-12-20T14:00:00Z",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);
    await screen.findByText("Run cargo test");

    // Stream remote worker tool call + response delta
    act(() => {
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "toolCall",
          toolCallId: "remote-tc-1",
          title: "Run service_and_updater_tests",
          name: "run_command",
          status: "completed",
          kind: "execute",
        },
      });
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "delta",
          delta: "10 passed; 0 failed",
        },
      });
    });

    expect(await screen.findByText(/Responding…/)).toBeInTheDocument();
    expect(
      screen.getByText(/Run service_and_updater_tests/),
    ).toBeInTheDocument();

    // Legacy "done" event also clears Responding state and live tool calls cleanly
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-user-remote",
        session_id: "s1",
        role: "user",
        content: "Run cargo test",
        created_at: "2026-12-20T14:00:00Z",
      },
      {
        id: "m-asst-remote",
        session_id: "s1",
        role: "assistant",
        content: "10 passed; 0 failed",
        created_at: "2026-12-20T14:00:25Z",
      },
    ]);

    act(() => {
      promptUpdateHandler?.({
        payload: {
          session_id: "s1",
          type: "done",
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByText(/Responding…/)).not.toBeInTheDocument();
    });
    expect(
      screen.queryByText(/Run service_and_updater_tests/),
    ).not.toBeInTheDocument();
    expect(await screen.findByText("10 passed; 0 failed")).toBeInTheDocument();
  });

  it("handles native-browser-agent-open visible:false silently and visible:true with background-tab deferral", async () => {
    clearNativeBrowserCacheForTest();
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });

    const { rerender } = render(
      <SessionView session={baseSession} isVisible={true} onBack={vi.fn()} />,
    );

    await screen.findByRole("button", { name: "Toggle side panel" });

    // visible: false (silent agent research) must NOT auto-open the Browser panel
    act(() => {
      listeners.get("native-browser-agent-open")?.({
        payload: {
          sessionId: baseSession.id,
          url: "https://docs.example.com",
          visible: false,
        },
      });
    });
    expect(screen.queryByLabelText("Browser URL")).not.toBeInTheDocument();

    // omitted visible (default false) must also NOT auto-open
    act(() => {
      listeners.get("native-browser-agent-open")?.({
        payload: {
          sessionId: baseSession.id,
          url: "https://docs.example.com/api",
        },
      });
    });
    expect(screen.queryByLabelText("Browser URL")).not.toBeInTheDocument();

    // When the session is in a background tab (isVisible={false}) and visible:true arrives,
    // keep the Browser panel closed until the user switches to that tab
    rerender(
      <SessionView session={baseSession} isVisible={false} onBack={vi.fn()} />,
    );
    act(() => {
      listeners.get("native-browser-agent-open")?.({
        payload: {
          sessionId: baseSession.id,
          url: "https://preview.example.com",
          visible: true,
        },
      });
    });
    expect(screen.queryByLabelText("Browser URL")).not.toBeInTheDocument();

    // Switching back to this tab (isVisible={true}) consumes the pending flag and opens Browser
    rerender(
      <SessionView session={baseSession} isVisible={true} onBack={vi.fn()} />,
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
    });
  });

  it("auto-opens Browser panel immediately when visible:true arrives on an active SessionView and transfers open state on detach", async () => {
    clearNativeBrowserCacheForTest();
    const user = userEvent.setup();
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });

    const onDetachWindow = vi.fn();
    const { unmount } = render(
      <SessionView
        session={baseSession}
        isVisible={true}
        onDetachWindow={onDetachWindow}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: "Toggle side panel" });

    act(() => {
      listeners.get("native-browser-agent-open")?.({
        payload: {
          sessionId: baseSession.id,
          url: "https://preview.helix.dev",
          visible: true,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
    });

    // Clicking Pop out to window preserves open Browser panel state for the detached window
    await user.click(screen.getByRole("button", { name: "Pop out to window" }));
    expect(onDetachWindow).toHaveBeenCalledTimes(1);
    unmount();

    // Mounting the detached SessionView consumes the transfer flag and re-opens the Browser panel
    render(
      <SessionView
        session={baseSession}
        isVisible={true}
        onDockToMainWindow={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
    });
  });

  it("remembers open Browser panel state when switching away to another tab and switching back", async () => {
    clearNativeBrowserCacheForTest();
    clearAllSessionSidePanelStates();
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });

    const otherSession = {
      ...baseSession,
      id: "s2",
      title: "Other Chat",
    };

    // Mount Tab 1 and open its Browser panel
    const firstRender = render(
      <SessionView session={baseSession} isVisible={true} onBack={vi.fn()} />,
    );
    await screen.findByRole("button", { name: "Toggle side panel" });

    act(() => {
      listeners.get("native-browser-agent-open")?.({
        payload: {
          sessionId: baseSession.id,
          url: "https://keep-open.helix.dev",
          visible: true,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
    });

    // Switch to Tab 2 (Tab 1 unmounts, Tab 2 mounts without Browser open)
    firstRender.unmount();
    const secondRender = render(
      <SessionView session={otherSession} isVisible={true} onBack={vi.fn()} />,
    );
    await screen.findByRole("button", { name: "Toggle side panel" });
    expect(screen.queryByLabelText("Browser URL")).not.toBeInTheDocument();

    // Switch back to Tab 1 (Tab 2 unmounts, Tab 1 remounts with Browser panel still open)
    secondRender.unmount();
    render(
      <SessionView session={baseSession} isVisible={true} onBack={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
    });
  });

  it("wraps long unbroken URLs inside user and error chat message bubbles", async () => {
    const longUrlMessage =
      "clone thjis repo here please https://timmysoft.visualstudio.com/DefaultCollection/Test%20Helix%20Integrations/_git/Test%20Helix%20Integrations";
    const longErrorMessage =
      "Failed to fetch https://timmysoft.visualstudio.com/DefaultCollection/Test%20Helix%20Integrations/_git/Test%20Helix%20Integrations";

    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-url-user",
        session_id: "s1",
        role: "user",
        content: longUrlMessage,
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "m-url-error",
        session_id: "s1",
        role: "error",
        content: longErrorMessage,
        created_at: "2026-01-01T00:00:01Z",
      },
    ]);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const userTextEl = await screen.findByText(longUrlMessage);
    expect(userTextEl).toHaveClass("break-words", "[overflow-wrap:anywhere]", "min-w-0");

    const userBubble = userTextEl.parentElement;
    expect(userBubble).not.toBeNull();
    expect(userBubble).toHaveClass(
      "max-w-[75%]",
      "min-w-0",
      "whitespace-pre-wrap",
      "break-words",
      "[overflow-wrap:anywhere]",
    );
    expect(userBubble?.parentElement).toHaveClass("flex", "min-w-0", "justify-end");

    const errorEl = await screen.findByText(longErrorMessage);
    expect(errorEl).toHaveClass(
      "min-w-0",
      "whitespace-pre-wrap",
      "break-words",
      "[overflow-wrap:anywhere]",
    );
  });

  describe("new chat default Git worktree precedence", () => {
    const projectInherit = {
      id: "p1",
      name: "Project Inherit",
      description: "",
      instructions: "",
      working_dir: "C:\\repo1",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      default_use_worktree: null,
      enabled_mcp_server_ids: "[]",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const projectAlways = {
      ...projectInherit,
      id: "p-always",
      name: "Project Always",
      default_use_worktree: true,
    };
    const projectNever = {
      ...projectInherit,
      id: "p-never",
      name: "Project Never",
      default_use_worktree: false,
    };

    it("pre-selects New Worktree when global default is true and project inherits, creating worktree lazily on send", async () => {
      const user = userEvent.setup();
      vi.mocked(api.getProject).mockResolvedValue(projectInherit);
      vi.mocked(api.getProjectGitBranches).mockResolvedValue({
        currentBranch: "main",
        defaultBranch: "main",
        branches: ["main", "develop"],
      });
      vi.mocked(api.createSessionWorktree).mockResolvedValue({
        ...baseSession,
        worktree_path: "C:\\repo1\\.helix-worktrees\\helix-s1",
        worktree_branch: "helix/s1",
      });

      render(
        <SessionView
          session={baseSession}
          projects={[projectInherit]}
          onChangeSessionProject={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: true }}
          onBack={vi.fn()}
        />,
      );

      const branchTrigger = await screen.findByRole("button", {
        name: "Select git branch or worktree",
      });
      await waitFor(() => {
        expect(branchTrigger).toHaveTextContent("New Worktree");
      });
      // Worktree creation is lazy — not called before sending
      expect(api.createSessionWorktree).not.toHaveBeenCalled();

      const input = screen.getByPlaceholderText("Type a message...");
      await user.type(input, "Hello worktree");
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.createSessionWorktree).toHaveBeenCalledWith("s1");
      });
    });

    it("respects project override (false overrides global true, true overrides global false)", async () => {
      vi.mocked(api.getProject).mockResolvedValue(projectNever);
      vi.mocked(api.getProjectGitBranches).mockResolvedValue({
        currentBranch: "main",
        defaultBranch: "main",
        branches: ["main"],
      });

      const { rerender } = render(
        <SessionView
          session={{ ...baseSession, project_id: projectNever.id }}
          projects={[projectNever, projectAlways]}
          onChangeSessionProject={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: true }}
          onBack={vi.fn()}
        />,
      );

      const branchTrigger = await screen.findByRole("button", {
        name: "Select git branch or worktree",
      });
      await waitFor(() => {
        expect(branchTrigger).toHaveTextContent("main");
      });
      expect(branchTrigger).not.toHaveTextContent("New Worktree");

      // Now project override = true with global = false
      vi.mocked(api.getProject).mockResolvedValue(projectAlways);
      rerender(
        <SessionView
          session={{ ...baseSession, project_id: projectAlways.id }}
          projects={[projectNever, projectAlways]}
          onChangeSessionProject={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: false }}
          onBack={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Select git branch or worktree" }),
        ).toHaveTextContent("New Worktree");
      });
    });

    it("allows manual opt-out by selecting a regular branch before sending", async () => {
      const user = userEvent.setup();
      vi.mocked(api.getProject).mockResolvedValue(projectAlways);
      vi.mocked(api.getProjectGitBranches).mockResolvedValue({
        currentBranch: "main",
        defaultBranch: "main",
        branches: ["main", "feature/x"],
      });

      render(
        <SessionView
          session={{ ...baseSession, project_id: projectAlways.id }}
          projects={[projectAlways]}
          onChangeSessionProject={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: false }}
          onBack={vi.fn()}
        />,
      );

      const branchTrigger = await screen.findByRole("button", {
        name: "Select git branch or worktree",
      });
      await waitFor(() => {
        expect(branchTrigger).toHaveTextContent("New Worktree");
      });

      // Manually opt out by picking the current branch "main"
      await user.click(branchTrigger);
      await user.click(screen.getByRole("menuitemradio", { name: "main" }));

      await waitFor(() => {
        expect(branchTrigger).toHaveTextContent("main");
      });

      const input = screen.getByPlaceholderText("Type a message...");
      await user.type(input, "Send on main");
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalled();
      });
      expect(api.createSessionWorktree).not.toHaveBeenCalled();
    });

    it("re-evaluates effective default when switching projects in NewChatContextBar before sending", async () => {
      const user = userEvent.setup();
      const projectsList = [projectAlways, projectNever];
      vi.mocked(api.getProject).mockImplementation(async (id) =>
        id === projectAlways.id ? projectAlways : projectNever,
      );
      vi.mocked(api.getProjectGitBranches).mockImplementation(async (id) =>
        id === projectAlways.id
          ? { currentBranch: "main", defaultBranch: "main", branches: ["main"] }
          : {
              currentBranch: "develop",
              defaultBranch: "develop",
              branches: ["develop"],
            },
      );

      const { rerender } = render(
        <SessionView
          session={{ ...baseSession, project_id: projectAlways.id }}
          projects={projectsList}
          onChangeSessionProject={async (nextProjectId) => {
            const updated: Session = {
              ...baseSession,
              project_id: nextProjectId,
            };
            rerender(
              <SessionView
                session={updated}
                projects={projectsList}
                onChangeSessionProject={async (pid2) => {
                  const updated2: Session = {
                    ...baseSession,
                    project_id: pid2,
                  };
                  rerender(
                    <SessionView
                      session={updated2}
                      projects={projectsList}
                      onChangeSessionProject={vi.fn()}
                      settings={{
                        ...DEFAULT_SETTINGS,
                        defaultUseWorktree: false,
                      }}
                      onBack={vi.fn()}
                    />,
                  );
                  return updated2;
                }}
                settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: false }}
                onBack={vi.fn()}
              />,
            );
            return updated;
          }}
          settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: false }}
          onBack={vi.fn()}
        />,
      );

      // Initially on projectAlways -> New Worktree
      const branchTrigger = await screen.findByRole("button", {
        name: "Select git branch or worktree",
      });
      await waitFor(() => {
        expect(branchTrigger).toHaveTextContent("New Worktree");
      });

      // Switch to projectNever -> develops branch, no New Worktree
      await user.click(screen.getByRole("button", { name: "Select project" }));
      await user.click(
        screen.getByRole("menuitemradio", { name: "Project Never" }),
      );

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Select git branch or worktree" }),
        ).toHaveTextContent("develop");
      });

      // Switch back to projectAlways -> New Worktree re-enabled
      await user.click(screen.getByRole("button", { name: "Select project" }));
      await user.click(
        screen.getByRole("menuitemradio", { name: "Project Always" }),
      );

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Select git branch or worktree" }),
        ).toHaveTextContent("New Worktree");
      });
    });

    it("does not enable pendingWorktree or create worktree for non-git projects", async () => {
      const user = userEvent.setup();
      vi.mocked(api.getProject).mockResolvedValue(projectAlways);
      vi.mocked(api.getProjectGitBranches).mockRejectedValue(
        new Error("Not a git repository"),
      );

      render(
        <SessionView
          session={{ ...baseSession, project_id: projectAlways.id }}
          projects={[projectAlways]}
          onChangeSessionProject={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, defaultUseWorktree: true }}
          onBack={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.getProjectGitBranches).toHaveBeenCalledWith(
          projectAlways.id,
        );
      });
      expect(
        screen.queryByRole("button", { name: "Select git branch or worktree" }),
      ).not.toBeInTheDocument();

      const input = screen.getByPlaceholderText("Type a message...");
      await user.type(input, "Non-git message");
      await user.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalled();
      });
      expect(api.createSessionWorktree).not.toHaveBeenCalled();
    });
  });

  describe("session fork and message jump", () => {
    it("forks session from a completed assistant turn and scrolls to a matched message ID", async () => {
      const user = userEvent.setup();
      const onSessionForked = vi.fn();
      const forkedSession: Session = {
        ...baseSession,
        id: "s-forked",
        title: "Test Session (Fork)",
      };
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-user-1",
          session_id: baseSession.id,
          role: "user",
          content: "Explain FTS5 ranking",
          attachments: "[]",
          created_at: "2026-12-22T00:00:00Z",
        },
        {
          id: "m-asst-1",
          session_id: baseSession.id,
          role: "assistant",
          content: "FTS5 uses BM25 scoring to rank full-text matches.",
          attachments: "[]",
          created_at: "2026-12-22T00:00:01Z",
        },
      ]);
      vi.mocked(api.forkSession).mockResolvedValue({
        session: forkedSession,
        copiedMessageCount: 2,
        usedNativeFork: false,
      });

      const scrollIntoViewSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoViewSpy;

      render(
        <SessionView
          session={baseSession}
          onSessionForked={onSessionForked}
          scrollToMessageId="m-asst-1"
          scrollToMessageToken={1}
          onBack={vi.fn()}
        />,
      );

      expect(
        await screen.findByText(/FTS5 uses BM25 scoring/i),
      ).toBeInTheDocument();

      const forkBtn = screen.getByRole("button", { name: "Fork from here" });
      await user.click(forkBtn);

      await waitFor(() => {
        expect(api.forkSession).toHaveBeenCalledWith(baseSession.id, "m-asst-1");
      });
      expect(onSessionForked).toHaveBeenCalledWith({
        session: forkedSession,
        copiedMessageCount: 2,
        usedNativeFork: false,
      });
    });

    it("renders sent diff review comments as a structured pill and opens detail modal", async () => {
      const user = userEvent.setup();
      const diffPayload = JSON.stringify([
        {
          id: "dn-1",
          filePath: "src/components/App.tsx",
          side: "new",
          startLine: 42,
          endLine: 44,
          codeSnippet: "+const x = compute();",
          comment: "Guard against null here.",
        },
      ]);
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-diff-1",
          session_id: baseSession.id,
          role: "user",
          content: `<!--HELIX_DIFF_COMMENTS:${diffPayload}-->\nPlease address this note`,
          attachments: "[]",
          created_at: "2026-12-23T00:00:00Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const pill = await screen.findByTestId("sent-diff-comments-pill");
      expect(pill).toHaveTextContent("1 Diff Note");
      expect(screen.getByText("Please address this note")).toBeInTheDocument();
      expect(
        screen.queryByText(/HELIX_DIFF_COMMENTS/i),
      ).not.toBeInTheDocument();

      await user.click(pill);
      const dialog = screen.getByRole("dialog", { name: "Diff Review Notes" });
      expect(within(dialog).getByText("src/components/App.tsx:L42-L44")).toBeInTheDocument();
      expect(within(dialog).getByText("Guard against null here.")).toBeInTheDocument();
      expect(within(dialog).getByText("+const x = compute();")).toBeInTheDocument();
    });

    it("surfaces worktree awaiting_trust modal, setup logs, and timeline Restore Checkpoint modal", async () => {
      const user = userEvent.setup();
      const listeners = new Map<string, (ev: { payload: unknown }) => void>();
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        listeners.set(eventName, cb as (ev: { payload: unknown }) => void);
        return () => {
          listeners.delete(eventName);
        };
      });

      const worktreeSession: Session = {
        ...baseSession,
        worktree_path: "/repos/helix/.helix-worktrees/feat",
        worktree_branch: "helix/feat",
      };

      const cp = {
        id: "cp-turn-1",
        sessionId: worktreeSession.id,
        turnId: "turn-1",
        messageId: "m-wt-1",
        worktreePath: "/repos/helix/.helix-worktrees/feat",
        repoRoot: "/repos/helix",
        gitRef: "refs/helix/checkpoints/s1/turn-1",
        commitSha: "abcdef1234567890",
        headSha: "1111111111111111",
        treeSha: "2222222222222222",
        promptPreview: "Refactor auth module",
        changedFilesCount: 1,
        createdAt: "2026-12-23T12:00:00Z",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-wt-1",
          session_id: worktreeSession.id,
          role: "user",
          content: "Refactor auth module",
          attachments: "[]",
          created_at: "2026-12-23T12:00:00Z",
        },
      ]);
      vi.mocked(api.listWorktreeCheckpoints).mockResolvedValue([cp]);
      vi.mocked(api.getWorktreeConfig).mockResolvedValue({
        repoRoot: "/repos/helix",
        worktreePath: "/repos/helix/.helix-worktrees/feat",
        hasWorktreeinclude: true,
        yamlSource: ".helix.yaml",
        includePatterns: [".env.local"],
        setupCommands: ["npm ci"],
        teardownCommands: [],
        hooksHash: "hash-abc",
        trustStatus: "untrusted",
        trusted: false,
      });
      vi.mocked(api.setWorktreeRepoTrust).mockResolvedValue({
        repoRoot: "/repos/helix",
        trusted: true,
        configHash: "hash-abc",
        approvedAt: "2026-12-23T12:01:00Z",
        updatedAt: "2026-12-23T12:01:00Z",
      });
      vi.mocked(api.runWorktreeSetupHooks).mockResolvedValue({
        phase: "setup",
        status: "completed",
        exitCode: 0,
        logs: [
          {
            phase: "setup",
            commandIndex: 0,
            command: "npm ci",
            stream: "stdout",
            line: "setup done",
            timestamp: "2026-12-23T12:01:05Z",
          },
        ],
        error: null,
      });
      vi.mocked(api.previewWorktreeCheckpointRestore).mockResolvedValue({
        checkpoint: cp,
        affectedFiles: [
          {
            path: "src/auth.ts",
            action: "revert",
            statusCode: "M",
            insertions: 5,
            deletions: 2,
          },
        ],
        headWillReset: false,
        currentHeadSha: "1111111111111111",
        targetHeadSha: "1111111111111111",
      });

      render(<SessionView session={worktreeSession} onBack={vi.fn()} />);

      const restoreBtn = await screen.findByTestId(
        "timeline-restore-checkpoint-btn",
      );
      expect(restoreBtn).toHaveTextContent("Restore Checkpoint");

      // Emit worktree-hook-event with copiedFiles + awaiting_trust
      await act(async () => {
        listeners.get("worktree-hook-event")?.({
          payload: {
            sessionId: worktreeSession.id,
            repoRoot: "/repos/helix",
            worktreePath: "/repos/helix/.helix-worktrees/feat",
            phase: "include",
            status: "completed",
            copiedFiles: [".env.local"],
            timestamp: "2026-12-23T12:00:01Z",
          },
        });
        listeners.get("worktree-hook-event")?.({
          payload: {
            sessionId: worktreeSession.id,
            repoRoot: "/repos/helix",
            worktreePath: "/repos/helix/.helix-worktrees/feat",
            phase: "setup",
            status: "awaiting_trust",
            hooksHash: "hash-abc",
            setupCommands: ["npm ci"],
            teardownCommands: [],
            timestamp: "2026-12-23T12:00:02Z",
          },
        });
      });

      expect(screen.getByTestId("worktree-trust-modal")).toBeInTheDocument();
      expect(screen.getByTestId("worktree-copied-files-badge")).toHaveTextContent(
        "1 file copied",
      );

      await user.click(screen.getByTestId("approve-worktree-trust-btn"));
      await waitFor(() => {
        expect(api.setWorktreeRepoTrust).toHaveBeenCalledWith({
          sessionId: worktreeSession.id,
          repoRoot: "/repos/helix",
          trusted: true,
          configHash: "hash-abc",
        });
        expect(api.runWorktreeSetupHooks).toHaveBeenCalledWith(
          worktreeSession.id,
        );
      });

      // Open Restore Checkpoint modal from timeline
      await user.click(restoreBtn);
      const cpModal = await screen.findByTestId("checkpoint-restore-modal");
      expect(within(cpModal).getByText("src/auth.ts")).toBeInTheDocument();
    });
  });

  describe("Teamwork overall run wall-clock duration in main chat area", () => {
    it("surfaces live overall run duration in the main chat header/status bar, freezes on completion, and restores across tab switches, reload, and reconnect", async () => {
      const listeners = new Map<string, (event: { payload: unknown }) => void>();
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        listeners.set(eventName, cb as (event: { payload: unknown }) => void);
        return () => {
          listeners.delete(eventName);
        };
      });

      const baseNowMs = Date.now();
      const startedAtIso = new Date(baseNowMs - 65_000).toISOString();
      const activeRun = {
        id: "tw-dur-1",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Surface teamwork durations",
        status: "running" as const,
        config_json: "{}",
        error: null,
        started_at: startedAtIso,
        completed_at: null,
        created_at: startedAtIso,
        updated_at: startedAtIso,
      };
      const sampleTask = {
        id: "task-1",
        run_id: "tw-dur-1",
        task_key: "T1",
        title: "Implement timers",
        description: "",
        acceptance_criteria: "",
        assigned_role: "frontend",
        agent_connection_id: null,
        depends_on_json: "[]",
        status: "in_progress" as const,
        use_worktree: false,
        worker_session_id: null,
        worktree_branch: null,
        worktree_merged: false,
        retry_count: 0,
        max_retries: 2,
        result_summary: null,
        rework_feedback: null,
        position: 0,
        started_at: startedAtIso,
        completed_at: null,
        created_at: startedAtIso,
        updated_at: startedAtIso,
      };

      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([activeRun]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: activeRun,
        tasks: [sampleTask],
        notes: [],
      });

      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );

      const headerBadge = await screen.findByTestId(
        "session-teamwork-run-duration",
      );
      expect(headerBadge).toHaveAttribute("data-live", "true");
      expect(headerBadge.textContent).toMatch(/1m 0[5-9]s/);

      const missionDuration = screen.getByTestId("mission-run-duration");
      expect(missionDuration).toHaveAttribute("data-live", "true");

      // Switch to Execution Graph tab and back to Chat tab: header duration stays accurate
      fireEvent.click(screen.getByRole("tab", { name: /execution graph/i }));
      expect(
        screen.getByTestId("session-teamwork-run-duration"),
      ).toHaveAttribute("data-live", "true");
      fireEvent.click(screen.getByRole("tab", { name: /^chat$/i }));
      expect(
        screen.getByTestId("session-teamwork-run-duration"),
      ).toHaveAttribute("data-live", "true");

      // Simulate teamwork:run_updated transitioning to completed with persisted completed_at
      const completedAtIso = new Date(
        Date.parse(startedAtIso) + 135_000,
      ).toISOString();
      const completedRun = {
        ...activeRun,
        status: "completed" as const,
        completed_at: completedAtIso,
        updated_at: completedAtIso,
      };

      await act(async () => {
        listeners.get("teamwork:run_updated")?.({ payload: completedRun });
      });

      await waitFor(() => {
        expect(
          screen.getByTestId("session-teamwork-run-duration"),
        ).toHaveAttribute("data-live", "false");
      });
      expect(
        screen.getByTestId("session-teamwork-run-duration"),
      ).toHaveTextContent("2m 15s");
      expect(screen.getByTestId("mission-run-duration")).toHaveAttribute(
        "data-live",
        "false",
      );
      expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
        "2m 15s",
      );

      // Simulate reload (unmount + remount) with persisted timestamps from backend
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([completedRun]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: completedRun,
        tasks: [{ ...sampleTask, status: "completed", completed_at: completedAtIso }],
        notes: [],
      });

      unmount();

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const restoredBadge = await screen.findByTestId(
        "session-teamwork-run-duration",
      );
      expect(restoredBadge).toHaveAttribute("data-live", "false");
      expect(restoredBadge).toHaveTextContent("2m 15s");

      // Simulate remote worker reconnect updating run snapshot with latest timestamps
      const updatedCompletedAtIso = new Date(
        Date.parse(startedAtIso) + 185_000,
      ).toISOString();
      const reconnectedRun = {
        ...completedRun,
        completed_at: updatedCompletedAtIso,
        updated_at: updatedCompletedAtIso,
      };
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([
        reconnectedRun,
      ]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: reconnectedRun,
        tasks: [
          {
            ...sampleTask,
            status: "completed",
            completed_at: updatedCompletedAtIso,
          },
        ],
        notes: [],
      });

      await act(async () => {
        listeners.get("ws-reconnected")?.({ payload: null });
      });

      await waitFor(() => {
        expect(
          screen.getByTestId("session-teamwork-run-duration"),
        ).toHaveTextContent("3m 05s");
      });
      expect(screen.getByTestId("mission-run-duration")).toHaveTextContent(
        "3m 05s",
      );
    });

    it("does not render the teamwork duration badge for normal non-teamwork sessions", async () => {
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([]);
      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(api.listTeamworkRunsForSession).toHaveBeenCalledWith("s1");
      });

      expect(
        screen.queryByTestId("session-teamwork-run-duration"),
      ).not.toBeInTheDocument();
    });

    it("renders the initial prompt as a user bubble in Chat for historical runs without duplicating persisted messages", async () => {
      const historicalRun = {
        id: "run-hist-prompt",
        session_id: "s1",
        preset_id: null,
        goal_prompt: "Audit database indexes and optimize slow queries",
        status: "completed" as const,
        config_json: JSON.stringify({ roles: [] }),
        error: null,
        started_at: "2026-12-24T10:00:00Z",
        completed_at: "2026-12-24T10:05:00Z",
        created_at: "2026-12-24T10:00:00Z",
        updated_at: "2026-12-24T10:05:00Z",
      };

      // Case 1: historical run with only assistant reply in messages -> fallback user bubble appears
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([
        historicalRun,
      ]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: historicalRun,
        tasks: [],
        notes: [],
      });
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-plan",
          session_id: "s1",
          role: "assistant",
          content: "Created index audit plan.",
          created_at: "2026-12-24T10:01:00Z",
        },
      ]);

      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );

      await waitFor(() => {
        expect(
          document.querySelector('[data-message-id="teamwork-goal-run-hist-prompt"]'),
        ).toBeInTheDocument();
      });
      const fallbackBubble = document.querySelector(
        '[data-message-id="teamwork-goal-run-hist-prompt"]',
      ) as HTMLElement;
      expect(fallbackBubble).toHaveTextContent(
        "Audit database indexes and optimize slow queries",
      );

      unmount();

      // Case 2: persisted user message exists -> no duplicate synthetic bubble
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-user-persisted",
          session_id: "s1",
          role: "user",
          content: "Audit database indexes and optimize slow queries",
          created_at: "2026-12-24T10:00:00Z",
        },
        {
          id: "m-plan",
          session_id: "s1",
          role: "assistant",
          content: "Created index audit plan.",
          created_at: "2026-12-24T10:01:00Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(
          document.querySelector('[data-message-id="m-user-persisted"]'),
        ).toBeInTheDocument();
      });
      expect(
        document.querySelector('[data-message-id="teamwork-goal-run-hist-prompt"]'),
      ).not.toBeInTheDocument();
    });

    it("shows Teamwork subtask context banner with breadcrumb and navigates back to parent Teamwork session", async () => {
      const user = userEvent.setup();
      const onOpenSession = vi.fn();

      const childSession: Session = {
        ...baseSession,
        id: "s-worker-t2",
        title: "[T2] Update Mission Control UI",
        parent_session_id: "s-parent-tw",
      };

      const parentRun = {
        id: "run-parent-44",
        session_id: "s-parent-tw",
        preset_id: null,
        goal_prompt: "Fix Mission Control Teamwork nesting",
        status: "running" as const,
        config_json: JSON.stringify({ roles: [] }),
        error: null,
        started_at: "2026-12-24T10:00:00Z",
        completed_at: null,
        created_at: "2026-12-24T10:00:00Z",
        updated_at: "2026-12-24T10:01:00Z",
      };

      const matchingTask = {
        id: "task-t2",
        run_id: "run-parent-44",
        task_key: "T2",
        title: "Update Mission Control UI",
        description: "Nest subtasks under parent session",
        acceptance_criteria: "Tests pass",
        assigned_role: "frontend_engineer",
        agent_connection_id: null,
        depends_on_json: "[]",
        status: "in_progress" as const,
        use_worktree: false,
        worker_session_id: "s-worker-t2",
        worktree_branch: null,
        worktree_merged: false,
        worktree_merge_error: null,
        retry_count: 0,
        max_retries: 2,
        result_summary: null,
        rework_feedback: null,
        position: 1,
        started_at: "2026-12-24T10:01:00Z",
        completed_at: null,
        created_at: "2026-12-24T10:00:00Z",
        updated_at: "2026-12-24T10:01:00Z",
      };

      vi.mocked(api.getSession).mockResolvedValue({
        ...baseSession,
        id: "s-parent-tw",
        title: "Ship Mission Control improvements",
      });
      vi.mocked(api.listTeamworkRunsForSession).mockImplementation(async (sid) =>
        sid === "s-parent-tw" ? [parentRun] : [],
      );
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
        run: parentRun,
        tasks: [matchingTask],
        notes: [],
      });

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={onOpenSession}
        />,
      );

      const banner = await screen.findByTestId("teamwork-child-session-banner");
      expect(banner).toHaveTextContent("Teamwork Subtask");

      await waitFor(() => {
        expect(screen.getByTestId("teamwork-child-task-key")).toHaveTextContent(
          "T2",
        );
      });
      expect(banner).toHaveTextContent("frontend engineer");
      expect(banner).toHaveTextContent("Ship Mission Control improvements");
      expect(banner).toHaveTextContent("Update Mission Control UI");

      // Clicking "Back to Parent Teamwork" navigates back to the parent session
      await user.click(screen.getByTestId("teamwork-back-to-parent-btn"));
      expect(onOpenSession).toHaveBeenCalledWith("s-parent-tw");

      // Clicking the parent breadcrumb link also navigates to the parent session
      await user.click(
        within(banner).getByRole("button", {
          name: "Ship Mission Control improvements",
        }),
      );
      expect(onOpenSession).toHaveBeenCalledTimes(2);
      expect(onOpenSession).toHaveBeenLastCalledWith("s-parent-tw");
    });

    it("does not render Teamwork child session banner for top-level sessions without parent_session_id", async () => {
      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          onOpenSession={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalled();
      });
      expect(
        screen.queryByTestId("teamwork-child-session-banner"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("readonly-child-session-footer"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText("What would you like to work on?"),
      ).toBeInTheDocument();
      expect(screen.getByRole("textbox")).toBeInTheDocument();
    });

    it("hides empty-chat prompt and composer on Teamwork child sessions and renders a read-only footer", async () => {
      const user = userEvent.setup();
      const onOpenSession = vi.fn();

      const childSession: Session = {
        ...baseSession,
        id: "s-worker-t3",
        title: "[T3] Implement new Telegram slash commands",
        parent_session_id: "s-parent-tw",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([]);

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={onOpenSession}
        />,
      );

      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith("s-worker-t3");
      });

      // Top starter prompt and quick chips should not appear
      expect(
        screen.queryByText("What would you like to work on?"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Explain this codebase"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Coordinate a multi-agent team"),
      ).not.toBeInTheDocument();

      // Composer input/form should not be rendered
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(document.querySelector("form")).not.toBeInTheDocument();

      // Read-only empty state and slim footer should be shown
      expect(
        screen.getByTestId("readonly-child-empty-state"),
      ).toHaveTextContent("No output recorded yet.");
      const footer = screen.getByTestId("readonly-child-session-footer");
      expect(footer).toHaveTextContent("Read-only subtask output");

      // Clicking "parent session" in the read-only footer navigates to parent
      await user.click(
        within(footer).getByRole("button", { name: "parent session" }),
      );
      expect(onOpenSession).toHaveBeenCalledWith("s-parent-tw");
    });

    it("displays output messages on a read-only Teamwork child session without Quote action or composer", async () => {
      const childSession: Session = {
        ...baseSession,
        id: "s-worker-t4",
        title: "[T4] Verify worker output",
        parent_session_id: "s-parent-tw",
      };

      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "msg-worker-1",
          session_id: "s-worker-t4",
          role: "assistant",
          content: "Implemented slash commands and verified all unit tests.",
          created_at: "2026-12-24T10:02:00Z",
        },
      ]);

      render(
        <SessionView
          session={childSession}
          onBack={vi.fn()}
          onOpenSession={vi.fn()}
        />,
      );

      expect(
        await screen.findByText(
          "Implemented slash commands and verified all unit tests.",
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("readonly-child-empty-state"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("What would you like to work on?"),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Quote message" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("readonly-child-session-footer"),
      ).toBeInTheDocument();
    });
  });

  describe("Live git branch header badge (#55)", () => {
    it("shows the live git branch badge with non-worktree styling and tooltip for a non-worktree git repo", async () => {
      vi.mocked(api.getSessionGitBranch).mockResolvedValue("main");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const badge = await screen.findByTestId("session-git-branch-badge");
      expect(badge).toHaveTextContent("main");
      expect(badge).toHaveAttribute("data-branch-kind", "repo");
      expect(badge).toHaveAttribute("title", "Branch: main");
      expect(badge.className).not.toContain("emerald");
      expect(api.getSessionGitBranch).toHaveBeenCalledWith(baseSession.id);
    });

    it("hides the git branch badge for non-git projects when getSessionGitBranch returns null", async () => {
      vi.mocked(api.getSessionGitBranch).mockResolvedValue(null);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(api.getSessionGitBranch).toHaveBeenCalledWith(baseSession.id);
      });
      expect(
        screen.queryByTestId("session-git-branch-badge"),
      ).not.toBeInTheDocument();
    });

    it("shows live updated branch instead of stale session.worktree_branch with worktree styling and tooltip", async () => {
      const worktreeSession: Session = {
        ...baseSession,
        id: "s-wt-1",
        worktree_path: "/tmp/wt/feat-old",
        worktree_branch: "feat/old-branch",
      };
      vi.mocked(api.getSessionGitBranch).mockResolvedValue("feat/checked-out-live");

      render(<SessionView session={worktreeSession} onBack={vi.fn()} />);

      const badge = await screen.findByTestId("session-git-branch-badge");
      await waitFor(() => {
        expect(badge).toHaveTextContent("feat/checked-out-live");
      });
      expect(badge).toHaveAttribute("data-branch-kind", "worktree");
      expect(badge).toHaveAttribute(
        "title",
        "Worktree: /tmp/wt/feat-old (feat/checked-out-live)",
      );
      expect(badge.className).toContain("emerald");
    });

    it("refreshes the branch badge when an agent turn completes (prompt-update done)", async () => {
      let promptHandler:
        | ((event: { payload: Record<string, unknown> }) => void)
        | undefined;
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        if (eventName === "prompt-update") {
          promptHandler = cb as (event: {
            payload: Record<string, unknown>;
          }) => void;
        }
        return () => {};
      });

      vi.mocked(api.getSessionGitBranch)
        .mockResolvedValueOnce("main")
        .mockResolvedValueOnce("feat/agent-created-branch");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const badge = await screen.findByTestId("session-git-branch-badge");
      expect(badge).toHaveTextContent("main");

      await act(async () => {
        promptHandler?.({
          payload: { session_id: baseSession.id, type: "done" },
        });
      });

      await waitFor(() => {
        expect(
          screen.getByTestId("session-git-branch-badge"),
        ).toHaveTextContent("feat/agent-created-branch");
      });
      expect(
        screen.getByTestId("session-git-branch-badge"),
      ).toHaveAttribute("title", "Branch: feat/agent-created-branch");
    });

    it("refreshes the branch badge after switching branches via checkoutProjectGitBranch", async () => {
      const user = userEvent.setup();
      vi.mocked(api.getProjectGitBranches).mockResolvedValue({
        currentBranch: "main",
        defaultBranch: "main",
        branches: ["main", "feat/switch-target"],
      });
      vi.mocked(api.checkoutProjectGitBranch).mockResolvedValue({
        currentBranch: "feat/switch-target",
        defaultBranch: "main",
        branches: ["main", "feat/switch-target"],
      });
      vi.mocked(api.getSessionGitBranch)
        .mockResolvedValueOnce("main")
        .mockResolvedValueOnce("feat/switch-target");

      render(
        <SessionView
          session={baseSession}
          projects={[
            {
              id: "p1",
              name: "Project",
              description: "",
              instructions: "",
              working_dir: "C:/repo",
              default_agent_connection_id: null,
              default_config_options: "{}",
              permission_policy: "ask",
              enabled_mcp_server_ids: "[]",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
          ]}
          onChangeSessionProject={vi.fn()}
          onBack={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("session-git-branch-badge"),
        ).toHaveTextContent("main");
      });

      const branchSelectTrigger = await screen.findByRole("button", {
        name: "Select git branch or worktree",
      });
      await user.click(branchSelectTrigger);

      const targetOption = await screen.findByRole("menuitemradio", {
        name: "feat/switch-target",
      });
      await user.click(targetOption);

      await waitFor(() => {
        expect(api.checkoutProjectGitBranch).toHaveBeenCalledWith(
          baseSession.project_id,
          "feat/switch-target",
        );
      });

      await waitFor(() => {
        expect(
          screen.getByTestId("session-git-branch-badge"),
        ).toHaveTextContent("feat/switch-target");
      });
    });

    it("ignores stale in-flight getSessionGitBranch responses after switching sessions", async () => {
      let resolveFirst!: (branch: string | null) => void;
      const firstPromise = new Promise<string | null>((resolve) => {
        resolveFirst = resolve;
      });
      const secondSession: Session = {
        ...baseSession,
        id: "s2",
        title: "Second session",
      };

      vi.mocked(api.getSessionGitBranch)
        .mockImplementationOnce(() => firstPromise)
        .mockResolvedValueOnce("feat/session-two");

      const { rerender } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );

      rerender(<SessionView session={secondSession} onBack={vi.fn()} />);

      await waitFor(() => {
        expect(
          screen.getByTestId("session-git-branch-badge"),
        ).toHaveTextContent("feat/session-two");
      });

      await act(async () => {
        resolveFirst("stale/session-one");
        await Promise.resolve();
      });

      expect(
        screen.getByTestId("session-git-branch-badge"),
      ).toHaveTextContent("feat/session-two");
    });

    it("shows the worktree branch badge in Simple Mode for a Teamwork session without expanding controls and avoids doubled tooltips (#92)", async () => {
      const teamworkSession: Session = {
        ...baseSession,
        id: "s-tw-simple-wt",
        title: "Teamwork: Implement issue #92",
        worktree_path: "C:/dev/helix-acp/.helix-worktrees/feat-issue-92-simple-mode-teamwork-branch-badge",
        worktree_branch: "feat/issue-92-simple-mode-teamwork-branch-badge",
      };
      vi.mocked(api.getSessionGitBranch).mockResolvedValueOnce(
        "feat/issue-92-simple-mode-teamwork-branch-badge",
      );
      vi.mocked(api.listTeamworkRunsForSession).mockResolvedValueOnce([
        {
          id: "run-92",
          session_id: teamworkSession.id,
          goal_prompt: "Show git branch badge in Simple Mode Teamwork header",
          status: "running",
          config_json: "{}",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);
      vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
        run: {
          id: "run-92",
          session_id: teamworkSession.id,
          goal_prompt: "Show git branch badge in Simple Mode Teamwork header",
          status: "running",
          config_json: "{}",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
        tasks: [],
        notes: [],
      });

      render(
        <SessionView
          session={teamworkSession}
          projectName="helix-acp"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onBack={vi.fn()}
        />,
      );

      const badge = await screen.findByTestId("session-git-branch-badge");
      expect(badge).toHaveTextContent(
        "feat/issue-92-simple-mode-teamwork-branch-badge",
      );
      expect(badge).toHaveAttribute("data-branch-kind", "worktree");
      expect(badge).toHaveAttribute(
        "title",
        "Worktree: C:/dev/helix-acp/.helix-worktrees/feat-issue-92-simple-mode-teamwork-branch-badge (feat/issue-92-simple-mode-teamwork-branch-badge)",
      );
      expect(badge.className).toContain("text-emerald-700");
      expect(badge.className).toContain("dark:text-emerald-400");
      expect(badge.className).toContain("truncate");
      // Single title on the outer badge only so AppTooltipLayer never produces doubled tooltips
      expect(badge.querySelectorAll("[title]")).toHaveLength(0);
      expect(
        screen.getByTestId("simple-expand-controls-toggle"),
      ).toHaveAttribute("aria-expanded", "false");
    });

    it("shows the repo branch badge in Simple Mode for a non-worktree Teamwork session (#92)", async () => {
      const teamworkRepoSession: Session = {
        ...baseSession,
        id: "s-tw-simple-repo",
        title: "Teamwork: Repo branch",
      };
      vi.mocked(api.getSessionGitBranch).mockResolvedValue("main");

      render(
        <SessionView
          session={teamworkRepoSession}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onBack={vi.fn()}
        />,
      );

      const badge = await screen.findByTestId("session-git-branch-badge");
      expect(badge).toHaveTextContent("main");
      expect(badge).toHaveAttribute("data-branch-kind", "repo");
      expect(badge).toHaveAttribute("title", "Branch: main");
      expect(badge.className).not.toContain("emerald");
      expect(badge.querySelectorAll("[title]")).toHaveLength(0);
    });

    it("omits the git branch badge gracefully in Simple Mode when a session has no branch or worktree (#92)", async () => {
      const noGitSession: Session = {
        ...baseSession,
        id: "s-tw-simple-nogit",
        title: "Teamwork: No git repo",
      };
      vi.mocked(api.getSessionGitBranch).mockResolvedValue(null);

      render(
        <SessionView
          session={noGitSession}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onBack={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.getSessionGitBranch).toHaveBeenCalledWith(noGitSession.id);
      });
      expect(
        screen.queryByTestId("session-git-branch-badge"),
      ).not.toBeInTheDocument();
    });

    it("shows the worktree branch badge in Simple Mode for a Teamwork child/worker session alongside the child banner (#92)", async () => {
      const workerSession: Session = {
        ...baseSession,
        id: "s-tw-worker-simple",
        title: "Worker: T2 Frontend",
        parent_session_id: "s-tw-parent",
        worktree_path: "C:/dev/helix-acp/.helix-worktrees/feat-worker-branch",
        worktree_branch: "feat/worker-branch",
      };
      vi.mocked(api.getSessionGitBranch).mockResolvedValue("feat/worker-branch");

      render(
        <SessionView
          session={workerSession}
          projectName="helix-acp"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onBack={vi.fn()}
        />,
      );

      const badge = await screen.findByTestId("session-git-branch-badge");
      expect(badge).toHaveTextContent("feat/worker-branch");
      expect(badge).toHaveAttribute("data-branch-kind", "worktree");
      expect(badge).toHaveAttribute(
        "title",
        "Worktree: C:/dev/helix-acp/.helix-worktrees/feat-worker-branch (feat/worker-branch)",
      );
      expect(
        screen.getByTestId("teamwork-child-session-banner"),
      ).toBeInTheDocument();
    });
  });

  describe("composer prompt history", () => {
    it("cycles through saved prompts with ArrowUp/ArrowDown and restores the unsent draft", async () => {
      addPromptHistoryEntry("older prompt");
      addPromptHistoryEntry("newest prompt");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "in-progress draft" } });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("newest prompt");

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("older prompt");

      // Clamps at oldest entry
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("older prompt");

      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("newest prompt");

      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("in-progress draft");
    });

    it("records sent prompts and suppresses slash popover while cycling recalled slash commands", async () => {
      addPromptHistoryEntry("before slash");
      addPromptHistoryEntry("/compact");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "freshly sent prompt" } });
      fireEvent.keyDown(textarea, { key: "Enter" });

      await waitFor(() => {
        expect(textarea.value).toBe("");
      });

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("freshly sent prompt");

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("/compact");

      // Pressing ArrowUp again should continue cycling history instead of getting trapped in slash menu
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("before slash");
    });

    it("respects multiline cursor boundaries for ArrowUp and ArrowDown", async () => {
      addPromptHistoryEntry("single prompt");
      addPromptHistoryEntry("line one\nline two");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      // Cursor on line 2 of a draft should NOT trigger history on ArrowUp
      fireEvent.change(textarea, { target: { value: "draft line 1\ndraft line 2" } });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("draft line 1\ndraft line 2");

      // Moving cursor to line 1 triggers history and places cursor on first line of recalled prompt
      textarea.setSelectionRange(0, 0);
      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("line one\nline two");
      expect(textarea.selectionStart).toBe("line one".length);

      // Cursor is on first line of multiline recalled prompt, so ArrowDown should NOT exit prompt
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("line one\nline two");

      // Moving cursor to last line lets ArrowDown restore the draft
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(textarea.value).toBe("draft line 1\ndraft line 2");
    });

    it("does not hijack ArrowUp when slash autocomplete popover is open", async () => {
      addPromptHistoryEntry("previous prompt");

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByPlaceholderText(
        "Type a message...",
      )) as HTMLTextAreaElement;

      fireEvent.change(textarea, { target: { value: "/" } });
      textarea.setSelectionRange(1, 1);

      fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(textarea.value).toBe("/");
    });
  });

  describe("Sent quote pill badges", () => {
    it("renders single and multiple quotes as compact pills with hover/click preview while preserving user text and plain > markdown", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "u-multi-quote",
          session_id: "s1",
          role: "user",
          content: encodeChatBadgesForMessage(
            {
              quotes: [
                { text: "First quoted line\nSecond detail line" },
                { text: "Another quoted response" },
              ],
            },
            "Please compare these two points.",
          ),
          created_at: "2026-01-01T00:00:01Z",
        },
        {
          id: "u-plain-markdown",
          session_id: "s1",
          role: "user",
          content: "> Manual markdown blockquote\n\nKeep this untouched.",
          created_at: "2026-01-01T00:00:02Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const quoteBadges = await screen.findAllByTestId("sent-quote-badge");
      expect(quoteBadges).toHaveLength(2);
      expect(quoteBadges[0]).toHaveTextContent("First quoted line");
      expect(quoteBadges[0]).not.toHaveTextContent("Second detail line");
      expect(quoteBadges[0]).not.toHaveAttribute("title");
      expect(quoteBadges[1]).toHaveTextContent("Another quoted response");
      expect(
        screen.getByText("Please compare these two points."),
      ).toBeInTheDocument();
      // Raw leading > block from plain user message must not be converted to a pill
      expect(
        screen.getByText(/Manual markdown blockquote/),
      ).toBeInTheDocument();

      // Clicking a quote pill opens the full multi-line quoted text popover
      await user.click(quoteBadges[0]);
      const popover = screen.getByTestId("sent-quote-popover");
      expect(popover).toHaveTextContent("First quoted line");
      expect(popover).toHaveTextContent("Second detail line");

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("sent-quote-popover")).toBeNull();
    });

    it("serializes quoted messages into badge metadata for display while sending full > quote blocks to the agent", async () => {
      const user = userEvent.setup();
      vi.mocked(api.listAgentConnections).mockResolvedValue([
        {
          id: "a1",
          name: "Agent 1",
          transport: "stdio",
          config: "{}",
          is_default: true,
          default_config_options: "{}",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);
      const storedMessages: Array<{
        id: string;
        session_id: string;
        role: string;
        content: string;
        created_at: string;
      }> = [
        {
          id: "a-msg-1",
          session_id: "s1",
          role: "assistant",
          content: "Line A\nLine B",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "a-msg-2",
          session_id: "s1",
          role: "assistant",
          content: "Second answer",
          created_at: "2026-01-01T00:00:01Z",
        },
      ];
      vi.mocked(api.listMessagesForSession).mockImplementation(async () => [
        ...storedMessages,
      ]);
      vi.mocked(api.createMessage).mockImplementation(async (_sid, role, content) => {
        const created = {
          id: "u-sent-quotes",
          session_id: "s1",
          role,
          content,
          created_at: "2026-01-01T00:00:02Z",
        };
        storedMessages.push(created);
        return created;
      });
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

      render(
        <SessionView
          session={{ ...baseSession, agent_connection_id: "a1" }}
          onBack={vi.fn()}
        />,
      );

      const quoteButtons = await screen.findAllByRole("button", {
        name: "Quote message",
      });
      await user.click(quoteButtons[0]);
      await user.click(quoteButtons[1]);

      const input = screen.getByPlaceholderText("Type a message...");
      await user.type(input, "Explain both");
      await user.click(screen.getByRole("button", { name: "Send" }));

      const expectedPersisted = encodeChatBadgesForMessage(
        {
          quotes: [{ text: "Line A\nLine B" }, { text: "Second answer" }],
        },
        "Explain both",
      );

      await waitFor(() => {
        expect(api.createMessage).toHaveBeenCalledWith(
          "s1",
          "user",
          expectedPersisted,
        );
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "s1",
          "> Line A\n> Line B\n\n> Second answer\n\nExplain both",
          undefined,
        );
      });

      const sentBadges = await screen.findAllByTestId("sent-quote-badge");
      expect(sentBadges).toHaveLength(2);
      expect(sentBadges[0]).toHaveTextContent("Line A");
      expect(sentBadges[1]).toHaveTextContent("Second answer");
    });

    it("supports quote-only messages, hover preview, coexistence with skill badges, and leaves normal messages without quotes untouched", async () => {
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "u-normal",
          session_id: "s1",
          role: "user",
          content: "Just a regular message without quotes.",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "u-quote-only",
          session_id: "s1",
          role: "user",
          content: encodeChatBadgesForMessage(
            {
              quotes: [{ text: "Quoted-only line 1\nQuoted-only line 2" }],
            },
            "",
          ),
          created_at: "2026-01-01T00:00:01Z",
        },
        {
          id: "u-skill-and-quote",
          session_id: "s1",
          role: "user",
          content: encodeChatBadgesForMessage(
            {
              skill: { name: "review", description: "Code review" },
              quotes: [{ text: "Snippet alongside skill" }],
            },
            "Check this with review skill",
          ),
          created_at: "2026-01-01T00:00:02Z",
        },
      ]);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      expect(
        await screen.findByText("Just a regular message without quotes."),
      ).toBeInTheDocument();
      expect(
        screen.getByText("Check this with review skill"),
      ).toBeInTheDocument();
      expect(screen.getByText("$review")).toBeInTheDocument();

      const badges = screen.getAllByTestId("sent-quote-badge");
      expect(badges).toHaveLength(2);
      expect(badges[0]).toHaveTextContent("Quoted-only line 1");
      expect(badges[1]).toHaveTextContent("Snippet alongside skill");

      // Hover opens full multi-line quoted text preview
      fireEvent.mouseEnter(badges[0]);
      const popover = screen.getByTestId("sent-quote-popover");
      expect(popover).toHaveTextContent("Quoted-only line 1");
      expect(popover).toHaveTextContent("Quoted-only line 2");
    });
  });

  describe("interactive question cards Markdown rendering", () => {
    it("renders Markdown in standard chat ask_question pending and answered cards and isolates option link clicks", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

      try {
        const answeredCmd = JSON.stringify({
          questions: [
            {
              question: "Use **strict** mode in `tsconfig.json`?",
              is_multi_select: false,
              options: ["(Recommended) Yes, enable `strict`", "No, *relaxed* checks"],
            },
          ],
        });

        const pendingCmd = JSON.stringify({
          questions: [
            {
              question: [
                "Select a **test** *runner* for `frontend`:",
                "Review [Testing Guide](https://example.com/testing).",
                "",
                "- Fast **jsdom** execution",
                "- Native TypeScript support",
                "",
                "1. Unit tests",
                "2. Component tests",
              ].join("\n"),
              is_multi_select: false,
              options: [
                "(Recommended) **Vitest** with `happy-dom` ([docs](https://example.com/vitest))",
                "*Jest* legacy setup",
              ],
            },
          ],
        });

        vi.mocked(api.listMessagesForSession).mockResolvedValue([
          {
            id: "m-q1",
            session_id: "s1",
            role: "tool",
            content: JSON.stringify({
              toolCallId: "tc-ask-1",
              name: "ask_question",
              title: "Run ask_question",
              status: "completed",
              command: answeredCmd,
            }),
            created_at: "2026-01-01T00:00:01Z",
          },
          {
            id: "m-u1",
            session_id: "s1",
            role: "user",
            content: "(Recommended) Yes, enable `strict`",
            created_at: "2026-01-01T00:00:02Z",
          },
          {
            id: "m-q2",
            session_id: "s1",
            role: "tool",
            content: JSON.stringify({
              toolCallId: "tc-ask-2",
              name: "ask_question",
              title: "Run ask_question",
              status: "in_progress",
              command: pendingCmd,
            }),
            created_at: "2026-01-01T00:00:03Z",
          },
        ]);

        const { container } = render(
          <SessionView session={baseSession} onBack={vi.fn()} />,
        );

        // Answered question card Markdown
        await waitFor(() => {
          expect(screen.getByTestId("answered-question-card")).toBeInTheDocument();
        });
        expect(screen.getByText("tsconfig.json").tagName).toBe("CODE");

        // Pending question card rich Markdown
        expect(screen.getByText("test").tagName).toBe("STRONG");
        expect(screen.getByText("runner").tagName).toBe("EM");
        expect(screen.getByText("frontend").tagName).toBe("CODE");
        expect(screen.getByRole("link", { name: "Testing Guide" })).toHaveAttribute(
          "href",
          "https://example.com/testing",
        );
        expect(container.querySelectorAll("ul li").length).toBeGreaterThanOrEqual(2);
        expect(container.querySelectorAll("ol li").length).toBeGreaterThanOrEqual(2);

        // Option inline Markdown + safe link click does not toggle option
        expect(screen.getByText("Vitest").tagName).toBe("STRONG");
        expect(screen.getByText("happy-dom").tagName).toBe("CODE");
        expect(screen.getByText("Jest").tagName).toBe("EM");

        const submitBtn = screen.getByRole("button", { name: "Submit answer" });
        expect(submitBtn).toBeDisabled();

        fireEvent.click(screen.getByRole("link", { name: "docs" }));
        const vitestBtn = screen.getByRole("button", { name: /Vitest/i });
        expect(vitestBtn).toHaveAttribute("aria-pressed", "false");
        expect(submitBtn).toBeDisabled();
      } finally {
        openSpy.mockRestore();
      }
    });
  });

  describe("Captain subagent composer chip and TTL cleanup", () => {
    it("hides the 'N subagents' composer chip in Captain sessions while rendering it in standard sessions", async () => {
      const nowIso = new Date().toISOString();
      const subagentMessages: Message[] = [
        {
          id: "m-sub-1",
          session_id: "s1",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-recent-1",
            title: "Image Generator",
            status: "completed",
          }),
          created_at: nowIso,
        },
        {
          id: "m-sub-2",
          session_id: "s1",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-running-1",
            title: "Research Worker",
            status: "running",
          }),
          created_at: nowIso,
        },
      ];

      vi.mocked(api.listMessagesForSession).mockResolvedValue(subagentMessages);

      // Standard non-Captain session: composer chip MUST be visible
      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: /2 subagents/i }),
        ).toBeInTheDocument();
      });
      unmount();

      // Captain session: composer chip MUST be hidden
      const captainSession: Session = {
        ...baseSession,
        id: "captain-sub-1",
        title: "Captain",
        session_kind: "captain",
      };
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        subagentMessages.map((m) => ({ ...m, session_id: captainSession.id })),
      );

      render(<SessionView session={captainSession} onBack={vi.fn()} />);
      await screen.findByTestId("session-captain-badge");
      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith(
          captainSession.id,
        );
      });
      expect(
        screen.queryByRole("button", { name: /\d+\s+subagent/i }),
      ).not.toBeInTheDocument();
    });

    it("prunes expired completed subagents in Captain sessions but retains them in standard sessions", async () => {
      const expiredIso = new Date(Date.now() - 45 * 60 * 1000).toISOString();
      const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();

      const mixedSubagentMessages: Message[] = [
        {
          id: "m-sub-old",
          session_id: "s-old",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-old-1",
            title: "Stale Worker",
            status: "completed",
          }),
          created_at: expiredIso,
        },
        {
          id: "m-sub-recent",
          session_id: "s-old",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-recent-2",
            title: "Fresh Worker",
            status: "completed",
          }),
          created_at: recentIso,
        },
      ];

      // Standard session keeps both old and recent completed subagents (2 subagents)
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        mixedSubagentMessages.map((m) => ({ ...m, session_id: baseSession.id })),
      );
      const { unmount } = render(
        <SessionView session={baseSession} onBack={vi.fn()} />,
      );
      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: /2 subagents/i }),
        ).toBeInTheDocument();
      });
      unmount();

      // Captain session prunes the 45-minute-old completed subagent, keeping only Fresh Worker
      const captainSession: Session = {
        ...baseSession,
        id: "captain-prune-1",
        title: "Captain",
        session_kind: "captain",
      };
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        mixedSubagentMessages.map((m) => ({
          ...m,
          session_id: captainSession.id,
        })),
      );

      render(<SessionView session={captainSession} onBack={vi.fn()} />);
      await screen.findByTestId("session-captain-badge");
      await waitFor(() => {
        expect(api.listMessagesForSession).toHaveBeenCalledWith(
          captainSession.id,
        );
      });

      // Open the inspector/tools drawer to verify only the non-expired subagent remains
      const toolsToggle = screen.getByRole("button", {
        name: "Toggle side panel",
      });
      fireEvent.click(toolsToggle);

      await waitFor(() => {
        expect(screen.getByText("Fresh Worker")).toBeInTheDocument();
      });
      expect(screen.queryByText("Stale Worker")).not.toBeInTheDocument();
    });

    it("renders Teamwork toggle + Team Preset picker in Captain composer (even in Simple Mode), passes executionPreference cleanly, and auto-resets after send", async () => {
      const user = userEvent.setup();
      const savedPreset = {
        id: "preset-fullstack",
        name: "Full-Stack Squad",
        description: "Frontend + Backend + QA",
        roles_json: JSON.stringify([
          { role: "planner", label: "Planner", enabled: true },
          { role: "implementer", label: "Implementer", enabled: true },
          { role: "tester", label: "Tester", enabled: true },
        ]),
        max_parallel_workers: 3,
        max_retries: 4,
        auto_run_plan: true,
        auto_approve_workers: true,
        is_default: false,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      };

      vi.mocked(api.listTeamPresets).mockResolvedValue([savedPreset]);
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);
      vi.mocked(api.startTeamworkRun).mockClear();

      const captainSession: Session = {
        ...baseSession,
        id: "captain-tw-1",
        project_id: null,
        title: "Workspace Captain",
        session_kind: "captain",
      };

      render(
        <SessionView
          session={captainSession}
          onBack={vi.fn()}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        />,
      );

      await screen.findByTestId("session-captain-badge");

      // Teamwork toggle is rendered in Captain composer even in Simple Mode, defaulting to Off
      const toggle = screen.getByRole("switch", {
        name: /enable agent teamwork/i,
      });
      expect(toggle).toHaveAttribute("aria-checked", "false");

      // Toggle Teamwork On -> defaults to Auto, does NOT show local Execution Graph tab bar
      await user.click(toggle);
      expect(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        screen.queryByRole("tablist", { name: "Session views" }),
      ).not.toBeInTheDocument();

      const presetTrigger = screen.getByRole("button", {
        name: /configure team setup/i,
      });
      expect(presetTrigger).toHaveTextContent("Auto");

      // Send a message with default Teamwork (Auto, no preset selected)
      const textarea = screen.getByPlaceholderText(
        /describe a goal for captain to run with agent teamwork/i,
      );
      fireEvent.change(textarea, {
        target: { value: "Build the billing dashboard" },
      });
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-tw-1",
          "Build the billing dashboard",
          undefined,
          {
            requestTeamwork: true,
            teamPresetId: null,
            teamPresetName: null,
          },
        );
      });
      // Must NOT launch a local Teamwork run on the Captain session itself
      expect(api.startTeamworkRun).not.toHaveBeenCalled();
      // User's persisted visible chat message stays 100% clean
      expect(api.createMessage).toHaveBeenCalledWith(
        "captain-tw-1",
        "user",
        "Build the billing dashboard",
      );
      // Auto-resets back to Off after send
      await waitFor(() => {
        expect(
          screen.getByRole("switch", { name: /enable agent teamwork/i }),
        ).toHaveAttribute("aria-checked", "false");
      });

      // Now toggle On again, pick a specific saved Team Preset, and verify menu hides local-only setup items
      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      const menu = screen.getByRole("menu", { name: "Team preset menu" });
      expect(
        within(menu).queryByRole("menuitem", {
          name: /edit team & guardrails/i,
        }),
      ).not.toBeInTheDocument();
      expect(
        within(menu).getByRole("menuitem", { name: /create new team/i }),
      ).toBeInTheDocument();

      await user.click(
        within(menu).getByRole("menuitem", { name: /Full-Stack Squad/i }),
      );
      expect(
        screen.getByRole("button", { name: /configure team setup/i }),
      ).toHaveTextContent("Full-Stack Squad");

      fireEvent.change(textarea, {
        target: { value: "Refactor auth middleware" },
      });
      await user.click(screen.getByRole("button", { name: /^send$/i }));

      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-tw-1",
          "Refactor auth middleware",
          undefined,
          {
            requestTeamwork: true,
            teamPresetId: "preset-fullstack",
            teamPresetName: "Full-Stack Squad",
          },
        );
      });
      expect(api.startTeamworkRun).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(
          screen.getByRole("switch", { name: /enable agent teamwork/i }),
        ).toHaveAttribute("aria-checked", "false");
      });

      // Next quick message sends normally without executionPreference
      fireEvent.change(textarea, { target: { value: "Status check?" } });
      await user.click(screen.getByRole("button", { name: /^send$/i }));
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledWith(
          "captain-tw-1",
          "Status check?",
          undefined,
        );
      });
    });

    it("opens TeamPresetModal from Captain Teamwork picker, auto-selects created preset, preserves draft, and supports editing presets", async () => {
      const user = userEvent.setup();
      const captainSession: Session = {
        ...baseSession,
        id: "captain-tw-modal-1",
        title: "Captain",
        session_kind: "captain",
      };
      const existingPreset = {
        id: "preset-existing",
        name: "Core Squad",
        description: "Existing preset",
        project_id: "p1",
        roles_json: JSON.stringify([
          {
            role: "planner",
            label: "Planner",
            agentConnectionId: "a1",
            configOptions: {},
            instructions: "Plan it",
          },
        ]),
        max_parallel_workers: 3,
        max_retries: 5,
        auto_run_plan: false,
        auto_approve_workers: true,
        auto_merge_worktrees: true,
        is_default: false,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      };
      const createdPreset = {
        ...existingPreset,
        id: "preset-created-captain",
        name: "Captain Strike Team",
        description: "Fast parallel team",
      };
      const updatedPreset = {
        ...existingPreset,
        name: "Core Squad Renamed",
      };

      vi.mocked(api.listTeamPresets).mockResolvedValue([existingPreset]);
      vi.mocked(api.createTeamPreset).mockResolvedValue(createdPreset);
      vi.mocked(api.updateTeamPreset).mockResolvedValue(updatedPreset);

      render(<SessionView session={captainSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByRole(
        "textbox",
      )) as HTMLTextAreaElement;
      fireEvent.change(textarea, {
        target: { value: "Keep this Captain draft intact!" },
      });

      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      const menu = screen.getByRole("menu", { name: "Team preset menu" });
      await user.click(
        within(menu).getByRole("menuitem", { name: /create new team/i }),
      );

      const dialog = screen.getByRole("dialog", {
        name: /create team preset/i,
      });
      await user.type(
        within(dialog).getByLabelText(/team name/i),
        "Captain Strike Team",
      );
      await user.click(
        within(dialog).getByRole("button", { name: /save & select/i }),
      );

      await waitFor(() => {
        expect(api.createTeamPreset).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      // Auto-selected, Teamwork stays ON, and draft text is untouched
      expect(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        screen.getByRole("button", { name: /configure team setup/i }),
      ).toHaveTextContent("Captain Strike Team");
      expect(textarea.value).toBe("Keep this Captain draft intact!");

      // Quick-edit existing preset from picker
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /edit core squad/i }),
      );
      const editDialog = screen.getByRole("dialog", {
        name: /edit team preset/i,
      });
      const editNameInput = within(editDialog).getByLabelText(/team name/i);
      await user.clear(editNameInput);
      await user.type(editNameInput, "Core Squad Renamed");
      await user.click(
        within(editDialog).getByRole("button", { name: /save changes/i }),
      );

      await waitFor(() => {
        expect(api.updateTeamPreset).toHaveBeenCalledWith(
          "preset-existing",
          expect.objectContaining({ name: "Core Squad Renamed" }),
        );
      });
      expect(textarea.value).toBe("Keep this Captain draft intact!");
    });

    it("opens TeamPresetModal from normal chat Teamwork picker, auto-selects created preset, and preserves draft", async () => {
      const user = userEvent.setup();
      const createdPreset = {
        id: "preset-normal-1",
        name: "Normal Chat Squad",
        description: "Custom team",
        project_id: "p1",
        roles_json: JSON.stringify([
          {
            role: "planner",
            label: "Planner",
            agentConnectionId: "a1",
            configOptions: {},
            instructions: "Plan",
          },
        ]),
        max_parallel_workers: 3,
        max_retries: 10,
        auto_run_plan: false,
        auto_approve_workers: true,
        auto_merge_worktrees: true,
        is_default: false,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      };

      vi.mocked(api.listTeamPresets).mockResolvedValue([]);
      vi.mocked(api.createTeamPreset).mockResolvedValue(createdPreset);

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const textarea = (await screen.findByRole(
        "textbox",
      )) as HTMLTextAreaElement;
      fireEvent.change(textarea, {
        target: { value: "Preserve my normal chat draft" },
      });

      await user.click(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      );
      await user.click(
        screen.getByRole("button", { name: /configure team setup/i }),
      );
      const menu = screen.getByRole("menu", { name: "Team preset menu" });
      await user.click(
        within(menu).getByRole("menuitem", { name: /create new team/i }),
      );

      const dialog = screen.getByRole("dialog", {
        name: /create team preset/i,
      });
      await user.type(
        within(dialog).getByLabelText(/team name/i),
        "Normal Chat Squad",
      );
      await user.click(
        within(dialog).getByRole("button", { name: /save & select/i }),
      );

      await waitFor(() => {
        expect(api.createTeamPreset).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        screen.getByRole("switch", { name: /enable agent teamwork/i }),
      ).toHaveAttribute("aria-checked", "true");
      expect(
        screen.getByRole("button", { name: /configure team setup/i }),
      ).toHaveTextContent("Normal Chat Squad");
      expect(textarea.value).toBe("Preserve my normal chat draft");
    });

    it("keeps normal non-Captain Teamwork launch behavior unchanged when Teamwork toggle is enabled", async () => {
      const user = userEvent.setup();
      vi.mocked(api.startTeamworkRun).mockClear();
      vi.mocked(api.sendPrompt).mockClear();
      vi.mocked(api.startTeamworkRun).mockResolvedValueOnce({
        id: "tw-normal-1",
        session_id: baseSession.id,
        preset_id: null,
        goal_prompt: "Implement dark mode",
        status: "planning",
        config_json: "{}",
        error: null,
        created_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      const toggle = await screen.findByRole("switch", {
        name: /enable agent teamwork/i,
      });
      await user.click(toggle);

      // Normal session still shows local Execution Graph tab strip and Launch Team button
      expect(
        screen.getByRole("tablist", { name: "Session views" }),
      ).toBeInTheDocument();

      const textarea = screen.getByPlaceholderText(
        /describe a complex task for the team/i,
      );
      fireEvent.change(textarea, {
        target: { value: "Implement dark mode" },
      });
      await user.click(screen.getByRole("button", { name: /launch team/i }));

      await waitFor(() => {
        expect(api.startTeamworkRun).toHaveBeenCalledTimes(1);
      });
      expect(api.sendPrompt).not.toHaveBeenCalled();
    });
  });

  describe("composer Clear message button", () => {
    const originalMatchMedia = window.matchMedia;

    function mockMobileViewport(matches: boolean) {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("767px") ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    }

    beforeEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it("is hidden when empty, reveals when typing, and clears text, draft, and refocuses on desktop", async () => {
      mockMobileViewport(false);
      try {
        const user = userEvent.setup();
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();

        await user.type(textarea, "Dictated voice draft to discard");
        expect(textarea).toHaveValue("Dictated voice draft to discard");
        expect(getSessionDraft(baseSession.id)).toBe(
          "Dictated voice draft to discard",
        );

        const clearBtn = screen.getByRole("button", { name: "Clear message" });
        expect(clearBtn).toBeInTheDocument();
        expect(clearBtn).toHaveAttribute("title", "Clear message");

        await user.click(clearBtn);

        expect(textarea).toHaveValue("");
        expect(getSessionDraft(baseSession.id)).toBe("");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();
        expect(document.activeElement).toBe(textarea);
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("clears only text while keeping attached files intact", async () => {
      mockMobileViewport(false);
      try {
        const user = userEvent.setup();
        setSessionDraftAttachments(baseSession.id, [
          {
            kind: "image",
            name: "screenshot.png",
            mimeType: "image/png",
            data: "iVBORw0KGgo=",
            size: 1024,
          },
        ]);

        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        expect(await screen.findByText("screenshot.png")).toBeInTheDocument();

        await user.type(textarea, "Check this screenshot");
        const clearBtn = screen.getByRole("button", { name: "Clear message" });
        await user.click(clearBtn);

        expect(textarea).toHaveValue("");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();
        expect(screen.getByText("screenshot.png")).toBeInTheDocument();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("clears text on mobile without collapsing the expanded composer or refocusing the textarea", async () => {
      mockMobileViewport(true);
      try {
        render(<SessionView session={baseSession} onBack={vi.fn()} />);

        const textarea = await screen.findByPlaceholderText("Type a message...");
        const form = textarea.closest("form")!;

        fireEvent.change(textarea, {
          target: { value: "Mobile voice dictation text" },
        });
        expect(form).toHaveAttribute("data-composer-compact", "false");

        const clearBtn = screen.getByRole("button", { name: "Clear message" });
        fireEvent.click(clearBtn);

        expect(textarea).toHaveValue("");
        expect(
          screen.queryByRole("button", { name: "Clear message" }),
        ).not.toBeInTheDocument();
        expect(form).toHaveAttribute("data-composer-compact", "false");
        expect(document.activeElement).not.toBe(textarea);
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });
  });

  describe("Simple Mode drawer side panel regression (Bug 1)", () => {
    it("renders side panel as a container-scoped overlay with visible Back to Chat and closes cleanly when returning to chat or closing the last tab", async () => {
      const user = userEvent.setup();
      localStorage.setItem("helix_side_panel_width", "900");
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-file-link",
          session_id: "s1",
          role: "assistant",
          content: "Updated [App.tsx](file:///src/App.tsx) cleanly.",
          created_at: "2026-01-01T00:00:00Z",
        },
      ]);

      render(
        <SessionView
          session={baseSession}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          inDrawer={true}
          onBack={vi.fn()}
        />,
      );

      // Click a file link in the chat message to open the Files side panel
      const fileBtn = await screen.findByText("App.tsx");
      await user.click(fileBtn);

      const sidePanel = await screen.findByRole("complementary", {
        name: "Side panel",
      });
      expect(sidePanel).toHaveAttribute("data-overlay-panel", "true");
      expect(sidePanel.className).toContain("absolute");
      expect(sidePanel.className).toContain("inset-0");
      expect(sidePanel.className).toContain("max-w-full");

      // Visible Back to Chat button (not hidden behind md:hidden)
      const backBtn = within(sidePanel).getByRole("button", {
        name: "Back to chat",
      });
      expect(backBtn.className).not.toContain("md:hidden");
      expect(backBtn).toHaveTextContent("Back to Chat");

      // Header toggle button is visible in Simple Mode while side panel is open
      const headerToggle = screen.getByRole("button", {
        name: "Toggle side panel",
      });
      expect(headerToggle).toBeInTheDocument();

      // Clicking Back to Chat closes the side panel
      await user.click(backBtn);
      await waitFor(() => {
        expect(
          screen.queryByRole("complementary", { name: "Side panel" }),
        ).not.toBeInTheDocument();
      });

      // Re-open Files via file link, then close the Files tab via its X button:
      // in drawer/Simple Mode, closing the last tab returns to chat instead of stranding on launcher
      await user.click(fileBtn);
      const reopenedPanel = await screen.findByRole("complementary", {
        name: "Side panel",
      });
      const closeFilesTabBtn = within(reopenedPanel).getByRole("button", {
        name: "Close Files tab",
      });
      await user.click(closeFilesTabBtn);
      await waitFor(() => {
        expect(
          screen.queryByRole("complementary", { name: "Side panel" }),
        ).not.toBeInTheDocument();
      });
    });
  });
});
