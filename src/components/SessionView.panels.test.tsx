import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import { clearNativeBrowserCacheForTest } from "./BrowserPanel";
import { clearAllSessionSidePanelStates } from "../utils/sessionSidePanelState";
import {
  CONSOLE_ENTRIES_CHUNK,
  INITIAL_ACP_LOG_ENTRIES,
  INITIAL_CONSOLE_ENTRIES,
} from "../utils/tailWindow";
import {
  MAX_ACP_LOG_RAW_CHARS,
  MAX_CONSOLE_ENTRY_TEXT_CHARS,
  MAX_LIVE_SUBAGENT_FIELD_CHARS,
} from "../utils/payloadCaps";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import type { Session, SessionGitDiffView } from "../types";
import { baseSession, resetSessionViewMocks } from "./sessionViewTestHelpers";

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

vi.mock("../api", async () => {
  const { createSessionViewApiMock } = await import("./sessionViewTestHelpers");
  return createSessionViewApiMock();
});

async function openReviewPanel(user: {
  click: (element: Element) => Promise<void>;
}) {
  await user.click(
    screen.getByRole("button", { name: "Toggle side panel" }),
  );
  const sidePanel = await screen.findByRole("complementary");
  await user.click(within(sidePanel).getByRole("button", { name: /^Review/ }));
  return sidePanel;
}

describe("SessionView (panels, browser & git)", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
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
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue({
      scope: "workingTree",
      branch: "main",
      baseBranch: null,
      mergeBase: null,
      hasWorktree: false,
      isGit: true,
      files: [
        {
          path: "src/App.tsx",
          status: "modified",
          added: 3,
          removed: 1,
          diff: "@@ -1,2 +1,4 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;",
        },
      ],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("1 file changed")).toBeInTheDocument();
    });
    expect(screen.queryByText("App.tsx")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /1 file changed/i }));
    expect(screen.getByText("App.tsx")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Review/i }));

    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledWith("s1", "auto");
      expect(screen.getByText("Changes (1)")).toBeInTheDocument();
      expect(screen.getByText("-const a = 1;")).toBeInTheDocument();
      expect(screen.getByText("+const b = 3;")).toBeInTheDocument();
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

  it("opens the Browser side panel without crashing when browser_get_state returns a null URL and minimal fields", async () => {
    const user = userEvent.setup();
    vi.mocked(api.browserGetState).mockResolvedValue({
      open: false,
      visible: false,
      url: null,
    } as never);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await user.click(
      await screen.findByRole("button", { name: "Toggle side panel" }),
    );
    const sidePanel = await screen.findByRole("complementary");
    await user.click(within(sidePanel).getByRole("button", { name: /^Browser/ }));

    expect(await screen.findByLabelText("Browser URL")).toBeInTheDocument();
    expect(screen.queryByTestId("panel-error-fallback")).not.toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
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

  it("does not mount the ACP log panel beneath the Captain Internal Log tab", async () => {
    const user = userEvent.setup();
    render(
      <SessionView
        session={{ ...baseSession, session_kind: "captain" }}
        onBack={vi.fn()}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Toggle side panel" }),
    );
    const sidePanel = await screen.findByRole("complementary");
    await user.click(
      within(
        within(sidePanel).getByLabelText("Side panel launcher"),
      ).getByRole("button", { name: /Captain Internal Log/i }),
    );

    expect(
      within(sidePanel).getByTestId("captain-internal-log-panel"),
    ).toBeInTheDocument();
    expect(
      within(sidePanel).queryByText("No ACP traffic yet."),
    ).not.toBeInTheDocument();

    // The ACP Log tab still renders AcpLogPanel on its own when selected.
    await user.click(
      within(sidePanel).getByRole("button", { name: "Add side panel tab" }),
    );
    await user.click(
      within(
        within(sidePanel).getByLabelText("Side panel launcher"),
      ).getByRole("button", { name: /ACP Log/i }),
    );
    expect(
      within(sidePanel).getByText("No ACP traffic yet."),
    ).toBeInTheDocument();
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

  describe("streaming auto-scroll stability", () => {
    it("keeps the viewport pinned to the bottom before paint as streaming deltas commit", async () => {
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-u1",
          session_id: "s1",
          role: "user",
          content: "Initial question",
          attachments: "[]",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "m-a1",
          session_id: "s1",
          role: "assistant",
          content: "Initial answer",
          attachments: "[]",
          created_at: "2026-01-01T00:00:01Z",
        },
      ]);

      const listeners: Record<string, (event: { payload: unknown }) => void> = {};
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        listeners[eventName] = cb as (event: { payload: unknown }) => void;
        return () => {};
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      expect(await screen.findByText("Initial answer")).toBeInTheDocument();
      await waitFor(() => {
        expect(listeners["prompt-update"]).toBeDefined();
      });

      const readingColumn = screen.getByTestId("reading-column");
      const viewport = readingColumn.parentElement
        ?.parentElement as HTMLDivElement;
      const CLIENT_HEIGHT = 500;
      // Simulate layout growth from the streaming assistant message only, so
      // unrelated text swaps (e.g. the status pill label) don't change height.
      const measureScrollHeight = () => {
        const streamingMessage = readingColumn.querySelector(
          '[data-message-id^="streaming-"]',
        );
        const streamedLength = streamingMessage?.textContent?.length ?? 0;
        return 700 + streamedLength * 2;
      };
      const maxScrollTop = () =>
        Math.max(0, measureScrollHeight() - CLIENT_HEIGHT);
      let currentScrollTop = 0;
      Object.defineProperty(viewport, "clientHeight", {
        configurable: true,
        get: () => CLIENT_HEIGHT,
      });
      Object.defineProperty(viewport, "scrollHeight", {
        configurable: true,
        get: measureScrollHeight,
      });
      Object.defineProperty(viewport, "scrollTop", {
        configurable: true,
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = Math.max(
            0,
            Math.min(value, maxScrollTop()),
          );
        },
      });
      // Start pinned to the bottom of the overflowed history.
      currentScrollTop = maxScrollTop();
      expect(currentScrollTop).toBeGreaterThan(0);

      // MutationObserver microtasks run right after React mutates the DOM and
      // before passive effects — the same boundary where the browser paints.
      // A post-paint scroll (useEffect) leaves rows below the streaming text
      // shifted down by the new text height for one frame before snapping back.
      const frameScrollTops: Array<{
        scrollTop: number;
        maxScrollTop: number;
      }> = [];
      const observer = new MutationObserver(() => {
        frameScrollTops.push({
          scrollTop: currentScrollTop,
          maxScrollTop: maxScrollTop(),
        });
      });
      observer.observe(readingColumn, {
        childList: true,
        characterData: true,
        subtree: true,
      });

      let expectedFrames = 0;
      for (const delta of [
        "Streaming first chunk. ",
        "\n\nSecond **streaming** chunk with a new paragraph.",
      ]) {
        // Deliberately not wrapped in act(): streaming deltas arrive outside
        // React events, so React commits asynchronously as in the running app.
        listeners["prompt-update"]({
          payload: { session_id: "s1", type: "delta", delta },
        });
        expectedFrames += 1;
        // Deltas may commit synchronously or be batched into a rAF (the
        // component throttles streaming flushes to one per ~16ms frame), so
        // wait for the observer to see each committed mutation instead of
        // assuming a fixed number of timer ticks.
        await waitFor(() => {
          expect(frameScrollTops.length).toBeGreaterThanOrEqual(expectedFrames);
        });
      }
      observer.disconnect();

      expect(frameScrollTops.length).toBeGreaterThanOrEqual(2);
      const maxTop = maxScrollTop();
      for (const frame of frameScrollTops) {
        expect(frame.maxScrollTop).toBeLessThanOrEqual(maxTop);
        expect(frame.scrollTop).toBe(frame.maxScrollTop);
      }
      expect(frameScrollTops[frameScrollTops.length - 1].maxScrollTop).toBe(
        maxScrollTop(),
      );
    });

    it("mounts the live tool preview without unpinning the viewport before paint", async () => {
      vi.mocked(api.listMessagesForSession).mockResolvedValue([
        {
          id: "m-u1",
          session_id: "s1",
          role: "user",
          content: "Initial question",
          attachments: "[]",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "m-a1",
          session_id: "s1",
          role: "assistant",
          content: "Initial answer",
          attachments: "[]",
          created_at: "2026-01-01T00:00:01Z",
        },
      ]);

      const listeners: Record<string, (event: { payload: unknown }) => void> = {};
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        listeners[eventName] = cb as (event: { payload: unknown }) => void;
        return () => {};
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      expect(await screen.findByText("Initial answer")).toBeInTheDocument();
      await waitFor(() => {
        expect(listeners["prompt-update"]).toBeDefined();
      });

      const readingColumn = screen.getByTestId("reading-column");
      const viewport = readingColumn.parentElement
        ?.parentElement as HTMLDivElement;
      const CLIENT_HEIGHT = 500;
      const measureScrollHeight = () => {
        const preview = readingColumn.querySelector(
          '[data-testid="tool-call-group-active-preview"]',
        );
        const previewHeight = preview ? preview.children.length * 29 : 0;
        return 900 + previewHeight;
      };
      const maxScrollTop = () =>
        Math.max(0, measureScrollHeight() - CLIENT_HEIGHT);
      let currentScrollTop = 0;
      Object.defineProperty(viewport, "clientHeight", {
        configurable: true,
        get: () => CLIENT_HEIGHT,
      });
      Object.defineProperty(viewport, "scrollHeight", {
        configurable: true,
        get: measureScrollHeight,
      });
      Object.defineProperty(viewport, "scrollTop", {
        configurable: true,
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = Math.max(0, Math.min(value, maxScrollTop()));
        },
      });
      currentScrollTop = maxScrollTop();

      const frameScrollTops: Array<{
        scrollTop: number;
        maxScrollTop: number;
      }> = [];
      const observer = new MutationObserver(() => {
        frameScrollTops.push({
          scrollTop: currentScrollTop,
          maxScrollTop: maxScrollTop(),
        });
      });
      observer.observe(readingColumn, {
        childList: true,
        characterData: true,
        attributes: true,
        subtree: true,
      });

      const streamToolCall = async (
        toolCallId: string,
        title: string,
      ) => {
        listeners["prompt-update"]({
          payload: {
            session_id: "s1",
            type: "toolCall",
            toolCallId,
            name: "run_command",
            title,
            status: "in_progress",
            kind: "execute",
            command: "npm test",
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      };

      await streamToolCall("tc-1", "Run tests");
      await streamToolCall("tc-2", "Lint");
      await waitFor(() => {
        expect(
          readingColumn.querySelector(
            '[data-testid="tool-call-group-active-preview"]',
          ),
        ).not.toBeNull();
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      observer.disconnect();

      const previewFrames = frameScrollTops.filter(
        (frame) => frame.maxScrollTop > 400,
      );
      expect(previewFrames.length).toBeGreaterThanOrEqual(1);
      for (const frame of frameScrollTops) {
        expect(frame.scrollTop).toBe(frame.maxScrollTop);
      }
      expect(currentScrollTop).toBe(maxScrollTop());
    });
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

  it("auto-fetches and renders the full branch diff for a local worktree session in the Changes tab", async () => {
    const user = userEvent.setup();
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-worktree",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-worktree",
      worktree_branch: "helix/s-worktree",
    };
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue({
      scope: "branch",
      branch: "helix/s-worktree",
      baseBranch: "main",
      mergeBase: "abcdef1234567890",
      hasWorktree: true,
      isGit: true,
      files: [
        {
          path: "src/feature.ts",
          status: "added",
          added: 2,
          removed: 0,
          diff: "@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;",
        },
        {
          path: "src/app.ts",
          status: "modified",
          added: 1,
          removed: 1,
          diff: "@@ -1,1 +1,1 @@\n-const oldValue = 1;\n+const newValue = 2;",
        },
      ],
    });

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);

    await openReviewPanel(user);

    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledWith(
        "s-worktree",
        "auto",
      );
      expect(screen.getByText("Changes (2)")).toBeInTheDocument();
    });
    expect(screen.getByTestId("diff-branch-name")).toHaveTextContent(
      "helix/s-worktree",
    );
    expect(screen.getByTestId("diff-base-branch")).toHaveTextContent("main");
    expect(screen.getByTestId("diff-merge-base")).toHaveTextContent(
      "@ abcdef12",
    );
    expect(
      within(screen.getByTestId("diff-scroll-body")).getByText("feature.ts"),
    ).toBeInTheDocument();
    expect(screen.getByText("+export const a = 1;")).toBeInTheDocument();
    expect(screen.getByText("2 files changed")).toBeInTheDocument();
  });

  it("switches between branch and working-tree diff scopes", async () => {
    const user = userEvent.setup();
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-scope",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-scope",
      worktree_branch: "helix/s-scope",
    };
    const branchView: SessionGitDiffView = {
      scope: "branch",
      branch: "helix/s-scope",
      baseBranch: "main",
      mergeBase: "1234567890abcdef",
      hasWorktree: true,
      isGit: true,
      files: [
        {
          path: "committed.ts",
          status: "added",
          added: 1,
          removed: 0,
          diff: "@@ -0,0 +1 @@\n+committed",
        },
      ],
    };
    const workingView: SessionGitDiffView = {
      ...branchView,
      scope: "workingTree",
      files: [
        {
          path: "wip.ts",
          status: "modified",
          added: 1,
          removed: 0,
          diff: "@@ -0,0 +1 @@\n+wip",
        },
      ],
    };
    vi.mocked(api.getSessionGitDiffView).mockImplementation(async (_sid, scope) =>
      scope === "workingTree" ? workingView : branchView,
    );

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);
    await openReviewPanel(user);

    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("committed.ts"),
      ).toBeInTheDocument();
    });
    expect(screen.getByTestId("diff-scope-branch")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(screen.getByTestId("diff-scope-working-tree"));
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenLastCalledWith(
        "s-scope",
        "workingTree",
      );
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("wip.ts"),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("committed.ts")).not.toBeInTheDocument();
    expect(screen.getByTestId("diff-branch-name")).toHaveTextContent(
      "helix/s-scope",
    );
    expect(screen.queryByTestId("diff-merge-base")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("diff-scope-branch"));
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenLastCalledWith(
        "s-scope",
        "branch",
      );
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("committed.ts"),
      ).toBeInTheDocument();
    });
  });

  it("surfaces active task worktree scopes, switches to the task worktree diff, and resolves working-tree scope against it", async () => {
    const user = userEvent.setup();
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-task-wt",
      worktree_path: "C:/repo/.helix-worktrees/helix-tw-9b10afb3",
      worktree_branch: "helix/tw-9b10afb3",
    };
    const worktreeScopes = [
      {
        taskId: "task-fix-1",
        taskKey: "ux_review_loop",
        title: "UX Review Loop",
        status: "in_progress",
        branch: "helix/tw-9b10afb3-ux-review-loop-fix-1",
        workerSessionId: "ws-opt-1",
        inProgress: true,
        changedFiles: 2,
      },
    ];
    const integrationView: SessionGitDiffView = {
      scope: "branch",
      branch: "helix/tw-9b10afb3",
      baseBranch: "main",
      mergeBase: "550ac72a",
      hasWorktree: true,
      isGit: true,
      files: [],
      worktrees: worktreeScopes,
    };
    const branchTaskView: SessionGitDiffView = {
      scope: "branch",
      branch: "helix/tw-9b10afb3-ux-review-loop-fix-1",
      baseBranch: "main",
      mergeBase: "550ac72a",
      hasWorktree: true,
      isGit: true,
      files: [
        {
          path: "src/fix.ts",
          status: "modified",
          added: 2,
          removed: 0,
          diff: "@@ -0,0 +1,2 @@\n+fix one\n+fix two",
        },
        {
          path: "src/other.ts",
          status: "modified",
          added: 1,
          removed: 0,
          diff: "@@ -0,0 +1 @@\n+other",
        },
      ],
      worktrees: worktreeScopes,
    };
    const workingTaskView: SessionGitDiffView = {
      ...branchTaskView,
      scope: "workingTree",
      files: [
        {
          path: "src/wip.ts",
          status: "modified",
          added: 1,
          removed: 0,
          diff: "@@ -0,0 +1 @@\n+wip",
        },
      ],
    };
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue(integrationView);
    vi.mocked(api.getSessionWorktreeGitDiffView).mockImplementation(
      async (_sid, _taskId, scope) =>
        scope === "workingTree" ? workingTaskView : branchTaskView,
    );

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);
    await openReviewPanel(user);

    await waitFor(() => {
      expect(
        screen.getByTestId("diff-active-worktree-empty"),
      ).toHaveTextContent(
        "No changes on the integration branch yet — active task worktree helix/tw-9b10afb3-ux-review-loop-fix-1 has 2 changed files.",
      );
    });
    expect(
      screen.queryByText("No changes compared to main yet."),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("diff-worktree-scope-task-fix-1"),
    ).toHaveTextContent("2 changed files");

    await user.click(screen.getByTestId("diff-view-worktree-task-fix-1"));
    await waitFor(() => {
      expect(api.getSessionWorktreeGitDiffView).toHaveBeenCalledWith(
        "s-task-wt",
        "task-fix-1",
        "auto",
      );
      expect(screen.getByText("Changes (2)")).toBeInTheDocument();
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("fix.ts"),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("diff-worktree-scope-task-fix-1"),
    ).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByTestId("diff-scope-working-tree"));
    await waitFor(() => {
      expect(api.getSessionWorktreeGitDiffView).toHaveBeenLastCalledWith(
        "s-task-wt",
        "task-fix-1",
        "workingTree",
      );
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("wip.ts"),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByTestId("diff-worktree-scope-integration"));
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenLastCalledWith(
        "s-task-wt",
        "workingTree",
      );
    });
  });

  it("refreshes the session diff on turn completion and fileChanges events", async () => {
    const user = userEvent.setup();
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-events",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-events",
      worktree_branch: "helix/s-events",
    };
    const makeView = (fileName: string): SessionGitDiffView => ({
      scope: "branch",
      branch: "helix/s-events",
      baseBranch: "main",
      mergeBase: "abcdef1234567890",
      hasWorktree: true,
      isGit: true,
      files: [
        {
          path: fileName,
          status: "added",
          added: 1,
          removed: 0,
          diff: "@@ -0,0 +1 @@\n+changed",
        },
      ],
    });
    vi.mocked(api.getSessionGitDiffView)
      .mockResolvedValueOnce(makeView("first.ts"))
      .mockResolvedValueOnce(makeView("second.ts"))
      .mockResolvedValueOnce(makeView("third.ts"));

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);
    await openReviewPanel(user);
    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("first.ts"),
      ).toBeInTheDocument();
    });

    await act(async () => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "s-events", type: "done" },
      });
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("second.ts"),
      ).toBeInTheDocument();
    });

    await act(async () => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "s-events",
          type: "fileChanges",
          changes: [
            {
              path: "event.ts",
              status: "modified",
              added: 1,
              removed: 0,
              diff: "@@ -0,0 +1 @@\n+event",
            },
          ],
        },
      });
    });
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledTimes(3);
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("third.ts"),
      ).toBeInTheDocument();
    });
  });

  it("shows loading and error states for the session diff and recovers on retry", async () => {
    const user = userEvent.setup();
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-error",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-error",
      worktree_branch: "helix/s-error",
    };
    const firstDiff = (
      Promise as typeof Promise & {
        withResolvers<T>(): {
          promise: Promise<T>;
          resolve: (value: T | PromiseLike<T>) => void;
          reject: (reason?: unknown) => void;
        };
      }
    ).withResolvers<SessionGitDiffView>();
    vi.mocked(api.getSessionGitDiffView)
      .mockImplementationOnce(() => firstDiff.promise)
      .mockResolvedValueOnce({
        scope: "branch",
        branch: "helix/s-error",
        baseBranch: "main",
        mergeBase: "abcdef1234567890",
        hasWorktree: true,
        isGit: true,
        files: [
          {
            path: "recovered.ts",
            status: "added",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+recovered",
          },
        ],
      });

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);
    await openReviewPanel(user);

    await waitFor(() => {
      expect(screen.getByTestId("diff-loading")).toBeInTheDocument();
    });
    await act(async () => {
      firstDiff.reject(new Error("git diff failed"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("diff-error-banner")).toHaveTextContent(
        "git diff failed",
      );
    });

    await user.click(screen.getByRole("button", { name: /Refresh diff/i }));
    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("recovered.ts"),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId("diff-error-banner")).not.toBeInTheDocument();
    expect(api.getSessionGitDiffView).toHaveBeenCalledTimes(2);
  });

  it("keeps turn-scoped changes for non-git workspaces when the git diff view is empty", async () => {
    const user = userEvent.setup();
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue({
      scope: "workingTree",
      branch: null,
      baseBranch: null,
      mergeBase: null,
      hasWorktree: false,
      isGit: false,
      files: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    await act(async () => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "s1",
          type: "fileChanges",
          changes: [
            {
              path: "plain.txt",
              status: "modified",
              added: 1,
              removed: 0,
              diff: "@@ -0,0 +1 @@\n+plain",
            },
          ],
        },
      });
    });

    await openReviewPanel(user);
    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("plain.txt"),
      ).toBeInTheDocument();
      expect(screen.getByText("+plain")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("diff-branch-context")).not.toBeInTheDocument();
  });

  it("does not fetch the session diff on turn events while the Review panel is closed", async () => {
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-closed-panel",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-closed",
      worktree_branch: "helix/s-closed",
    };

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);
    await waitFor(() => expect(listeners.has("prompt-update")).toBe(true));

    await act(async () => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "s-closed-panel",
          type: "fileChanges",
          changes: [
            {
              path: "src/closed.ts",
              status: "modified",
              added: 1,
              removed: 0,
              diff: "@@ -0,0 +1 @@\n+closed",
            },
          ],
        },
      });
    });
    await act(async () => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "s-closed-panel", type: "done" },
      });
    });

    expect(api.getSessionGitDiffView).not.toHaveBeenCalled();
  });

  it("preserves persisted turn-scoped changes when a clean default-branch diff returns no files", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-changes-clean",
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
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue({
      scope: "workingTree",
      branch: "main",
      baseBranch: null,
      mergeBase: null,
      hasWorktree: false,
      isGit: true,
      files: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText("1 file changed")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /1 file changed/i }));
    await user.click(screen.getByRole("button", { name: /Review/i }));

    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledWith("s1", "auto");
    });
    await waitFor(() => {
      expect(screen.getByText("Changes (1)")).toBeInTheDocument();
      expect(screen.getByText("-const a = 1;")).toBeInTheDocument();
      expect(screen.getByText("+const b = 3;")).toBeInTheDocument();
    });
    expect(
      screen.queryByPlaceholderText("Commit message..."),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Revert file/ }),
    ).not.toBeInTheDocument();
  });

  it("preserves live fileChanges turn entries when a clean default-branch diff returns no files", async () => {
    const user = userEvent.setup();
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {};
    });
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue({
      scope: "workingTree",
      branch: "main",
      baseBranch: null,
      mergeBase: null,
      hasWorktree: false,
      isGit: true,
      files: [],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);
    await openReviewPanel(user);
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledWith("s1", "auto");
    });
    await waitFor(() => expect(listeners.has("prompt-update")).toBe(true));

    await act(async () => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "s1",
          type: "fileChanges",
          changes: [
            {
              path: "src/clean-live.ts",
              status: "modified",
              added: 1,
              removed: 0,
              diff: "@@ -0,0 +1 @@\n+live",
            },
          ],
        },
      });
    });

    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("clean-live.ts"),
      ).toBeInTheDocument();
      expect(screen.getByText("+live")).toBeInTheDocument();
    });
  });

  it("refetches once after committing and avoids a duplicate scope-effect refresh", async () => {
    const user = userEvent.setup();
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-commit",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-commit",
      worktree_branch: "helix/s-commit",
    };
    let committed = false;
    vi.mocked(api.getSessionGitDiffView).mockImplementation(async (_sid, scope) => {
      if (committed) {
        return {
          scope: "branch",
          branch: "helix/s-commit",
          baseBranch: "main",
          mergeBase: "abcdef1234567890",
          hasWorktree: true,
          isGit: true,
          fileMeta: {
            "wip.ts": { committed: true, uncommitted: false },
          },
          files: [
            {
              path: "wip.ts",
              status: "modified",
              added: 1,
              removed: 0,
              diff: "@@ -0,0 +1 @@\n+wip",
            },
          ],
        };
      }
      return {
        scope: scope === "workingTree" ? "workingTree" : "branch",
        branch: "helix/s-commit",
        baseBranch: "main",
        mergeBase: "abcdef1234567890",
        hasWorktree: true,
        isGit: true,
        fileMeta: {
          "wip.ts": { committed: false, uncommitted: true },
        },
        files: [
          {
            path: "wip.ts",
            status: "modified",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+wip",
          },
        ],
      };
    });
    vi.mocked(api.commitSessionChanges).mockImplementation(async () => {
      committed = true;
      return "deadbeef";
    });

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);
    await openReviewPanel(user);
    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("wip.ts"),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Revert file wip.ts" })).toBeInTheDocument();

    await user.click(screen.getByTestId("diff-scope-working-tree"));
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenLastCalledWith(
        "s-commit",
        "workingTree",
      );
    });

    await user.type(screen.getByPlaceholderText("Commit message..."), "Commit wip");
    await user.click(screen.getByRole("button", { name: "Commit" }));

    await waitFor(() => {
      expect(api.commitSessionChanges).toHaveBeenCalledWith("s-commit", "Commit wip");
      expect(screen.getByTestId("diff-commit-unavailable")).toBeInTheDocument();
    });
    expect(api.getSessionGitDiffView).toHaveBeenCalledTimes(3);
    expect(api.getSessionGitDiffView).toHaveBeenLastCalledWith("s-commit", "auto");
    expect(
      screen.queryByRole("button", { name: "Revert file wip.ts" }),
    ).not.toBeInTheDocument();
  });

  it("refreshes the diff after reverting an uncommitted file instead of dropping the row locally", async () => {
    const user = userEvent.setup();
    const worktreeSession: Session = {
      ...baseSession,
      id: "s-revert",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-revert",
      worktree_branch: "helix/s-revert",
    };
    vi.mocked(api.getSessionGitDiffView)
      .mockResolvedValueOnce({
        scope: "branch",
        branch: "helix/s-revert",
        baseBranch: "main",
        mergeBase: "abcdef1234567890",
        hasWorktree: true,
        isGit: true,
        fileMeta: {
          "wip.ts": { committed: false, uncommitted: true },
        },
        files: [
          {
            path: "wip.ts",
            status: "modified",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+wip",
          },
        ],
      })
      .mockResolvedValueOnce({
        scope: "branch",
        branch: "helix/s-revert",
        baseBranch: "main",
        mergeBase: "abcdef1234567890",
        hasWorktree: true,
        isGit: true,
        files: [],
      });
    vi.mocked(api.revertDiffFile).mockResolvedValue({
      path: "wip.ts",
      reverted: true,
      action: "restored_from_head",
    });

    render(<SessionView session={worktreeSession} onBack={vi.fn()} />);
    await openReviewPanel(user);
    await waitFor(() => {
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("wip.ts"),
      ).toBeInTheDocument();
    });

    await user.click(
      screen.getByRole("button", { name: "Revert file wip.ts" }),
    );
    await user.click(screen.getByRole("button", { name: /^Confirm$/i }));

    await waitFor(() => {
      expect(api.revertDiffFile).toHaveBeenCalledWith({
        sessionId: "s-revert",
        projectId: baseSession.project_id,
        filePath: "wip.ts",
      });
      expect(api.getSessionGitDiffView).toHaveBeenCalledTimes(2);
      expect(screen.getByText("No changes compared to main yet.")).toBeInTheDocument();
    });
    expect(screen.queryByText("wip.ts")).not.toBeInTheDocument();
  });

  it("ignores stale diff responses from the previous session after switching sessions", async () => {
    const user = userEvent.setup();
    const oldDiff = (
      Promise as typeof Promise & {
        withResolvers<T>(): {
          promise: Promise<T>;
          resolve: (value: T | PromiseLike<T>) => void;
          reject: (reason?: unknown) => void;
        };
      }
    ).withResolvers<SessionGitDiffView>();
    vi.mocked(api.getSessionGitDiffView).mockImplementation((sid) => {
      if (sid === "s-old") return oldDiff.promise;
      return Promise.resolve({
        scope: "branch",
        branch: "helix/s-new",
        baseBranch: "main",
        mergeBase: "abcdef1234567890",
        hasWorktree: true,
        isGit: true,
        files: [
          {
            path: "new.ts",
            status: "added",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+new",
          },
        ],
      });
    });
    const oldSession: Session = {
      ...baseSession,
      id: "s-old",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-old",
      worktree_branch: "helix/s-old",
    };
    const newSession: Session = {
      ...baseSession,
      id: "s-new",
      worktree_path: "C:/repo/.helix-worktrees/helix-s-new",
      worktree_branch: "helix/s-new",
    };

    const { rerender } = render(
      <SessionView session={oldSession} onBack={vi.fn()} />,
    );
    await openReviewPanel(user);
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledWith("s-old", "auto");
    });

    rerender(<SessionView session={newSession} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Side panel" }))
        .not.toBeInTheDocument();
    });
    await openReviewPanel(user);
    await waitFor(() => {
      expect(
      within(screen.getByTestId("diff-scroll-body")).getByText("new.ts"),
    ).toBeInTheDocument();
    });

    await act(async () => {
      oldDiff.resolve({
        scope: "branch",
        branch: "helix/s-old",
        baseBranch: "main",
        mergeBase: "abcdef1234567890",
        hasWorktree: true,
        isGit: true,
        files: [
          {
            path: "old.ts",
            status: "added",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+old",
          },
        ],
      });
    });

    expect(
      within(screen.getByTestId("diff-scroll-body")).getByText("new.ts"),
    ).toBeInTheDocument();
    expect(screen.queryByText("old.ts")).not.toBeInTheDocument();
  });

  it("renders a working-tree diff for a local session without a worktree and hides the scope toggle", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue({
      scope: "workingTree",
      branch: "main",
      baseBranch: null,
      mergeBase: null,
      hasWorktree: false,
      isGit: true,
      files: [
        {
          path: "src/wip.ts",
          status: "modified",
          added: 1,
          removed: 0,
          diff: "@@ -0,0 +1 @@\n+wip",
        },
      ],
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);
    await openReviewPanel(user);

    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledWith("s1", "auto");
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("wip.ts"),
      ).toBeInTheDocument();
    });
    expect(screen.getByTestId("diff-branch-name")).toHaveTextContent("main");
    expect(screen.queryByTestId("diff-base-branch")).not.toBeInTheDocument();
    expect(screen.queryByTestId("diff-scope-branch")).not.toBeInTheDocument();
    expect(screen.queryByTestId("diff-scope-working-tree")).not.toBeInTheDocument();
  });

  it("refetches the session diff with ignoreWhitespace=false when Hide whitespace is toggled off", async () => {
    const user = userEvent.setup();
    window.localStorage.removeItem("helix_diff_hide_whitespace");
    vi.mocked(api.getSessionGitDiffView).mockImplementation(
      async (_sid, _scope, ignoreWhitespace) => ({
        scope: "workingTree",
        branch: "main",
        baseBranch: null,
        mergeBase: null,
        hasWorktree: false,
        isGit: true,
        files:
          ignoreWhitespace === false
            ? [
                {
                  path: "ws-only.txt",
                  status: "modified",
                  added: 1,
                  removed: 1,
                  diff: "@@ -1 +1 @@\n-alpha beta\n+alpha  beta",
                },
              ]
            : [],
      }),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);
    await openReviewPanel(user);
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenCalledWith("s1", "auto");
    });
    expect(screen.getByText("No working-tree changes.")).toBeInTheDocument();
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(screen.getByTestId("diff-hide-whitespace"));
    expect(window.localStorage.getItem("helix_diff_hide_whitespace")).toBe(
      "false",
    );
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenLastCalledWith(
        "s1",
        "auto",
        false,
      );
      expect(
        within(screen.getByTestId("diff-scroll-body")).getByText("ws-only.txt"),
      ).toBeInTheDocument();
      expect(screen.getByText("-alpha beta")).toBeInTheDocument();
      expect(screen.getByText("+alpha beta")).toBeInTheDocument();
    });
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await user.click(screen.getByTestId("diff-hide-whitespace"));
    await waitFor(() => {
      expect(api.getSessionGitDiffView).toHaveBeenLastCalledWith("s1", "auto");
      expect(screen.queryByText("ws-only.txt")).not.toBeInTheDocument();
      expect(screen.getByText("No working-tree changes.")).toBeInTheDocument();
    });
    window.localStorage.removeItem("helix_diff_hide_whitespace");
  });

  it("loads a large skipped file diff inline via Load diff anyway", async () => {
    window.localStorage.removeItem("helix_diff_hide_whitespace");
    const user = userEvent.setup();
    vi.mocked(api.getSessionGitDiffView).mockResolvedValue({
      scope: "branch",
      branch: "feat/large",
      baseBranch: "main",
      mergeBase: "1111222233334444",
      hasWorktree: true,
      isGit: true,
      files: [
        {
          path: "data/large.json",
          status: "modified",
          added: 0,
          removed: 0,
          diff: "",
          diffOmittedReason: "File too large",
        },
      ],
    });
    vi.mocked(api.getSessionGitFileDiff).mockResolvedValue({
      path: "data/large.json",
      status: "modified",
      added: 1,
      removed: 0,
      diff: "@@ -1 +1,2 @@\n {}\n+{\"loaded\":true}",
    });

    render(<SessionView session={baseSession} onBack={vi.fn()} />);
    await openReviewPanel(user);

    const loadBtn = await screen.findByTestId("diff-load-anyway-btn");
    await user.click(loadBtn);

    await waitFor(() => {
      expect(api.getSessionGitFileDiff).toHaveBeenCalledWith(
        "s1",
        "data/large.json",
        "auto",
        true,
      );
      expect(screen.getByText('+{"loaded":true}')).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("diff-load-anyway-btn"),
    ).not.toBeInTheDocument();
  });

  describe("ACP Console / ACP Log windowing and scroll-follow", () => {
    const consoleEntry = (i: number) => ({
      sessionId: "s1",
      timestamp: `2026-12-28T18:00:${String(i % 60).padStart(2, "0")}Z`,
      source: "info",
      title: `step-${i}`,
      text: `console-${i}`,
    });
    const logEntry = (i: number, raw?: string) => ({
      sessionId: "s1",
      timestamp: `2026-12-28T18:00:${String(i % 60).padStart(2, "0")}Z`,
      direction: "in",
      summary: `log-${i}`,
      raw: raw ?? `RAW-${i}`,
    });

    const setupListeners = () => {
      const handlers: Record<string, (event: { payload: unknown }) => void> =
        {};
      vi.mocked(listen).mockImplementation(async (eventName, cb) => {
        handlers[eventName] = cb as (event: { payload: unknown }) => void;
        return () => {};
      });
      return handlers;
    };

    const openConsoleTab = async (user: UserEvent) => {
      await user.click(
        await screen.findByRole("button", { name: "Toggle side panel" }),
      );
      await user.click(
        within(screen.getByLabelText("Side panel launcher")).getByRole(
          "button",
          { name: /ACP Console/i },
        ),
      );
    };

    const openLogTab = async (user: UserEvent) => {
      await user.click(
        await screen.findByRole("button", { name: "Toggle side panel" }),
      );
      await user.click(
        within(screen.getByLabelText("Side panel launcher")).getByRole(
          "button",
          { name: /ACP Log/i },
        ),
      );
    };

    const mockScrollMetrics = (
      el: HTMLElement,
      getScrollHeight: () => number,
      clientHeight = 500,
      initialScrollTop = 0,
    ) => {
      let top = initialScrollTop;
      Object.defineProperty(el, "scrollHeight", {
        get: getScrollHeight,
        configurable: true,
      });
      Object.defineProperty(el, "clientHeight", {
        value: clientHeight,
        configurable: true,
      });
      Object.defineProperty(el, "scrollTop", {
        get: () => top,
        set: (value: number) => {
          top = value;
        },
        configurable: true,
      });
    };

    it("renders ACP Console tail-only, loads earlier in chunks, and preserves scroll position", async () => {
      const user = userEvent.setup();
      const handlers = setupListeners();
      const total = 120;
      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await waitFor(() => expect(handlers["acp-console"]).toBeDefined());

      act(() => {
        for (let i = 0; i < total; i++) {
          handlers["acp-console"]({ payload: consoleEntry(i) });
        }
      });

      await openConsoleTab(user);
      expect(
        screen.getByRole("button", { name: `ACP Console (${total})` }),
      ).toBeInTheDocument();

      const scroll = screen.getByTestId("acp-console-scroll");
      const renderedCount = () =>
        scroll.querySelectorAll('[data-testid="acp-console-entry"]').length;

      // Only the tail window is mounted initially.
      expect(renderedCount()).toBe(INITIAL_CONSOLE_ENTRIES);
      expect(screen.getByText("console-119")).toBeInTheDocument();
      expect(
        screen.getByText(`console-${total - INITIAL_CONSOLE_ENTRIES}`),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(
          `console-${total - INITIAL_CONSOLE_ENTRIES - 1}`,
        ),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("console-0")).not.toBeInTheDocument();

      mockScrollMetrics(
        scroll,
        () => renderedCount() * 100,
        500,
        800,
      );
      const firstHidden = total - INITIAL_CONSOLE_ENTRIES;
      const loadBtn = screen.getByRole("button", {
        name: new RegExp(`Load earlier \\(${firstHidden} hidden\\)`, "i"),
      });
      await user.click(loadBtn);

      const afterFirst = Math.min(
        total,
        INITIAL_CONSOLE_ENTRIES + CONSOLE_ENTRIES_CHUNK,
      );
      expect(renderedCount()).toBe(afterFirst);
      expect(screen.getByText(`console-${total - afterFirst}`)).toBeInTheDocument();
      expect(
        screen.queryByText(`console-${total - afterFirst - 1}`),
      ).not.toBeInTheDocument();
      // Prepended rows are compensated so the reading position stays put.
      expect(scroll.scrollTop).toBe(800 + CONSOLE_ENTRIES_CHUNK * 100);
      const remaining = total - afterFirst;
      const secondLoadBtn = screen.getByRole("button", {
        name: new RegExp(`Load earlier \\(${remaining} hidden\\)`, "i"),
      });
      await user.click(secondLoadBtn);

      expect(renderedCount()).toBe(total);
      expect(screen.getByText("console-0")).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /Load earlier/i }),
      ).not.toBeInTheDocument();
    });

    it("auto-follows near the bottom and shows Jump to latest without yanking when scrolled up", async () => {
      const user = userEvent.setup();
      const handlers = setupListeners();
      let emitted = 0;
      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await waitFor(() => expect(handlers["acp-console"]).toBeDefined());

      act(() => {
        for (let i = 0; i < 80; i++) {
          emitted += 1;
          handlers["acp-console"]({ payload: consoleEntry(i) });
        }
      });

      await openConsoleTab(user);
      const scroll = screen.getByTestId("acp-console-scroll");
      mockScrollMetrics(scroll, () => emitted * 100, 500, emitted * 100 - 500);
      fireEvent.scroll(scroll);

      expect(
        screen.queryByRole("button", { name: "Jump to latest messages" }),
      ).not.toBeInTheDocument();

      // Near bottom + autoScrollChat on -> live append follows to the bottom.
      act(() => {
        emitted += 1;
        handlers["acp-console"]({ payload: consoleEntry(emitted - 1) });
      });
      expect(scroll.scrollTop).toBe(emitted * 100);
      expect(screen.getByText("console-80")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "ACP Console (81)" }),
      ).toBeInTheDocument();

      // Scroll up: follow stops, no yank, affordance appears.
      scroll.scrollTop = 200;
      fireEvent.scroll(scroll);
      const jumpBtn = screen.getByRole("button", {
        name: "Jump to latest messages",
      });
      expect(jumpBtn).toHaveTextContent("Jump to latest");

      act(() => {
        emitted += 1;
        handlers["acp-console"]({ payload: consoleEntry(emitted - 1) });
      });
      expect(scroll.scrollTop).toBe(200);
      expect(screen.getByText("console-81")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Jump to latest messages" }),
      ).toHaveTextContent("New messages");
      expect(
        screen.getByRole("button", { name: "ACP Console (82)" }),
      ).toBeInTheDocument();

      // Jumping to latest scrolls to the bottom and re-enables follow.
      fireEvent.click(
        screen.getByRole("button", { name: "Jump to latest messages" }),
      );
      expect(scroll.scrollTop).toBe(emitted * 100);
      expect(
        screen.queryByRole("button", { name: "Jump to latest messages" }),
      ).not.toBeInTheDocument();

      act(() => {
        emitted += 1;
        handlers["acp-console"]({ payload: consoleEntry(emitted - 1) });
      });
      expect(scroll.scrollTop).toBe(emitted * 100);
    });

    it("does not auto-follow ACP Console when autoScrollChat is off", async () => {
      const user = userEvent.setup();
      const handlers = setupListeners();
      let emitted = 0;
      render(
        <SessionView
          session={baseSession}
          settings={{ ...DEFAULT_SETTINGS, autoScrollChat: false }}
          onBack={vi.fn()}
        />,
      );
      await waitFor(() => expect(handlers["acp-console"]).toBeDefined());

      act(() => {
        for (let i = 0; i < 60; i++) {
          emitted += 1;
          handlers["acp-console"]({ payload: consoleEntry(i) });
        }
      });

      await openConsoleTab(user);
      const scroll = screen.getByTestId("acp-console-scroll");
      const bottom = () => emitted * 100 - 500;
      mockScrollMetrics(scroll, () => emitted * 100, 500, bottom());
      fireEvent.scroll(scroll);

      act(() => {
        emitted += 1;
        handlers["acp-console"]({ payload: consoleEntry(emitted - 1) });
      });
      expect(scroll.scrollTop).toBe(bottom() - 100);
      const jumpBtn = screen.getByRole("button", {
        name: "Jump to latest messages",
      });
      expect(jumpBtn).toHaveTextContent("New messages");

      fireEvent.click(jumpBtn);
      expect(scroll.scrollTop).toBe(emitted * 100);

      // Even after jumping to bottom, autoScrollChat off suppresses following.
      act(() => {
        emitted += 1;
        handlers["acp-console"]({ payload: consoleEntry(emitted - 1) });
      });
      expect(scroll.scrollTop).toBe((emitted - 1) * 100);
      expect(
        screen.getByRole("button", { name: "Jump to latest messages" }),
      ).toBeInTheDocument();
    });

    it("windows ACP Log, lazily mounts raw only when open, and keeps open state stable across appends/windowing", async () => {
      const user = userEvent.setup();
      const handlers = setupListeners();
      const total = 40;
      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await waitFor(() => expect(handlers["acp-log"]).toBeDefined());

      act(() => {
        for (let i = 0; i < total; i++) {
          handlers["acp-log"]({ payload: logEntry(i) });
        }
      });

      await openLogTab(user);
      expect(
        screen.getByRole("button", { name: `ACP Log (${total})` }),
      ).toBeInTheDocument();
      const scroll = screen.getByTestId("acp-log-scroll");
      expect(
        scroll.querySelectorAll('[data-testid="acp-log-entry"]').length,
      ).toBe(INITIAL_ACP_LOG_ENTRIES);
      expect(screen.getByText("log-39")).toBeInTheDocument();
      expect(screen.getByText("log-10")).toBeInTheDocument();
      expect(screen.queryByText("log-0")).not.toBeInTheDocument();

      // Closed rows never mount their raw payload.
      expect(screen.queryByText("RAW-39")).not.toBeInTheDocument();
      expect(scroll.querySelectorAll("pre")).toHaveLength(0);

      // Keyboard toggling (Enter/Space) opens and closes the same controlled row.
      const summary39 = screen.getByText("log-39").closest("summary")!;
      fireEvent.keyDown(summary39, { key: "Enter" });
      expect(screen.getByText("RAW-39")).toBeInTheDocument();
      fireEvent.keyDown(summary39, { key: " " });
      expect(screen.queryByText("RAW-39")).not.toBeInTheDocument();

      fireEvent.click(screen.getByText("log-39"));
      expect(screen.getByText("RAW-39")).toBeInTheDocument();

      // Live append keeps count accurate and leaves the open row attached to log-39.
      act(() => {
        handlers["acp-log"]({ payload: logEntry(40) });
      });
      expect(
        screen.getByRole("button", { name: "ACP Log (41)" }),
      ).toBeInTheDocument();
      expect(screen.getByText("log-40")).toBeInTheDocument();
      expect(screen.queryByText("RAW-40")).not.toBeInTheDocument();
      expect(screen.getByText("RAW-39")).toBeInTheDocument();

      // Load earlier does not move open state onto a different entry.
      fireEvent.click(
        screen.getByRole("button", { name: /Load earlier/i }),
      );
      expect(screen.getByText("log-0")).toBeInTheDocument();
      expect(screen.getByText("RAW-39")).toBeInTheDocument();
      expect(screen.queryByText("RAW-0")).not.toBeInTheDocument();

      fireEvent.click(screen.getByText("log-0"));
      expect(screen.getByText("RAW-0")).toBeInTheDocument();
      expect(
        scroll.querySelectorAll('[data-testid="acp-log-entry"]').length,
      ).toBe(total + 1);
      expect(
        screen.queryByRole("button", { name: /Load earlier/i }),
      ).not.toBeInTheDocument();

      // Toggling closed unmounts raw again.
      fireEvent.click(screen.getByText("log-39"));
      expect(screen.queryByText("RAW-39")).not.toBeInTheDocument();
      expect(screen.getByText("RAW-0")).toBeInTheDocument();
    });

    it("caps oversized hydrated console/live-state payloads before rendering", async () => {
      const user = userEvent.setup();
      const handlers = setupListeners();
      const hugeConsole = `${"A".repeat(MAX_CONSOLE_ENTRY_TEXT_CHARS + 1000)}CONSOLE-TAIL`;
      const hugeRaw = "B".repeat(MAX_ACP_LOG_RAW_CHARS + 1000);
      vi.mocked(api.getSessionLiveState).mockResolvedValue({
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
            timestamp: "2026-12-28T18:00:00Z",
            source: "info",
            title: "hydrated",
            text: hugeConsole,
          },
        ],
        acpLogs: [
          {
            sessionId: "s1",
            timestamp: "2026-12-28T18:00:00Z",
            direction: "in",
            summary: "Hydrated huge log",
            raw: hugeRaw,
          },
        ],
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await waitFor(() => expect(handlers["acp-log"]).toBeDefined());

      await openConsoleTab(user);
      const consolePre = screen
        .getByTestId("acp-console-entry")
        .querySelector("pre");
      expect(consolePre?.textContent).toBeTruthy();
      expect(consolePre!.textContent!.length).toBeLessThanOrEqual(
        MAX_CONSOLE_ENTRY_TEXT_CHARS,
      );
      expect(consolePre!.textContent!.startsWith("... [truncated]\n")).toBe(
        true,
      );
      expect(consolePre!.textContent!.endsWith("CONSOLE-TAIL")).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Add side panel tab" }));
      fireEvent.click(
        within(screen.getByLabelText("Side panel launcher")).getByRole(
          "button",
          { name: /ACP Log/i },
        ),
      );
      expect(screen.getByText("Hydrated huge log")).toBeInTheDocument();
      expect(screen.queryByText(hugeRaw)).not.toBeInTheDocument();

      fireEvent.click(screen.getByText("Hydrated huge log"));
      const logPre = screen
        .getByTestId("acp-log-entry")
        .querySelector("pre");
      expect(logPre?.textContent).toBeTruthy();
      expect(logPre!.textContent!.length).toBeLessThanOrEqual(
        MAX_ACP_LOG_RAW_CHARS,
      );
      expect(logPre!.textContent!.endsWith("\n... [truncated]")).toBe(true);
    });

    it("caps oversized hydrated live subagent fields before rendering the Subagents panel", async () => {
      const user = userEvent.setup();
      setupListeners();
      const hugePrompt = `PROMPT-HEAD-${"p".repeat(
        MAX_LIVE_SUBAGENT_FIELD_CHARS + 512,
      )}`;
      const hugeOutput = `${"o".repeat(
        MAX_LIVE_SUBAGENT_FIELD_CHARS + 512,
      )}SUBAGENT-TAIL-MARKER`;
      vi.mocked(api.getSessionLiveState).mockResolvedValue({
        sessionId: "s1",
        isRunning: true,
        startedAtMs: 1,
        streamingText: "",
        streamingThought: "",
        toolCalls: [],
        plan: [],
        subagents: [
          {
            sessionId: "child-hydrated",
            parentSessionId: "s1",
            title: "Hydrated Child",
            status: "completed",
            prompt: hugePrompt,
            output: hugeOutput,
          },
        ],
        compactions: [],
        pendingPermissions: [],
        consoleEntries: [],
        acpLogs: [],
      });

      render(<SessionView session={baseSession} onBack={vi.fn()} />);
      await user.click(
        await screen.findByRole("button", { name: "Toggle side panel" }),
      );
      const launcher = screen.getByLabelText("Side panel launcher");
      await user.click(
        within(launcher).getByRole("button", { name: /Subagents/i }),
      );
      await waitFor(() => {
        expect(document.body.textContent).toContain("SUBAGENT-TAIL-MARKER");
      });
      const panelText = document.body.textContent ?? "";
      expect(panelText).toContain("PROMPT-HEAD-");
      expect(panelText).not.toContain(
        "p".repeat(MAX_LIVE_SUBAGENT_FIELD_CHARS + 100),
      );
      expect(panelText).not.toContain(
        "o".repeat(MAX_LIVE_SUBAGENT_FIELD_CHARS + 100),
      );
    });
  });
});
