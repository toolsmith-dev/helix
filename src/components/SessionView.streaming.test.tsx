import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import * as api from "../api";
import { getPendingQueueState } from "../utils/pendingMessages";
import type { Session } from "../types";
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

describe("SessionView (streaming & queue)", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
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

    // Send prompt -> shows docked WorkingStatusBar with Stop button and collapsible Thought block
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop generation" }),
      ).toBeInTheDocument();
    });
    const workingBar = screen.getByTestId("working-status-bar");
    expect(within(workingBar).getByTestId("composer-stop-btn")).toBeInTheDocument();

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
    expect(within(workingBar).getByText("Thinking…")).toBeInTheDocument();
    const thoughtBtn = screen.getByRole("button", { name: "Thought process" });
    expect(thoughtBtn).toBeInTheDocument();
    await user.click(thoughtBtn);
    expect(screen.getByText("Analyzing files...")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Stop generation" }));
    expect(api.cancelPrompt).toHaveBeenCalledWith("s1");

    await act(async () => {
      resolvePrompt();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("working-status-bar")).not.toBeInTheDocument();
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

    // Initial thinking phase -> live status shows "Thinking…" in docked working status bar and collapsible "Thought process" in history
    act(() => {
      listeners["prompt-update"]({
        payload: {
          session_id: "s1",
          type: "thoughtDelta",
          delta: "Planning tool calls...",
        },
      });
    });
    const workingBar = screen.getByTestId("working-status-bar");
    expect(within(workingBar).getByText("Thinking…")).toBeInTheDocument();
    expect(screen.getAllByText("Thinking…")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Thought process" }),
    ).toBeInTheDocument();

    // Tool call starts -> Thought card remains collapsible "Thought process" and docked working status bar shows "Running tool…"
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
    expect(within(workingBar).getByText("Running tool…")).toBeInTheDocument();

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
    expect(within(workingBar).getByText("Running tool…")).toBeInTheDocument();

    await waitFor(() => {
      expect(within(workingBar).getByText("Working…")).toBeInTheDocument();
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
    expect(within(workingBar).getByText("Responding…")).toBeInTheDocument();
    // Single status pill only (no duplicate working indicator in the message list)
    expect(screen.getAllByRole("status", { name: "Agent is working" })).toHaveLength(1);

    await act(async () => {
      resolvePrompt();
    });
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

    // Pending bar stacks above the docked working status bar directly above the composer <form>
    const pendingBar = screen.getByTestId("pending-messages-bar");
    const workingBar = screen.getByTestId("working-status-bar");
    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    expect(pendingBar.nextElementSibling).toBe(workingBar);
    expect(workingBar.nextElementSibling).toBe(form);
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

  it("keeps the read-only child session live footer cluster mounted and stable across rapid tool cycles", async () => {
    const handlers: Record<string, (event: { payload: unknown }) => void> = {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      handlers[eventName] = cb as (event: { payload: unknown }) => void;
      return () => {};
    });

    const childSession: Session = {
      ...baseSession,
      id: "child-1",
      parent_session_id: "parent-1",
    };

    render(<SessionView session={childSession} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(handlers["prompt-update"]).toBeDefined();
    });
    await screen.findByTestId("readonly-child-empty-state");

    const emit = (payload: Record<string, unknown>) => {
      act(() => {
        handlers["prompt-update"]({
          payload: { session_id: "child-1", ...payload },
        });
      });
    };
    const emitTool = (toolCallId: string, status: string) =>
      emit({
        type: "toolCall",
        toolCallId,
        name: "read_file",
        title: `src/${toolCallId}.ts`,
        kind: "read",
        status,
      });

    emit({ type: "thoughtDelta", delta: "Inspecting the repository" });

    const thoughtCard = screen.getByTestId("live-thought-process-card");
    expect(
      within(thoughtCard).getByRole("button", { name: "Thought process" }),
    ).toBeInTheDocument();
    const workingPill = screen.getByRole("status", {
      name: "Agent is working",
    });
    expect(workingPill).toHaveTextContent("Thinking…");
    expect(screen.getAllByTestId("live-thought-process-card")).toHaveLength(1);

    // First tool: single-row live tool card mounts; card + pill stay mounted.
    emitTool("tc-1", "in_progress");
    expect(screen.getByRole("button", { name: /read_file: src\/tc-1\.ts/ })).toBeInTheDocument();
    expect(screen.getByTestId("live-thought-process-card")).toBe(thoughtCard);
    expect(screen.getByRole("status", { name: "Agent is working" })).toBe(workingPill);
    emitTool("tc-1", "completed");
    expect(screen.getByText("completed")).toBeInTheDocument();

    // Second tool: group preview appears; thought card / pill keep positions + identity.
    emitTool("tc-2", "in_progress");
    expect(screen.getByText("Executing tools")).toBeInTheDocument();
    const preview = screen.getByTestId("tool-call-group-active-preview");
    expect(within(preview).getAllByRole("button")).toHaveLength(1);
    expect(preview).toHaveTextContent(/read_file: src\/tc-2\.ts/);
    const groupHeader = screen.getByRole("button", { name: /Executing tools/i });
    const groupRoot = groupHeader.parentElement!;
    expect(thoughtCard.compareDocumentPosition(groupRoot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(groupRoot.compareDocumentPosition(workingPill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("live-thought-process-card")).toBe(thoughtCard);
    expect(screen.getByRole("status", { name: "Agent is working" })).toBe(workingPill);
    expect(screen.getAllByTestId("live-thought-process-card")).toHaveLength(1);

    // Completion during the live turn: header holds Executing tools and preview
    // stays mounted (height/position do not oscillate while tools run rapidly).
    emitTool("tc-2", "completed");
    expect(screen.getByText("Executing tools")).toBeInTheDocument();
    expect(screen.getByTestId("tool-call-group-active-preview")).toBeInTheDocument();
    expect(
      within(screen.getByTestId("tool-call-group-active-preview")).getAllByRole("button"),
    ).toHaveLength(1);
    expect(screen.getByTestId("live-thought-process-card")).toBe(thoughtCard);
    expect(screen.getByRole("status", { name: "Agent is working" })).toBe(workingPill);

    // Third tool starts/completes within the hold: still one row and one card/pill.
    emitTool("tc-3", "in_progress");
    expect(screen.getByText("Executing tools")).toBeInTheDocument();
    expect(screen.getByTestId("tool-call-group-active-preview")).toHaveTextContent(
      /read_file: src\/tc-3\.ts/,
    );
    expect(
      within(screen.getByTestId("tool-call-group-active-preview")).getAllByRole("button"),
    ).toHaveLength(1);
    emitTool("tc-3", "completed");
    expect(screen.getByText("Executing tools")).toBeInTheDocument();
    expect(
      within(screen.getByTestId("tool-call-group-active-preview")).getAllByRole("button"),
    ).toHaveLength(1);
    expect(screen.getAllByTestId("live-thought-process-card")).toHaveLength(1);
    expect(screen.getAllByRole("status", { name: "Agent is working" })).toHaveLength(1);

    // Hold settles: preview collapses together with the header switching to Used.
    await waitFor(
      () => {
        expect(screen.getByText("Used 3 tools")).toBeInTheDocument();
      },
      { timeout: 2000 },
    );
    expect(screen.getByText("completed")).toBeInTheDocument();
    expect(
      screen.queryByTestId("tool-call-group-active-preview"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Executing tools")).not.toBeInTheDocument();
    expect(screen.getByTestId("live-thought-process-card")).toBe(thoughtCard);
    expect(screen.getByRole("status", { name: "Agent is working" })).toBe(workingPill);
  });
});
