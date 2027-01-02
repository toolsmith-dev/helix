import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import { clearAllSessionDrafts } from "../utils/sessionDrafts";
import { clearPromptHistory } from "../utils/promptHistory";
import { clearAllSessionScrollStates } from "../utils/sessionScrollState";
import { clearAllSessionSidePanelStates } from "../utils/sessionSidePanelState";
import { clearAllSessionTeamworkCanvasTabs } from "../utils/sessionTeamworkViewState";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import { encodeChatBadgesForMessage } from "../utils/chatMessageBadges";
import type { Session, SwitchSessionContextResult } from "../types";
import { baseSession, resetSessionViewMocks, sampleOptions } from "./sessionViewTestHelpers";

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

describe("SessionView (core)", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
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
      await screen.findByText("What would you like to work on?"),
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
      await screen.findByText("What would you like to work on?"),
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

  it("tracks and displays session statistics with turns, steps, tokens, cache share, and context %", async () => {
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
    expect(screen.getByText(/Cache share 49%/)).toBeInTheDocument();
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
    expect(screen.getByText("Cache share")).toBeInTheDocument();
    expect(screen.getByText("49%")).toBeInTheDocument();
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
      expect(
        screen.queryByTestId("context-transfer-replay-preflight"),
      ).not.toBeInTheDocument();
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
          replayPendingRequest: true,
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
          replayPendingRequest: true,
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
          replayPendingRequest: true,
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

    const failedCreditMessages = [
      {
        id: "m-failed-user",
        session_id: "s1",
        role: "user",
        content: "Please add a workflow builder feature.",
        created_at: "2026-01-01T00:00:05Z",
      },
      {
        id: "m-failed-assistant",
        session_id: "s1",
        role: "assistant",
        content: "⚠ Your AI credits balance is too low to continue.",
        created_at: "2026-01-01T00:00:06Z",
      },
    ];

    const makeHandoffResult = (
      overrides: Partial<SwitchSessionContextResult> = {},
    ) => ({
      session: {
        ...baseSession,
        agent_connection_id: "a2",
        pending_context_mode: "compacted" as const,
        pending_context_payload: "Handoff context",
      },
      configOptions: sampleOptions,
      handoffMessage: {
        id: "m-handoff-context",
        session_id: "s1",
        role: "handoff",
        content: JSON.stringify({
          handoffId: "h-context",
          fromAgentName: "Claude Code",
          toAgentName: "Gemini CLI",
          mode: "compacted",
          messageCount: 2,
          estimatedTokens: 30,
          summary: "Handoff summary",
        }),
        created_at: "2026-01-01T00:00:07Z",
      },
      usedNativeCompact: false,
      summaryDegraded: false,
      summaryDegradedReason: null,
      pendingRequestDetected: false,
      pendingRequestMessageId: null,
      pendingRequestReplayed: false,
      pendingRequestReplayReason: null,
      ...overrides,
    });

    it("auto-switch passes replayPendingRequest true by default and surfaces degraded + replayed notices", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        failedCreditMessages,
      );
      vi.mocked(api.switchSessionContext).mockResolvedValue(
        makeHandoffResult({
          summaryDegraded: true,
          summaryDegradedReason:
            "the outgoing agent's last turn failed (credits)",
          pendingRequestDetected: true,
          pendingRequestMessageId: "m-failed-user",
          pendingRequestReplayed: true,
          pendingRequestReplayReason: "pending request dispatched to the new agent",
        }),
      );

      render(
        <SessionView
          session={baseSession}
          onBack={vi.fn()}
          settings={{
            ...DEFAULT_SETTINGS,
            contextTransferDefault: "compacted",
          }}
        />,
      );

      expect(
        await screen.findByText("Please add a workflow builder feature."),
      ).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Agent Gemini CLI" }),
      );

      await waitFor(() => {
        expect(api.switchSessionContext).toHaveBeenCalledWith({
          sessionId: "s1",
          targetAgentConnectionId: "a2",
          targetModelConfigId: null,
          targetModelValue: null,
          mode: "compacted",
          summaryOverride: null,
          replayPendingRequest: true,
        });
      });
      expect(
        screen.queryByRole("heading", { name: "Switch Agent" }),
      ).not.toBeInTheDocument();
      expect(
        await screen.findByTestId("context-transfer-degraded-notice"),
      ).toHaveTextContent(
        "Compacted summary unavailable — using transcript excerpt",
      );
      expect(screen.getByTestId("context-transfer-replay-notice")).toHaveTextContent(
        "Pending request dispatched to the new agent",
      );
    });

    it("shows the modal replay preflight for a failed banner turn, defaults checked, and surfaces degraded notice after switch", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        failedCreditMessages,
      );
      vi.mocked(api.switchSessionContext).mockResolvedValue(
        makeHandoffResult({
          summaryDegraded: true,
          summaryDegradedReason:
            "the outgoing agent's last turn failed (credits)",
          pendingRequestDetected: true,
          pendingRequestMessageId: "m-failed-user",
          pendingRequestReplayed: true,
          pendingRequestReplayReason: "pending request dispatched to the new agent",
        }),
      );

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      expect(
        await screen.findByText("Please add a workflow builder feature."),
      ).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Agent Gemini CLI" }),
      );

      expect(
        await screen.findByRole("heading", { name: "Switch Agent" }),
      ).toBeInTheDocument();
      const preflightCheckbox = screen.getByRole("checkbox", {
        name: /Last turn failed \(credits\) — replay your request to the new agent\?/i,
      });
      expect(preflightCheckbox).toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));

      await waitFor(() => {
        expect(api.switchSessionContext).toHaveBeenCalledWith({
          sessionId: "s1",
          targetAgentConnectionId: "a2",
          targetModelConfigId: null,
          targetModelValue: null,
          mode: "compacted",
          summaryOverride: null,
          replayPendingRequest: true,
        });
      });
      expect(
        await screen.findByTestId("context-transfer-degraded-notice"),
      ).toHaveTextContent(
        "Compacted summary unavailable — using transcript excerpt",
      );
      expect(screen.getByTestId("context-transfer-replay-notice")).toHaveTextContent(
        "Pending request dispatched to the new agent",
      );
    });

    it("sends replayPendingRequest false when the modal preflight is unchecked and surfaces the disabled replay notice", async () => {
      vi.mocked(api.listAgentConnections).mockResolvedValue(twoAgents);
      vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
      vi.mocked(api.listMessagesForSession).mockResolvedValue(
        failedCreditMessages,
      );
      vi.mocked(api.switchSessionContext).mockResolvedValue(
        makeHandoffResult({
          pendingRequestDetected: true,
          pendingRequestMessageId: "m-failed-user",
          pendingRequestReplayed: false,
          pendingRequestReplayReason: "pending request replay was disabled",
        }),
      );

      render(<SessionView session={baseSession} onBack={vi.fn()} />);

      expect(
        await screen.findByText("Please add a workflow builder feature."),
      ).toBeInTheDocument();

      fireEvent.click(await screen.findByRole("button", { name: "Model" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Agent Gemini CLI" }),
      );

      const preflightCheckbox = await screen.findByRole("checkbox", {
        name: /Last turn failed \(credits\) — replay your request to the new agent\?/i,
      });
      fireEvent.click(preflightCheckbox);
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));

      await waitFor(() => {
        expect(api.switchSessionContext).toHaveBeenCalledWith({
          sessionId: "s1",
          targetAgentConnectionId: "a2",
          targetModelConfigId: null,
          targetModelValue: null,
          mode: "compacted",
          summaryOverride: null,
          replayPendingRequest: false,
        });
      });
      expect(
        await screen.findByTestId("context-transfer-replay-notice"),
      ).toHaveTextContent("Pending request was included in the context only");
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
      "max-w-full",
      "sm:max-w-[75%]",
      "px-3",
      "sm:px-4",
      "min-w-0",
      "overflow-hidden",
      "whitespace-pre-wrap",
      "break-words",
      "[overflow-wrap:anywhere]",
    );
    expect(userBubble).not.toHaveClass("max-w-[75%]");
    expect(userBubble?.parentElement).toHaveClass("flex", "min-w-0", "justify-end");

    const errorEl = await screen.findByText(longErrorMessage);
    expect(errorEl).toHaveClass(
      "min-w-0",
      "whitespace-pre-wrap",
      "break-words",
      "[overflow-wrap:anywhere]",
    );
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
});
