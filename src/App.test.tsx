import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";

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
  createTeamPreset: vi.fn(),
  updateTeamPreset: vi.fn(),
  deleteTeamPreset: vi.fn(),
  startTeamworkRun: vi.fn(),
  listTeamworkRunsForSession: vi.fn().mockResolvedValue([]),
  getTeamworkRunSnapshot: vi.fn(),
  approveTeamworkRun: vi.fn(),
  cancelTeamworkRun: vi.fn(),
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
  focusSessionWindow: vi.fn().mockResolvedValue(false),
  reattachSessionWindow: vi.fn().mockResolvedValue(undefined),
  deleteSession: vi.fn(),
  getSession: vi.fn(),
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
  getVoiceLiveConfig: vi.fn().mockResolvedValue({
    enabled: false,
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
  saveVoiceLiveConfig: vi.fn().mockImplementation(async (cfg) => cfg),
  getCustomThemes: vi.fn().mockResolvedValue([]),
  saveCustomThemes: vi.fn().mockImplementation(async (themes) => themes),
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
  listAgentConnections: vi.fn(),
  listPermissionRules: vi.fn(),
  createAgentConnection: vi.fn(),
  updateAgentConnection: vi.fn(),
  deleteAgentConnection: vi.fn(),
  setDefaultAgentConnection: vi.fn(),
  detectAgentExecutable: vi.fn(),
  pickExecutableFile: vi.fn(),
  testAgentConnection: vi.fn(),
  checkSessionAgentAuth: vi.fn(),
  sessionSupportsImages: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
  cancelPrompt: vi.fn(),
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
    localStorage.removeItem("helix_open_workspace_local");
    localStorage.removeItem("helix_settings");
    localStorage.removeItem("helix_last_new_chat_project_id");
    localStorage.setItem("helix_sidebar_expanded_projects", JSON.stringify(["p1"]));
    localStorage.setItem("helix_sidebar_quick_chats_expanded", "true");
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(backend.getActiveBackendId).mockReturnValue("local");
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue(null);
    vi.mocked(listen).mockResolvedValue(() => {});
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

      expect(screen.getByText("PKCE login flow")).toBeInTheDocument();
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

  it("hides the Live Voice top-bar button until Live Voice Mode is enabled in settings", async () => {
    const { unmount } = render(<App />);

    await waitFor(() => {
      expect(api.getVoiceLiveConfig).toHaveBeenCalled();
    });

    expect(
      screen.queryByRole("button", { name: "Toggle Live Voice" }),
    ).not.toBeInTheDocument();

    unmount();

    vi.mocked(api.getVoiceLiveConfig).mockResolvedValueOnce({
      enabled: true,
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
    });

    render(<App />);

    expect(
      await screen.findByRole("button", { name: "Toggle Live Voice" }),
    ).toBeInTheDocument();
  });
});
