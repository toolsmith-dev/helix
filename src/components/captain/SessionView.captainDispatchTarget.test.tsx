import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import SessionView from "../SessionView";
import { DEFAULT_SETTINGS } from "../../settings";
import { clearAllSessionSidePanelStates } from "../../utils/sessionSidePanelState";
import { replacePendingQueueState } from "../../utils/pendingMessages";
import type {
  AgentConnection,
  Message,
  Project,
  Session,
  WorkerNode,
} from "../../types";

vi.mock("../../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => false),
    isLocalBackend: vi.fn(() => false),
    getActiveBackendId: () => "local",
    getActiveRemoteBackend: () => null,
    backendListen: vi.fn(async () => () => {}),
  };
});

const listMessagesMock = vi.fn();
const createMessageMock = vi.fn();
const sendPromptMock = vi.fn();
const listAgentConnectionsMock = vi.fn();
const listWorkerNodesMock = vi.fn();
const getHostResourceSnapshotMock = vi.fn();
const getWorkerNodesTelemetryMock = vi.fn();
const probeAgentConfigOptionsMock = vi.fn();
const probeWorkerNodeMock = vi.fn();
const probeWorkerAgentConfigOptionsMock = vi.fn();

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api")>();
  const stubbed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(actual)) {
    stubbed[k] = typeof v === "function" ? vi.fn().mockResolvedValue(undefined) : v;
  }
  return {
    ...stubbed,
    listMessagesForSession: (...args: unknown[]) => listMessagesMock(...args),
    createMessage: (...args: unknown[]) => createMessageMock(...args),
    sendPrompt: (...args: unknown[]) => sendPromptMock(...args),
    listAgentConnections: (...args: unknown[]) =>
      listAgentConnectionsMock(...args),
    listWorkerNodes: (...args: unknown[]) => listWorkerNodesMock(...args),
    getHostResourceSnapshot: (...args: unknown[]) =>
      getHostResourceSnapshotMock(...args),
    getWorkerNodesTelemetry: (...args: unknown[]) =>
      getWorkerNodesTelemetryMock(...args),
    probeAgentConfigOptions: (...args: unknown[]) =>
      probeAgentConfigOptionsMock(...args),
    probeWorkerNode: (...args: unknown[]) => probeWorkerNodeMock(...args),
    probeWorkerAgentConfigOptions: (...args: unknown[]) =>
      probeWorkerAgentConfigOptionsMock(...args),
    getCaptainLiveState: vi.fn().mockResolvedValue(null),
    listCaptainWorkstreams: vi.fn().mockResolvedValue([]),
    listCaptainPlans: vi.fn().mockResolvedValue([]),
    listCaptainInternalMessages: vi.fn().mockResolvedValue({
      items: [],
      hasMore: false,
      totalCount: 0,
      nextBeforeCreatedAt: null,
      nextBeforeId: null,
    }),
    getSessionLiveState: vi.fn().mockResolvedValue({
      sessionId: "cap-ws-1",
      isRunning: false,
      startedAtMs: 0,
      streamingText: "",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      subagents: [],
      pendingPermissions: [],
    }),
    getSessionStats: vi.fn().mockResolvedValue(null),
    getSessionGitBranch: vi.fn().mockResolvedValue(null),
    listNotifications: vi.fn().mockResolvedValue([]),
    listDismissedInboxActionItems: vi.fn().mockResolvedValue([]),
    listMcpServers: vi.fn().mockResolvedValue([]),
    listTeamworkRunsForSession: vi.fn().mockResolvedValue([]),
    listTeamPresets: vi.fn().mockResolvedValue([]),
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
    getWorktreeConfig: vi.fn().mockResolvedValue(null),
    listWorktreeCheckpoints: vi.fn().mockResolvedValue([]),
    getProject: vi.fn().mockResolvedValue(null),
    getProjectSourceControl: vi.fn().mockResolvedValue(null),
    listSessionSourceControlLinks: vi.fn().mockResolvedValue([]),
    listPtys: vi.fn().mockResolvedValue([]),
    connectAcpSession: vi.fn().mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "gemini-neon",
        options: [{ value: "gemini-neon", name: "Gemini Neon" }],
      },
    ]),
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

const sampleProjects: Project[] = [
  {
    id: "proj-helix",
    name: "Helix",
    description: "",
    instructions: "",
    working_dir: "C:/dev/helix-acp",
    default_agent_connection_id: "agent-claude",
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const sampleAgents: AgentConnection[] = [
  {
    id: "agent-claude",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "agent-devin",
    name: "Devin",
    transport: "devin-cloud",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "agent-hermes",
    name: "Hermes",
    transport: "hermes-gateway",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const sampleWorkers: WorkerNode[] = [
  {
    id: "worker-linux",
    name: "Linux",
    kind: "remote_helix",
    url: "http://10.0.0.42:4177",
    hasToken: true,
    os: "linux",
    arch: "x86_64",
    labels: ["linux"],
    configJson: "{}",
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const captainSession: Session = {
  id: "cap-ws-1",
  project_id: null,
  title: "Workspace Captain",
  agent_connection_id: "agent-claude",
  acp_session_id: null,
  session_kind: "captain",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
};

const standardSession: Session = {
  id: "sess-1",
  project_id: "proj-helix",
  title: "Standard chat",
  agent_connection_id: "agent-claude",
  acp_session_id: null,
  session_kind: "standard",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
};

describe("SessionView Captain Dispatch Target integration", () => {
  let persistedMessages: Message[];

  beforeEach(() => {
    persistedMessages = [];
    clearAllSessionSidePanelStates();
    replacePendingQueueState("cap-ws-1", null);
    localStorage.clear();
    vi.clearAllMocks();

    listAgentConnectionsMock.mockResolvedValue(sampleAgents);
    listWorkerNodesMock.mockResolvedValue(sampleWorkers);
    getHostResourceSnapshotMock.mockResolvedValue({
      cpuUsagePercent: 20,
      cpuCores: 8,
      ramUsedBytes: 8 * 1024 ** 3,
      ramAvailableBytes: 8 * 1024 ** 3,
      ramTotalBytes: 16 * 1024 ** 3,
      ramUsedGb: 8,
      ramAvailableGb: 8,
      ramTotalGb: 16,
      ramUsedPercent: 50,
      activeLocalWorkstreams: 0,
      queuedLocalWorkstreams: 0,
      maxConcurrentLocalWorkstreams: 4,
      resourceGuardMaxRamPercent: 85,
      resourceGuardMaxCpuPercent: 90,
      ramPressure: false,
      cpuPressure: false,
      sampledAt: "2026-12-29T11:00:00Z",
    });
    getWorkerNodesTelemetryMock.mockResolvedValue([
      {
        nodeId: "worker-linux",
        online: true,
        activeWorkstreams: 0,
        queuedWorkstreams: 0,
        telemetry: {
          cpuUsagePercent: 18,
          cpuCores: 8,
          ramUsedBytes: 4 * 1024 ** 3,
          ramTotalBytes: 16 * 1024 ** 3,
          ramUsedGb: 4,
          ramTotalGb: 16,
          ramUsedPercent: 25,
          activeSessions: 0,
          activeWorkstreams: 0,
          queuedWorkstreams: 0,
          collectedAt: "2026-12-29T11:00:00Z",
        },
      },
    ]);
    probeWorkerNodeMock.mockResolvedValue({
      node: sampleWorkers[0],
      online: true,
      capabilities: {
        os: "linux",
        arch: "x86_64",
        version: "0.1.136",
        gitAvailable: true,
        agents: [],
      },
    });
    probeAgentConfigOptionsMock.mockResolvedValue([]);
    probeWorkerAgentConfigOptionsMock.mockResolvedValue([]);

    listMessagesMock.mockImplementation(async () => [...persistedMessages]);
    createMessageMock.mockImplementation(
      async (sessionId: string, role: string, content: string) => {
        const msg: Message = {
          id: `msg-${persistedMessages.length + 1}`,
          session_id: sessionId,
          role,
          content,
          visibility: "visible",
          created_at: "2026-12-29T11:00:00Z",
        };
        persistedMessages.push(msg);
        return msg;
      },
    );
    sendPromptMock.mockResolvedValue(undefined);
  });

  it("renders CaptainDispatchTargetControl ONLY for Captain sessions", async () => {
    const { rerender } = render(
      <SessionView
        session={standardSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("captain-dispatch-target-control"),
    ).not.toBeInTheDocument();

    rerender(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
      />,
    );
    await waitFor(() => {
      const trigger = screen.getByTestId("captain-dispatch-target-trigger");
      expect(trigger).toHaveAttribute(
        "aria-label",
        "Dispatch worker target: Auto route",
      );
      expect(trigger).toHaveAttribute("data-active", "false");
    });
  });

  it("shows Captain role tag ONLY when override is active, passes override to sendPrompt, renders clean badge, and auto-clears in Next message only mode", async () => {
    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-dispatch-target-trigger"),
      ).toBeInTheDocument();
    });

    // Idle state: no Captain brain role tag
    expect(
      screen.queryByTestId("captain-brain-role-tag"),
    ).not.toBeInTheDocument();

    // Activate Remote -> Linux + Project Helix (default scope: Next message only)
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    fireEvent.click(screen.getByTestId("captain-dispatch-project-select"));
    fireEvent.click(screen.getByRole("option", { name: /Helix/i }));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    // Role tag now appears on Captain's own model picker
    expect(screen.getByTestId("captain-brain-role-tag")).toHaveTextContent(
      "Captain",
    );

    // Send a message
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "Run tests on Linux" } });
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledTimes(1);
    });

    expect(sendPromptMock).toHaveBeenCalledWith(
      "cap-ws-1",
      "Run tests on Linux",
      undefined,
      expect.objectContaining({
        requestTeamwork: false,
        dispatchTargetOverride: expect.objectContaining({
          destination: "remote",
          workerNodeId: "worker-linux",
          workerNodeName: "Linux",
          projectId: "proj-helix",
          projectName: "Helix",
        }),
      }),
    );

    // Clean badge rendered in chat bubble, zero raw XML
    await waitFor(() => {
      const sentBadge = screen.getByTestId("sent-dispatch-target-badge");
      expect(sentBadge).toHaveTextContent("Linux · Helix");
    });
    expect(
      screen.queryByText(/<dispatch_target_override>/),
    ).not.toBeInTheDocument();

    // Auto-cleared after successful send in "Next message only" mode
    await waitFor(() => {
      const trigger = screen.getByTestId("captain-dispatch-target-trigger");
      expect(trigger).toHaveAttribute(
        "aria-label",
        "Dispatch worker target: Auto route",
      );
      expect(trigger).toHaveAttribute("data-active", "false");
    });
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-brain-role-tag"),
    ).not.toBeInTheDocument();
  });

  it("preserves override in Pin until cleared mode and preserves override on send error", async () => {
    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-dispatch-target-trigger"),
      ).toBeInTheDocument();
    });

    // 1. Test preservation on send error in Next message only mode
    sendPromptMock.mockRejectedValueOnce(new Error("Temporary network error"));
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-local"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "Run local build" } });
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledTimes(1);
    });
    // Wait for error handling to settle and verify override is STILL active
    await waitFor(() => {
      expect(
        screen.getByTestId("captain-dispatch-target-active-chip"),
      ).toHaveTextContent("Local");
    });
    expect(screen.getByTestId("captain-brain-role-tag")).toBeInTheDocument();

    // 2. Switch to Pin until cleared, send successfully, and verify override remains pinned
    sendPromptMock.mockResolvedValue(undefined);
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-scope-pinned"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    fireEvent.change(textarea, { target: { value: "Retry local build" } });
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledTimes(2);
    });

    // Still active & pinned after successful send!
    expect(
      screen.getByTestId("captain-dispatch-target-active-chip"),
    ).toHaveAttribute("data-persistence", "pinned");
    expect(screen.getByTestId("captain-brain-role-tag")).toBeInTheDocument();
  });

  it("enforces mutual exclusion between Cloud ACP (Devin/Hermes) and Teamwork in both directions", async () => {
    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-dispatch-target-trigger"),
      ).toBeInTheDocument();
    });

    // 1. Enable Teamwork first -> Cloud ACP tab in Dispatch Target flyout is disabled with hint
    const teamworkSwitch = screen.getByRole("switch", { name: /teamwork/i });
    expect(teamworkSwitch).not.toBeDisabled();
    fireEvent.click(teamworkSwitch);
    expect(
      screen.getByRole("switch", { name: /teamwork/i }),
    ).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    const cloudTabWhenTeamworkOn = screen.getByTestId(
      "captain-dispatch-tab-cloud_acp",
    );
    expect(cloudTabWhenTeamworkOn).toBeDisabled();
    expect(
      screen.getByTestId("captain-dispatch-teamwork-cloud-hint"),
    ).toHaveTextContent(
      "Cloud ACP (Devin / Hermes) is unavailable while Teamwork is enabled",
    );

    // 2. Turn off Teamwork -> Cloud ACP tab re-enables; select Devin Cloud
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));
    fireEvent.click(screen.getByRole("switch", { name: /teamwork/i }));
    expect(
      screen.getByRole("switch", { name: /teamwork/i }),
    ).toHaveAttribute("aria-checked", "false");

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    const cloudTab = screen.getByTestId("captain-dispatch-tab-cloud_acp");
    expect(cloudTab).not.toBeDisabled();
    fireEvent.click(cloudTab);
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    // Teamwork toggle is now disabled with explanatory custom tooltip (no native title)
    const disabledTeamworkSwitch = screen.getByRole("switch", {
      name: /teamwork/i,
    });
    expect(disabledTeamworkSwitch).toBeDisabled();
    expect(disabledTeamworkSwitch).not.toHaveAttribute("title");
    fireEvent.mouseEnter(disabledTeamworkSwitch);
    const teamworkTooltip = screen.getByText(
      "Teamwork is unavailable for Cloud ACP targets (Devin / Hermes).",
    );
    expect(teamworkTooltip).toHaveAttribute("role", "tooltip");
    fireEvent.mouseLeave(disabledTeamworkSwitch);

    // Sending /team while Cloud ACP is active is defensively blocked AND preserves typed input
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "/team Build auth" } });
    fireEvent.submit(textarea.closest("form")!);
    expect(sendPromptMock).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("/team Build auth");

    // Switching to Hermes keeps Teamwork disabled; sending regular prompt sends requestTeamwork: false
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(
      screen.getByTestId("captain-dispatch-cloud-agent-agent-hermes"),
    );
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));
    expect(screen.getByRole("switch", { name: /teamwork/i })).toBeDisabled();

    // 3. Clearing Cloud ACP override immediately re-enables Teamwork toggle
    fireEvent.click(screen.getByTestId("captain-dispatch-target-clear"));
    expect(
      screen.getByRole("switch", { name: /teamwork/i }),
    ).not.toBeDisabled();
  });

  it("browsing empty Remote (0) and Cloud ACP (0) tabs does not activate an override, disable Teamwork, or emit dispatchTargetOverride", async () => {
    listAgentConnectionsMock.mockResolvedValue([sampleAgents[0]]);
    listWorkerNodesMock.mockResolvedValue([]);

    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("captain-dispatch-target-trigger"),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    expect(
      screen.getByTestId("captain-dispatch-remote-empty"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("captain-dispatch-tab-cloud_acp"));
    expect(
      screen.getByTestId("captain-dispatch-cloud-empty"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();

    // Teamwork toggle remains enabled because no Cloud ACP target was actually selected
    expect(
      screen.getByRole("switch", { name: /teamwork/i }),
    ).not.toBeDisabled();

    // Sending a prompt emits no dispatchTargetOverride
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "Normal prompt" } });
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => {
      expect(sendPromptMock).toHaveBeenCalledTimes(1);
    });
    expect(sendPromptMock).toHaveBeenCalledWith(
      "cap-ws-1",
      "Normal prompt",
      undefined,
    );
  });
});
