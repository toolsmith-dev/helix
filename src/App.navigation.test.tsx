import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";
import { resetAppMocks } from "./appTestHelpers";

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

vi.mock("./api", async () => {
  const { createAppApiMock } = await import("./appTestHelpers");
  return createAppApiMock();
});

describe("App (navigation, tiling & layout)", () => {
  beforeEach(() => {
    resetAppMocks({ api, backend, updater, listen });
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
});
