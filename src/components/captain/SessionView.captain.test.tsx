import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import SessionView from "../SessionView";
import { resetFocusTriageDeckSessionState } from "./CaptainFocusTriageDeck";
import {
  getTeamworkRunSnapshot,
  listTeamworkRunsForSession,
} from "../../api";
import { DEFAULT_SETTINGS } from "../../settings";
import { clearAllSessionSidePanelStates } from "../../utils/sessionSidePanelState";
import { clearAllCachedSessionMessages } from "../../utils/sessionMessagesCache";
import {
  getPendingQueueState,
  replacePendingQueueState,
} from "../../utils/pendingMessages";
import {
  encodeChatBadgesForMessage,
  parseChatBadgesFromMessage,
} from "../../utils/chatMessageBadges";
import type {
  ActionNeededItem,
  CaptainLiveState,
  CaptainMessageEvent,
  CaptainStatusEvent,
  CaptainWorkstreamSummary,
  Message,
  Notification,
  PermissionRequestEvent,
  Session,
  TeamworkRun,
  TeamworkTask,
} from "../../types";

type ListenerFn = (event: { payload: unknown }) => void;
const listeners = new Map<string, Set<ListenerFn>>();

vi.mock("../../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => false),
    isLocalBackend: vi.fn(() => false),
    getActiveBackendId: () => "local",
    getActiveRemoteBackend: () => null,
    backendListen: vi.fn(async (eventName: string, handler: ListenerFn) => {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    }),
  };
});

const listMessagesMock = vi.fn();
const getCaptainLiveStateMock = vi.fn();
const resumeCaptainMonitoringMock = vi.fn();
const listCaptainWorkstreamsMock = vi.fn();
const listCaptainPlansMock = vi.fn();
const createMessageMock = vi.fn();
const sendPromptMock = vi.fn();
const dismissCaptainWorkstreamMock = vi.fn();
const restoreCaptainWorkstreamMock = vi.fn();
const setCaptainWorkstreamStatusMock = vi.fn();
const clearCompletedCaptainWorkstreamsMock = vi.fn();
const respondPermissionMock = vi.fn();
const cancelPromptMock = vi.fn();
const forgetMemoryMock = vi.fn();
const getSessionStatsMock = vi.fn();
const getSessionGitBranchMock = vi.fn();
const listNotificationsMock = vi.fn();
const dismissNotificationMock = vi.fn();
const listDismissedInboxActionItemsMock = vi.fn();
const listActedCaptainCardsMock = vi.fn();
const markCaptainCardActedMock = vi.fn();

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api")>();
  const stubbed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(actual)) {
    stubbed[k] = typeof v === "function" ? vi.fn().mockResolvedValue(undefined) : v;
  }
  return {
    ...stubbed,
    listMessagesForSession: (...args: unknown[]) => listMessagesMock(...args),
    listCaptainInternalMessages: async (
      sid: string,
      _opts?: Record<string, unknown>,
    ) => {
      const all = await listMessagesMock(sid, true);
      const internal = (Array.isArray(all) ? all : []).filter(
        (m: Message) => m.visibility === "internal",
      );
      return {
        items: internal.map((m: Message) => ({
          id: m.id,
          sessionId: m.session_id,
          role: m.role,
          content: m.content,
          attachments: m.attachments ?? "[]",
          visibility: "internal",
          metadataJson: m.metadata_json ?? null,
          createdAt: m.created_at,
          summary: null,
          contentTruncated: false,
          contentBytes: m.content.length,
        })),
        hasMore: false,
        totalCount: internal.length,
        nextBeforeCreatedAt: null,
        nextBeforeId: null,
      };
    },
    getCaptainLiveState: (...args: unknown[]) => getCaptainLiveStateMock(...args),
    resumeCaptainMonitoring: (...args: unknown[]) =>
      resumeCaptainMonitoringMock(...args),
    listCaptainWorkstreams: (...args: unknown[]) =>
      listCaptainWorkstreamsMock(...args),
    listCaptainPlans: (...args: unknown[]) => listCaptainPlansMock(...args),
    createMessage: (...args: unknown[]) => createMessageMock(...args),
    sendPrompt: (...args: unknown[]) => sendPromptMock(...args),
    dismissCaptainWorkstream: (...args: unknown[]) =>
      dismissCaptainWorkstreamMock(...args),
    restoreCaptainWorkstream: (...args: unknown[]) =>
      restoreCaptainWorkstreamMock(...args),
    setCaptainWorkstreamStatus: (...args: unknown[]) =>
      setCaptainWorkstreamStatusMock(...args),
    clearCompletedCaptainWorkstreams: (...args: unknown[]) =>
      clearCompletedCaptainWorkstreamsMock(...args),
    respondPermission: (...args: unknown[]) => respondPermissionMock(...args),
    cancelPrompt: (...args: unknown[]) => cancelPromptMock(...args),
    forgetMemory: (...args: unknown[]) => forgetMemoryMock(...args),
    getSessionLiveState: vi.fn().mockResolvedValue({
      sessionId: "cap-1",
      isRunning: false,
      startedAtMs: 0,
      streamingText: "",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      pendingPermissions: [],
    }),
    getSessionStats: (...args: unknown[]) => getSessionStatsMock(...args),
    listNotifications: (...args: unknown[]) => listNotificationsMock(...args),
    dismissNotification: (...args: unknown[]) => dismissNotificationMock(...args),
    listDismissedInboxActionItems: (...args: unknown[]) =>
      listDismissedInboxActionItemsMock(...args),
    listActedCaptainCards: (...args: unknown[]) =>
      listActedCaptainCardsMock(...args),
    markCaptainCardActed: (...args: unknown[]) =>
      markCaptainCardActedMock(...args),
    listAgentConnections: vi.fn().mockResolvedValue([]),
    listMcpServers: vi.fn().mockResolvedValue([]),
    listTeamworkRunsForSession: vi.fn().mockResolvedValue([]),
    listTeamPresets: vi.fn().mockResolvedValue([]),
    listWorkerNodes: vi.fn().mockResolvedValue([]),
    listProjectNodeMappings: vi.fn().mockResolvedValue([]),
    listSessionAvailableCommands: vi.fn().mockResolvedValue([]),
    listSessionWorkspaceFiles: vi.fn().mockResolvedValue([]),
    listAgentSkills: vi.fn().mockResolvedValue([]),
    listChatMacros: vi.fn().mockResolvedValue([]),
    getPendingMessages: vi.fn().mockResolvedValue({ paused: false, items: [] }),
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
    getSessionGitBranch: (...args: unknown[]) => getSessionGitBranchMock(...args),
    getWorktreeConfig: vi.fn().mockResolvedValue(null),
    listWorktreeCheckpoints: vi.fn().mockResolvedValue([]),
    getProject: vi.fn().mockResolvedValue(null),
    getProjectSourceControl: vi.fn().mockResolvedValue(null),
    listSessionSourceControlLinks: vi.fn().mockResolvedValue([]),
    listPtys: vi.fn().mockResolvedValue([]),
    connectAcpSession: vi.fn().mockResolvedValue([]),
    checkSessionAgentAuth: vi.fn().mockResolvedValue(false),
    browserGetState: vi.fn().mockResolvedValue({
      url: "",
      title: "",
      screenshotBase64: null,
      elements: [],
      logs: [],
      isOpen: false,
      headless: true,
    }),
  };
});

function emitEvent(eventName: string, payload: unknown) {
  const set = listeners.get(eventName);
  if (!set) return;
  for (const fn of Array.from(set)) {
    fn({ payload });
  }
}

type WithResolvers = <T>() => {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>() {
  return (
    Promise as typeof Promise & { withResolvers: WithResolvers }
  ).withResolvers<T>();
}

function wait(ms: number): Promise<void> {
  const { promise, resolve } = deferred<void>();
  window.setTimeout(resolve, ms);
  return promise;
}

function makeCaptainWorkstream(
  sessionId: string,
  title: string,
  overrides: Partial<CaptainWorkstreamSummary> = {},
): CaptainWorkstreamSummary {
  return {
    sessionId,
    title,
    projectId: "proj-1",
    projectName: "Helix",
    agentConnectionId: null,
    worktreePath: `/tmp/wt-${sessionId}`,
    worktreeBranch: `feat/${sessionId}`,
    isRunning: false,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    lastMessagePreview: null,
    createdAt: "2026-12-25T00:00:01Z",
    updatedAt: "2026-12-25T00:00:02Z",
    ...overrides,
  };
}

describe("SessionView Captain Mode integration", () => {
  const captainSession: Session = {
    id: "cap-1",
    project_id: "proj-1",
    title: "Captain · Helix",
    agent_connection_id: null,
    acp_session_id: null,
    session_kind: "captain",
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
  };

  beforeEach(() => {
    listeners.clear();
    clearAllSessionSidePanelStates();
    clearAllCachedSessionMessages();
    replacePendingQueueState("cap-1", null);
    localStorage.clear();
    vi.clearAllMocks();
    getSessionStatsMock.mockResolvedValue(null);
    getSessionGitBranchMock.mockResolvedValue(null);
    listNotificationsMock.mockResolvedValue([]);
    listCaptainPlansMock.mockResolvedValue([]);
    cancelPromptMock.mockResolvedValue(undefined);
    createMessageMock.mockResolvedValue({
      id: "m-created",
      session_id: "cap-1",
      role: "user",
      content: "",
      created_at: "2026-12-26T00:00:00Z",
    });
    sendPromptMock.mockResolvedValue(undefined);
    dismissNotificationMock.mockResolvedValue({});
    setCaptainWorkstreamStatusMock.mockResolvedValue({});
    listDismissedInboxActionItemsMock.mockResolvedValue([]);
    listActedCaptainCardsMock.mockResolvedValue([]);
    markCaptainCardActedMock.mockImplementation(
      async (sessionId: string, messageId: string, selectedLabel?: string) => ({
        sessionId,
        messageId,
        actedAt: Date.now(),
        selectedLabel: selectedLabel ?? null,
      }),
    );

    const visibleMessages: Message[] = [
      {
        id: "m-user-1",
        session_id: "cap-1",
        role: "user",
        content: "Build the auth and UI features in parallel.",
        visibility: "visible",
        created_at: "2026-12-25T00:00:01Z",
      },
      {
        id: "m-cap-1",
        session_id: "cap-1",
        role: "assistant",
        content: "Kicked off 2 parallel workstreams on isolated worktrees.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "update",
          title: "Workstreams Launched",
          relatedSessionIds: ["ws-1"],
        }),
        created_at: "2026-12-25T00:00:02Z",
      },
    ];

    const internalMessages: Message[] = [
      ...visibleMessages,
      {
        id: "m-int-1",
        session_id: "cap-1",
        role: "thought",
        content: "Internal reasoning hidden from main chat.",
        visibility: "internal",
        created_at: "2026-12-25T00:00:01.5Z",
      },
    ];

    listMessagesMock.mockImplementation(
      async (_sid: string, includeInternal?: boolean) =>
        includeInternal ? internalMessages : visibleMessages,
    );

    const liveState: CaptainLiveState = {
      sessionId: "cap-1",
      state: "waiting_on_children",
      summary: "Monitoring 1 active workstream…",
      activeChildCount: 1,
      activeTurnKind: null,
      consecutiveWakeups: 1,
      loopGuardPaused: false,
      recentTraces: [],
      updatedAt: "2026-12-25T00:00:03Z",
    };
    getCaptainLiveStateMock.mockResolvedValue(liveState);

    const workstreams: CaptainWorkstreamSummary[] = [
      {
        sessionId: "ws-1",
        title: "Auth Backend",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: "/tmp/wt-auth",
        worktreeBranch: "feat/auth",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        lastMessagePreview: "Running cargo test...",
        createdAt: "2026-12-25T00:00:02Z",
        updatedAt: "2026-12-25T00:00:03Z",
      },
    ];
    listCaptainWorkstreamsMock.mockResolvedValue(workstreams);
    respondPermissionMock.mockResolvedValue(undefined);
  });

  it("renders flagged agent-authored user prompts as markdown and leaves normal user messages plain", async () => {
    const childSession: Session = {
      id: "child-1",
      project_id: "proj-1",
      parent_session_id: "cap-1",
      title: "Child Workstream",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    const agentPrompt = [
      "## Review plan",
      "",
      "Please **verify** the `SessionView` path:",
      "",
      "1. Read the component",
      "2. Check the bubble",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");
    const plainUserText = "**plain** user message with `code`";
    const childMessages: Message[] = [
      {
        id: "m-agent-prompt",
        session_id: "child-1",
        role: "user",
        content: agentPrompt,
        visibility: "visible",
        metadata_json: JSON.stringify({ renderMarkdown: true }),
        created_at: "2026-12-25T00:00:01Z",
      },
      {
        id: "m-human-prompt",
        session_id: "child-1",
        role: "user",
        content: plainUserText,
        visibility: "visible",
        created_at: "2026-12-25T00:00:02Z",
      },
    ];
    listMessagesMock.mockResolvedValue(childMessages);

    render(<SessionView session={childSession} settings={DEFAULT_SETTINGS} />);

    const markdownRoot = await waitFor(() => {
      const root = document.querySelector('[data-markdown-root="true"]');
      expect(root).not.toBeNull();
      return root as HTMLElement;
    });

    // Only the flagged message renders markdown: heading, bold, inline + fenced code, list.
    expect(document.querySelectorAll('[data-markdown-root="true"]')).toHaveLength(1);
    expect(markdownRoot.querySelector("h2")).toHaveTextContent("Review plan");
    expect(markdownRoot.querySelector("strong")).toHaveTextContent("verify");
    expect(markdownRoot.querySelector("ol")?.querySelectorAll("li")).toHaveLength(2);
    expect(markdownRoot.querySelector("pre")).toHaveTextContent("const ok = true;");

    const containers = screen.getAllByTestId("collapsible-user-message-content");
    const markdownContainer = containers.find((el) =>
      el.querySelector('[data-markdown-root="true"]'),
    );
    const plainContainer = containers.find(
      (el) => el.textContent === plainUserText,
    );
    expect(markdownContainer).toBeTruthy();
    expect(plainContainer).toBeTruthy();
    // Markdown bubble/container must not inherit whitespace-pre-wrap; plain bubble keeps it.
    expect(markdownContainer?.className).not.toContain("whitespace-pre-wrap");
    expect(markdownContainer?.parentElement?.className).not.toContain(
      "whitespace-pre-wrap",
    );
    expect(plainContainer?.className).toContain("whitespace-pre-wrap");
    expect(plainContainer?.querySelector('[data-markdown-root="true"]')).toBeNull();
    expect(plainContainer?.querySelector("strong")).toBeNull();
    expect(screen.queryByText("verify")).not.toBeNull();
    // Read-only child session keeps message actions hidden.
    expect(screen.queryByLabelText("Remember message")).toBeNull();
  });

  it("renders AnsweredQuestionCard custom answers as markdown only when the user message is flagged", async () => {
    const childSession: Session = {
      id: "child-q-1",
      project_id: "proj-1",
      parent_session_id: "cap-1",
      title: "Question Child",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    const questionCmd = JSON.stringify({
      questions: [
        {
          header: "Verification",
          question: "Which verification command should I use?",
          multiSelect: false,
          options: ["cargo check"],
        },
      ],
    });
    const toolMessage: Message = {
      id: "m-q-tool",
      session_id: "child-q-1",
      role: "tool",
      content: JSON.stringify({
        toolCallId: "tc-q-custom",
        name: "ask_question",
        title: "Run ask_question",
        status: "in_progress",
        command: questionCmd,
      }),
      visibility: "visible",
      created_at: "2026-12-25T00:00:01Z",
    };
    const customAnswer = "**Use** `cargo test`";

    listMessagesMock.mockResolvedValueOnce([
      toolMessage,
      {
        id: "m-q-answer",
        session_id: "child-q-1",
        role: "user",
        content: customAnswer,
        visibility: "visible",
        metadata_json: JSON.stringify({ renderMarkdown: true }),
        created_at: "2026-12-25T00:00:02Z",
      },
    ]);

    const flagged = render(
      <SessionView session={childSession} settings={DEFAULT_SETTINGS} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("answered-question-card")).toBeInTheDocument();
    });
    expect(screen.getByText("Use").tagName).toBe("STRONG");
    expect(screen.getByText("cargo test").tagName).toBe("CODE");
    expect(screen.getByText("Use").closest('[data-markdown-root="true"]')).not.toBeNull();
    flagged.unmount();

    listMessagesMock.mockResolvedValueOnce([
      toolMessage,
      {
        id: "m-q-answer-plain",
        session_id: "child-q-1",
        role: "user",
        content: customAnswer,
        visibility: "visible",
        created_at: "2026-12-25T00:00:02Z",
      },
    ]);

    render(<SessionView session={childSession} settings={DEFAULT_SETTINGS} />);
    await waitFor(() => {
      expect(screen.getByTestId("answered-question-card")).toBeInTheDocument();
    });
    const literal = screen.getByText(customAnswer);
    expect(literal.closest('[data-markdown-root="true"]')).toBeNull();
    expect(screen.queryByText("Use")).not.toBeInTheDocument();
    expect(screen.queryByText("cargo test")).not.toBeInTheDocument();
  });

  it("keeps human/historical Teamwork goal prompts plain text in the timeline", async () => {
    const teamworkSession: Session = {
      id: "tw-plain-1",
      project_id: "proj-1",
      title: "Plain Teamwork Goal",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    const rawGoal = "**Build** the `timer` app";
    listMessagesMock.mockResolvedValue([]);
    vi.mocked(listTeamworkRunsForSession).mockResolvedValueOnce([
      {
        id: "run-plain-1",
        session_id: "tw-plain-1",
        preset_id: null,
        goal_prompt: rawGoal,
        status: "running",
        config_json: "{}",
        error: null,
        created_at: "2026-12-25T00:00:00Z",
        updated_at: "2026-12-25T00:00:01Z",
      },
    ]);

    render(
      <SessionView session={teamworkSession} settings={DEFAULT_SETTINGS} />,
    );
    const goalBubble = await waitFor(() => {
      const el = screen
        .getAllByTestId("collapsible-user-message-content")
        .find((node) => node.textContent === rawGoal);
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(goalBubble.className).toContain("whitespace-pre-wrap");
    expect(goalBubble.querySelector('[data-markdown-root="true"]')).toBeNull();
    expect(goalBubble.querySelector("strong")).toBeNull();
  });

  it("renders clean Captain thread, workstreams drawer, internal log panel, live captain-message, and forwarded child permissions", async () => {
    const onOpenSession = vi.fn();

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={onOpenSession}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("session-captain-badge")).toBeTruthy();
      expect(screen.getByText("Workstreams Launched")).toBeTruthy();
    });

    // Internal thought is hidden from main chat by default
    expect(
      screen.queryByText("Internal reasoning hidden from main chat."),
    ).toBeNull();

    // Status bar shows live Captain summary
    expect(screen.getByTestId("captain-status-bar")).toBeTruthy();
    expect(screen.getByText("Monitoring 1 active workstream…")).toBeTruthy();

    // Live captain-message event appends cleanly
    act(() => {
      const ev: CaptainMessageEvent = {
        sessionId: "cap-1",
        message: {
          id: "m-cap-2",
          session_id: "cap-1",
          role: "assistant",
          content: "Auth Backend passed all tests!",
          visibility: "visible",
          metadata_json: JSON.stringify({
            captainMessageKind: "milestone",
            title: "Auth Ready",
          }),
          created_at: "2026-12-25T00:01:00Z",
        },
      };
      emitEvent("captain-message", ev);
    });

    await waitFor(() => {
      expect(screen.getByText("Auth Ready")).toBeTruthy();
      expect(screen.getByText("Auth Backend passed all tests!")).toBeTruthy();
    });

    // Live captain-status update updates status bar
    act(() => {
      const statusEv: CaptainStatusEvent = {
        sessionId: "cap-1",
        state: "thinking",
        summary: "Captain is synthesizing results…",
        activeChildCount: 1,
        activeTurnKind: "wakeup",
        consecutiveWakeups: 2,
        loopGuardPaused: false,
        updatedAt: "2026-12-25T00:01:05Z",
      };
      emitEvent("captain-status", statusEv);
    });
    expect(
      screen.getAllByText("Captain is synthesizing results…").length,
    ).toBeGreaterThan(0);

    // Forwarded child permission appears inline with workstream attribution
    act(() => {
      const permEv: PermissionRequestEvent = {
        requestId: "perm-child-1",
        sessionId: "ws-1",
        parentSessionId: "cap-1",
        childSessionTitle: "Auth Backend",
        childWorktreeBranch: "feat/auth",
        title: "Run git push",
        toolName: "run_command",
        kind: "execute",
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      };
      emitEvent("acp-permission-request", permEv);
    });

    await waitFor(() => {
      expect(screen.getByText("Workstream: Auth Backend")).toBeTruthy();
      expect(screen.getByTestId("captain-focus-triage-deck")).toBeTruthy();
    });

    // Open Active Workstreams Drawer
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Open workstream Auth Backend" }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("ws-1");

    // Open Captain Internal Log side panel
    fireEvent.click(screen.getByTestId("captain-internal-log-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-internal-log-panel")).toBeTruthy();
      expect(
        screen.getByText("Internal reasoning hidden from main chat."),
      ).toBeTruthy();
    });
  });

  it("resumes Captain monitoring from the paused loop-guard card and clears the paused live state", async () => {
    const pausedLive: CaptainLiveState = {
      sessionId: "cap-1",
      state: "awaiting_user",
      summary: "Autonomous updates paused after 2 cycles — reply to resume",
      activeChildCount: 0,
      activeTurnKind: null,
      consecutiveWakeups: 2,
      loopGuardPaused: true,
      recentTraces: [],
      updatedAt: "2026-12-25T00:02:00Z",
    };
    const resumedLive: CaptainLiveState = {
      ...pausedLive,
      state: "idle",
      summary: "",
      consecutiveWakeups: 0,
      loopGuardPaused: false,
      updatedAt: "2026-12-25T00:02:05Z",
    };
    getCaptainLiveStateMock.mockResolvedValue(pausedLive);
    resumeCaptainMonitoringMock.mockResolvedValue(resumedLive);
    const loopGuardMessage: Message = {
      id: "m-loop-guard",
      session_id: "cap-1",
      role: "assistant",
      content:
        "Autonomous background updates paused after 2 consecutive wakeups without user input. Send any message to resume Captain monitoring.",
      visibility: "visible",
      metadata_json: JSON.stringify({ captainMessageKind: "loop_guard" }),
      created_at: "2026-12-25T00:01:30Z",
    };
    listMessagesMock.mockImplementation(async () => [loopGuardMessage]);
    listCaptainWorkstreamsMock.mockResolvedValue([]);
    listCaptainPlansMock.mockResolvedValue([]);
    getSessionStatsMock.mockResolvedValue(null);
    getSessionGitBranchMock.mockResolvedValue(null);
    listNotificationsMock.mockResolvedValue([]);

    render(
      <SessionView session={captainSession} settings={DEFAULT_SETTINGS} />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-loop-guard-banner")).toBeTruthy();
      expect(screen.getByTestId("captain-resume-monitoring-btn")).toBeTruthy();
      expect(screen.getByTestId("captain-loop-guard-resume-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("captain-resume-monitoring-btn"));
    await waitFor(() => {
      expect(resumeCaptainMonitoringMock).toHaveBeenCalledWith("cap-1");
    });
    await waitFor(() => {
      expect(screen.queryByTestId("captain-loop-guard-banner")).toBeNull();
      expect(screen.queryByTestId("captain-resume-monitoring-btn")).toBeNull();
    });
  });

  it("resets Captain state and auto-refreshes internal log when switching between two Captain sessions", async () => {
    const capA: Session = {
      id: "cap-a",
      project_id: "proj-1",
      title: "Captain Alpha",
      session_kind: "captain",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    const capB: Session = {
      id: "cap-b",
      project_id: null,
      title: "Captain Beta",
      session_kind: "captain",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };

    const internalA: Message = {
      id: "int-a",
      session_id: "cap-a",
      role: "thought",
      content: "Alpha secret internal reasoning",
      visibility: "internal",
      created_at: "2026-12-25T00:00:01Z",
    };
    const internalB: Message = {
      id: "int-b",
      session_id: "cap-b",
      role: "thought",
      content: "Beta fresh internal reasoning",
      visibility: "internal",
      created_at: "2026-12-25T00:00:02Z",
    };

    listMessagesMock.mockImplementation(
      async (sid: string, includeInternal?: boolean) => {
        if (sid === "cap-a") return includeInternal ? [internalA] : [];
        if (sid === "cap-b") return includeInternal ? [internalB] : [];
        return [];
      },
    );
    getCaptainLiveStateMock.mockImplementation(async (sid: string) => ({
      sessionId: sid,
      state: "idle",
      summary: sid === "cap-a" ? "Alpha summary" : "Beta summary",
      activeChildCount: 0,
      activeTurnKind: null,
      consecutiveWakeups: 0,
      loopGuardPaused: false,
      recentTraces: [],
      updatedAt: "2026-12-25T00:00:00Z",
    }));
    listCaptainWorkstreamsMock.mockResolvedValue([]);

    const { rerender } = render(
      <SessionView
        session={capA}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-internal-log-toggle"));
    await waitFor(() => {
      expect(screen.getByText("Alpha secret internal reasoning")).toBeTruthy();
    });

    // Switch directly to Captain B
    rerender(
      <SessionView
        session={capB}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    // Alpha's stale log must be cleared immediately
    await waitFor(() => {
      expect(screen.queryByText("Alpha secret internal reasoning")).toBeNull();
    });

    // Opening Captain B's internal log loads Beta's persisted internal trace
    fireEvent.click(screen.getByTestId("captain-internal-log-toggle"));
    await waitFor(() => {
      expect(screen.getByText("Beta fresh internal reasoning")).toBeTruthy();
      expect(screen.queryByText("Alpha secret internal reasoning")).toBeNull();
    });
  });

  it("deduplicates default Workspace Captain header label and renders Workspace Captain empty state with 4 starter pills", async () => {
    const workspaceCaptain: Session = {
      id: "cap-ws-empty",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    listMessagesMock.mockResolvedValue([]);
    listCaptainWorkstreamsMock.mockResolvedValue([]);

    render(
      <SessionView
        session={workspaceCaptain}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-empty-state")).toBeTruthy();
    });

    // Header should not duplicate "Workspace Captain" in both badge and h2
    expect(screen.getAllByText("Workspace Captain")).toHaveLength(1);
    expect(screen.getByTestId("session-captain-badge").textContent).toContain(
      "Workspace Captain",
    );

    // Purpose-built Workspace Captain empty state
    expect(
      screen.getByText(
        "Your workspace coordinator. Ask me to plan, split work across projects, and spin up parallel agents.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "I'll spawn isolated workstreams (each on its own branch) and report back here.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("What would you like to work on?")).toBeNull();

    // All 4 dispatch starter pills render and populate the composer on click
    const pills = [
      "Run parallel bugfixes",
      "Check what needs my attention",
      "Plan a feature & split into tasks",
      "Review open PRs & CI",
    ];
    for (const label of pills) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }

    fireEvent.click(screen.getByRole("button", { name: "Review open PRs & CI" }));
    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(composer.value).toBe("Review open PRs & CI");
  });

  it("renders Project Captain empty state with project name and deduplicates default project captain title", async () => {
    const projectCaptain: Session = {
      id: "cap-proj-empty",
      project_id: "proj-1",
      title: "Captain · helix-acp",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    listMessagesMock.mockResolvedValue([]);
    listCaptainWorkstreamsMock.mockResolvedValue([]);

    render(
      <SessionView
        session={projectCaptain}
        projectName="helix-acp"
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-empty-state")).toBeTruthy();
    });

    // Header badge says "Captain" without duplicating "Captain · helix-acp" in an h2
    expect(screen.queryByText("Captain · helix-acp")).toBeNull();
    expect(screen.getByTestId("session-captain-badge").textContent).toContain(
      "Captain",
    );

    // Project-tailored intro
    expect(screen.getByTestId("captain-empty-state").textContent).toContain(
      "Your coordinator for helix-acp. I can plan changes, run parallel branches, and monitor sub-tasks for you.",
    );
  });

  it("keeps the generic empty state unchanged for non-Captain sessions", async () => {
    const normalSession: Session = {
      id: "reg-empty",
      project_id: "proj-1",
      title: "New chat",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "standard",
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    listMessagesMock.mockResolvedValue([]);

    render(
      <SessionView
        session={normalSession}
        projectName="helix-acp"
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("What would you like to work on?")).toBeTruthy();
    });
    expect(screen.queryByTestId("captain-empty-state")).toBeNull();
    expect(screen.getByRole("button", { name: "Explain this codebase" })).toBeTruthy();
  });

  it("hides Internal Log and bottom telemetry bar in Simple Mode, exposes telemetry on model pill tooltip, and allows expanding controls", async () => {
    getSessionStatsMock.mockResolvedValue({
      turns: 4,
      steps: 12,
      llmMs: 2000,
      toolMs: 500,
      ttftSumMs: 400,
      ttftCount: 2,
      inputTokens: 10000,
      outputTokens: 2000,
      totalTokens: 12000,
      cachedReadTokens: 8000,
      cachedWriteTokens: 0,
      contextUsed: 12000,
      contextSize: 100000,
    });

    getSessionGitBranchMock.mockResolvedValue("feat/simple-mode");
    const sessionWithBranch: Session = {
      ...captainSession,
      worktree_branch: "feat/simple-mode",
    };

    const { rerender } = render(
      <SessionView
        session={sessionWithBranch}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle")).toBeTruthy();
    });

    // Simple Mode keeps Workstreams but hides Internal Log, git branch badge, and bottom telemetry bar
    expect(screen.queryByTestId("captain-internal-log-toggle")).toBeNull();
    expect(screen.queryByTestId("session-git-branch-badge")).toBeNull();
    expect(screen.queryByTestId("session-telemetry-bar")).toBeNull();

    // Model picker trigger exposes collapsed telemetry in its hover tooltip
    await waitFor(() => {
      const modelBtn = screen.getByRole("button", { name: "Select agent" });
      expect(modelBtn.getAttribute("data-telemetry-tooltip")).toContain("4 turns 12 steps");
      expect(modelBtn.getAttribute("title")).toContain("12K tok");
      expect(modelBtn.getAttribute("title")).toContain("Cache share 44%");
    });

    // Expanding controls reveals Internal Log and git branch badge on demand
    fireEvent.click(screen.getByTestId("simple-expand-controls-toggle"));
    expect(screen.getByTestId("captain-internal-log-toggle")).toBeTruthy();
    expect(screen.getByTestId("session-git-branch-badge")).toBeTruthy();

    // Switching back to Advanced Mode restores bottom telemetry bar and Internal Log by default
    rerender(
      <SessionView
        session={sessionWithBranch}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("session-telemetry-bar")).toBeTruthy();
    });
    expect(screen.getByTestId("captain-internal-log-toggle")).toBeTruthy();
    expect(screen.queryByTestId("simple-expand-controls-toggle")).toBeNull();
  });

  it("hides turns/steps telemetry pill on 0-turn sessions with partial stats and hides CaptainStatusBar in Simple Mode", async () => {
    listMessagesMock.mockResolvedValue([]);
    getSessionStatsMock.mockResolvedValueOnce({
      // Simulate partial backend payload with missing turns/steps
      contextSize: 200_000,
    });

    const { unmount } = render(
      <SessionView
        session={captainSession}
        projectName="helix-acp"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-empty-state")).toBeTruthy();
    });
    expect(screen.queryByText(/undefined/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Session statistics" })).toBeNull();

    unmount();

    // In Simple Mode, CaptainStatusBar above the composer is hidden, but the inline busy indicator still shows while loading
    render(
      <SessionView
        session={captainSession}
        projectName="helix-acp"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        initialIsLoading={true}
        onOpenSession={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("captain-status-bar")).toBeNull();
    expect(screen.getByTestId("captain-working-indicator")).toBeTruthy();
  });

  it("renders passive Saved to memory chip on captain-memory-saved events and calls forgetMemory on Undo", async () => {
    forgetMemoryMock.mockResolvedValueOnce(undefined);
    listMessagesMock.mockResolvedValue([
      {
        id: "m1",
        session_id: "cap-1",
        role: "user",
        content: "Always prefer slide-overs in Simple Mode.",
        attachments: "[]",
        visibility: "visible",
        created_at: "2026-12-25T00:00:00Z",
      },
    ]);

    render(
      <SessionView
        session={captainSession}
        projectName="helix-acp"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Always prefer slide-overs in Simple Mode.")).toBeTruthy();
    });

    await act(async () => {
      emitEvent("captain-memory-saved", {
        sessionId: "cap-1",
        memoryId: "mem-42",
        content: "Prefer slide-overs in Simple Mode",
        scope: { scope: "project", projectId: "proj-1" },
        source: "mcp",
        createdAt: "2026-12-25T00:00:01Z",
      });
    });

    const chip = screen.getByTestId("captain-memory-saved-chip");
    expect(chip.textContent).toContain("Saved to memory:");
    expect(chip.textContent).toContain("Prefer slide-overs in Simple Mode");

    fireEvent.click(screen.getByTestId("captain-memory-undo-mem-42"));
    await waitFor(() => {
      expect(forgetMemoryMock).toHaveBeenCalledWith(
        { scope: "project", projectId: "proj-1" },
        "mem-42",
      );
      expect(screen.getByText(/Removed from memory/i)).toBeTruthy();
    });
  });

  it("resets Undo and surfaces an error when forgetting a saved memory fails, then clears it on retry", async () => {
    const undoGate = deferred<void>();
    forgetMemoryMock.mockImplementationOnce(() => undoGate.promise);
    forgetMemoryMock.mockResolvedValueOnce(undefined);
    listMessagesMock.mockResolvedValue([
      {
        id: "m1",
        session_id: "cap-1",
        role: "user",
        content: "Always prefer slide-overs in Simple Mode.",
        attachments: "[]",
        visibility: "visible",
        created_at: "2026-12-25T00:00:00Z",
      },
    ]);

    render(
      <SessionView
        session={captainSession}
        projectName="helix-acp"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("Always prefer slide-overs in Simple Mode."),
      ).toBeTruthy();
    });

    await act(async () => {
      emitEvent("captain-memory-saved", {
        sessionId: "cap-1",
        memoryId: "mem-43",
        content: "Prefer slide-overs in Simple Mode",
        scope: { scope: "global" },
        source: "mcp",
        createdAt: "2026-12-25T00:00:02Z",
      });
    });

    fireEvent.click(screen.getByTestId("captain-memory-undo-mem-43"));
    await waitFor(() => {
      expect(
        screen.getByTestId("captain-memory-undo-mem-43").textContent,
      ).toContain("Removing");
    });

    await act(async () => {
      undoGate.reject(new Error("Memory 'mem-43' not found in scope 'global'"));
    });

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-memory-undo-error-mem-43").textContent,
      ).toBe("Couldn't remove, try again");
    });
    const retryButton = screen.getByTestId("captain-memory-undo-mem-43");
    expect((retryButton as HTMLButtonElement).disabled).toBe(false);
    expect(retryButton.textContent).toContain("Undo");
    expect(retryButton.textContent).not.toContain("Removing");

    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(screen.getByText(/Removed from memory/i)).toBeTruthy();
    });
    expect(
      screen.queryByTestId("captain-memory-undo-error-mem-43"),
    ).toBeNull();
    expect(forgetMemoryMock).toHaveBeenCalledTimes(2);
  });

  it("aliases /clear to onNewSession in Captain threads", async () => {
    const onNewSession = vi.fn();
    listMessagesMock.mockResolvedValue([]);

    render(
      <SessionView
        session={captainSession}
        projectName="helix-acp"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
        onNewSession={onNewSession}
      />,
    );

    const textarea = await screen.findByPlaceholderText("Type a message...");
    fireEvent.change(textarea, { target: { value: "/clear" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(onNewSession).toHaveBeenCalledTimes(1);
    });
  });

  it("renders sent quote pill badges with interactive preview in Captain threads", async () => {
    listMessagesMock.mockResolvedValue([
      {
        id: "cap-user-normal",
        session_id: "cap-1",
        role: "user",
        content: "Regular Captain check-in without quotes.",
        attachments: "[]",
        visibility: "visible",
        created_at: "2026-12-25T00:00:00Z",
      },
      {
        id: "cap-user-quote-1",
        session_id: "cap-1",
        role: "user",
        content: encodeChatBadgesForMessage(
          {
            quotes: [
              {
                text: "Workstream alpha finished tests\nReady for final review",
              },
              {
                text: "Workstream beta deployed staging",
              },
            ],
          },
          "Go ahead and merge it.",
        ),
        attachments: "[]",
        visibility: "visible",
        created_at: "2026-12-25T00:00:01Z",
      },
    ]);

    render(
      <SessionView
        session={captainSession}
        projectName="helix-acp"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      await screen.findByText("Regular Captain check-in without quotes."),
    ).toBeInTheDocument();

    const badges = screen.getAllByTestId("sent-quote-badge");
    expect(badges).toHaveLength(2);
    expect(badges[0]).toHaveTextContent("Workstream alpha finished tests");
    expect(badges[0]).not.toHaveTextContent("Ready for final review");
    expect(badges[0]).not.toHaveAttribute("title");
    expect(badges[1]).toHaveTextContent("Workstream beta deployed staging");
    expect(screen.getByText("Go ahead and merge it.")).toBeInTheDocument();

    // Hover opens full multi-line preview
    fireEvent.mouseEnter(badges[0]);
    const hoverPopover = screen.getByTestId("sent-quote-popover");
    expect(hoverPopover).toHaveTextContent("Workstream alpha finished tests");
    expect(hoverPopover).toHaveTextContent("Ready for final review");

    // Click pins the second quote badge preview
    fireEvent.click(badges[1]);
    const popoverBodies = screen.getAllByTestId("sent-quote-popover-body");
    expect(
      popoverBodies.some((el) =>
        el.textContent?.includes("Workstream beta deployed staging"),
      ),
    ).toBe(true);
  });

  it("counts active (non-dismissed) workstreams only in the Workstreams toggle and wires dismiss, restore, and clear completed", async () => {
    const initialWorkstreams: CaptainWorkstreamSummary[] = [
      {
        sessionId: "ws-running",
        title: "API refactor",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: "/tmp/wt-api",
        worktreeBranch: "feat/api",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview: "Running tests...",
        createdAt: "2026-12-25T00:00:01Z",
        updatedAt: "2026-12-25T00:00:02Z",
      },
      {
        sessionId: "ws-ready",
        title: "UI polish",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: "/tmp/wt-ui",
        worktreeBranch: "feat/ui",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "ready",
        workstreamStatus: "ready",
        dismissedAt: null,
        lastMessagePreview: "PR ready for review",
        createdAt: "2026-12-25T00:00:01Z",
        updatedAt: "2026-12-25T00:00:03Z",
      },
      {
        sessionId: "ws-archived",
        title: "Old migration",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: null,
        worktreeBranch: "chore/old",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "merged",
        workstreamStatus: "merged",
        dismissedAt: "2026-12-25T00:10:00Z",
        lastMessagePreview: "Merged to main",
        createdAt: "2026-12-25T00:00:00Z",
        updatedAt: "2026-12-25T00:10:00Z",
      },
    ];

    let currentList = initialWorkstreams.map((w) => ({ ...w }));
    listCaptainWorkstreamsMock.mockImplementation(async () =>
      currentList.map((w) => ({ ...w })),
    );
    dismissCaptainWorkstreamMock.mockImplementation(async (sid: string) => {
      currentList = currentList.map((w) =>
        w.sessionId === sid
          ? { ...w, dismissedAt: "2026-12-25T01:00:00Z" }
          : w,
      );
      return {};
    });
    restoreCaptainWorkstreamMock.mockImplementation(async (sid: string) => {
      currentList = currentList.map((w) =>
        w.sessionId === sid ? { ...w, dismissedAt: null } : w,
      );
      return {};
    });
    clearCompletedCaptainWorkstreamsMock.mockImplementation(async () => {
      currentList = currentList.map((w) =>
        !w.dismissedAt && (w.state === "ready" || w.state === "merged")
          ? { ...w, dismissedAt: "2026-12-25T01:05:00Z" }
          : w,
      );
      return ["ws-ready"];
    });

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    // Top-right toggle counts 2 active workstreams (excluding ws-archived)
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle").textContent).toContain("2");
    });

    // Open drawer and dismiss ws-ready
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
    });

    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-ready"),
    );
    fireEvent.click(screen.getByTestId("captain-workstream-dismiss-ws-ready"));
    await waitFor(() => {
      expect(dismissCaptainWorkstreamMock).toHaveBeenCalledWith("ws-ready");
      expect(screen.getByTestId("captain-workstreams-toggle").textContent).toContain("1");
    });

    // Expand Completed (2) and restore ws-ready via overflow menu
    fireEvent.click(screen.getByTestId("captain-workstreams-completed-toggle"));
    await waitFor(() => {
      expect(
        screen.getByTestId("captain-workstream-menu-trigger-ws-ready"),
      ).toBeTruthy();
    });
    fireEvent.click(
      screen.getByTestId("captain-workstream-menu-trigger-ws-ready"),
    );
    fireEvent.click(screen.getByTestId("captain-workstream-restore-ws-ready"));
    await waitFor(() => {
      expect(restoreCaptainWorkstreamMock).toHaveBeenCalledWith("ws-ready");
      expect(screen.getByTestId("captain-workstreams-toggle").textContent).toContain("2");
    });

    // Clear completed dismisses ws-ready via RPC
    fireEvent.click(screen.getByTestId("captain-workstreams-clear-completed"));
    await waitFor(() => {
      expect(clearCompletedCaptainWorkstreamsMock).toHaveBeenCalledWith("cap-1");
      expect(screen.getByTestId("captain-workstreams-toggle").textContent).toContain("1");
    });
  });

  it("includes a running helper with stale dismissedAt in active workstream counts", async () => {
    const runningDismissedHelper = makeCaptainWorkstream(
      "ws-dismissed-running-helper",
      "Triage failing build",
      {
        state: "running",
        workstreamStatus: null,
        isRunning: true,
        isHelper: true,
        dismissedAt: "2026-12-25T00:14:00Z",
      },
    );
    listCaptainWorkstreamsMock.mockResolvedValue([runningDismissedHelper]);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-workstreams-toggle-count"),
      ).toHaveTextContent("1");
    });
    expect(
      screen.getByTestId("captain-workstreams-running-dot"),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(
        screen.getByTestId("captain-workstreams-active-count"),
      ).toHaveTextContent("1");
      expect(
        screen.getByTestId("captain-workstream-ws-dismissed-running-helper"),
      ).toBeTruthy();
    });
    expect(
      screen.queryByTestId("captain-workstreams-completed-toggle"),
    ).toBeNull();
  });

  it("wires drawer Mark as done and Reopen to setCaptainWorkstreamStatus with optimistic updates", async () => {
    const initialWorkstreams: CaptainWorkstreamSummary[] = [
      {
        sessionId: "ws-running",
        title: "API refactor",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: "/tmp/wt-api",
        worktreeBranch: "feat/api",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        workstreamStatus: null,
        dismissedAt: null,
        lastMessagePreview: "Running tests...",
        createdAt: "2026-12-25T00:00:01Z",
        updatedAt: "2026-12-25T00:00:02Z",
      },
      {
        sessionId: "ws-ready",
        title: "UI polish",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: "/tmp/wt-ui",
        worktreeBranch: "feat/ui",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "ready",
        workstreamStatus: "ready",
        dismissedAt: null,
        lastMessagePreview: "PR ready for review",
        createdAt: "2026-12-25T00:00:01Z",
        updatedAt: "2026-12-25T00:00:03Z",
      },
      {
        sessionId: "ws-archived",
        title: "Old migration",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: null,
        worktreeBranch: "chore/old",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "merged",
        workstreamStatus: "merged",
        dismissedAt: "2026-12-25T00:10:00Z",
        lastMessagePreview: "Merged to main",
        createdAt: "2026-12-25T00:00:00Z",
        updatedAt: "2026-12-25T00:10:00Z",
      },
    ];

    let currentList = initialWorkstreams.map((w) => ({ ...w }));
    listCaptainWorkstreamsMock.mockImplementation(async () =>
      currentList.map((w) => ({ ...w })),
    );
    setCaptainWorkstreamStatusMock.mockImplementation(
      async (sid: string, status: string | null) => {
        currentList = currentList.map((w) =>
          w.sessionId === sid
            ? {
                ...w,
                workstreamStatus: status,
                state: status === "merged" ? "merged" : "ready",
              }
            : w,
        );
        return {};
      },
    );

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle").textContent).toContain("2");
    });

    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-ready"));
    fireEvent.click(screen.getByTestId("captain-workstream-menu-mark-done-ws-ready"));
    await waitFor(() => {
      expect(setCaptainWorkstreamStatusMock).toHaveBeenCalledWith("ws-ready", "merged");
      expect(screen.getByTestId("captain-workstreams-toggle").textContent).toContain("1");
    });

    // Merged workstream is hidden behind the filter pill until toggled on, then Reopen is available.
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-filter-merged")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-filter-merged"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-ready")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-ready"));
    fireEvent.click(screen.getByTestId("captain-workstream-menu-reopen-ws-ready"));
    await waitFor(() => {
      expect(setCaptainWorkstreamStatusMock).toHaveBeenCalledWith("ws-ready", null);
      expect(screen.getByTestId("captain-workstreams-toggle").textContent).toContain("2");
    });
  });

  it("updates an open Workstreams drawer and header counts on captain-child-event while coalescing refresh triggers", async () => {
    const initialWorkstream = makeCaptainWorkstream("ws-initial", "Initial Workstream", {
      state: "running",
      isRunning: true,
    });
    const liveWorkstream = makeCaptainWorkstream("ws-live", "Live Created Workstream", {
      state: "running",
      isRunning: true,
    });
    listCaptainWorkstreamsMock.mockResolvedValue([initialWorkstream]);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
      expect(screen.getByTestId("captain-workstream-ws-initial")).toBeTruthy();
    });
    expect(screen.getByTestId("captain-workstreams-active-count")).toHaveTextContent("1");

    listCaptainWorkstreamsMock.mockResolvedValue([
      initialWorkstream,
      liveWorkstream,
    ]);
    const callsBeforeEvent = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      emitEvent("captain-child-event", {
        captainSessionId: "cap-1",
        childSessionId: "ws-live",
        childTitle: "Live Created Workstream",
        projectId: "proj-1",
        projectName: "Helix",
        worktreeBranch: "feat/ws-live",
        eventKind: "created",
        timestamp: "2026-12-25T00:00:05Z",
      });
      emitEvent("workstream-queue-updated", { queued: [], snapshot: {} });
      emitEvent("teamwork:run_updated", {
        id: "run-live",
        session_id: "ws-live",
        status: "running",
      });
      window.dispatchEvent(
        new CustomEvent("helix-app-control-changed", {
          detail: { scope: "sessions" },
        }),
      );
      await wait(90);
    });

    expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
    expect(screen.getByTestId("captain-workstream-ws-live")).toBeTruthy();
    expect(screen.getByText("Live Created Workstream")).toBeTruthy();
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    expect(screen.getByTestId("captain-workstreams-active-count")).toHaveTextContent("2");
    expect(listCaptainWorkstreamsMock.mock.calls.length).toBe(callsBeforeEvent + 1);
  });

  it("switches an initially Ready workstream to Running when a sessions app-control-changed event fires", async () => {
    const readyWorkstream = makeCaptainWorkstream("ws-reused", "Reused Workstream", {
      state: "ready",
      workstreamStatus: "ready",
      isRunning: false,
      lastMessagePreview: "Review complete",
    });
    const runningWorkstream = makeCaptainWorkstream("ws-reused", "Reused Workstream", {
      state: "running",
      workstreamStatus: "ready",
      isRunning: true,
      lastMessagePreview: "Review complete",
    });
    listCaptainWorkstreamsMock.mockResolvedValue([readyWorkstream]);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(
        screen.getByTestId("captain-workstream-ws-reused"),
      ).toHaveAttribute("data-workstream-state", "ready");
    });

    listCaptainWorkstreamsMock.mockResolvedValue([runningWorkstream]);
    const callsBeforeEvent = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("helix-app-control-changed", {
          detail: { scope: "sessions" },
        }),
      );
      await wait(90);
    });

    expect(listCaptainWorkstreamsMock.mock.calls.length).toBe(callsBeforeEvent + 1);
    expect(
      screen.getByTestId("captain-workstream-ws-reused"),
    ).toHaveAttribute("data-workstream-state", "running");
  });

  it("ignores stale out-of-order Captain workstream refresh responses", async () => {
    const workstreamA = makeCaptainWorkstream("ws-a", "Workstream A", {
      state: "running",
      isRunning: true,
    });
    const workstreamB = makeCaptainWorkstream("ws-b", "Workstream B", {
      state: "ready",
      workstreamStatus: "ready",
    });
    const initialRequest = deferred<CaptainWorkstreamSummary[]>();
    const staleRequest = deferred<CaptainWorkstreamSummary[]>();
    const freshRequest = deferred<CaptainWorkstreamSummary[]>();
    listCaptainWorkstreamsMock
      .mockReturnValueOnce(initialRequest.promise)
      .mockReturnValueOnce(staleRequest.promise)
      .mockReturnValueOnce(freshRequest.promise);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(listCaptainWorkstreamsMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
      expect(listCaptainWorkstreamsMock).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.queryByTestId("captain-workstreams-drawer")).toBeNull();
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
      expect(listCaptainWorkstreamsMock).toHaveBeenCalledTimes(3);
    });

    await act(async () => {
      freshRequest.resolve([workstreamA, workstreamB]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
      expect(screen.getByTestId("captain-workstreams-active-count")).toHaveTextContent("2");
    });

    await act(async () => {
      staleRequest.resolve([workstreamA]);
      await Promise.resolve();
      initialRequest.resolve([]);
      await Promise.resolve();
    });

    expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    expect(screen.getByTestId("captain-workstreams-active-count")).toHaveTextContent("2");
  });

  it("cancels a pending coalesced refresh when an optimistic workstream dismiss starts", async () => {
    const workstreamA = makeCaptainWorkstream("ws-a", "Workstream A", {
      state: "running",
      isRunning: true,
    });
    const workstreamB = makeCaptainWorkstream("ws-b", "Workstream B", {
      state: "ready",
      workstreamStatus: "ready",
    });
    const reconciledWorkstream = makeCaptainWorkstream(
      "ws-reconciled",
      "Reconciled Workstream",
      {
        state: "running",
        isRunning: true,
      },
    );
    const staleListRequest = deferred<CaptainWorkstreamSummary[]>();
    const dismissRequest = deferred<Record<string, never>>();
    let refreshMode: "stale" | "server" = "stale";
    let serverList: CaptainWorkstreamSummary[] = [workstreamA, workstreamB];

    listCaptainWorkstreamsMock.mockResolvedValue([workstreamA, workstreamB]);
    dismissCaptainWorkstreamMock.mockReturnValueOnce(dismissRequest.promise);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
    });

    listCaptainWorkstreamsMock.mockImplementation(() =>
      refreshMode === "stale"
        ? staleListRequest.promise
        : Promise.resolve(serverList.map((w) => ({ ...w }))),
    );
    const callsBeforeEvent = listCaptainWorkstreamsMock.mock.calls.length;

    await act(async () => {
      emitEvent("captain-child-event", {
        captainSessionId: "cap-1",
        childSessionId: "ws-live",
        childTitle: "Live Created Workstream",
        projectId: "proj-1",
        projectName: "Helix",
        worktreeBranch: "feat/ws-live",
        eventKind: "created",
        timestamp: "2026-12-25T00:00:05Z",
      });
    });

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-b"));
    fireEvent.click(screen.getByTestId("captain-workstream-dismiss-ws-b"));
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();

    // The pending 60 ms coalesced refresh is cleared by invalidate, so no stale
    // pre-dismiss request starts while the dismissal RPC is in flight.
    await act(async () => {
      await wait(90);
    });
    expect(listCaptainWorkstreamsMock.mock.calls.length).toBe(callsBeforeEvent);

    await act(async () => {
      staleListRequest.resolve([{ ...workstreamA }, { ...workstreamB }]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();

    refreshMode = "server";
    serverList = [
      workstreamA,
      { ...workstreamB, dismissedAt: "2026-12-25T01:00:00Z" },
      reconciledWorkstream,
    ];
    const callsBeforeSettlement = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      dismissRequest.resolve({});
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(listCaptainWorkstreamsMock.mock.calls.length).toBeGreaterThan(
        callsBeforeSettlement,
      );
      expect(dismissCaptainWorkstreamMock).toHaveBeenCalledWith("ws-b");
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
      expect(screen.getByTestId("captain-workstream-ws-reconciled")).toBeTruthy();
      expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    });
  });

  it("blocks event-driven refreshes during a pending dismiss and reconciles after the RPC settles", async () => {
    const workstreamA = makeCaptainWorkstream("ws-a", "Workstream A", {
      state: "running",
      isRunning: true,
    });
    const workstreamB = makeCaptainWorkstream("ws-b", "Workstream B", {
      state: "ready",
      workstreamStatus: "ready",
    });
    const reconciledWorkstream = makeCaptainWorkstream(
      "ws-reconciled",
      "Reconciled Workstream",
      {
        state: "running",
        isRunning: true,
      },
    );
    const staleRequest = deferred<CaptainWorkstreamSummary[]>();
    const dismissRequest = deferred<Record<string, never>>();
    let refreshMode: "stale" | "reconciled" = "stale";
    let serverList: CaptainWorkstreamSummary[] = [workstreamA, workstreamB];

    listCaptainWorkstreamsMock.mockResolvedValue([workstreamA, workstreamB]);
    dismissCaptainWorkstreamMock.mockReturnValueOnce(dismissRequest.promise);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
    });

    listCaptainWorkstreamsMock.mockImplementation(() =>
      refreshMode === "stale"
        ? staleRequest.promise
        : Promise.resolve(serverList.map((w) => ({ ...w }))),
    );
    const callsBeforeMutation = listCaptainWorkstreamsMock.mock.calls.length;

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-b"));
    fireEvent.click(screen.getByTestId("captain-workstream-dismiss-ws-b"));
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();

    await act(async () => {
      emitEvent("captain-child-event", {
        captainSessionId: "cap-1",
        childSessionId: "ws-live",
        childTitle: "Live Created Workstream",
        projectId: "proj-1",
        projectName: "Helix",
        worktreeBranch: "feat/ws-live",
        eventKind: "created",
        timestamp: "2026-12-25T00:00:05Z",
      });
    });
    await act(async () => {
      await wait(90);
    });
    await act(async () => {
      staleRequest.resolve([{ ...workstreamA }, { ...workstreamB }]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    expect(listCaptainWorkstreamsMock.mock.calls.length).toBe(callsBeforeMutation);

    refreshMode = "reconciled";
    serverList = [
      workstreamA,
      { ...workstreamB, dismissedAt: "2026-12-25T01:00:00Z" },
      reconciledWorkstream,
    ];
    const callsBeforeSettlement = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      dismissRequest.resolve({});
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(listCaptainWorkstreamsMock.mock.calls.length).toBeGreaterThan(
        callsBeforeSettlement,
      );
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
      expect(screen.getByTestId("captain-workstream-ws-reconciled")).toBeTruthy();
      expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    });
  });

  it("dedupes repeated Stop confirmations while cancellation is in flight", async () => {
    const workstream = makeCaptainWorkstream("ws-1", "Auth Backend", {
      state: "running",
      isRunning: true,
    });
    const cancelRequest = deferred<void>();
    listCaptainWorkstreamsMock.mockResolvedValue([workstream]);
    cancelPromptMock.mockReturnValueOnce(cancelRequest.promise);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-1")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("captain-workstream-stop-ws-1"));
    const firstDialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    fireEvent.click(
      within(firstDialog).getByRole("button", { name: "Stop workstream" }),
    );
    await waitFor(() => {
      expect(cancelPromptMock).toHaveBeenCalledTimes(1);
    });
    expect(cancelPromptMock).toHaveBeenCalledWith("ws-1");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByTestId("captain-workstream-stop-ws-1"));
    const secondDialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    fireEvent.click(
      within(secondDialog).getByRole("button", { name: "Stop workstream" }),
    );
    expect(cancelPromptMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();

    const callsBeforeResolve = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      cancelRequest.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(listCaptainWorkstreamsMock.mock.calls.length).toBeGreaterThan(
        callsBeforeResolve,
      );
    });

    fireEvent.click(screen.getByTestId("captain-workstream-stop-ws-1"));
    const thirdDialog = screen.getByRole("dialog", { name: "Stop workstream?" });
    fireEvent.click(
      within(thirdDialog).getByRole("button", { name: "Stop workstream" }),
    );
    await waitFor(() => {
      expect(cancelPromptMock).toHaveBeenCalledTimes(2);
    });
  });

  it("does not let a stale in-flight refresh roll back an optimistic workstream dismiss", async () => {
    const workstreamA = makeCaptainWorkstream("ws-a", "Workstream A", {
      state: "running",
      isRunning: true,
    });
    const workstreamB = makeCaptainWorkstream("ws-b", "Workstream B", {
      state: "ready",
      workstreamStatus: "ready",
    });
    const reconciledWorkstream = makeCaptainWorkstream(
      "ws-reconciled",
      "Reconciled Workstream",
      {
        state: "running",
        isRunning: true,
      },
    );
    const staleRequest = deferred<CaptainWorkstreamSummary[]>();
    const dismissRequest = deferred<Record<string, never>>();
    listCaptainWorkstreamsMock
      .mockResolvedValueOnce([workstreamA, workstreamB])
      .mockReturnValueOnce(staleRequest.promise);
    dismissCaptainWorkstreamMock.mockReturnValueOnce(dismissRequest.promise);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
      expect(listCaptainWorkstreamsMock).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-b"));
    fireEvent.click(screen.getByTestId("captain-workstream-dismiss-ws-b"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
      expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    });

    await act(async () => {
      staleRequest.resolve([workstreamA, workstreamB]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();

    listCaptainWorkstreamsMock.mockResolvedValueOnce([
      workstreamA,
      { ...workstreamB, dismissedAt: "2026-12-25T01:00:00Z" },
      reconciledWorkstream,
    ]);
    const callsBeforeSettlement = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      dismissRequest.resolve({});
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(listCaptainWorkstreamsMock.mock.calls.length).toBeGreaterThan(
        callsBeforeSettlement,
      );
      expect(dismissCaptainWorkstreamMock).toHaveBeenCalledWith("ws-b");
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
      expect(screen.getByTestId("captain-workstream-ws-reconciled")).toBeTruthy();
      expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    });
  });

  it("blocks event-driven refreshes during a pending restore and reconciles after the RPC settles", async () => {
    const workstreamA = makeCaptainWorkstream("ws-a", "Workstream A", {
      state: "running",
      isRunning: true,
    });
    const workstreamB = makeCaptainWorkstream("ws-b", "Workstream B", {
      state: "ready",
      workstreamStatus: "ready",
      dismissedAt: "2026-12-25T00:10:00Z",
    });
    const reconciledWorkstream = makeCaptainWorkstream(
      "ws-reconciled",
      "Reconciled Workstream",
      {
        state: "running",
        isRunning: true,
      },
    );
    const staleRequest = deferred<CaptainWorkstreamSummary[]>();
    const restoreRequest = deferred<Record<string, never>>();
    let refreshMode: "stale" | "reconciled" = "stale";
    let serverList: CaptainWorkstreamSummary[] = [workstreamA, workstreamB];

    listCaptainWorkstreamsMock.mockResolvedValue([workstreamA, workstreamB]);
    restoreCaptainWorkstreamMock.mockReturnValueOnce(restoreRequest.promise);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-completed-toggle"));
    await waitFor(() => {
      expect(
        screen.getByTestId("captain-workstream-menu-trigger-ws-b"),
      ).toBeTruthy();
    });

    listCaptainWorkstreamsMock.mockImplementation(() =>
      refreshMode === "stale"
        ? staleRequest.promise
        : Promise.resolve(serverList.map((w) => ({ ...w }))),
    );
    const callsBeforeMutation = listCaptainWorkstreamsMock.mock.calls.length;

    fireEvent.click(screen.getByTestId("captain-workstream-menu-trigger-ws-b"));
    fireEvent.click(screen.getByTestId("captain-workstream-restore-ws-b"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    });

    await act(async () => {
      emitEvent("captain-child-event", {
        captainSessionId: "cap-1",
        childSessionId: "ws-live",
        childTitle: "Live Created Workstream",
        projectId: "proj-1",
        projectName: "Helix",
        worktreeBranch: "feat/ws-live",
        eventKind: "created",
        timestamp: "2026-12-25T00:00:05Z",
      });
    });
    await act(async () => {
      await wait(90);
    });
    await act(async () => {
      staleRequest.resolve([
        { ...workstreamA },
        { ...workstreamB, dismissedAt: "2026-12-25T00:10:00Z" },
      ]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
    expect(listCaptainWorkstreamsMock.mock.calls.length).toBe(callsBeforeMutation);

    refreshMode = "reconciled";
    serverList = [
      workstreamA,
      { ...workstreamB, dismissedAt: null },
      reconciledWorkstream,
    ];
    const callsBeforeSettlement = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      restoreRequest.resolve({});
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(listCaptainWorkstreamsMock.mock.calls.length).toBeGreaterThan(
        callsBeforeSettlement,
      );
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("3");
      expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
      expect(screen.getByTestId("captain-workstream-ws-reconciled")).toBeTruthy();
    });
  });

  it("blocks event-driven refreshes during a pending clear-completed and reconciles after the RPC settles", async () => {
    const workstreamA = makeCaptainWorkstream("ws-a", "Workstream A", {
      state: "running",
      isRunning: true,
    });
    const workstreamB = makeCaptainWorkstream("ws-b", "Workstream B", {
      state: "ready",
      workstreamStatus: "ready",
    });
    const reconciledWorkstream = makeCaptainWorkstream(
      "ws-reconciled",
      "Reconciled Workstream",
      {
        state: "running",
        isRunning: true,
      },
    );
    const staleRequest = deferred<CaptainWorkstreamSummary[]>();
    const clearRequest = deferred<string[]>();
    let refreshMode: "stale" | "reconciled" = "stale";
    let serverList: CaptainWorkstreamSummary[] = [workstreamA, workstreamB];

    listCaptainWorkstreamsMock.mockResolvedValue([workstreamA, workstreamB]);
    clearCompletedCaptainWorkstreamsMock.mockReturnValueOnce(
      clearRequest.promise,
    );

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
    });
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstream-ws-b")).toBeTruthy();
      expect(
        screen.getByTestId("captain-workstreams-clear-completed"),
      ).toBeTruthy();
    });

    listCaptainWorkstreamsMock.mockImplementation(() =>
      refreshMode === "stale"
        ? staleRequest.promise
        : Promise.resolve(serverList.map((w) => ({ ...w }))),
    );
    const callsBeforeMutation = listCaptainWorkstreamsMock.mock.calls.length;

    fireEvent.click(screen.getByTestId("captain-workstreams-clear-completed"));
    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
      expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    });

    await act(async () => {
      emitEvent("captain-child-event", {
        captainSessionId: "cap-1",
        childSessionId: "ws-live",
        childTitle: "Live Created Workstream",
        projectId: "proj-1",
        projectName: "Helix",
        worktreeBranch: "feat/ws-live",
        eventKind: "created",
        timestamp: "2026-12-25T00:00:05Z",
      });
    });
    await act(async () => {
      await wait(90);
    });
    await act(async () => {
      staleRequest.resolve([{ ...workstreamA }, { ...workstreamB }]);
      await Promise.resolve();
    });
    expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("1");
    expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    expect(listCaptainWorkstreamsMock.mock.calls.length).toBe(callsBeforeMutation);

    refreshMode = "reconciled";
    serverList = [
      workstreamA,
      { ...workstreamB, dismissedAt: "2026-12-25T01:00:00Z" },
      reconciledWorkstream,
    ];
    const callsBeforeSettlement = listCaptainWorkstreamsMock.mock.calls.length;
    await act(async () => {
      clearRequest.resolve([]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(listCaptainWorkstreamsMock.mock.calls.length).toBeGreaterThan(
        callsBeforeSettlement,
      );
      expect(clearCompletedCaptainWorkstreamsMock).toHaveBeenCalledWith("cap-1");
      expect(screen.getByTestId("captain-workstreams-toggle-count")).toHaveTextContent("2");
      expect(screen.getByTestId("captain-workstream-ws-reconciled")).toBeTruthy();
      expect(screen.queryByTestId("captain-workstream-ws-b")).toBeNull();
    });
  });

  it("renders Markdown in Captain captain_ask_user pending and answered question cards and isolates option link clicks", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    try {
      const pendingCmd = JSON.stringify({
        questions: [
          {
            question: [
              "Captain needs **approval** for *parallel* `worktree` merge:",
              "",
              "- Check [PR #71](https://example.com/pr/71)",
              "- Verify CI status",
              "",
              "1. Merge backend",
              "2. Merge frontend",
            ].join("\n"),
            is_multi_select: false,
            options: [
              "(Recommended) **Auto-merge** via `gh pr merge` ([docs](https://example.com/merge))",
              "Hold for *manual* review",
            ],
          },
        ],
      });

      const answeredCmd = JSON.stringify({
        questions: [
          {
            question: "Which **target-branch** should `captain` use?",
            is_multi_select: false,
            options: ["(Recommended) `main` branch", "Release *staging* branch"],
          },
        ],
      });

      const captainQuestionMessages: Message[] = [
        {
          id: "cap-q-old",
          session_id: "cap-1",
          role: "tool",
          visibility: "visible",
          content: JSON.stringify({
            toolCallId: "captain-ask-1",
            name: "ask_question",
            title: "Captain question",
            status: "completed",
            command: answeredCmd,
          }),
          created_at: "2026-12-25T00:00:01Z",
        },
        {
          id: "cap-a-old",
          session_id: "cap-1",
          role: "user",
          visibility: "visible",
          content: "(Recommended) `main` branch",
          created_at: "2026-12-25T00:00:02Z",
        },
        {
          id: "cap-q-pending",
          session_id: "cap-1",
          role: "tool",
          visibility: "visible",
          content: JSON.stringify({
            toolCallId: "captain-ask-2",
            name: "ask_question",
            title: "Captain question",
            status: "in_progress",
            command: pendingCmd,
          }),
          created_at: "2026-12-25T00:00:03Z",
        },
      ];

      listMessagesMock.mockResolvedValue(captainQuestionMessages);

      const { container } = render(
        <SessionView
          session={captainSession}
          projectName="Helix"
          settings={DEFAULT_SETTINGS}
          onOpenSession={vi.fn()}
        />,
      );

      // Answered Captain question card renders Markdown
      await waitFor(() => {
        expect(screen.getByTestId("answered-question-card")).toBeTruthy();
      });
      expect(screen.getByText("target-branch").tagName).toBe("STRONG");
      expect(screen.getByText("captain").tagName).toBe("CODE");
      expect(screen.getByText("main").tagName).toBe("CODE");

      // Pending Captain question card renders rich Markdown
      expect(screen.getByText("approval").tagName).toBe("STRONG");
      expect(screen.getByText("parallel").tagName).toBe("EM");
      expect(screen.getByText("worktree").tagName).toBe("CODE");
      expect(screen.getByRole("link", { name: "PR #71" })).toHaveAttribute(
        "href",
        "https://example.com/pr/71",
      );
      expect(container.querySelectorAll("ul li").length).toBeGreaterThanOrEqual(2);
      expect(container.querySelectorAll("ol li").length).toBeGreaterThanOrEqual(2);

      // Option inline Markdown + safe link click does not select option
      expect(screen.getByText("Auto-merge").tagName).toBe("STRONG");
      expect(screen.getByText("gh pr merge").tagName).toBe("CODE");
      expect(screen.getByText("manual").tagName).toBe("EM");

      const submitBtn = screen.getByRole("button", { name: "Submit answer" });
      expect(submitBtn).toBeDisabled();

      fireEvent.click(screen.getByRole("link", { name: "docs" }));
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/merge",
        "_blank",
        "noreferrer",
      );
      const autoMergeBtn = screen
        .getAllByRole("button", { name: /Auto-merge/i })
        .find((el) => el.hasAttribute("aria-pressed"));
      expect(autoMergeBtn).toBeTruthy();
      expect(autoMergeBtn).toHaveAttribute("aria-pressed", "false");
      expect(submitBtn).toBeDisabled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it("counts active Teamwork and awaiting_approval workstreams accurately in Captain header and status bar", async () => {
    listCaptainWorkstreamsMock.mockResolvedValue([
      {
        sessionId: "ws-tw-1",
        title: "Teamwork Runner",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: "/tmp/wt-tw-1",
        worktreeBranch: "feat/tw-1",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "running",
        teamworkStatus: "running",
        teamworkCompletedTasks: 2,
        teamworkTotalTasks: 5,
        lastMessagePreview: "Executing DAG tasks",
        createdAt: "2026-12-25T00:00:02Z",
        updatedAt: "2026-12-25T00:00:03Z",
      },
      {
        sessionId: "ws-tw-2",
        title: "Teamwork Plan Review",
        projectId: "proj-1",
        projectName: "Helix",
        agentConnectionId: null,
        worktreePath: "/tmp/wt-tw-2",
        worktreeBranch: "feat/tw-2",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        state: "needs_you",
        teamworkStatus: "awaiting_approval",
        teamworkCompletedTasks: 0,
        teamworkTotalTasks: 3,
        lastMessagePreview: "Plan ready for approval",
        createdAt: "2026-12-25T00:00:04Z",
        updatedAt: "2026-12-25T00:00:05Z",
      },
    ] satisfies CaptainWorkstreamSummary[]);

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-running-dot")).toBeTruthy();
      expect(screen.getByTestId("captain-workstreams-attention-dot")).toBeTruthy();
      expect(screen.getByTestId("captain-status-bar-running-dot")).toBeTruthy();
      expect(screen.getByTestId("captain-status-bar-attention-dot")).toBeTruthy();
    });

    // Open workstreams drawer and verify Running + Teamwork 2/5 and Needs approval + Teamwork 0/3
    fireEvent.click(screen.getByTestId("captain-workstreams-toggle"));

    await waitFor(() => {
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();
      expect(
        screen.getByTestId("captain-workstream-teamwork-ws-tw-1").textContent,
      ).toBe("Teamwork 2/5");
      expect(
        screen.getByTestId("captain-workstream-teamwork-ws-tw-2").textContent,
      ).toBe("Teamwork 0/3");
      expect(
        screen.getByTestId("captain-workstream-status-dot-ws-tw-1"),
      ).toHaveAttribute("aria-label", "Running");
      expect(screen.getByText("Needs approval")).toBeTruthy();
    });
  });

  it("renders inline Acknowledge on Milestone & Alert cards, dismisses linked notification on click, and syncs on inbox:updated", async () => {
    const milestoneWithNotifId: Message = {
      id: "m-milestone-1",
      session_id: "cap-1",
      role: "assistant",
      content: "Auth refactor finished with 42 passing tests.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "Auth Refactor Ready",
        notificationId: "notif-m-1",
      }),
      created_at: "2026-12-25T00:05:00Z",
    };
    const legacyMilestoneFallback: Message = {
      id: "m-milestone-legacy",
      session_id: "cap-1",
      role: "assistant",
      content: "Legacy milestone matched via actionPayloadJson.messageId.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "milestone",
        title: "Legacy Milestone",
      }),
      created_at: "2026-12-25T00:06:00Z",
    };
    const alertWithNotifId: Message = {
      id: "m-alert-1",
      session_id: "cap-1",
      role: "assistant",
      content: "Staging health check failed.",
      visibility: "visible",
      metadata_json: JSON.stringify({
        captainMessageKind: "alert",
        title: "Staging Alert",
        notificationId: "notif-a-1",
      }),
      created_at: "2026-12-25T00:07:00Z",
    };

    listMessagesMock.mockResolvedValue([
      milestoneWithNotifId,
      legacyMilestoneFallback,
      alertWithNotifId,
    ]);

    let notificationsState: Notification[] = [
      {
        id: "notif-m-1",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "Auth Refactor Ready",
        body: "Auth refactor finished with 42 passing tests.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-milestone-1",
        }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T00:05:00Z",
      },
      {
        id: "notif-m-legacy",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "info",
        title: "Legacy Milestone",
        body: "Legacy milestone matched via actionPayloadJson.messageId.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-milestone-legacy",
        }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T00:06:00Z",
      },
      {
        id: "notif-a-1",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "error",
        urgency: "action_needed",
        title: "Staging Alert",
        body: "Staging health check failed.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-alert-1",
        }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T00:07:00Z",
      },
    ];
    listNotificationsMock.mockImplementation(async () => [...notificationsState]);
    dismissNotificationMock.mockImplementation(async (id: string) => {
      const now = "2026-12-25T00:10:00Z";
      notificationsState = notificationsState.map((n) =>
        n.id === id ? { ...n, readAt: now, dismissedAt: now } : n,
      );
      return notificationsState.find((n) => n.id === id);
    });

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    // All three cards should show the inline Acknowledge button initially
    await waitFor(() => {
      expect(screen.getAllByTestId("captain-message-acknowledge-btn")).toHaveLength(3);
    });

    // Click Acknowledge on the first milestone card
    const ackButtons = screen.getAllByTestId("captain-message-acknowledge-btn");
    fireEvent.click(ackButtons[0]);

    await waitFor(() => {
      expect(dismissNotificationMock).toHaveBeenCalledWith("notif-m-1");
      expect(screen.getAllByTestId("captain-message-acknowledge-btn")).toHaveLength(2);
      expect(screen.getAllByTestId("captain-message-acknowledged-badge")).toHaveLength(1);
    });

    // Click Acknowledge on the legacy milestone card (matched via messageId fallback)
    fireEvent.click(screen.getAllByTestId("captain-message-acknowledge-btn")[0]);
    await waitFor(() => {
      expect(dismissNotificationMock).toHaveBeenCalledWith("notif-m-legacy");
      expect(screen.getAllByTestId("captain-message-acknowledge-btn")).toHaveLength(1);
      expect(screen.getAllByTestId("captain-message-acknowledged-badge")).toHaveLength(2);
    });

    // External dismissal of the Alert notification from Inbox -> emits inbox:updated
    const now = "2026-12-25T00:12:00Z";
    notificationsState = notificationsState.map((n) =>
      n.id === "notif-a-1" ? { ...n, readAt: now, dismissedAt: now } : n,
    );
    act(() => {
      emitEvent("inbox:updated", {
        reason: "notification_dismissed",
        projectId: "proj-1",
        sessionId: "cap-1",
      });
    });

    await waitFor(() => {
      expect(screen.queryAllByTestId("captain-message-acknowledge-btn")).toHaveLength(0);
      expect(screen.getAllByTestId("captain-message-acknowledged-badge")).toHaveLength(3);
    });
  });

  it("triggers notification refresh on live-arriving Milestone with new notificationId without flashing Acknowledged while fetching", async () => {
    listMessagesMock.mockResolvedValue([]);
    let resolveLiveRefresh: ((notifs: Notification[]) => void) | null = null;
    let callCount = 0;
    listNotificationsMock.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        // Initial load completes cleanly with empty notifications (captainNotificationsLoaded = true)
        return Promise.resolve([]);
      }
      // Subsequent live-arrival refresh stays pending until we resolve it
      return new Promise<Notification[]>((resolve) => {
        resolveLiveRefresh = resolve;
      });
    });

    render(
      <SessionView
        session={captainSession}
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(listNotificationsMock).toHaveBeenCalledTimes(1);
    });

    // Live-arriving Captain Milestone with a brand-new notificationId
    act(() => {
      const ev: CaptainMessageEvent = {
        sessionId: "cap-1",
        message: {
          id: "m-live-milestone",
          session_id: "cap-1",
          role: "assistant",
          content: "PR #131 checks are green!",
          visibility: "visible",
          metadata_json: JSON.stringify({
            captainMessageKind: "milestone",
            title: "PR #131 Green",
            notificationId: "notif-live-131",
          }),
          created_at: "2026-12-25T00:15:00Z",
        },
      };
      emitEvent("captain-message", ev);
    });

    // Card renders immediately, triggers refresh, and MUST NOT flash "Acknowledged" while fetching
    await waitFor(() => {
      expect(screen.getByText("PR #131 Green")).toBeTruthy();
      expect(listNotificationsMock).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByTestId("captain-message-acknowledged-badge")).toBeNull();
    expect(screen.queryByTestId("captain-message-acknowledge-btn")).toBeNull();

    // Once refresh resolves with the active notification, the Acknowledge button appears
    await act(async () => {
      resolveLiveRefresh?.([
        {
          id: "notif-live-131",
          projectId: "proj-1",
          sessionId: "cap-1",
          kind: "captain_milestone",
          urgency: "action_needed",
          title: "PR #131 Green",
          body: "PR #131 checks are green!",
          actionPayloadJson: JSON.stringify({
            captainSessionId: "cap-1",
            messageId: "m-live-milestone",
          }),
          readAt: null,
          dismissedAt: null,
          createdAt: "2026-12-25T00:15:00Z",
        },
      ]);
    });

    await waitFor(() => {
      expect(screen.getByTestId("captain-message-acknowledge-btn")).toHaveTextContent(
        "Acknowledge",
      );
    });
    expect(screen.queryByTestId("captain-message-acknowledged-badge")).toBeNull();
  });

  it("renders Plan button with draft count badge in Captain header (Simple & Advanced) and toggles CaptainPlanDrawer", async () => {
    const planDrafts: Session[] = [
      {
        id: "plan-1",
        project_id: "proj-1",
        parent_session_id: "cap-1",
        title: "Grill Me: Auth migration",
        agent_connection_id: null,
        acp_session_id: null,
        session_kind: "planning",
        created_at: "2026-12-26T10:00:00Z",
        updated_at: "2026-12-26T10:05:00Z",
      },
      {
        id: "plan-2",
        project_id: "proj-1",
        parent_session_id: "cap-1",
        title: "Spec: Billing webhook",
        agent_connection_id: null,
        acp_session_id: null,
        session_kind: "planning",
        created_at: "2026-12-26T09:00:00Z",
        updated_at: "2026-12-26T09:05:00Z",
      },
    ];
    listCaptainPlansMock.mockResolvedValue(planDrafts);

    render(
      <SessionView
        session={captainSession}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
      />,
    );

    const planToggle = await screen.findByTestId("captain-plan-toggle");
    const workstreamsToggle = screen.getByTestId("captain-workstreams-toggle");
    expect(workstreamsToggle).toBeInTheDocument();
    expect(planToggle.parentElement).toBe(workstreamsToggle.parentElement);
    await waitFor(() => {
      expect(screen.getByTestId("captain-plan-count-badge")).toHaveTextContent("2");
    });
    expect(planToggle).toHaveTextContent("Plans");

    // Open Plan Drawer
    fireEvent.click(planToggle);
    expect(await screen.findByTestId("captain-plan-drawer")).toBeInTheDocument();
    expect(
      screen.getByTestId("captain-plan-draft-tab-plan-1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("captain-plan-draft-tab-plan-2"),
    ).toBeInTheDocument();

    // Embedded planning chat should NOT show the Teamwork Subtask / Child Session banner
    expect(
      screen.queryByTestId("teamwork-child-session-banner"),
    ).not.toBeInTheDocument();

    // Close via Escape
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("captain-plan-drawer")).not.toBeInTheDocument();
    });
  });

  it("renders singular Plan button without count badge when 0 drafts exist in Advanced Mode and toggles drawer", async () => {
    listCaptainPlansMock.mockResolvedValue([]);

    render(
      <SessionView
        session={captainSession}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const planToggle = await screen.findByTestId("captain-plan-toggle");
    const workstreamsToggle = screen.getByTestId("captain-workstreams-toggle");
    expect(planToggle.parentElement).toBe(workstreamsToggle.parentElement);
    await waitFor(() => {
      expect(listCaptainPlansMock).toHaveBeenCalledWith("cap-1");
    });
    expect(planToggle).toHaveTextContent("Plan");
    expect(
      screen.queryByTestId("captain-plan-count-badge"),
    ).not.toBeInTheDocument();

    // Toggle open -> shows starter view with the shared SessionComposer (no Teamwork/MCP)
    fireEvent.click(planToggle);
    const planDrawer = await screen.findByTestId("captain-plan-drawer");
    expect(planDrawer).toBeInTheDocument();
    expect(
      screen.getByTestId("captain-plan-starter-view"),
    ).toBeInTheDocument();
    const planComposer = within(planDrawer).getByTestId("captain-plan-composer");
    expect(planComposer).toBeInTheDocument();
    expect(
      within(planComposer).getByRole("button", { name: /Select agent|Model/i }),
    ).toBeInTheDocument();
    expect(
      within(planComposer).queryByRole("button", { name: /Session MCP servers/i }),
    ).not.toBeInTheDocument();
    expect(
      within(planComposer).queryByText(/Teamwork/i),
    ).not.toBeInTheDocument();

    // Toggle closed via close button
    fireEvent.click(screen.getByTestId("captain-plan-close-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("captain-plan-drawer")).not.toBeInTheDocument();
    });
  });

  it("supports Insert into Composer and Send to Captain handoff flows from CaptainPlanDrawer", async () => {
    const planDraft: Session = {
      id: "plan-handoff-1",
      project_id: "proj-1",
      parent_session_id: "cap-1",
      title: "Spec: Cache layer",
      agent_connection_id: "agent-1",
      acp_session_id: null,
      session_kind: "planning",
      created_at: "2026-12-26T10:00:00Z",
      updated_at: "2026-12-26T10:05:00Z",
    };
    listCaptainPlansMock.mockResolvedValue([planDraft]);
    listMessagesMock.mockImplementation((sid: string) => {
      if (sid === "plan-handoff-1") {
        return Promise.resolve([
          {
            id: "pm-u1",
            session_id: "plan-handoff-1",
            role: "user",
            content: "Design a Redis cache layer",
            created_at: "2026-12-26T10:00:00Z",
          },
          {
            id: "pm-a1",
            session_id: "plan-handoff-1",
            role: "assistant",
            content: "1. Add CacheStore trait.\n2. Wire TTL invalidation.",
            created_at: "2026-12-26T10:01:00Z",
          },
        ]);
      }
      return Promise.resolve([
        {
          id: "m-user-1",
          session_id: "cap-1",
          role: "user",
          content: "Ship feature X",
          created_at: "2026-12-25T00:01:00Z",
        },
      ]);
    });

    const captainWithAgent: Session = {
      ...captainSession,
      agent_connection_id: "agent-1",
    };

    render(
      <SessionView
        session={captainWithAgent}
        projectName="Helix"
        settings={DEFAULT_SETTINGS}
        onOpenSession={vi.fn()}
      />,
    );

    // Open drawer and verify embedded active-plan chat hides Teamwork & MCP controls while keeping Attach
    fireEvent.click(await screen.findByTestId("captain-plan-toggle"));
    await screen.findByTestId("captain-plan-handoff-bar");
    const planChatContainer = screen.getByTestId("captain-plan-chat-container");
    expect(
      within(planChatContainer).queryByRole("button", {
        name: /Session MCP servers/i,
      }),
    ).not.toBeInTheDocument();
    expect(
      within(planChatContainer).queryByRole("button", {
        name: /Teamwork/i,
      }),
    ).not.toBeInTheDocument();
    expect(
      within(planChatContainer).getByRole("button", {
        name: /Attach files/i,
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("captain-plan-insert-composer-btn"));

    await waitFor(() => {
      expect(screen.queryByTestId("captain-plan-drawer")).not.toBeInTheDocument();
    });
    const composer = screen.getByPlaceholderText(
      /Message Captain|Ask anything|Type a message/i,
    ) as HTMLTextAreaElement;
    expect(composer.value).toContain("## Plan Handoff: Spec: Cache layer");
    expect(composer.value).toContain("**Target Project:** Helix");
    expect(composer.value).toContain("1. Add CacheStore trait.");

    // Re-open drawer and click Send to Captain
    fireEvent.click(screen.getByTestId("captain-plan-toggle"));
    await screen.findByTestId("captain-plan-handoff-bar");
    fireEvent.click(screen.getByTestId("captain-plan-send-captain-btn"));

    await waitFor(() => {
      expect(screen.queryByTestId("captain-plan-drawer")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledWith(
        "cap-1",
        expect.stringContaining("## Plan Handoff: Spec: Cache layer"),
        undefined,
      );
    });
  });

  it("keeps captain_ask_user question card visible and clickable when user sends a follow-up message with an attachment before answering", async () => {
    const questionCmd = JSON.stringify({
      questions: [
        {
          header: "Deployment Target",
          question: "Where should we deploy the **preview** build?",
          multiSelect: false,
          options: ["(Recommended) Staging", "Production"],
        },
      ],
    });

    const visibleMessages: Message[] = [
      {
        id: "m-u1",
        session_id: "cap-1",
        role: "user",
        content: "Prepare the release.",
        visibility: "visible",
        created_at: "2026-12-26T10:00:00Z",
      },
      {
        id: "m-q1",
        session_id: "cap-1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-cap-q1",
          name: "ask_question",
          title: "ask_question",
          status: "in_progress",
          kind: "other",
          command: questionCmd,
          rawInput: JSON.parse(questionCmd),
        }),
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "question",
        }),
        created_at: "2026-12-26T10:00:01Z",
      },
      {
        id: "m-u2-img",
        session_id: "cap-1",
        role: "user",
        content: "Here is a screenshot of the current UI first.",
        attachments: JSON.stringify([
          {
            id: "att-1",
            name: "ui-bug.png",
            mimeType: "image/png",
            size: 2048,
          },
        ]),
        visibility: "visible",
        created_at: "2026-12-26T10:00:02Z",
      },
    ];

    listMessagesMock.mockImplementation(async () => visibleMessages);

    const captainWithAgent: Session = {
      ...captainSession,
      agent_connection_id: "agent-1",
    };

    render(
      <SessionView
        session={captainWithAgent}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, showToolCalls: true }}
        onOpenSession={vi.fn()}
      />,
    );

    // Inline question card must stay visible with header, Markdown question text, and clickable options
    const inlineCard = await screen.findByTestId("inline-question-card");
    expect(inlineCard).toHaveTextContent("Deployment Target");
    expect(inlineCard).toHaveTextContent("Where should we deploy the preview build?");
    expect(inlineCard).toHaveTextContent("Staging");
    expect(inlineCard).toHaveTextContent("Production");
    expect(inlineCard).toHaveTextContent("Unanswered");

    // Must NOT collapse to a bare ask_question tool pill
    expect(screen.queryByText("ask_question")).not.toBeInTheDocument();

    // User's follow-up message with attachment is still rendered cleanly
    expect(
      screen.getByText("Here is a screenshot of the current UI first."),
    ).toBeInTheDocument();

    // Clicking an option dispatches a clean reply referencing the question header + selected option
    fireEvent.click(screen.getByRole("button", { name: /Staging/i }));

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledWith(
        "cap-1",
        "Deployment Target: Staging",
        undefined,
      );
    });

    // Card visually marks itself answered so it stops nagging
    await waitFor(() => {
      expect(screen.queryByTestId("inline-question-card")).not.toBeInTheDocument();
      const answeredCard = screen.getByTestId("answered-question-card");
      expect(answeredCard).toHaveTextContent("Deployment Target");
      expect(answeredCard).toHaveTextContent("Answered");
      expect(answeredCard).toHaveTextContent("Staging");
    });
  });

  it("keeps captain_ask_user question card visible and clickable when user sends an unrelated plain-text message before answering", async () => {
    const questionCmd = JSON.stringify({
      questions: [
        {
          header: "Merge Strategy",
          question: "How should we merge PR #138?",
          multiSelect: false,
          options: ["(Recommended) Squash merge", "Rebase and merge"],
        },
      ],
    });

    const visibleMessages: Message[] = [
      {
        id: "m-q2",
        session_id: "cap-1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-cap-q2",
          name: "ask_question",
          title: "ask_question",
          status: "in_progress",
          kind: "other",
          command: questionCmd,
          rawInput: JSON.parse(questionCmd),
        }),
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "question",
        }),
        created_at: "2026-12-26T10:00:01Z",
      },
      {
        id: "m-u2-unrelated",
        session_id: "cap-1",
        role: "user",
        content: "Wait, before that, can you check why CI failed on main?",
        visibility: "visible",
        created_at: "2026-12-26T10:00:02Z",
      },
    ];

    listMessagesMock.mockImplementation(async () => visibleMessages);

    const captainWithAgent: Session = {
      ...captainSession,
      agent_connection_id: "agent-1",
    };

    render(
      <SessionView
        session={captainWithAgent}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, showToolCalls: true }}
        onOpenSession={vi.fn()}
      />,
    );

    const inlineCard = await screen.findByTestId("inline-question-card");
    expect(inlineCard).toHaveTextContent("Merge Strategy");
    expect(inlineCard).toHaveTextContent("How should we merge PR #138?");
    expect(screen.queryByText("ask_question")).not.toBeInTheDocument();
    expect(
      screen.getByText("Wait, before that, can you check why CI failed on main?"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Rebase and merge/i }));

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledWith(
        "cap-1",
        "Merge Strategy: Rebase and merge",
        undefined,
      );
    });

    await waitFor(() => {
      expect(screen.queryByTestId("inline-question-card")).not.toBeInTheDocument();
      const answeredCard = screen.getByTestId("answered-question-card");
      expect(answeredCard).toHaveTextContent("Merge Strategy");
      expect(answeredCard).toHaveTextContent("Rebase and merge");
      expect(answeredCard).toHaveTextContent("Answered");
    });
  });

  it("renders clean AnsweredQuestionCard without duplicating inline card when user answers captain_ask_user directly", async () => {
    const questionCmd = JSON.stringify({
      questions: [
        {
          header: "Release Channel",
          question: "Which release channel should we publish to?",
          multiSelect: false,
          options: ["(Recommended) Beta", "Stable"],
        },
      ],
    });

    const visibleMessages: Message[] = [
      {
        id: "m-q3",
        session_id: "cap-1",
        role: "tool",
        content: JSON.stringify({
          toolCallId: "tc-cap-q3",
          name: "ask_question",
          title: "ask_question",
          status: "in_progress",
          kind: "other",
          command: questionCmd,
          rawInput: JSON.parse(questionCmd),
        }),
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "question",
        }),
        created_at: "2026-12-26T10:00:01Z",
      },
      {
        id: "m-u3-ans",
        session_id: "cap-1",
        role: "user",
        content: "(Recommended) Beta",
        visibility: "visible",
        created_at: "2026-12-26T10:00:02Z",
      },
    ];

    listMessagesMock.mockImplementation(async () => visibleMessages);

    render(
      <SessionView
        session={captainSession}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, showToolCalls: true }}
        onOpenSession={vi.fn()}
      />,
    );

    const answeredCard = await screen.findByTestId("answered-question-card");
    expect(answeredCard).toHaveTextContent("Release Channel");
    expect(answeredCard).toHaveTextContent(
      "Which release channel should we publish to?",
    );
    expect(answeredCard).toHaveTextContent("Beta");
    expect(answeredCard).toHaveTextContent("Answered");

    // Must not duplicate as an inline card or bare tool pill
    expect(screen.queryByTestId("inline-question-card")).not.toBeInTheDocument();
    expect(screen.queryByText("ask_question")).not.toBeInTheDocument();
  });

  it("keeps Captain header non-overlapping on mobile with truncation, compact pills, and overflow menu actions", async () => {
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
      const onClose = vi.fn();
      const onDetachWindow = vi.fn();
      render(
        <SessionView
          session={captainSession}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
          onClose={onClose}
          onDetachWindow={onDetachWindow}
        />,
      );

      const badge = await screen.findByTestId("session-captain-badge");
      const header = badge.closest('[data-pane-header="true"]');
      expect(header?.className).toContain("flex-nowrap");
      expect(header?.className).toContain("overflow-hidden");
      expect(header?.className).toContain("h-10");
      expect(badge.className).toContain("min-w-0");
      expect(badge.className).toContain("overflow-hidden");

      // Secondary inline buttons hide on < md to prevent overlap & duplicate close buttons
      expect(
        screen.getByTestId("captain-internal-log-toggle").className,
      ).toContain("hidden");
      expect(
        screen.getByRole("button", { name: "Pop out to window" }).className,
      ).toContain("hidden");
      expect(
        screen.getByRole("button", { name: "Close session" }).className,
      ).toContain("hidden");

      // Overflow menu exposes mobile-tucked actions cleanly
      fireEvent.click(screen.getByRole("button", { name: "More tile actions" }));
      expect(
        screen.getByRole("menuitem", { name: "Rename chat" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Internal Log" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Pop out to window" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Close chat" }),
      ).toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("hides the static Captain header badge and inline rename pencil in Simple Mode on mobile and desktop while keeping them in Advanced Mode", async () => {
    const originalMatchMedia = window.matchMedia;
    const installMatchMedia = (mobile: boolean) => {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: mobile && query === "(max-width: 767px)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    };
    listMessagesMock.mockResolvedValue([]);
    listCaptainWorkstreamsMock.mockResolvedValue([]);

    try {
      installMatchMedia(true);
      const mobileSimple = render(
        <SessionView
          session={captainSession}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onOpenSession={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(document.querySelector('[data-pane-header="true"]')).not.toBeNull();
      });
      expect(
        screen.getByTestId("captain-workstreams-toggle"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("session-captain-badge"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Rename chat" }),
      ).not.toBeInTheDocument();
      mobileSimple.unmount();

      installMatchMedia(false);
      const desktopSimple = render(
        <SessionView
          session={captainSession}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onOpenSession={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(document.querySelector('[data-pane-header="true"]')).not.toBeNull();
      });
      expect(
        screen.getByTestId("captain-workstreams-toggle"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("session-captain-badge"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Rename chat" }),
      ).not.toBeInTheDocument();
      desktopSimple.unmount();

      render(
        <SessionView
          session={captainSession}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );
      expect(
        await screen.findByTestId("session-captain-badge"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Rename chat" }),
      ).toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("right-aligns the mobile Captain header action pills when the static badge is hidden in Simple Mode", async () => {
    const originalMatchMedia = window.matchMedia;
    const installMatchMedia = (mobile: boolean) => {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: mobile && query === "(max-width: 767px)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    };
    const workspaceCaptain: Session = {
      id: "cap-ws-mobile-row",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    listMessagesMock.mockResolvedValue([]);
    listCaptainWorkstreamsMock.mockResolvedValue([]);

    try {
      installMatchMedia(true);
      const mobileView = render(
        <SessionView
          session={workspaceCaptain}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onOpenSession={vi.fn()}
        />,
      );
      const mobileActions = await screen.findByTestId("session-header-actions");
      expect(mobileActions.className).toContain("flex-1");
      expect(mobileActions.className).toContain("gap-1");
      expect(mobileActions.className).toContain("justify-end");
      expect(mobileActions.className).not.toContain("justify-between");
      expect(
        screen.queryByTestId("session-captain-badge"),
      ).not.toBeInTheDocument();
      mobileView.unmount();

      installMatchMedia(false);
      render(
        <SessionView
          session={workspaceCaptain}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onOpenSession={vi.fn()}
        />,
      );
      const desktopActions = await screen.findByTestId("session-header-actions");
      expect(desktopActions.className).not.toContain("justify-between");
      expect(desktopActions.className).not.toContain("justify-end");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("omits the dangling project chip separator for a project-scoped default-titled Captain in Simple Mode on mobile and desktop", async () => {
    const originalMatchMedia = window.matchMedia;
    const installMatchMedia = (mobile: boolean) => {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: mobile && query === "(max-width: 767px)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    };
    const projectCaptain: Session = {
      id: "cap-proj-simple-header",
      project_id: "proj-1",
      title: "Captain · helix-acp",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-12-25T00:00:00Z",
      updated_at: "2026-12-25T00:00:00Z",
    };
    listMessagesMock.mockResolvedValue([]);
    listCaptainWorkstreamsMock.mockResolvedValue([]);

    try {
      installMatchMedia(true);
      const mobileView = render(
        <SessionView
          session={projectCaptain}
          projectName="helix-acp"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onOpenSession={vi.fn()}
        />,
      );
      const mobileActions = await screen.findByTestId("session-header-actions");
      expect(mobileActions.className).toContain("flex-1");
      expect(mobileActions.className).toContain("justify-end");
      expect(
        screen.queryByTitle("Open helix-acp settings"),
      ).not.toBeInTheDocument();
      expect(screen.queryByTestId("session-captain-badge")).not.toBeInTheDocument();
      const mobileHeader = document.querySelector(
        '[data-pane-header="true"]',
      ) as HTMLElement;
      expect(within(mobileHeader).queryByText("/")).not.toBeInTheDocument();
      mobileView.unmount();

      installMatchMedia(false);
      render(
        <SessionView
          session={projectCaptain}
          projectName="helix-acp"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
          onOpenSession={vi.fn()}
        />,
      );
      const desktopActions = await screen.findByTestId("session-header-actions");
      expect(desktopActions.className).not.toContain("justify-end");
      expect(
        screen.queryByTitle("Open helix-acp settings"),
      ).not.toBeInTheDocument();
      expect(screen.queryByTestId("session-captain-badge")).not.toBeInTheDocument();
      const desktopHeader = document.querySelector(
        '[data-pane-header="true"]',
      ) as HTMLElement;
      expect(within(desktopHeader).queryByText("/")).not.toBeInTheDocument();
      expect(within(desktopHeader).queryByText("helix-acp")).not.toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("keeps the inline rename pencil for non-Captain sessions in Simple Mode", async () => {
    const standardSession: Session = {
      ...captainSession,
      id: "standard-simple-mode",
      title: "Regular chat",
      session_kind: "standard",
    };
    listMessagesMock.mockResolvedValue([]);

    render(
      <SessionView
        session={standardSession}
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole("button", { name: "Rename chat" }),
    ).toBeInTheDocument();
  });

  it("automatically opens CaptainPlanDrawer pre-filled when planPrefill prop is passed", async () => {
    const onConsumePlanPrefill = vi.fn();
    render(
      <SessionView
        session={captainSession}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "simple" }}
        onOpenSession={vi.fn()}
        planPrefill={{
          requestId: "prefill-e2e-1",
          projectId: "proj-1",
          title: "#144: Send to Planner",
          topic: "#144: Send to Planner\n\nWire prefill end-to-end.",
          starterMode: "spec",
        }}
        onConsumePlanPrefill={onConsumePlanPrefill}
      />,
    );

    expect(
      await screen.findByTestId("captain-plan-drawer"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("captain-plan-starter-view")).toBeInTheDocument();
    expect(screen.getByTestId("captain-plan-topic-input")).toHaveValue(
      "#144: Send to Planner\n\nWire prefill end-to-end.",
    );
    expect(screen.getByTestId("captain-plan-mode-draft_spec")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(onConsumePlanPrefill).toHaveBeenCalledTimes(1);
  });

  it("renders suggestedActions quick-reply buttons on unacted Captain cards, hides acknowledged cards, stays enabled while running, and sends action.prompt on click", async () => {
    const threadMessages: Message[] = [
      {
        id: "m-cap-old",
        session_id: "cap-1",
        role: "assistant",
        content: "Older milestone already acknowledged.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Old Milestone",
          notificationId: "notif-old",
          suggestedActions: [
            { label: "Old Option", prompt: "Should stay hidden" },
          ],
        }),
        created_at: "2026-12-25T00:00:01Z",
      },
      {
        id: "m-user-reply",
        session_id: "cap-1",
        role: "user",
        content: "Looks good, proceed to next step.",
        visibility: "visible",
        created_at: "2026-12-25T00:00:02Z",
      },
      {
        id: "m-cap-latest",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #163 is ready. Should I merge?",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #163 Ready",
          notificationId: "notif-latest",
          suggestedActions: [
            {
              label: "Approve & merge",
              prompt: "Approve and merge PR #163 into main.",
            },
            {
              label: "Hold off",
              prompt: "Hold off on merging PR #163 for now.",
            },
          ],
        }),
        created_at: "2026-12-25T00:00:03Z",
      },
    ];
    listNotificationsMock.mockResolvedValue([
      {
        id: "notif-old",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "Old Milestone",
        body: "Older milestone already acknowledged.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-cap-old",
        }),
        readAt: "2026-12-25T00:00:02Z",
        dismissedAt: "2026-12-25T00:00:02Z",
        createdAt: "2026-12-25T00:00:01Z",
      },
      {
        id: "notif-latest",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "PR #163 Ready",
        body: "PR #163 is ready. Should I merge?",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-cap-latest",
        }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T00:00:03Z",
      },
    ]);
    listMessagesMock.mockImplementation(async () => [...threadMessages]);
    createMessageMock.mockImplementation(
      async (_sid: string, role: string, content: string) => {
        const created: Message = {
          id: "m-user-quick-reply",
          session_id: "cap-1",
          role: role as Message["role"],
          content,
          visibility: "visible",
          created_at: "2026-12-25T00:00:04Z",
        };
        threadMessages.push(created);
        return created;
      },
    );

    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    // Wait for latest card's suggested actions to appear
    const approveBtn = await screen.findByRole("button", {
      name: "Approve & merge",
    });
    expect(approveBtn).toHaveAttribute(
      "title",
      "Approve and merge PR #163 into main.",
    );
    expect(
      screen.getByRole("button", { name: "Hold off" }),
    ).toBeInTheDocument();
    // Older card has a subsequent user message, so its quick-reply button is hidden
    expect(
      screen.queryByRole("button", { name: "Old Option" }),
    ).not.toBeInTheDocument();

    // While Captain is actively running a turn, quick-reply buttons remain enabled and indicate queueing
    act(() => {
      emitEvent("captain-status", {
        sessionId: "cap-1",
        state: "thinking",
        summary: "Checking CI status…",
        activeChildCount: 0,
        activeTurnKind: "wakeup",
        consecutiveWakeups: 1,
        loopGuardPaused: false,
        updatedAt: "2026-12-25T00:00:03.5Z",
      } satisfies CaptainStatusEvent);
    });
    expect(approveBtn).toBeEnabled();
    expect(approveBtn).toHaveAttribute(
      "title",
      "Queue follow-up: Approve and merge PR #163 into main.",
    );

    // Once Captain returns to idle, quick-reply buttons revert to immediate-send tooltip
    act(() => {
      emitEvent("captain-status", {
        sessionId: "cap-1",
        state: "idle",
        summary: "Ready",
        activeChildCount: 0,
        activeTurnKind: null,
        consecutiveWakeups: 0,
        loopGuardPaused: false,
        updatedAt: "2026-12-25T00:00:03.8Z",
      } satisfies CaptainStatusEvent);
    });
    expect(approveBtn).toBeEnabled();
    expect(approveBtn).toHaveAttribute(
      "title",
      "Approve and merge PR #163 into main.",
    );

    // Clicking sends action.prompt to Captain and hides the buttons on that card
    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledWith(
        "cap-1",
        "Approve and merge PR #163 into main.",
        undefined,
      );
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Approve & merge" }),
      ).not.toBeInTheDocument();
    });
    expect(dismissNotificationMock).toHaveBeenCalledWith("notif-latest");
  });

  it("clicking a suggestedAction on Milestone Card A only acknowledges Card A while Card B keeps its buttons and remains clickable", async () => {
    const threadMessages: Message[] = [
      {
        id: "m-pr-258",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #258 is ready for review.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #258 Ready",
          notificationId: "notif-258",
          suggestedActions: [
            { label: "Merge PR #258", prompt: "Please merge PR #258." },
            { label: "Hold PR #258", prompt: "Hold off on PR #258." },
          ],
        }),
        created_at: "2026-12-28T00:00:01Z",
      },
      {
        id: "m-pr-261",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #261 is ready for review.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #261 Ready",
          notificationId: "notif-261",
          suggestedActions: [
            { label: "Merge PR #261", prompt: "Please merge PR #261." },
            { label: "Hold PR #261", prompt: "Hold off on PR #261." },
          ],
        }),
        created_at: "2026-12-28T00:00:02Z",
      },
    ];
    const notifs = [
      {
        id: "notif-258",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "PR #258 Ready",
        body: "PR #258 is ready for review.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-pr-258",
        }),
        readAt: null as string | null,
        dismissedAt: null as string | null,
        createdAt: "2026-12-28T00:00:01Z",
      },
      {
        id: "notif-261",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "PR #261 Ready",
        body: "PR #261 is ready for review.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-pr-261",
        }),
        readAt: null as string | null,
        dismissedAt: null as string | null,
        createdAt: "2026-12-28T00:00:02Z",
      },
    ];
    listMessagesMock.mockImplementation(async () => [...threadMessages]);
    listNotificationsMock.mockImplementation(async () => notifs.map((n) => ({ ...n })));
    dismissNotificationMock.mockImplementation(async (id: string) => {
      const target = notifs.find((n) => n.id === id);
      if (target) {
        target.readAt = "2026-12-28T00:00:05Z";
        target.dismissedAt = "2026-12-28T00:00:05Z";
      }
      return target;
    });
    let msgCounter = 0;
    createMessageMock.mockImplementation(
      async (_sid: string, role: string, content: string) => {
        const created: Message = {
          id: `m-user-${++msgCounter}`,
          session_id: "cap-1",
          role: role as Message["role"],
          content,
          visibility: "visible",
          created_at: `2026-12-28T00:00:0${msgCounter + 2}Z`,
        };
        threadMessages.push(created);
        return created;
      },
    );

    const { unmount } = render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const merge258Btn = await screen.findByRole("button", { name: "Merge PR #258" });
    const merge261Btn = await screen.findByRole("button", { name: "Merge PR #261" });
    expect(merge258Btn).toBeInTheDocument();
    expect(merge261Btn).toBeInTheDocument();

    // Click suggested action on Card A (PR #258)
    fireEvent.click(merge258Btn);
    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledWith(
        "cap-1",
        "Please merge PR #258.",
        undefined,
      );
    });
    expect(dismissNotificationMock).toHaveBeenCalledTimes(1);
    expect(dismissNotificationMock).toHaveBeenCalledWith("notif-258");

    // Card A is now acknowledged and loses its suggestedActions buttons
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Merge PR #258" }),
      ).not.toBeInTheDocument();
    });
    const cards = screen.getAllByTestId("captain-message-card");
    expect(
      within(cards[0]).getByTestId("captain-message-acknowledged-badge"),
    ).toHaveTextContent("Acknowledged");

    // Card B MUST still be active with its suggestedActions buttons visible and clickable
    expect(
      within(cards[1]).queryByTestId("captain-message-acknowledged-badge"),
    ).toBeNull();
    expect(
      within(cards[1]).getByTestId("captain-message-acknowledge-btn"),
    ).toBeInTheDocument();
    expect(
      within(cards[1]).getByRole("button", { name: "Merge PR #261" }),
    ).toBeEnabled();
    expect(
      within(cards[1]).getByRole("button", { name: "Hold PR #261" }),
    ).toBeEnabled();

    // Reload persistence: remounting SessionView preserves Card A acknowledged and Card B active
    unmount();
    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const merge261AfterReload = await screen.findByRole("button", {
      name: "Merge PR #261",
    });
    expect(merge261AfterReload).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Merge PR #258" }),
    ).not.toBeInTheDocument();

    // Now clicking Card B's suggested action acts on Card B
    fireEvent.click(merge261AfterReload);
    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledWith(
        "cap-1",
        "Please merge PR #261.",
        undefined,
      );
    });
    expect(dismissNotificationMock).toHaveBeenCalledWith("notif-261");
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Merge PR #261" }),
      ).not.toBeInTheDocument();
    });
  });

  it("enqueues suggestedActions into the pending message queue when Captain is mid-turn (isLoading) without interrupting, acknowledging only the clicked card", async () => {
    const threadMessages: Message[] = [
      {
        id: "m-busy-card-a",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #301 is ready to merge.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #301 Ready",
          notificationId: "notif-301",
          suggestedActions: [
            { label: "Merge PR #301", prompt: "Please merge PR #301 now." },
            { label: "Hold PR #301", prompt: "Hold off on PR #301." },
          ],
        }),
        created_at: "2026-12-28T00:10:01Z",
      },
      {
        id: "m-busy-card-b",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #302 is also ready.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #302 Ready",
          notificationId: "notif-302",
          suggestedActions: [
            { label: "Merge PR #302", prompt: "Please merge PR #302 now." },
            { label: "Hold PR #302", prompt: "Hold off on PR #302." },
          ],
        }),
        created_at: "2026-12-28T00:10:02Z",
      },
    ];
    const notifs = [
      {
        id: "notif-301",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "PR #301 Ready",
        body: "PR #301 is ready to merge.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-busy-card-a",
        }),
        readAt: null as string | null,
        dismissedAt: null as string | null,
        createdAt: "2026-12-28T00:10:01Z",
      },
      {
        id: "notif-302",
        projectId: "proj-1",
        sessionId: "cap-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "PR #302 Ready",
        body: "PR #302 is also ready.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-busy-card-b",
        }),
        readAt: null as string | null,
        dismissedAt: null as string | null,
        createdAt: "2026-12-28T00:10:02Z",
      },
    ];
    listMessagesMock.mockImplementation(async () => [...threadMessages]);
    listNotificationsMock.mockImplementation(async () =>
      notifs.map((n) => ({ ...n })),
    );
    dismissNotificationMock.mockImplementation(async (id: string) => {
      const target = notifs.find((n) => n.id === id);
      if (target) {
        target.readAt = "2026-12-28T00:10:05Z";
        target.dismissedAt = "2026-12-28T00:10:05Z";
      }
      return target;
    });

    // Keep an active user turn in flight so SessionView has isLoading === true
    const inFlightTurn = deferred<void>();
    sendPromptMock.mockImplementationOnce(() => inFlightTurn.promise);

    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const merge301Btn = await screen.findByRole("button", {
      name: "Merge PR #301",
    });
    const merge302Btn = await screen.findByRole("button", {
      name: "Merge PR #302",
    });

    // Start a regular Captain turn so isLoading becomes true
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, {
      target: { value: "Check CI status across all PRs" },
    });
    fireEvent.keyDown(composer, { key: "Enter" });

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledTimes(1);
    });

    // While Captain is mid-turn (isLoading === true), milestone suggestedActions remain enabled
    await waitFor(() => {
      expect(merge301Btn).toHaveAttribute(
        "title",
        "Queue follow-up: Please merge PR #301 now.",
      );
    });
    expect(merge301Btn).toBeEnabled();
    expect(merge302Btn).toBeEnabled();

    // Clicking Card A's suggested action enqueues its prompt without interrupting Captain
    fireEvent.click(merge301Btn);

    const pendingBar = await screen.findByTestId("pending-messages-bar");
    expect(within(pendingBar).getByText("1 pending message")).toBeInTheDocument();
    expect(
      within(pendingBar).getByText("Please merge PR #301 now."),
    ).toBeInTheDocument();
    expect(sendPromptMock).toHaveBeenCalledTimes(1);
    expect(cancelPromptMock).not.toHaveBeenCalled();

    // Only Card A is marked acknowledged and its linked notification dismissed
    expect(dismissNotificationMock).toHaveBeenCalledTimes(1);
    expect(dismissNotificationMock).toHaveBeenCalledWith("notif-301");
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Merge PR #301" }),
      ).not.toBeInTheDocument();
    });
    const cards = screen.getAllByTestId("captain-message-card");
    expect(
      within(cards[0]).getByTestId("captain-message-acknowledged-badge"),
    ).toHaveTextContent("Acknowledged");
    expect(
      within(cards[0]).getByTestId("captain-selected-action"),
    ).toHaveTextContent("Selected: Merge PR #301");
    const queuedCardABadges = parseChatBadgesFromMessage(
      getPendingQueueState("cap-1").items[0]?.persistedUserContent ?? "",
    );
    expect(queuedCardABadges.badges?.replyToCard).toEqual({
      messageId: "m-busy-card-a",
      title: "PR #301 Ready",
      kind: "milestone",
      selectedLabel: "Merge PR #301",
    });

    // Card B's buttons remain enabled and clickable while Captain is still busy
    expect(
      within(cards[1]).queryByTestId("captain-message-acknowledged-badge"),
    ).toBeNull();
    const cardBMergeBtn = within(cards[1]).getByRole("button", {
      name: "Merge PR #302",
    });
    expect(cardBMergeBtn).toBeEnabled();
    expect(
      within(cards[1]).getByRole("button", { name: "Hold PR #302" }),
    ).toBeEnabled();

    // Clicking Card B's suggested action while still busy enqueues a 2nd pending message
    fireEvent.click(cardBMergeBtn);
    await waitFor(() => {
      expect(
        within(screen.getByTestId("pending-messages-bar")).getByText(
          "2 pending messages",
        ),
      ).toBeInTheDocument();
    });
    expect(
      within(screen.getByTestId("pending-messages-bar")).getByText(
        "Please merge PR #302 now.",
      ),
    ).toBeInTheDocument();
    expect(sendPromptMock).toHaveBeenCalledTimes(1);
    expect(cancelPromptMock).not.toHaveBeenCalled();
    expect(dismissNotificationMock).toHaveBeenCalledWith("notif-302");
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Merge PR #302" }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(cards[1]).getByTestId("captain-selected-action"),
    ).toHaveTextContent("Selected: Merge PR #302");
    const queuedCardBBadges = parseChatBadgesFromMessage(
      getPendingQueueState("cap-1").items[1]?.persistedUserContent ?? "",
    );
    expect(queuedCardBBadges.badges?.replyToCard).toEqual({
      messageId: "m-busy-card-b",
      title: "PR #302 Ready",
      kind: "milestone",
      selectedLabel: "Merge PR #302",
    });

    // Cleanly resolve the in-flight turn
    inFlightTurn.resolve();
  });

  it("keeps the Captain working indicator visible when a queued message is drained, even if the previous turn resolves after dispatch or before dispatch", async () => {
    const turn1 = deferred<void>();
    sendPromptMock.mockImplementationOnce(() => turn1.promise);

    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const composer = await screen.findByRole("textbox");
    fireEvent.change(composer, { target: { value: "First Captain turn" } });
    fireEvent.keyDown(composer, { key: "Enter" });

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("captain-working-indicator")).toBeInTheDocument();
    });

    // Ordering A: Turn 1 finishes on backend and drains queued Turn 2 BEFORE Turn 1's sendPrompt RPC resolves
    act(() => {
      emitEvent("prompt-update", { session_id: "cap-1", type: "done" });
      emitEvent("captain-status", {
        sessionId: "cap-1",
        state: "idle",
        summary: "Ready",
        activeChildCount: 0,
        activeTurnKind: null,
        consecutiveWakeups: 0,
        loopGuardPaused: false,
        updatedAt: "2026-12-28T00:20:01Z",
      } satisfies CaptainStatusEvent);
      emitEvent("pending-messages-updated", {
        sessionId: "cap-1",
        items: [],
        paused: false,
        priorityId: null,
        dispatched: true,
        dispatchedMessageId: "pending-queued-1",
      });
    });

    expect(screen.getByTestId("captain-working-indicator")).toBeInTheDocument();

    // Now Turn 1's sendPrompt RPC resolves and runs its finally block — MUST NOT clear the busy indicator!
    await act(async () => {
      turn1.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("captain-working-indicator")).toBeInTheDocument();

    // When the drained Turn 2 finishes, the busy indicator clears cleanly
    act(() => {
      emitEvent("prompt-update", { session_id: "cap-1", type: "done" });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("captain-working-indicator")).toBeNull();
    });

    // Ordering B: pending-messages-updated { dispatched: true } arrives when Captain was already idle
    act(() => {
      emitEvent("pending-messages-updated", {
        sessionId: "cap-1",
        items: [],
        paused: false,
        priorityId: null,
        dispatched: true,
        dispatchedMessageId: "pending-queued-2",
      });
    });
    expect(screen.getByTestId("captain-working-indicator")).toBeInTheDocument();

    // Clears once the drained turn completes via captain-status idle or prompt-update done
    act(() => {
      emitEvent("captain-status", {
        sessionId: "cap-1",
        state: "idle",
        summary: "Ready",
        activeChildCount: 0,
        activeTurnKind: null,
        consecutiveWakeups: 0,
        loopGuardPaused: false,
        updatedAt: "2026-12-28T00:20:10Z",
      } satisfies CaptainStatusEvent);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("captain-working-indicator")).toBeNull();
    });
  });

  it("sending an unrelated chat message or receiving a new Captain message leaves unacted milestone card buttons intact and persists local card actions across reloads", async () => {
    const threadMessages: Message[] = [
      {
        id: "m-local-card-a",
        session_id: "cap-1",
        role: "assistant",
        content: "Milestone A without linked notification.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Milestone A",
          suggestedActions: [
            { label: "Run Check A", prompt: "Run check A." },
          ],
        }),
        created_at: "2026-12-28T01:00:01Z",
      },
      {
        id: "m-local-card-b",
        session_id: "cap-1",
        role: "assistant",
        content: "Milestone B without linked notification.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Milestone B",
          suggestedActions: [
            { label: "Run Check B", prompt: "Run check B." },
          ],
        }),
        created_at: "2026-12-28T01:00:02Z",
      },
      {
        id: "m-unrelated-user",
        session_id: "cap-1",
        role: "user",
        content: "Hey Captain, what is the weather today?",
        visibility: "visible",
        created_at: "2026-12-28T01:00:03Z",
      },
    ];
    listMessagesMock.mockImplementation(async () => [...threadMessages]);

    const { unmount } = render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    // Even though an unrelated user message exists AFTER both cards, both cards keep their buttons
    const btnA = await screen.findByRole("button", { name: "Run Check A" });
    const btnB = await screen.findByRole("button", { name: "Run Check B" });
    expect(btnA).toBeInTheDocument();
    expect(btnB).toBeInTheDocument();

    // Receiving a new Captain message also leaves both cards' buttons intact
    act(() => {
      const ev: CaptainMessageEvent = {
        sessionId: "cap-1",
        message: {
          id: "m-new-update",
          session_id: "cap-1",
          role: "assistant",
          content: "Just checking in with a status update.",
          visibility: "visible",
          metadata_json: JSON.stringify({
            captainMessageKind: "update",
            title: "Status Update",
          }),
          created_at: "2026-12-28T01:00:04Z",
        },
      };
      emitEvent("captain-message", ev);
    });
    expect(await screen.findByText("Status Update")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run Check A" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run Check B" })).toBeInTheDocument();

    // Dismissing Card A via its inline Acknowledge button only acknowledges Card A
    const cards = screen.getAllByTestId("captain-message-card");
    fireEvent.click(
      within(cards[0]).getByTestId("captain-message-acknowledge-btn"),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Run Check A" }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(cards[0]).getByTestId("captain-message-acknowledged-badge"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run Check B" })).toBeInTheDocument();

    // Reloading preserves Card A's locally persisted acknowledged state while Card B stays active
    unmount();
    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole("button", { name: "Run Check B" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Run Check A" }),
    ).not.toBeInTheDocument();
  });

  it("renders context-health chip in the Captain composer from session stats and shows last compacted in the tooltip", async () => {
    getSessionStatsMock.mockResolvedValue({
      turns: 320,
      steps: 900,
      llmMs: 0,
      toolMs: 0,
      ttftSumMs: 0,
      ttftCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      totalTokens: 0,
      contextUsed: 67500,
      contextSize: 100000,
      lastCompactedAt: "2026-12-27T10:00:00Z",
    });

    render(
      <SessionView
        session={captainSession}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const chip = await screen.findByTestId("context-health-chip");
    expect(chip).toHaveAttribute("data-health", "amber");
    expect(chip).toHaveTextContent("320 turns");
    expect(chip).toHaveTextContent(/context pressure/i);
    expect(chip).toHaveTextContent(/68%/);

    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    const tooltip = screen.getByTestId("context-health-tooltip");
    expect(within(tooltip).getByText("Last compacted")).toBeInTheDocument();
    expect(
      screen.getByTestId("context-health-last-compacted").textContent,
    ).toBeTruthy();
  });

  it("dispatches /compact when the compact nudge suggested action is clicked", async () => {
    const threadMessages: Message[] = [
      {
        id: "m-cap-compact-nudge",
        session_id: "cap-1",
        role: "assistant",
        content:
          "This thread is at 68% of its context window. Compact it to keep things fast, or start a fresh thread.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Context is getting full",
          suggestedActions: [
            { label: "Compact this thread", prompt: "/compact" },
            { label: "Start new thread", prompt: "/new" },
          ],
        }),
        created_at: "2026-12-26T00:00:00Z",
      },
    ];
    listMessagesMock.mockResolvedValue(threadMessages);

    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const compactBtn = await screen.findByRole("button", {
      name: "Compact this thread",
    });
    expect(compactBtn).toHaveAttribute("title", "/compact");
    fireEvent.click(compactBtn);
    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledWith(
        "cap-1",
        "/compact",
        undefined,
      );
    });
  });

  it("triggers onNewSession when the compact nudge Start new thread action is clicked", async () => {
    const onNewSession = vi.fn().mockResolvedValue(undefined);
    const threadMessages: Message[] = [
      {
        id: "m-cap-new-thread-nudge",
        session_id: "cap-1",
        role: "assistant",
        content:
          "This thread is at 68% of its context window. Compact it to keep things fast, or start a fresh thread.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Context is getting full",
          suggestedActions: [
            { label: "Compact this thread", prompt: "/compact" },
            { label: "Start new thread", prompt: "/new" },
          ],
        }),
        created_at: "2026-12-26T00:00:00Z",
      },
    ];
    listMessagesMock.mockResolvedValue(threadMessages);

    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
        onNewSession={onNewSession}
      />,
    );

    const newBtn = await screen.findByRole("button", {
      name: "Start new thread",
    });
    expect(newBtn).toHaveAttribute("title", "/new");
    fireEvent.click(newBtn);
    await waitFor(() => {
      expect(onNewSession).toHaveBeenCalledTimes(1);
    });
    expect(sendPromptMock).not.toHaveBeenCalled();
  });

  it("shows non-interrupting Captain queue placeholder and Queue submit pill while mid-turn", async () => {
    listMessagesMock.mockResolvedValue([]);
    getCaptainLiveStateMock.mockResolvedValue({
      sessionId: "cap-1",
      state: "thinking",
      summary: "Captain is working…",
      activeChildCount: 0,
      activeTurnKind: "user",
      consecutiveWakeups: 0,
      loopGuardPaused: false,
      updatedAt: "2026-12-26T00:00:00Z",
    });

    render(
      <SessionView
        session={{ ...captainSession, agent_connection_id: "agent-1" }}
        projectName="Helix"
        initialIsLoading
        settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
        onOpenSession={vi.fn()}
      />,
    );

    const textarea = await screen.findByPlaceholderText(
      /Captain is working… send anytime to queue next/i,
    );

    // While busy & empty: Stop lives in the docked working status bar above the composer,
    // and <form> contains only the muted disabled Send/Queue button
    const form = textarea.closest("form")!;
    const workingBar = screen.getByTestId("working-status-bar");
    expect(workingBar.nextElementSibling).toBe(form);
    expect(
      within(workingBar).getByTestId("captain-working-indicator"),
    ).toBeInTheDocument();
    // No duplicate Captain working indicator inside the message list
    expect(screen.getAllByTestId("captain-working-indicator")).toHaveLength(1);

    const stopBtn = within(workingBar).getByTestId("composer-stop-btn");
    expect(within(form).queryByTestId("composer-stop-btn")).toBeNull();
    const emptyQueueBtn = within(form).getByTestId("composer-queue-submit-btn");
    expect(stopBtn).toBeEnabled();
    expect(stopBtn).toHaveAttribute("aria-label", "Stop generation");
    expect(stopBtn).toHaveTextContent("Stop");
    expect(emptyQueueBtn).toBeDisabled();
    expect(emptyQueueBtn).toHaveAttribute("aria-label", "Queue next message");

    fireEvent.change(textarea, {
      target: { value: "Also check PR #42 once you finish" },
    });

    const queueBtn = await within(form).findByTestId("composer-queue-submit-btn");
    expect(queueBtn).toBeEnabled();
    expect(queueBtn.textContent).toContain("Queue");
    expect(queueBtn).toHaveAttribute("aria-label", "Queue message");
    expect(within(form).queryByTestId("composer-stop-btn")).toBeNull();

    fireEvent.click(queueBtn);

    await waitFor(() => {
      expect(screen.getByTestId("pending-messages-bar")).toBeTruthy();
    });
    expect(
      screen.getByText("Also check PR #42 once you finish"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Queued — will send next \(won't interrupt current turn\)/i),
    ).toBeTruthy();
    expect(cancelPromptMock).not.toHaveBeenCalled();
    expect(sendPromptMock).not.toHaveBeenCalled();
    expect(within(workingBar).getByTestId("composer-stop-btn")).toBeEnabled();

    // Clicking Stop on the Captain working status bar triggers cancelPrompt cleanly
    fireEvent.click(within(workingBar).getByTestId("composer-stop-btn"));
    await waitFor(() => {
      expect(cancelPromptMock).toHaveBeenCalledWith("cap-1");
    });
  });

  describe("Workstream referencing in Captain Mode", () => {
    it("attaches deduplicated chips from workstreams drawer (desktop keeps drawer open), guards empty send, and updates placeholder + hint", async () => {
      const ws1 = makeCaptainWorkstream("ws-1", "Implement auth middleware", {
        state: "running",
        isRunning: true,
        worktreeBranch: "feat/auth",
      });
      const ws2 = makeCaptainWorkstream("ws-2", "Fix login form", {
        state: "needs_you",
        hasPendingPermission: true,
        worktreeBranch: "feat/login",
      });
      listCaptainWorkstreamsMock.mockResolvedValue([ws1, ws2]);
      listMessagesMock.mockResolvedValue([]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{
            ...DEFAULT_SETTINGS,
            uiMode: "advanced",
            captainAutoOpenWorkstreams: true,
          }}
          onOpenSession={vi.fn()}
        />,
      );

      expect(
        await screen.findByTestId("captain-composer-workstream-hint"),
      ).toHaveTextContent("# for workstreams");

      const refBtn1 = await screen.findByTestId(
        "captain-workstream-reference-ws-1",
      );
      fireEvent.click(refBtn1);

      expect(
        screen.getByTestId("composer-workstream-chip-ws-1"),
      ).toHaveTextContent("Implement auth middleware");
      // Desktop drawer stays open for multi-attach
      expect(screen.getByTestId("captain-workstreams-drawer")).toBeTruthy();

      // Singular placeholder
      const textarea = screen.getByPlaceholderText(
        "Ask Captain about the referenced workstream…",
      );
      expect(textarea).toBeTruthy();

      // Empty-text send guard keeps Send disabled
      const sendBtn = screen.getByRole("button", { name: "Send" });
      expect(sendBtn).toBeDisabled();

      // Clicking Reference again deduplicates
      fireEvent.click(refBtn1);
      expect(
        screen.getAllByTestId("composer-workstream-chip-ws-1"),
      ).toHaveLength(1);

      // Attach second workstream -> plural placeholder
      fireEvent.click(
        screen.getByTestId("captain-workstream-reference-ws-2"),
      );
      expect(
        screen.getByTestId("composer-workstream-chip-ws-2"),
      ).toBeTruthy();
      expect(
        screen.getByPlaceholderText(
          "Ask Captain about the referenced workstreams…",
        ),
      ).toBeTruthy();

      // Removing a chip removes it cleanly
      fireEvent.click(
        screen.getByRole("button", {
          name: "Remove workstream reference Fix login form",
        }),
      );
      expect(screen.queryByTestId("composer-workstream-chip-ws-2")).toBeNull();
    });

    it("closes the workstreams drawer and focuses the composer on mobile (< md) when clicking Reference", async () => {
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("max-width"),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      try {
        const ws1 = makeCaptainWorkstream("ws-1", "Mobile workstream", {
          state: "running",
          isRunning: true,
        });
        listCaptainWorkstreamsMock.mockResolvedValue([ws1]);
        listMessagesMock.mockResolvedValue([]);

        render(
          <SessionView
            session={{ ...captainSession, agent_connection_id: "agent-1" }}
            projectName="Helix"
            settings={{
              ...DEFAULT_SETTINGS,
              uiMode: "advanced",
              captainAutoOpenWorkstreams: true,
            }}
            onOpenSession={vi.fn()}
          />,
        );

        const menuTrigger = await screen.findByTestId(
          "captain-workstream-menu-trigger-ws-1",
        );
        fireEvent.click(menuTrigger);
        fireEvent.click(
          screen.getByTestId("captain-workstream-menu-reference-ws-1"),
        );

        await waitFor(() => {
          expect(
            screen.queryByTestId("captain-workstreams-drawer"),
          ).toBeNull();
        });
        expect(
          screen.getByTestId("composer-workstream-chip-ws-1"),
        ).toBeTruthy();
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it("attaches a workstream chip when clicking the split-pill reference button on CaptainMessageCard", async () => {
      const ws1 = makeCaptainWorkstream("ws-1", "Auth middleware", {
        state: "running",
        isRunning: true,
      });
      listCaptainWorkstreamsMock.mockResolvedValue([ws1]);
      listMessagesMock.mockResolvedValue([
        {
          id: "msg-cap-ref",
          session_id: "cap-1",
          role: "assistant",
          content: "Auth middleware made progress.",
          visibility: "visible",
          metadata_json: JSON.stringify({
            captainMessageKind: "update",
            relatedSessionIds: ["ws-1"],
          }),
          created_at: "2026-12-26T00:00:00Z",
        },
      ]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      const splitRefBtn = await screen.findByTestId(
        "captain-related-workstream-ref-ws-1",
      );
      fireEvent.click(splitRefBtn);

      expect(
        screen.getByTestId("composer-workstream-chip-ws-1"),
      ).toHaveTextContent("Auth middleware");
    });

    it("supports # mention autocomplete with priority ordering, archived query matching, keyboard nav, and zero collision", async () => {
      const wsRunning = makeCaptainWorkstream("ws-run", "Backend API", {
        state: "running",
        isRunning: true,
        updatedAt: "2026-12-26T00:05:00Z",
      });
      const wsNeedsYou = makeCaptainWorkstream("ws-need", "Frontend Login", {
        state: "needs_you",
        hasPendingPermission: true,
        updatedAt: "2026-12-26T00:01:00Z",
      });
      const wsArchived = makeCaptainWorkstream("ws-arch", "Archived Docs", {
        state: "merged",
        dismissedAt: "2026-12-25T00:00:00Z",
      });
      listCaptainWorkstreamsMock.mockResolvedValue([
        wsRunning,
        wsNeedsYou,
        wsArchived,
      ]);
      listMessagesMock.mockResolvedValue([]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(listCaptainWorkstreamsMock).toHaveBeenCalled();
      });

      const textarea = screen.getByPlaceholderText(
        "Type a message...",
      ) as HTMLTextAreaElement;

      // Mid-word hash (PR#123) must NOT open picker
      fireEvent.change(textarea, {
        target: { value: "Check PR#123", selectionStart: 12 },
      });
      expect(screen.queryByTestId("hash-workstream-picker")).toBeNull();

      // Typing # at start opens picker with active workstreams only, ordered needs_you -> running
      fireEvent.change(textarea, {
        target: { value: "#", selectionStart: 1 },
      });
      const picker = await screen.findByTestId("hash-workstream-picker");
      const options = within(picker).getAllByRole("option");
      expect(options).toHaveLength(2);
      expect(options[0].textContent).toContain("Frontend Login");
      expect(options[1].textContent).toContain("Backend API");

      // ArrowDown + Enter selects second option (Backend API) and strips # token
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(
        screen.getByTestId("composer-workstream-chip-ws-run"),
      ).toHaveTextContent("Backend API");
      expect(textarea.value).toBe("");

      // Non-empty query matches archived workstream with Archived badge
      fireEvent.change(textarea, {
        target: { value: "Check #arch", selectionStart: 11 },
      });
      const archPicker = await screen.findByTestId("hash-workstream-picker");
      expect(
        within(archPicker).getByTestId("workstream-picker-archived-ws-arch"),
      ).toHaveTextContent("Archived");

      // Escape dismisses picker
      fireEvent.keyDown(textarea, { key: "Escape" });
      expect(screen.queryByTestId("hash-workstream-picker")).toBeNull();
    });

    it("supports /ws and /workstream live autocomplete in Captain sessions", async () => {
      const ws1 = makeCaptainWorkstream("ws-1", "Auth refactor", {
        state: "running",
        isRunning: true,
      });
      listCaptainWorkstreamsMock.mockResolvedValue([ws1]);
      listMessagesMock.mockResolvedValue([]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(listCaptainWorkstreamsMock).toHaveBeenCalled();
      });

      const textarea = screen.getByPlaceholderText(
        "Type a message...",
      ) as HTMLTextAreaElement;

      fireEvent.change(textarea, {
        target: { value: "/ws auth", selectionStart: 8 },
      });

      const slashPicker = await screen.findByTestId("slash-workstream-picker");
      expect(slashPicker.textContent).toContain("Auth refactor");

      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(
        screen.getByTestId("composer-workstream-chip-ws-1"),
      ).toHaveTextContent("Auth refactor");
      expect(textarea.value).toBe("");
    });

    it("injects <referenced_workstreams> into outbound prompt, encodes clickable sent badges, styles deleted badges, and restores chips on send failure", async () => {
      const onOpenSession = vi.fn();
      const ws1 = makeCaptainWorkstream("ws-1", "Auth middleware", {
        state: "running",
        isRunning: true,
        projectName: "helix-api",
        worktreeBranch: "feat/auth",
      });
      listCaptainWorkstreamsMock.mockResolvedValue([ws1]);

      const existingSentContent = encodeChatBadgesForMessage(
        {
          workstreams: [
            {
              sessionId: "ws-1",
              title: "Auth middleware",
              projectName: "helix-api",
              worktreeBranch: "feat/auth",
            },
            {
              sessionId: "ws-deleted",
              title: "Old deleted task",
            },
          ],
        },
        "Check both of these please.",
      );
      listMessagesMock.mockResolvedValue([
        {
          id: "msg-user-sent",
          session_id: "cap-1",
          role: "user",
          content: existingSentContent,
          visibility: "visible",
          created_at: "2026-12-26T00:00:00Z",
        },
      ]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={onOpenSession}
        />,
      );

      // Clickable live sent badge opens session
      const liveSentBadge = await screen.findByTestId(
        "sent-workstream-badge-ws-1",
      );
      fireEvent.click(liveSentBadge);
      expect(onOpenSession).toHaveBeenCalledWith("ws-1");

      // Deleted sent badge renders fallback styling and is not clickable
      const deletedBadge = screen.getByTestId(
        "sent-workstream-badge-ws-deleted",
      );
      expect(deletedBadge).toHaveAttribute("data-workstream-deleted", "true");
      expect(deletedBadge.tagName.toLowerCase()).toBe("span");

      // Attach ws-1 via # picker, type text, and send
      const textarea = screen.getByPlaceholderText(
        "Type a message...",
      ) as HTMLTextAreaElement;
      fireEvent.change(textarea, {
        target: { value: "#auth", selectionStart: 5 },
      });
      await screen.findByTestId("hash-workstream-picker");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(
        screen.getByTestId("composer-workstream-chip-ws-1"),
      ).toBeTruthy();

      fireEvent.change(textarea, {
        target: { value: "What is the current status?", selectionStart: 27 },
      });

      // Simulate send failure first to verify chip restoration
      sendPromptMock.mockRejectedValueOnce(new Error("Network offline"));
      fireEvent.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(sendPromptMock).toHaveBeenCalledTimes(1);
      });

      // Verify outbound prompt contains <referenced_workstreams> enriched with live state
      const sentPrompt = sendPromptMock.mock.calls[0][1] as string;
      expect(sentPrompt).toContain("<referenced_workstreams>");
      expect(sentPrompt).toContain('session_id="ws-1"');
      expect(sentPrompt).toContain('state="running"');
      expect(sentPrompt).toContain('project_name="helix-api"');
      expect(sentPrompt).toContain('worktree_branch="feat/auth"');
      expect(sentPrompt).toContain("What is the current status?");

      // Verify persisted displayContent has badges + clean user text (no raw XML)
      const persistedContent = createMessageMock.mock.calls[0][2] as string;
      expect(persistedContent).toContain("HELIX_CHAT_BADGES:");
      expect(persistedContent).toContain('"sessionId":"ws-1"');
      expect(persistedContent).not.toContain("<referenced_workstreams>");

      // Retryable failed bubble retains the workstream without leaking chips onto the composer
      await screen.findByTestId("optimistic-message-status-failed");
      expect(
        screen.queryByTestId("composer-workstream-chip-ws-1"),
      ).not.toBeInTheDocument();

      // Clicking Edit restores the workstream chip cleanly into the composer
      fireEvent.click(screen.getByTestId("optimistic-restore-btn"));
      await waitFor(() => {
        expect(
          screen.getByTestId("composer-workstream-chip-ws-1"),
        ).toBeTruthy();
      });
    });

    it("persists chosen suggested action label on the card, attaches replyToCard back-link on user message, survives reload, and scrolls/highlights older windowed cards", async () => {
      const storageKey = "helix_captain_acted_cards_v1:cap-1";
      // Seed legacy string-array format for an older card to verify backward compatibility
      localStorage.setItem(storageKey, JSON.stringify(["m-legacy-acted"]));

      const oldMilestone: Message = {
        id: "m-old-milestone",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #284 passed all checks and is ready to merge.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #284 reviewed & approved",
          suggestedActions: [
            {
              label: "Approve & merge #284 on green",
              prompt: "Approve and merge PR #284 once CI is green.",
            },
            {
              label: "Hold off",
              prompt: "Hold off on merging PR #284 for now.",
            },
          ],
        }),
        created_at: "2026-12-25T00:00:01Z",
      };

      const legacyActedMilestone: Message = {
        id: "m-legacy-acted",
        session_id: "cap-1",
        role: "assistant",
        content: "Legacy acknowledged milestone.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Legacy Milestone",
          suggestedActions: [{ label: "Ship it", prompt: "Ship it now." }],
        }),
        created_at: "2026-12-25T00:00:02Z",
      };

      const threadMessages: Message[] = [oldMilestone, legacyActedMilestone];
      listMessagesMock.mockImplementation(async () => [...threadMessages]);
      createMessageMock.mockImplementation(
        async (_sid: string, role: string, content: string) => {
          const created: Message = {
            id: `m-user-${threadMessages.length + 1}`,
            session_id: "cap-1",
            role: role as Message["role"],
            content,
            visibility: "visible",
            created_at: "2026-12-25T00:00:10Z",
          };
          threadMessages.push(created);
          return created;
        },
      );

      const { unmount } = render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      // Legacy string-array card is recognized as acted (no suggested actions, no Selected label)
      const legacyEl = await screen.findByText("Legacy Milestone");
      const legacyCard = legacyEl.closest('[data-testid="captain-message-card"]') as HTMLElement;
      expect(within(legacyCard).queryByTestId("captain-suggested-actions")).toBeNull();
      expect(within(legacyCard).queryByTestId("captain-selected-action")).toBeNull();

      // Click suggested action on oldMilestone
      const approveBtn = await screen.findByRole("button", {
        name: "Approve & merge #284 on green",
      });
      fireEvent.click(approveBtn);

      // Raw prompt sent to LLM is NOT polluted with badge metadata
      await waitFor(() => {
        expect(sendPromptMock).toHaveBeenCalledWith(
          "cap-1",
          "Approve and merge PR #284 once CI is green.",
          undefined,
        );
      });

      // Persisted user message contains replyToCard badge
      const persistedContent = createMessageMock.mock.calls[0][2] as string;
      expect(persistedContent).toContain("<!--HELIX_CHAT_BADGES:");
      expect(persistedContent).toContain('"messageId":"m-old-milestone"');
      expect(persistedContent).toContain('"selectedLabel":"Approve & merge #284 on green"');

      // Card immediately shows the chosen option footer
      const milestoneCard = screen
        .getByText("PR #284 reviewed & approved")
        .closest('[data-testid="captain-message-card"]') as HTMLElement;
      await waitFor(() => {
        expect(
          within(milestoneCard).getByTestId("captain-selected-action"),
        ).toHaveTextContent("Selected: Approve & merge #284 on green");
      });

      // User message displays clickable back-link pill
      const backLinkBtn = await screen.findByTestId(
        "sent-reply-to-card-m-old-milestone",
      );
      expect(backLinkBtn).toHaveTextContent("Re: PR #284 reviewed & approved");

      // Unmount, clear localStorage, and add 90 filler messages (> INITIAL_VISIBLE_MESSAGES=80)
      // between the milestone and the user reply to verify BOTH cross-device reconstruction
      // (no localStorage) AND windowed scroll expansion!
      unmount();
      localStorage.removeItem(storageKey);

      const userReplyMsg = threadMessages[threadMessages.length - 1];
      const fillerMessages: Message[] = Array.from({ length: 90 }, (_, idx) => ({
        id: `m-filler-${idx}`,
        session_id: "cap-1",
        role: idx % 2 === 0 ? "assistant" : "user",
        content: `Filler message #${idx}`,
        visibility: "visible",
        created_at: `2026-12-25T00:${String(Math.floor(idx / 60) + 1).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}Z`,
      }));
      const windowedMessages: Message[] = [
        oldMilestone,
        ...fillerMessages,
        userReplyMsg,
      ];
      listMessagesMock.mockImplementation(async () => [...windowedMessages]);

      const scrollIntoViewMock = vi
        .spyOn(HTMLElement.prototype, "scrollIntoView")
        .mockImplementation(() => {});

      try {
        render(
          <SessionView
            session={{ ...captainSession, agent_connection_id: "agent-1" }}
            projectName="Helix"
            settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
            onOpenSession={vi.fn()}
          />,
        );

        // Initially oldMilestone is outside the rendered 80-message window
        const reloadedBackLink = await screen.findByTestId(
          "sent-reply-to-card-m-old-milestone",
        );
        expect(screen.queryByText("PR #284 reviewed & approved")).toBeNull();

        // Clicking the back-link expands the window, mounts oldMilestone with reconstructed Selected footer,
        // scrolls smoothly to it, and applies the highlight ring!
        fireEvent.click(reloadedBackLink);

        const expandedTitle = await screen.findByText(
          "PR #284 reviewed & approved",
        );
        const expandedCard = expandedTitle.closest(
          '[data-testid="captain-message-card"]',
        ) as HTMLElement;
        expect(
          within(expandedCard).getByTestId("captain-selected-action"),
        ).toHaveTextContent("Selected: Approve & merge #284 on green");

        await waitFor(() => {
          expect(scrollIntoViewMock).toHaveBeenCalledWith({
            behavior: "smooth",
            block: "center",
          });
        });

        const targetWrapper = expandedCard.closest(
          '[data-message-id="m-old-milestone"]',
        ) as HTMLElement;
        expect(targetWrapper.className).toContain("ring-2");
      } finally {
        scrollIntoViewMock.mockRestore();
      }
    });

    it("queues suggested action with replyToCard badge when Captain is busy and immediately shows Selected footer", async () => {
      const busyMilestone: Message = {
        id: "m-busy-milestone",
        session_id: "cap-1",
        role: "assistant",
        content: "Tests passed on branch feat/foo.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Branch feat/foo ready",
          suggestedActions: [
            {
              label: "Open PR",
              prompt: "Open a PR for feat/foo.",
            },
          ],
        }),
        created_at: "2026-12-25T00:00:01Z",
      };
      listMessagesMock.mockResolvedValue([busyMilestone]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      const openPrBtn = await screen.findByRole("button", { name: "Open PR" });

      // Mark Captain as busy with an active wakeup turn
      act(() => {
        emitEvent("captain-status", {
          sessionId: "cap-1",
          state: "thinking",
          summary: "Running checks…",
          activeChildCount: 0,
          activeTurnKind: "wakeup",
          consecutiveWakeups: 1,
          loopGuardPaused: false,
          updatedAt: "2026-12-25T00:00:02Z",
        } satisfies CaptainStatusEvent);
      });

      fireEvent.click(openPrBtn);

      // Should NOT send immediately while busy; should queue in PendingMessagesBar
      expect(sendPromptMock).not.toHaveBeenCalled();
      const pendingBar = await screen.findByTestId("pending-messages-bar");
      expect(pendingBar).toHaveTextContent("Open a PR for feat/foo.");

      // Card immediately shows chosen option footer
      expect(screen.getByTestId("captain-selected-action")).toHaveTextContent(
        "Selected: Open PR",
      );
    });

    it("rapid-fire triage in Focus Triage Deck immediately dismisses card 1, keeps card 2 enabled, and queues card 2 while card 1's turn is still running", async () => {
      const card1: Message = {
        id: "m-triage-1",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #501 is ready for merge.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #501 ready",
          suggestedActions: [
            { label: "Merge #501", prompt: "Merge PR #501 now." },
            { label: "Hold #501", prompt: "Hold PR #501." },
          ],
        }),
        created_at: "2026-12-25T00:00:02Z",
      };
      const card2: Message = {
        id: "m-triage-2",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #502 is ready for merge.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #502 ready",
          suggestedActions: [
            { label: "Merge #502", prompt: "Merge PR #502 now." },
            { label: "Hold #502", prompt: "Hold PR #502." },
          ],
        }),
        created_at: "2026-12-25T00:00:01Z",
      };
      const threadMessages: Message[] = [card2, card1];
      listMessagesMock.mockImplementation(async () => [...threadMessages]);
      createMessageMock.mockImplementation(
        async (sid: string, role: string, content: string) => {
          const msg: Message = {
            id: `m-user-${threadMessages.length + 1}`,
            session_id: sid,
            role: role as Message["role"],
            content,
            visibility: "visible",
            created_at: new Date().toISOString(),
          };
          threadMessages.push(msg);
          return msg;
        },
      );

      // Keep sendPrompt pending to simulate a slow in-flight Captain LLM turn
      let resolveFirstTurn: () => void = () => {};
      sendPromptMock.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstTurn = resolve;
          }),
      );

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      // Focus Triage Deck shows 1 of 2 (LIFO newest first: PR #501)
      const deck = await screen.findByTestId("captain-focus-triage-deck");
      expect(within(deck).getByTestId("focus-deck-stepper")).toHaveTextContent(
        "1 of 2",
      );
      expect(within(deck).getByTestId("focus-deck-title")).toHaveTextContent(
        "PR #501 ready",
      );

      // Click action on card 1
      fireEvent.click(within(deck).getByTestId("focus-deck-action-0"));

      // Card 1 immediately dismisses and card 2 appears with ENABLED action buttons
      // even though card 1's sendPrompt has NOT resolved!
      expect(within(deck).getByTestId("focus-deck-title")).toHaveTextContent(
        "PR #502 ready",
      );
      const card2Btn = within(deck).getByTestId("focus-deck-action-0");
      expect(card2Btn).toBeEnabled();
      expect(card2Btn).toHaveTextContent("Merge #502");

      // Immediately click action on card 2 while card 1's turn is still in flight
      fireEvent.click(card2Btn);

      // Focus Triage Deck immediately clears to "All caught up"
      expect(
        await screen.findByTestId("focus-deck-all-caught-up"),
      ).toBeInTheDocument();

      // Card 1 was sent directly to sendPrompt; card 2 was cleanly queued in PendingMessagesBar
      await waitFor(() => {
        expect(sendPromptMock).toHaveBeenCalledTimes(1);
        expect(sendPromptMock).toHaveBeenCalledWith(
          "cap-1",
          "Merge PR #501 now.",
          undefined,
        );
      });
      const pendingBar = await screen.findByTestId("pending-messages-bar");
      expect(pendingBar).toHaveTextContent("Merge PR #502 now.");

      // Both in-thread milestone cards show their chosen option pills
      const selectedBadges = screen.getAllByTestId("captain-selected-action");
      expect(selectedBadges).toHaveLength(2);
      expect(selectedBadges.map((el) => el.textContent)).toEqual(
        expect.arrayContaining([
          "Selected: Merge #501",
          "Selected: Merge #502",
        ]),
      );

      resolveFirstTurn();
    });

    it("contains replyToCard, dispatchTarget, attachment, and sibling user-message badge pills within narrow mobile bubbles", async () => {
      const longTitle =
        "Root cause found: old PR #130 card on mobile overflows past the right edge of the user message bubble";
      const longDispatchSummary =
        "Remote Worker · linux-build-node-west-04 · Claude Code (Sonnet)";
      const userReplyContent = encodeChatBadgesForMessage(
        {
          dispatchTarget: {
            destination: "remote",
            summary: longDispatchSummary,
            tone: "sky",
          },
          replyToCard: {
            messageId: "m-card-overflow",
            title: longTitle,
            kind: "milestone",
          },
          command: {
            name: "super-long-slash-command-name-for-mobile-check",
            description: "Run mobile overflow check",
          },
          skill: {
            name: "very-long-skill-identifier-for-mobile-check",
            description: "Skill description",
          },
          macros: [
            {
              trigger: "very-long-macro-trigger-name-for-mobile-check",
              description: "Macro description",
              expandedText: "Expanded macro body",
            },
          ],
          quotes: [
            {
              text: "Quoted message text that is much wider than a 390px mobile user bubble",
            },
          ],
          workstreams: [
            {
              sessionId: "ws-active-mobile",
              title: "Active workstream with a very long title for mobile truncation",
            },
            {
              sessionId: "ws-deleted-mobile",
              title: "Deleted workstream with a very long title for mobile truncation",
            },
          ],
        },
        "Go ahead and fix it.",
      );

      listCaptainWorkstreamsMock.mockResolvedValue([
        {
          sessionId: "ws-active-mobile",
          title: "Active workstream with a very long title for mobile truncation",
          status: "active",
          agentConnectionId: "agent-1",
          updatedAt: "2026-12-25T00:00:00Z",
          messageCount: 2,
          isRunning: false,
          isProjectCaptain: false,
        },
      ]);

      listMessagesMock.mockResolvedValue([
        {
          id: "m-user-mobile-badges",
          session_id: "cap-1",
          role: "user",
          content: userReplyContent,
          attachments: JSON.stringify([
            {
              id: "att-img-mobile",
              kind: "image",
              name: "very-long-mobile-screenshot-filename-for-bubble-containment.png",
              mimeType: "image/png",
              size: 1024,
              data: "iVBORw0KGgo=",
            },
            {
              id: "att-file-mobile",
              kind: "file",
              name: "very-long-diagnostic-report-filename-for-bubble-containment.txt",
              mimeType: "text/plain",
              size: 2048,
            },
          ]),
          visibility: "visible",
          created_at: "2026-12-25T00:01:00Z",
        },
      ]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      const dispatchBadge = await screen.findByTestId(
        "sent-dispatch-target-badge",
      );
      expect(dispatchBadge.className).toContain("max-w-[min(280px,100%)]");
      expect(dispatchBadge.className).toContain("min-w-0");
      expect(dispatchBadge.className).not.toContain("max-w-[280px]");
      expect(
        dispatchBadge.querySelector("svg")?.getAttribute("class"),
      ).toContain("shrink-0");
      const dispatchLabel = dispatchBadge.querySelector("span");
      expect(dispatchLabel?.className).toContain("min-w-0");
      expect(dispatchLabel?.className).toContain("truncate");

      const replyBtn = await screen.findByTestId(
        "sent-reply-to-card-m-card-overflow",
      );
      expect(replyBtn).toHaveAttribute(
        "title",
        `Jump to ${longTitle}`,
      );
      expect(replyBtn.className).toContain("max-w-[min(280px,100%)]");
      expect(replyBtn.className).toContain("min-w-0");
      expect(replyBtn.className).not.toContain("max-w-[280px]");
      expect(replyBtn.querySelector("svg")?.getAttribute("class")).toContain(
        "shrink-0",
      );
      const replyLabel = replyBtn.querySelector("span");
      expect(replyLabel?.className).toContain("min-w-0");
      expect(replyLabel?.className).toContain("truncate");

      // Parent flex row, outer badge wrapper, and bubble container all constrain width cleanly
      const badgeRow = replyBtn.parentElement as HTMLElement;
      expect(badgeRow.className).toContain("max-w-full");
      expect(badgeRow.className).toContain("min-w-0");
      const badgeSection = badgeRow.parentElement as HTMLElement;
      expect(badgeSection.className).toContain("max-w-full");
      expect(badgeSection.className).toContain("min-w-0");
      const bubble = badgeSection.parentElement as HTMLElement;
      expect(bubble).toHaveClass(
        "max-w-full",
        "sm:max-w-[75%]",
        "px-3",
        "sm:px-4",
        "min-w-0",
        "overflow-hidden",
      );
      expect(bubble).not.toHaveClass("max-w-[75%]");
      expect(bubble.parentElement).toHaveClass("flex", "min-w-0", "justify-end");

      // Attachment pills preserve desktop upper bounds while clamping to 100% on narrow viewports
      const imageAttBtn = screen.getByRole("button", {
        name: "Preview very-long-mobile-screenshot-filename-for-bubble-containment.png",
      });
      expect(imageAttBtn.className).toContain("max-w-[min(200px,100%)]");
      expect(imageAttBtn.className).toContain("min-w-0");
      expect(imageAttBtn.querySelector("span.truncate")?.className).toContain(
        "min-w-0",
      );
      const fileAttBtn = screen.getByRole("button", {
        name: "Download very-long-diagnostic-report-filename-for-bubble-containment.txt",
      });
      expect(fileAttBtn.className).toContain("max-w-[min(240px,100%)]");
      expect(fileAttBtn.className).toContain("min-w-0");
      expect(fileAttBtn.querySelector("span.truncate")?.className).toContain(
        "min-w-0",
      );

      // Sibling badges inside the same user bubble
      const quoteBadge = screen.getByTestId("sent-quote-badge");
      const activeWsBadge = screen.getByTestId(
        "sent-workstream-badge-ws-active-mobile",
      );
      const deletedWsBadge = screen.getByTestId(
        "sent-workstream-badge-ws-deleted-mobile",
      );
      const commandBadge = screen
        .getByText("/super-long-slash-command-name-for-mobile-check")
        .closest("span.inline-flex") as HTMLElement;
      const skillBadge = screen
        .getByText("$very-long-skill-identifier-for-mobile-check")
        .closest("span.inline-flex") as HTMLElement;
      const macroBadge = screen
        .getByText("!very-long-macro-trigger-name-for-mobile-check")
        .closest("button") as HTMLElement;

      for (const pill of [quoteBadge, activeWsBadge, deletedWsBadge]) {
        expect(pill.className).toContain("max-w-[min(240px,100%)]");
        expect(pill.className).toContain("min-w-0");
        expect(pill.className).not.toMatch(/max-w-\[\d+px\]/);
        const innerLabel = pill.querySelector("span.truncate");
        expect(innerLabel).not.toBeNull();
        expect(innerLabel?.className).toContain("min-w-0");
        expect(innerLabel?.className).toContain("truncate");
      }

      for (const pill of [commandBadge, skillBadge, macroBadge]) {
        expect(pill.className).toContain("max-w-full");
        expect(pill.className).toContain("min-w-0");
        expect(pill.className).not.toMatch(/max-w-\[\d+px\]/);
        const innerLabel = pill.querySelector("span.truncate");
        expect(innerLabel).not.toBeNull();
        expect(innerLabel?.className).toContain("min-w-0");
        expect(innerLabel?.className).toContain("truncate");
      }

      // Expanding a macro pill renders its trigger with min-w-0 truncate (not shrink-0)
      fireEvent.click(macroBadge);
      const expandedTriggers = screen.getAllByText(
        "!very-long-macro-trigger-name-for-mobile-check",
      );
      const expandedHeaderTrigger = expandedTriggers.find(
        (el) => el.closest("button") !== macroBadge,
      );
      expect(expandedHeaderTrigger).toBeDefined();
      expect(expandedHeaderTrigger?.className).toContain("min-w-0");
      expect(expandedHeaderTrigger?.className).toContain("truncate");
      expect(expandedHeaderTrigger?.className).not.toContain("shrink-0");
    });

    it("hydrates backend-persisted acted/dismissed Captain cards on fresh localStorage (mobile) and applies live captain-card-acted events", async () => {
      // Simulate a fresh mobile browser with completely empty localStorage
      localStorage.clear();

      const cardActedOnDesktop: Message = {
        id: "m-desktop-acted",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #701 checks passed.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #701 Ready",
          suggestedActions: [
            { label: "Approve & merge #701", prompt: "Merge PR #701." },
            { label: "Hold off", prompt: "Hold PR #701." },
          ],
        }),
        created_at: "2026-12-28T01:00:01Z",
      };

      const cardDismissedOnDesktop: Message = {
        id: "m-desktop-dismissed",
        session_id: "cap-1",
        role: "assistant",
        content: "Old alert from 3 days ago.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "alert",
          title: "Old Alert",
          suggestedActions: [
            { label: "Investigate", prompt: "Investigate old alert." },
          ],
        }),
        created_at: "2026-12-25T01:00:01Z",
      };

      const cardStillActive: Message = {
        id: "m-still-active",
        session_id: "cap-1",
        role: "assistant",
        content: "PR #702 is waiting for review.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "PR #702 Ready",
          suggestedActions: [
            { label: "Merge #702", prompt: "Merge PR #702." },
          ],
        }),
        created_at: "2026-12-29T01:00:01Z",
      };

      listMessagesMock.mockResolvedValue([
        cardActedOnDesktop,
        cardDismissedOnDesktop,
        cardStillActive,
      ]);
      listActedCaptainCardsMock.mockResolvedValue([
        {
          sessionId: "cap-1",
          messageId: "m-desktop-acted",
          actedAt: 1735400000000,
          selectedLabel: "Approve & merge #701",
        },
        {
          sessionId: "cap-1",
          messageId: "m-desktop-dismissed",
          actedAt: 1735300000000,
          selectedLabel: null,
        },
      ]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      // Only the truly active card (#702) appears in the Focus Triage Deck & retains action buttons
      const deck = await screen.findByTestId("captain-focus-triage-deck");
      expect(within(deck).getByTestId("focus-deck-title")).toHaveTextContent(
        "PR #702 Ready",
      );
      expect(
        screen.queryByRole("button", { name: "Approve & merge #701" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Investigate" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("captain-selected-action"),
      ).toHaveTextContent("Selected: Approve & merge #701");

      // Desktop acts on PR #702 and broadcasts captain-card-acted over WebSocket
      act(() => {
        emitEvent("captain-card-acted", {
          sessionId: "cap-1",
          messageId: "m-still-active",
          actedAt: 1735450000000,
          selectedLabel: "Merge #702",
        });
      });

      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Merge #702" }),
        ).not.toBeInTheDocument();
        expect(
          screen.getByTestId("focus-deck-all-caught-up"),
        ).toBeInTheDocument();
      });
      const selectedBadges = screen.getAllByTestId("captain-selected-action");
      expect(selectedBadges.map((el) => el.textContent)).toEqual(
        expect.arrayContaining([
          "Selected: Approve & merge #701",
          "Selected: Merge #702",
        ]),
      );
    });

    it("treats urgency: info Captain notification as acknowledged when dismissed in dismissedActionItemIds and persists card actions to backend", async () => {
      const infoCard: Message = {
        id: "m-info-card",
        session_id: "cap-1",
        role: "assistant",
        content: "Nightly build finished cleanly.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Nightly Build Green",
          notificationId: "notif-info-1",
          suggestedActions: [
            { label: "Deploy staging", prompt: "Deploy to staging." },
          ],
        }),
        created_at: "2026-12-28T06:00:00Z",
      };

      const activeCard: Message = {
        id: "m-local-persist",
        session_id: "cap-1",
        role: "assistant",
        content: "Ready to run release script.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Release Ready",
          suggestedActions: [
            { label: "Publish release", prompt: "Run release script." },
          ],
        }),
        created_at: "2026-12-29T06:00:00Z",
      };

      listMessagesMock.mockResolvedValue([infoCard, activeCard]);
      listNotificationsMock.mockResolvedValue([
        {
          id: "notif-info-1",
          projectId: "proj-1",
          sessionId: "cap-1",
          kind: "captain_milestone",
          urgency: "info",
          title: "Nightly Build Green",
          body: "Nightly build finished cleanly.",
          actionPayloadJson: JSON.stringify({
            captainSessionId: "cap-1",
            messageId: "m-info-card",
          }),
          readAt: null,
          dismissedAt: null,
          createdAt: "2026-12-28T06:00:00Z",
        },
      ]);
      listDismissedInboxActionItemsMock.mockResolvedValue(["notif:notif-info-1"]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      // The urgency: "info" card dismissed in dismissedActionItemIds must be acknowledged
      const releaseBtn = await screen.findByRole("button", {
        name: "Publish release",
      });
      expect(
        screen.queryByRole("button", { name: "Deploy staging" }),
      ).not.toBeInTheDocument();
      const cards = screen.getAllByTestId("captain-message-card");
      expect(
        within(cards[0]).getByTestId("captain-message-acknowledged-badge"),
      ).toBeInTheDocument();

      // Acting on the active card persists sessionId, messageId, and selectedLabel to backend
      fireEvent.click(releaseBtn);
      await waitFor(() => {
        expect(markCaptainCardActedMock).toHaveBeenCalledWith(
          "cap-1",
          "m-local-persist",
          "Publish release",
        );
      });
    });

    it("does not transiently flash old Captain milestone cards as actionable while notifications are loading or when outside the 200-row notification window", async () => {
      const oldCardOutsideWindow: Message = {
        id: "m-old-outside-200",
        session_id: "cap-1",
        role: "assistant",
        content: "Milestone from 10 days ago.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Ancient PR #12",
          notificationId: "notif-ancient-12",
          suggestedActions: [
            { label: "Merge #12", prompt: "Merge PR #12." },
          ],
        }),
        created_at: "2026-12-18T00:00:00Z",
      };

      const notificationlessActedCard: Message = {
        id: "m-local-acted-on-desktop",
        session_id: "cap-1",
        role: "assistant",
        content: "Notification-less milestone already acted on desktop.",
        visibility: "visible",
        metadata_json: JSON.stringify({
          captainMessageKind: "milestone",
          title: "Local Acted PR #13",
          suggestedActions: [
            { label: "Ship #13", prompt: "Ship PR #13." },
          ],
        }),
        created_at: "2026-12-19T00:00:00Z",
      };

      listMessagesMock.mockResolvedValue([
        oldCardOutsideWindow,
        notificationlessActedCard,
      ]);
      let resolveNotifs: ((items: Notification[]) => void) | null = null;
      listNotificationsMock.mockImplementation(
        () =>
          new Promise<Notification[]>((resolve) => {
            resolveNotifs = resolve;
          }),
      );
      listActedCaptainCardsMock.mockResolvedValue([
        {
          sessionId: "cap-1",
          messageId: "m-local-acted-on-desktop",
          actedAt: 1735300000000,
          selectedLabel: "Ship #13",
        },
      ]);

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onOpenSession={vi.fn()}
        />,
      );

      // Wait for messages to render while listNotifications/hydration is STILL pending
      expect(await screen.findByText("Ancient PR #12")).toBeInTheDocument();
      expect(screen.getByText("Local Acted PR #13")).toBeInTheDocument();
      // Must NOT flash actionable buttons or Acknowledge controls for either card while loading
      expect(
        screen.queryByRole("button", { name: "Merge #12" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Ship #13" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("captain-message-acknowledge-btn"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("captain-focus-triage-deck"),
      ).not.toBeInTheDocument();

      // Resolve notifications without notif-ancient-12 (simulating outside 200-row window).
      // Any follow-up check for the missing ID also resolves without it.
      listNotificationsMock.mockResolvedValue([]);
      await act(async () => {
        resolveNotifs?.([]);
      });

      // Both cards resolve cleanly as Acknowledged — neither ever resurrects as actionable
      await waitFor(() => {
        expect(
          screen.getAllByTestId("captain-message-acknowledged-badge"),
        ).toHaveLength(2);
      });
      expect(
        screen.getByTestId("captain-selected-action"),
      ).toHaveTextContent("Selected: Ship #13");
      expect(
        screen.queryByRole("button", { name: "Merge #12" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Ship #13" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("captain-focus-triage-deck"),
      ).not.toBeInTheDocument();
    });
  });

  it.each(["advanced", "simple"] as const)(
    "auto-collapses the docked Focus Triage Deck when its active card duplicates the inline workflow gate (%s mode)",
    async (uiMode) => {
      resetFocusTriageDeckSessionState();
      const teamworkRun: TeamworkRun = {
        id: "run-368",
        session_id: "cap-1",
        preset_id: null,
        goal_prompt: "Ship PR #368",
        status: "awaiting_gate",
        config_json: "{}",
        error: null,
        workflow_id: "repo:feature-ship",
        workflow_slug: "feature-ship",
        execution_mode: "strict_workflow",
        created_at: "2026-12-25T00:00:00Z",
        updated_at: "2026-12-25T00:00:05Z",
      };
      const gateTask: TeamworkTask = {
        id: "gate-task-1",
        run_id: "run-368",
        task_key: "merge_gate",
        title: "Merge PR #368",
        description: "",
        acceptance_criteria: "",
        assigned_role: "reviewer",
        depends_on_json: "[]",
        status: "awaiting_gate",
        use_worktree: false,
        worktree_merged: false,
        retry_count: 0,
        max_retries: 0,
        position: 0,
        node_kind: "human_gate",
        created_at: "2026-12-25T00:00:00Z",
        updated_at: "2026-12-25T00:00:05Z",
      };
      const gateActionItem: ActionNeededItem = {
        id: "workflow_gate:run-368:gate-task-1",
        kind: "workflow_approval_gate",
        projectId: "proj-1",
        projectName: "Helix",
        projectAccentColor: null,
        sessionId: "cap-1",
        sessionTitle: "Captain · Helix",
        title: "Ready to Merge PR #368?",
        subtitle: "All stages passed.",
        createdAt: "2026-12-25T00:00:05Z",
        payload: {
          runId: "run-368",
          taskId: "gate-task-1",
          taskKey: "merge_gate",
          sessionId: "cap-1",
          workflowId: "repo:feature-ship",
          workflowSlug: "feature-ship",
          workflowName: "Feature Ship Pipeline",
          stageName: "Merge PR #368",
          title: "Ready to Merge PR #368?",
          prompt: "Review before merge.",
          summary: "All stages passed.",
          previewArtifacts: [],
          upstreamOutputs: {},
          summaryPills: [],
          availableActions: {
            approve: { enabled: true, label: "Approve & Merge" },
            requestChanges: {
              enabled: true,
              label: "Request Changes",
              routeTo: "implement",
            },
            abort: { enabled: true, label: "Abort" },
          },
          createdAt: "2026-12-25T00:00:05Z",
        },
      };

      vi.mocked(listTeamworkRunsForSession).mockResolvedValueOnce([teamworkRun]);
      vi.mocked(getTeamworkRunSnapshot).mockResolvedValueOnce({
        run: teamworkRun,
        tasks: [gateTask],
        notes: [],
        artifacts: [],
      });

      render(
        <SessionView
          session={{ ...captainSession, agent_connection_id: "agent-1" }}
          projectName="Helix"
          settings={{ ...DEFAULT_SETTINGS, uiMode }}
          inboxActionNeededItems={[gateActionItem]}
          onOpenSession={vi.fn()}
        />,
      );

      // Inline gate hero card is rendered in the chat stream.
      const inlineGate = await screen.findByTestId(
        "workflow-human-gate-compact-card",
      );
      expect(inlineGate).toHaveAttribute("data-gate-task-id", "gate-task-1");

      // Docked deck collapses to the compact chip instead of duplicating the gate.
      const chip = await screen.findByTestId("focus-deck-minimized-chip");
      expect(chip).toHaveTextContent("Ready to Merge PR #368?");
      expect(
        screen.queryByTestId("captain-focus-triage-deck"),
      ).not.toBeInTheDocument();

      // Manual expansion still reveals the full docked deck with gate actions.
      fireEvent.click(screen.getByTestId("focus-deck-expand-btn"));
      const deck = screen.getByTestId("captain-focus-triage-deck");
      expect(within(deck).getByTestId("focus-deck-action-0")).toHaveTextContent(
        "Approve & Merge",
      );
    },
  );
});
