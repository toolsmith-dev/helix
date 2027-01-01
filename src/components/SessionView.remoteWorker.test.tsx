import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import { clearAllSessionDrafts } from "../utils/sessionDrafts";
import { clearAllSessionScrollStates } from "../utils/sessionScrollState";
import { clearAllSessionSidePanelStates } from "../utils/sessionSidePanelState";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import {
  clearPendingMessages,
  enqueuePendingMessage,
} from "../utils/pendingMessages";
import type { Session, SessionConfigOption, WorkerNode } from "../types";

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
  browseRemoteWorkerDirectory: vi.fn().mockResolvedValue({
    path: "/home/dev",
    parentPath: "/home",
    entries: [],
  }),
  browserBack: vi.fn(),
  browserClickAt: vi.fn(),
  browserClose: vi.fn(),
  browserForward: vi.fn(),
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
  browserManualLogin: vi.fn(),
  browserOpen: vi.fn(),
  browserPickElement: vi.fn(),
  browserPopoutWindow: vi.fn(),
  browserReload: vi.fn(),
  browserScreenshot: vi.fn(),
  browserScroll: vi.fn(),
  browserSendKey: vi.fn(),
  cancelPrompt: vi.fn(),
  cancelTeamworkRun: vi.fn(),
  cancelCaptainWakeup: vi.fn().mockResolvedValue(undefined),
  clearCompletedCaptainWorkstreams: vi.fn().mockResolvedValue(0),
  dismissCaptainWorkstream: vi.fn().mockResolvedValue(undefined),
  getCaptainLiveState: vi.fn().mockResolvedValue(null),
  listCaptainPlans: vi.fn().mockResolvedValue([]),
  listCaptainWakeups: vi.fn().mockResolvedValue([]),
  listCaptainWorkstreams: vi.fn().mockResolvedValue([]),
  listNotifications: vi.fn().mockResolvedValue([]),
  restoreCaptainWorkstream: vi.fn().mockResolvedValue(undefined),
  clearSessionLogs: vi.fn().mockResolvedValue(undefined),
  checkAgentSupportsMcpHttp: vi.fn().mockResolvedValue(true),
  checkSessionAgentAuth: vi.fn().mockResolvedValue(false),
  checkoutProjectGitBranch: vi.fn(),
  commitSessionChanges: vi.fn(),
  connectAcpSession: vi.fn().mockResolvedValue([]),
  createMessage: vi.fn(),
  createPullRequest: vi.fn(),
  createSessionWorktree: vi.fn(),
  createTeamPreset: vi.fn(),
  createWorktreeCheckpoint: vi.fn(),
  deleteTeamPreset: vi.fn(),
  deleteTeamworkTask: vi.fn(),
  forkSession: vi.fn(),
  generateCommitMessage: vi.fn(),
  generateSessionHandoffSummary: vi.fn(),
  generateTeamPreset: vi.fn(),
  getAgentProviderQuota: vi.fn().mockResolvedValue(null),
  getAttachmentData: vi.fn().mockResolvedValue(null),
  getAttachmentRemoteUrl: vi.fn().mockReturnValue(null),
  getIssue: vi.fn(),
  getProject: vi.fn().mockResolvedValue(null),
  getProjectGitBranches: vi.fn().mockResolvedValue({
    currentBranch: null,
    defaultBranch: null,
    branches: [],
  }),
  getProjectSourceControl: vi.fn().mockResolvedValue(null),
  getPullRequest: vi.fn(),
  getPullRequestCheckFeedback: vi.fn(),
  getPullRequestReviewThreads: vi.fn(),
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
  getSessionLiveState: vi.fn().mockResolvedValue(null),
  getSessionStats: vi.fn().mockResolvedValue(null),
  getTeamworkRunSnapshot: vi.fn(),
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
  getWorktreeConfig: vi.fn().mockResolvedValue(null),
  handoffSessionWorker: vi.fn(),
  importAcpSession: vi.fn(),
  linkSessionSourceControlItem: vi.fn(),
  listAgentAcpSessions: vi.fn().mockResolvedValue([]),
  listAgentConnections: vi.fn().mockResolvedValue([]),
  listAgentSkills: vi.fn().mockResolvedValue([]),
  listChatMacros: vi.fn().mockResolvedValue([]),
  listIssues: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  listMcpServers: vi.fn().mockResolvedValue([]),
  listMessagesForSession: vi.fn().mockResolvedValue([]),
  listProjectNodeMappings: vi.fn().mockResolvedValue([]),
  listPullRequests: vi.fn().mockResolvedValue({ items: [], hasMore: false }),
  listRemoteDelegations: vi.fn().mockResolvedValue([]),
  listSessionAvailableCommands: vi.fn().mockResolvedValue([]),
  listSessionSourceControlLinks: vi.fn().mockResolvedValue([]),
  listSessionWorkspaceDirectory: vi.fn().mockResolvedValue([]),
  listSessionWorkspaceFiles: vi.fn().mockResolvedValue([]),
  listTeamPresets: vi.fn().mockResolvedValue([]),
  listTeamworkRunsForSession: vi.fn().mockResolvedValue([]),
  listWorkflows: vi.fn().mockResolvedValue([]),
  listWorkerNodes: vi.fn().mockResolvedValue([]),
  listWorktreeCheckpoints: vi.fn().mockResolvedValue([]),
  mergeTeamworkTaskWorktree: vi.fn(),
  nativeBrowserClose: vi.fn().mockResolvedValue(undefined),
  nativeBrowserGetUrl: vi.fn().mockResolvedValue(null),
  nativeBrowserHide: vi.fn().mockResolvedValue(undefined),
  nativeBrowserNav: vi.fn().mockResolvedValue(undefined),
  nativeBrowserOpen: vi.fn().mockResolvedValue(undefined),
  nativeBrowserSetBounds: vi.fn().mockResolvedValue(undefined),
  probeAgentConfigOptions: vi.fn().mockResolvedValue([]),
  probeWorkerAgentConfigOptions: vi.fn().mockResolvedValue([]),
  probeWorkerNode: vi.fn(),
  pushSessionGitBranch: vi.fn(),
  readSessionWorkspaceFile: vi.fn(),
  readSwarmMembers: vi.fn().mockResolvedValue([]),
  refineTeamworkPlan: vi.fn(),
  respondPermission: vi.fn(),
  resumeTeamworkRun: vi.fn(),
  retainMemory: vi.fn(),
  retryTeamworkTask: vi.fn(),
  revertDiffFile: vi.fn(),
  revertDiffHunk: vi.fn(),
  runWorktreeSetupHooks: vi.fn(),
  sendPrompt: vi.fn(),
  sessionSupportsImages: vi.fn().mockResolvedValue(true),
  setSessionConfigOption: vi.fn(),
  setWorktreeRepoTrust: vi.fn(),
  skipTeamworkTask: vi.fn(),
  startTeamworkRun: vi.fn(),
  startWorkflowRun: vi.fn(),
  switchSessionContext: vi.fn(),
  updateSessionAgent: vi.fn(),
  updateSessionMcpServers: vi.fn(),
  updateSessionTitle: vi.fn(),
  updateTeamPreset: vi.fn(),
  updateTeamworkRunConfig: vi.fn(),
  updateTeamworkTask: vi.fn(),
  uploadAttachmentFile: vi.fn(),
  upsertTeamworkTask: vi.fn(),
}));

const linuxWorkerNode: WorkerNode = {
  id: "wn-linux-1",
  name: "Linux Dev Box",
  kind: "remote_helix",
  url: "https://linux.dev.internal:8443",
  hasToken: true,
  os: "linux",
  arch: "x86_64",
  labels: ["linux", "gpu"],
  configJson: "{}",
  enabled: true,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const remoteBoundSession: Session = {
  id: "sess-remote-1",
  project_id: "proj-1",
  title: "Remote Linux Chat",
  agent_connection_id: null,
  acp_session_id: null,
  worker_node_id: "wn-linux-1",
  remote_session_id: "remote-sess-999",
  remote_working_dir: "/home/dev/helix-acp",
  remote_sync_mode: "existing_path",
  remote_agent_connection_id: "remote-agent-1",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const remoteModelOptions: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "claude-sonnet-4",
    options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }],
  },
];

describe("SessionView remote-bound worker indicators, handoff, Teamwork, and Stop/Send-now fixes", () => {
  let eventHandlers: Record<string, Array<(event: { payload: unknown }) => void>>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearAllSessionDrafts();
    clearAllSessionScrollStates();
    clearAllSessionSidePanelStates();
    clearPendingMessages(remoteBoundSession.id);
    eventHandlers = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const name = String(eventName);
      eventHandlers[name] ??= [];
      eventHandlers[name].push(cb as (event: { payload: unknown }) => void);
      return () => {
        eventHandlers[name] = (eventHandlers[name] ?? []).filter(
          (fn) => fn !== cb,
        );
      };
    });
    vi.mocked(api.probeWorkerAgentConfigOptions)
      .mockReset()
      .mockResolvedValue([]);
    vi.mocked(api.setSessionConfigOption).mockReset();
    vi.mocked(api.listWorkerNodes).mockResolvedValue([linuxWorkerNode]);
    vi.mocked(api.probeWorkerNode).mockResolvedValue({
      node: linuxWorkerNode,
      online: true,
      capabilities: {
        os: "linux",
        arch: "x86_64",
        version: "0.9.0",
        gitAvailable: true,
        agents: [
          {
            id: "remote-agent-1",
            name: "Claude Code (Linux)",
            transport: "stdio",
            isDefault: true,
          },
        ],
      },
    });
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m1",
        session_id: remoteBoundSession.id,
        role: "user",
        content: "Hello remote worker",
        created_at: "2026-01-01T00:00:01Z",
      },
    ]);
  });

  const emitEvent = (name: string, payload: unknown) => {
    for (const cb of eventHandlers[name] ?? []) {
      cb({ payload });
    }
  };

  it("renders header Worker pill, details popover, composer remote banner, and hands off to Local", async () => {
    const user = userEvent.setup();
    const onSessionUpdated = vi.fn();
    vi.mocked(api.handoffSessionWorker).mockResolvedValue({
      ...remoteBoundSession,
      worker_node_id: null,
      remote_session_id: null,
      remote_working_dir: null,
      remote_sync_mode: null,
    });

    render(
      <SessionView
        session={remoteBoundSession}
        settings={DEFAULT_SETTINGS}
        onSessionUpdated={onSessionUpdated}
      />,
    );

    // Header Worker Pill
    const pill = await screen.findByTestId("session-worker-pill");
    await waitFor(() => {
      expect(pill).toHaveTextContent("Linux Dev Box");
      expect(pill).toHaveTextContent("Remote Helix");
    });

    await waitFor(() => {
      expect(screen.getByTestId("session-worker-reachability-dot")).toHaveAttribute(
        "data-status",
        "online",
      );
    });

    // Composer Remote Banner
    const banner = screen.getByTestId("composer-remote-worker-banner");
    expect(banner).toHaveTextContent("Connected to Linux Dev Box");
    expect(banner).toHaveTextContent("/home/dev/helix-acp");

    // Open popover and verify details
    await user.click(pill);
    const popover = await screen.findByTestId("session-worker-popover");
    expect(popover).toHaveTextContent("https://linux.dev.internal:8443");
    expect(popover).toHaveTextContent("/home/dev/helix-acp");
    expect(popover).toHaveTextContent("Existing folder (no sync)");
    expect(popover).toHaveTextContent("remote-sess-999");

    // Click Hand off to another worker -> modal defaults to Local (only other target)
    await user.click(screen.getByTestId("handoff-worker-btn"));
    const modal = await screen.findByTestId("handoff-worker-modal");
    expect(modal).toHaveTextContent("Hand off to another worker");

    await user.click(screen.getByTestId("confirm-handoff-worker-btn"));

    await waitFor(() => {
      expect(api.handoffSessionWorker).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: remoteBoundSession.id,
          targetWorkerNodeId: null,
          contextMode: "recent",
        }),
      );
    });
    expect(onSessionUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ worker_node_id: null }),
    );
  });

  it("starts remote-native Teamwork via /team on a remote-bound session and renders Remote Teamwork badge", async () => {
    const user = userEvent.setup();
    vi.mocked(api.startTeamworkRun).mockResolvedValue({
      id: "tw-run-1",
      session_id: remoteBoundSession.id,
      goal_prompt: "Build remote feature",
      status: "running",
      config_json: "{}",
      worker_node_id: "wn-linux-1",
      remote_run_id: "peer-run-42",
      remote_session_id: "remote-sess-999",
      created_at: "2026-01-01T00:01:00Z",
      updated_at: "2026-01-01T00:01:00Z",
    });

    render(
      <SessionView session={remoteBoundSession} settings={DEFAULT_SETTINGS} />,
    );

    const textarea = await screen.findByPlaceholderText(/message|ask|type/i);
    await user.type(textarea, "/team Build remote feature");
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(api.startTeamworkRun).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: remoteBoundSession.id,
          goalPrompt: "Build remote feature",
          workerNodeId: "wn-linux-1",
          remoteWorkingDir: "/home/dev/helix-acp",
          remoteSyncMode: "existing_path",
        }),
      );
    });

    expect(await screen.findByTestId("teamwork-remote-badge")).toHaveTextContent(
      "Remote Teamwork",
    );
  });

  it("surfaces remote cancelPrompt error on Stop (#36) and recovers stuck Working state", async () => {
    const user = userEvent.setup();
    vi.mocked(api.cancelPrompt).mockRejectedValueOnce(
      new Error("Remote worker unreachable during cancel"),
    );
    vi.mocked(api.getSessionLiveState).mockResolvedValue({
      sessionId: remoteBoundSession.id,
      startedAtMs: 0,
      isRunning: false,
      streamingText: "",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      compactions: [],
      pendingPermissions: [],
    });

    render(
      <SessionView
        session={remoteBoundSession}
        settings={DEFAULT_SETTINGS}
        initialIsLoading={true}
      />,
    );

    const stopBtn = await screen.findByRole("button", { name: /stop/i });
    await user.click(stopBtn);

    await waitFor(() => {
      expect(api.cancelPrompt).toHaveBeenCalledWith(remoteBoundSession.id);
    });

    expect(
      await screen.findByText(/Remote worker unreachable during cancel/i),
    ).toBeInTheDocument();

    // Stuck Working/Stop state should recover cleanly when backend reports not running
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /^stop$/i })).not.toBeInTheDocument();
    });
  });

  it("drains and sends prioritized pending message on 'Send now' (#34) once remote turn stops", async () => {
    const user = userEvent.setup();
    vi.mocked(api.cancelPrompt).mockResolvedValue(undefined);
    vi.mocked(api.getSessionLiveState).mockResolvedValue({
      sessionId: remoteBoundSession.id,
      startedAtMs: Date.now(),
      isRunning: true,
      streamingText: "Working on remote...",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      compactions: [],
      pendingPermissions: [],
    });
    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m2",
      session_id: remoteBoundSession.id,
      role: "user",
      content: "Urgent follow-up",
      created_at: "2026-01-01T00:02:00Z",
    });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    enqueuePendingMessage(remoteBoundSession.id, {
      text: "Urgent follow-up",
      attachments: [],
      quotedSnippets: [],
      browserComments: [],
      diffComments: [],
    });

    render(
      <SessionView
        session={remoteBoundSession}
        settings={DEFAULT_SETTINGS}
        initialIsLoading={true}
      />,
    );

    const sendNowBtn = await screen.findByTestId("pending-send-now-btn");
    await user.click(sendNowBtn);

    await waitFor(() => {
      expect(api.cancelPrompt).toHaveBeenCalledWith(remoteBoundSession.id);
    });
    expect(screen.getByText("Sending…")).toBeInTheDocument();

    // Simulate remote turn emitting stop event
    await act(async () => {
      emitEvent("prompt-update", {
        session_id: remoteBoundSession.id,
        type: "stop",
      });
    });

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledWith(
        remoteBoundSession.id,
        "Urgent follow-up",
        undefined,
      );
    });
  });

  it("recovers from failed remote cancelPrompt on 'Send now' (#34) without hanging in Sending...", async () => {
    const user = userEvent.setup();
    vi.mocked(api.cancelPrompt).mockRejectedValueOnce(
      new Error("Peer cancel_prompt failed: connection reset"),
    );
    vi.mocked(api.getSessionLiveState).mockResolvedValue({
      sessionId: remoteBoundSession.id,
      startedAtMs: 0,
      isRunning: false,
      streamingText: "",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      compactions: [],
      pendingPermissions: [],
    });

    enqueuePendingMessage(remoteBoundSession.id, {
      text: "Retry me later",
      attachments: [],
      quotedSnippets: [],
      browserComments: [],
      diffComments: [],
    });

    render(
      <SessionView
        session={remoteBoundSession}
        settings={DEFAULT_SETTINGS}
        initialIsLoading={true}
      />,
    );

    const sendNowBtn = await screen.findByTestId("pending-send-now-btn");
    await user.click(sendNowBtn);

    // Error is surfaced in PendingMessagesBar and button recovers from "Sending…" to "Send now"
    const pendingError = await screen.findByTestId("pending-cancel-error");
    expect(pendingError).toHaveTextContent(
      "Peer cancel_prompt failed: connection reset",
    );
    await waitFor(() => {
      expect(screen.queryByText("Sending…")).not.toBeInTheDocument();
      expect(screen.getByTestId("pending-send-now-btn")).toHaveTextContent(
        "Send now",
      );
    });
  });

  it("does not duplicate the submitted user prompt after switching tabs and returning on a remote worker (#48)", async () => {
    const user = userEvent.setup();
    const persistedMessages: Array<import("../types").Message> = [];
    let isRemoteTurnRunning = false;
    let resolveSendPrompt!: () => void;

    vi.mocked(api.listMessagesForSession).mockImplementation(async () => [
      ...persistedMessages,
    ]);
    vi.mocked(api.createMessage).mockImplementation(
      async (sessionId, role, content) => {
        const created: import("../types").Message = {
          id: `msg-${persistedMessages.length + 1}`,
          session_id: sessionId,
          role: role as import("../types").Message["role"],
          content,
          created_at: new Date().toISOString(),
        };
        persistedMessages.push(created);
        return created;
      },
    );
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          isRemoteTurnRunning = true;
          resolveSendPrompt = resolve;
        }),
    );
    vi.mocked(api.getSessionLiveState).mockImplementation(async () =>
      isRemoteTurnRunning
        ? {
            sessionId: remoteBoundSession.id,
            startedAtMs: Date.now(),
            isRunning: true,
            streamingText: "Inspecting remote Linux logs...",
            streamingThought: "",
            toolCalls: [],
            plan: [],
            subagents: [],
            compactions: [],
            pendingPermissions: [],
          }
        : null,
    );

    const firstMount = render(
      <SessionView session={remoteBoundSession} settings={DEFAULT_SETTINGS} />,
    );

    const textarea = await screen.findByPlaceholderText(/message|ask|type/i);
    await user.type(textarea, "Explain the Linux build failure");
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });

    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledTimes(1);
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    });
    expect(screen.getAllByText("Explain the Linux build failure")).toHaveLength(
      1,
    );

    // Simulate switching away to another tab while the remote turn is still running.
    firstMount.unmount();

    // Simulate switching back to the remote chat tab (remounts SessionView and re-hydrates).
    render(
      <SessionView session={remoteBoundSession} settings={DEFAULT_SETTINGS} />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("Inspecting remote Linux logs..."),
      ).toBeInTheDocument();
    });
    expect(screen.getAllByText("Explain the Linux build failure")).toHaveLength(
      1,
    );

    // Finish the remote turn (backend persists assistant message and emits stop).
    isRemoteTurnRunning = false;
    persistedMessages.push({
      id: `msg-${persistedMessages.length + 1}`,
      session_id: remoteBoundSession.id,
      role: "assistant",
      content: "The musl linker flag was missing.",
      created_at: new Date().toISOString(),
    });
    await act(async () => {
      resolveSendPrompt();
      emitEvent("prompt-update", {
        session_id: remoteBoundSession.id,
        type: "stop",
      });
    });

    await waitFor(() => {
      expect(
        screen.getByText("The musl linker flag was missing."),
      ).toBeInTheDocument();
    });
    expect(screen.getAllByText("Explain the Linux build failure")).toHaveLength(
      1,
    );
  });

  it("auto-selects the remote worker default agent and displays its models for a session without remote_agent_connection_id", async () => {
    const user = userEvent.setup();
    const session: Session = {
      ...remoteBoundSession,
      id: "sess-remote-default-agent",
      remote_agent_connection_id: null,
    };
    vi.mocked(api.probeWorkerAgentConfigOptions).mockResolvedValue(
      remoteModelOptions,
    );

    render(<SessionView session={session} settings={DEFAULT_SETTINGS} />);

    await screen.findByTestId("session-worker-pill");
    await waitFor(() => {
      expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledWith(
        "wn-linux-1",
        "remote-agent-1",
        "/home/dev/helix-acp",
      );
    });

    const trigger = await screen.findByTestId("unified-model-picker-trigger");
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Claude Sonnet 4");
    });

    await user.click(trigger);
    expect(
      await screen.findByRole("button", { name: "Claude Sonnet 4" }),
    ).toBeInTheDocument();
  });

  it("preserves an explicit Worker default choice across capability refreshes", async () => {
    const user = userEvent.setup();
    const session: Session = {
      ...remoteBoundSession,
      id: "sess-remote-worker-default",
      remote_agent_connection_id: null,
    };
    vi.mocked(api.probeWorkerAgentConfigOptions).mockResolvedValue(
      remoteModelOptions,
    );

    render(<SessionView session={session} settings={DEFAULT_SETTINGS} />);

    const trigger = await screen.findByTestId("unified-model-picker-trigger");
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Claude Sonnet 4");
    });

    await user.click(trigger);
    await user.click(
      await screen.findByRole("button", { name: "Worker default" }),
    );
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Worker default");
    });
    await user.keyboard("{Escape}");

    const probeCallsAfterDefault =
      vi.mocked(api.probeWorkerAgentConfigOptions).mock.calls.length;

    await user.click(await screen.findByTestId("session-worker-pill"));
    await user.click(
      await screen.findByRole("button", { name: "Refresh worker status" }),
    );
    await waitFor(() => {
      expect(api.probeWorkerNode).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Worker default");
    });
    expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledTimes(
      probeCallsAfterDefault,
    );
  });

  it("shows a localized probe error and recovers models on same-agent reselect and Retry", async () => {
    const user = userEvent.setup();
    const session: Session = {
      ...remoteBoundSession,
      id: "sess-remote-probe-failure",
    };
    vi.mocked(api.probeWorkerAgentConfigOptions)
      .mockRejectedValueOnce(new Error("probe failed"))
      .mockRejectedValueOnce(new Error("probe failed"))
      .mockRejectedValueOnce(new Error("probe failed"))
      .mockResolvedValueOnce(remoteModelOptions);

    render(<SessionView session={session} settings={DEFAULT_SETTINGS} />);

    const trigger = await screen.findByTestId("unified-model-picker-trigger");
    await waitFor(() => {
      expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledTimes(1);
    });

    await user.click(trigger);
    await waitFor(() => {
      expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledTimes(2);
    });

    const error = await screen.findByTestId("remote-model-probe-error");
    expect(error).toHaveTextContent(
      "Couldn't load models from Linux Dev Box. Try again",
    );

    await user.click(
      screen.getByRole("button", { name: "Agent Claude Code (Linux)" }),
    );
    await waitFor(() => {
      expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledTimes(3);
    });
    await waitFor(() => {
      expect(screen.getByTestId("remote-model-probe-error")).toHaveTextContent(
        "Couldn't load models from Linux Dev Box. Try again",
      );
    });

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(api.probeWorkerAgentConfigOptions).toHaveBeenCalledTimes(4);
    });
    expect(
      await screen.findByRole("button", { name: "Claude Sonnet 4" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.queryByTestId("remote-model-probe-error"),
      ).not.toBeInTheDocument();
    });
  });

  it("renders live tool calls, thoughts, plan, fileChanges, ACP logs, and ACP console on remote worker sessions (#49)", async () => {
    const user = userEvent.setup();
    render(
      <SessionView session={remoteBoundSession} settings={DEFAULT_SETTINGS} />,
    );

    await screen.findByTestId("session-worker-pill");

    // Emit live thought, tool call, plan, fileChanges, acp-log, and acp-console events
    await act(async () => {
      emitEvent("prompt-update", {
        session_id: remoteBoundSession.id,
        type: "thoughtDelta",
        delta: "Analyzing remote workspace...",
      });
      emitEvent("prompt-update", {
        session_id: remoteBoundSession.id,
        type: "toolCall",
        toolCallId: "tc-remote-live-1",
        title: "Run remote cargo test",
        name: "bash",
        status: "in_progress",
        kind: "execute",
        command: "cargo test",
      });
      emitEvent("prompt-update", {
        session_id: remoteBoundSession.id,
        type: "plan",
        entries: [
          {
            content: "Verify remote tests",
            priority: "high",
            status: "in_progress",
          },
        ],
      });
      emitEvent("prompt-update", {
        session_id: remoteBoundSession.id,
        type: "fileChanges",
        changes: [
          {
            path: "src/remote.rs",
            status: "modified",
            added: 1,
            removed: 0,
            diff: "+pub fn ok() {}",
          },
        ],
      });
      emitEvent("acp-log", {
        sessionId: remoteBoundSession.id,
        timestamp: "2026-01-01T12:00:00Z",
        direction: "out",
        summary: "session/prompt",
        raw: '{"method":"session/prompt"}',
      });
      emitEvent("acp-console", {
        sessionId: remoteBoundSession.id,
        timestamp: "2026-01-01T12:00:01Z",
        source: "command",
        title: "bash",
        text: "$ cargo test",
      });
    });

    // Live activity displays "Running tool…" and live plan + tool call (not stuck on generic Responding…)
    expect(await screen.findByText("Running tool…")).toBeInTheDocument();
    expect(screen.getByText("Verify remote tests")).toBeInTheDocument();

    // Open side panel -> check ACP Console & ACP Log tabs show live counts and entries
    const toggleSidePanelBtn = screen.getByRole("button", {
      name: /side panel|tools|inspector/i,
    });
    await user.click(toggleSidePanelBtn);

    const acpConsoleLauncherBtn = await screen.findByRole("button", {
      name: /ACP Console/i,
    });
    await user.click(acpConsoleLauncherBtn);
    expect(await screen.findByText("$ cargo test")).toBeInTheDocument();

    // Open ACP Log tab via New Tab (+) launcher
    await user.click(screen.getByRole("button", { name: /Add side panel tab/i }));
    const acpLogLauncherBtn = await screen.findByRole("button", {
      name: /ACP Log/i,
    });
    await user.click(acpLogLauncherBtn);
    expect(await screen.findByText("session/prompt")).toBeInTheDocument();

    // Clicking Clear invokes clearSessionLogs with scope "acp" and empties the panel
    await user.click(screen.getByRole("button", { name: /^Clear$/i }));
    await waitFor(() => {
      expect(api.clearSessionLogs).toHaveBeenCalledWith(
        remoteBoundSession.id,
        "acp",
      );
      expect(screen.getByText("No ACP traffic yet.")).toBeInTheDocument();
    });
  });

  it("hydrates historical remote ACP logs and console entries when opening side panel tabs (#49)", async () => {
    const user = userEvent.setup();
    // Initial mount returns null, then opening ACP Log tab fetches remote-backfilled logs
    vi.mocked(api.getSessionLiveState)
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        sessionId: remoteBoundSession.id,
        startedAtMs: 0,
        isRunning: false,
        streamingText: "",
        streamingThought: "",
        toolCalls: [],
        plan: [],
        subagents: [],
        compactions: [],
        pendingPermissions: [],
        acpLogs: [
          {
            sessionId: remoteBoundSession.id,
            timestamp: "2026-01-01T12:10:00Z",
            direction: "in",
            summary: "session/update (tool_call)",
            raw: '{"jsonrpc":"2.0"}',
          },
        ],
        consoleEntries: [
          {
            sessionId: remoteBoundSession.id,
            timestamp: "2026-01-01T12:10:01Z",
            source: "stdout",
            title: "bash",
            text: "all remote checks green",
          },
        ],
      });

    render(
      <SessionView session={remoteBoundSession} settings={DEFAULT_SETTINGS} />,
    );

    await screen.findByTestId("session-worker-pill");

    const toggleSidePanelBtn = screen.getByRole("button", {
      name: /side panel|tools|inspector/i,
    });
    await user.click(toggleSidePanelBtn);

    const acpLogLauncherBtn = await screen.findByRole("button", {
      name: /ACP Log/i,
    });
    await user.click(acpLogLauncherBtn);

    expect(
      await screen.findByText("session/update (tool_call)"),
    ).toBeInTheDocument();

    // Switch to ACP Console tab and verify hydrated console output is visible
    await user.click(screen.getByRole("button", { name: /Add side panel tab/i }));
    const acpConsoleLauncherBtn = await screen.findByRole("button", {
      name: /ACP Console/i,
    });
    await user.click(acpConsoleLauncherBtn);
    expect(
      await screen.findByText("all remote checks green"),
    ).toBeInTheDocument();
  });

  it("shows Stopping feedback on Stop click and cancels Captain autonomous wakeup via captain-status", async () => {
    const user = userEvent.setup();
    const captainSession: Session = {
      id: "captain-stop-1",
      project_id: "proj-1",
      title: "Project Captain",
      agent_connection_id: "agent-1",
      acp_session_id: "acp-cap-1",
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    let resolveCancel!: () => void;
    vi.mocked(api.cancelPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );
    vi.mocked(api.getSessionLiveState).mockResolvedValue({
      sessionId: captainSession.id,
      startedAtMs: Date.now(),
      isRunning: true,
      streamingText: "",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      compactions: [],
      pendingPermissions: [],
    });

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        initialIsLoading={false}
      />,
    );

    // Wait for event listeners to mount, then emit an autonomous wakeup captain-status
    await waitFor(() => {
      expect(vi.mocked(listen)).toHaveBeenCalled();
    });

    await act(async () => {
      emitEvent("captain-status", {
        sessionId: captainSession.id,
        state: "thinking",
        summary: "Reviewing workstream updates…",
        activeChildCount: 1,
        activeTurnKind: "autonomous_wakeup",
        consecutiveWakeups: 1,
        loopGuardPaused: false,
        updatedAt: new Date().toISOString(),
      });
    });

    // Stop button must appear during an autonomous Captain wakeup
    const stopBtn = await screen.findByRole("button", {
      name: /Stop generation/i,
    });
    expect(stopBtn).not.toBeDisabled();

    await user.click(stopBtn);

    // Immediate visual feedback: button switches to "Stopping generation" and is disabled
    const stoppingBtn = await screen.findByRole("button", {
      name: /Stopping generation/i,
    });
    expect(stoppingBtn).toBeDisabled();
    expect(api.cancelPrompt).toHaveBeenCalledWith(captainSession.id);

    // Clicking again while stopping should be ignored
    await user.click(stoppingBtn);
    expect(api.cancelPrompt).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCancel();
    });

    // When backend finishes force-cancelling and emits idle captain-status, loading clears
    await act(async () => {
      emitEvent("captain-status", {
        sessionId: captainSession.id,
        state: "idle",
        summary: "",
        activeChildCount: 0,
        activeTurnKind: null,
        consecutiveWakeups: 1,
        loopGuardPaused: false,
        updatedAt: new Date().toISOString(),
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Stop(ping)? generation/i }),
      ).not.toBeInTheDocument();
    });
  });
});
