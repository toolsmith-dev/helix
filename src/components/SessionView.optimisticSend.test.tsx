import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import * as api from "../api";
import type { Message, Session } from "../types";
import {
  baseSession,
  resetSessionViewMocks,
  sampleOptions,
} from "./sessionViewTestHelpers";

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

const captainSession: Session = {
  ...baseSession,
  id: "cap-opt-1",
  title: "Captain",
  session_kind: "captain",
};

describe("SessionView (optimistic send feedback)", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
    vi.mocked(api.connectAcpSession).mockResolvedValue(sampleOptions);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Claude",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
  });

  it("renders an optimistic user bubble with 'Sending…' immediately while createMessage is pending and reconciles with zero duplicates", async () => {
    const user = userEvent.setup();
    let resolveCreate!: (msg: Message) => void;
    let resolvePrompt!: () => void;

    const serverMessages: Message[] = [];
    vi.mocked(api.listMessagesForSession).mockImplementation(async () => [
      ...serverMessages,
    ]);
    vi.mocked(api.createMessage).mockImplementation(
      (_sid, role, content) =>
        new Promise<Message>((resolve) => {
          resolveCreate = (msg) => {
            serverMessages.push(msg);
            resolve(msg);
          };
          // Keep args referenced for clarity
          void role;
          void content;
        }),
    );
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const composerWrapper = screen
      .getByTestId("composer-column")
      .closest("[data-centered]") as HTMLElement;
    await waitFor(() => {
      expect(composerWrapper).toHaveAttribute("data-centered", "true");
    });

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Check mobile layout");
    await user.click(screen.getByRole("button", { name: "Send" }));

    // 0ms: composer cleared, empty-chat docked, optimistic bubble + "Sending…" immediately visible
    expect(textarea).toHaveValue("");
    expect(composerWrapper).toHaveAttribute("data-centered", "false");
    expect(screen.getByText("Check mobile layout")).toBeInTheDocument();
    expect(
      screen.getByTestId("optimistic-message-status-sending"),
    ).toHaveTextContent("Sending…");
    expect(
      screen.getByRole("button", { name: "Sending…" }),
    ).toBeDisabled();

    // Backend confirms createMessage -> reconciles into single confirmed bubble + transitions to Working…
    await act(async () => {
      resolveCreate({
        id: "m-server-1",
        session_id: "s1",
        role: "user",
        content: "Check mobile layout",
        created_at: new Date().toISOString(),
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("optimistic-message-status-sending"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getAllByText("Check mobile layout")).toHaveLength(1);
    expect(screen.getByText("Working…")).toBeInTheDocument();

    // Finish turn cleanly
    await act(async () => {
      serverMessages.push({
        id: "m-assistant-1",
        session_id: "s1",
        role: "assistant",
        content: "Looks good!",
        created_at: new Date().toISOString(),
      });
      resolvePrompt();
    });

    await waitFor(() => {
      expect(screen.getByText("Looks good!")).toBeInTheDocument();
    });
    expect(screen.getAllByText("Check mobile layout")).toHaveLength(1);
  });

  it("deduplicates cleanly when a concurrent WebSocket captain-message echoes the user message before createMessage resolves", async () => {
    const user = userEvent.setup();
    let captainMessageHandler: ((e: { payload: unknown }) => void) | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "captain-message") {
        captainMessageHandler = cb as (e: { payload: unknown }) => void;
      }
      return () => {};
    });

    let resolveCreate!: (msg: Message) => void;
    const serverMessages: Message[] = [];
    vi.mocked(api.listMessagesForSession).mockImplementation(async () => [
      ...serverMessages,
    ]);
    vi.mocked(api.createMessage).mockImplementation(
      () =>
        new Promise<Message>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={captainSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Ship PR #400");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(screen.getAllByText("Ship PR #400")).toHaveLength(1);
    expect(
      screen.getByTestId("optimistic-message-status-sending"),
    ).toBeInTheDocument();

    // Concurrent WS echo arrives BEFORE createMessage HTTP response finishes
    const echoedMsg: Message = {
      id: "m-ws-user-1",
      session_id: captainSession.id,
      role: "user",
      content: "Ship PR #400",
      created_at: new Date().toISOString(),
    };
    serverMessages.push(echoedMsg);
    act(() => {
      captainMessageHandler?.({
        payload: {
          sessionId: captainSession.id,
          message: echoedMsg,
        },
      });
    });

    // Zero duplicate user bubbles and "Sending…" is cleared once WS confirms it
    await waitFor(() => {
      expect(
        screen.queryByTestId("optimistic-message-status-sending"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getAllByText("Ship PR #400")).toHaveLength(1);

    await act(async () => {
      resolveCreate(echoedMsg);
    });
    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    });
    expect(screen.getAllByText("Ship PR #400")).toHaveLength(1);
  });

  it("shows 'Failed to send' with Retry when createMessage fails, and retries cleanly on click", async () => {
    const user = userEvent.setup();
    const serverMessages: Message[] = [];
    vi.mocked(api.listMessagesForSession).mockImplementation(async () => [
      ...serverMessages,
    ]);
    vi.mocked(api.createMessage).mockRejectedValueOnce(
      new Error("Connection reset by peer"),
    );
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Important mobile message");
    await user.click(screen.getByRole("button", { name: "Send" }));

    const failedStatus = await screen.findByTestId(
      "optimistic-message-status-failed",
    );
    expect(failedStatus).toHaveTextContent("Failed to send");
    expect(failedStatus).toHaveTextContent("Connection reset by peer");
    expect(screen.getByText("Important mobile message")).toBeInTheDocument();

    // Retry with a slow createMessage to verify transition back to "Sending…"
    let resolveRetryCreate!: (msg: Message) => void;
    vi.mocked(api.createMessage).mockImplementationOnce(
      () =>
        new Promise<Message>((resolve) => {
          resolveRetryCreate = (msg) => {
            serverMessages.push(msg);
            resolve(msg);
          };
        }),
    );

    await user.click(screen.getByTestId("optimistic-retry-btn"));
    expect(
      screen.queryByTestId("optimistic-message-status-failed"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("optimistic-message-status-sending"),
    ).toHaveTextContent("Sending…");

    await act(async () => {
      resolveRetryCreate({
        id: "m-retry-ok",
        session_id: "s1",
        role: "user",
        content: "Important mobile message",
        created_at: new Date().toISOString(),
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("optimistic-message-status-sending"),
      ).not.toBeInTheDocument();
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    });
    expect(screen.getAllByText("Important mobile message")).toHaveLength(1);
    expect(api.createMessage).toHaveBeenCalledTimes(2);
  });

  it("retries failed sendPrompt without creating a duplicate persisted user message", async () => {
    const user = userEvent.setup();
    const persistedUserMsg: Message = {
      id: "m-persisted-1",
      session_id: "s1",
      role: "user",
      content: "Run diagnostics",
      created_at: new Date().toISOString(),
    };
    const serverMessages: Message[] = [];
    vi.mocked(api.listMessagesForSession).mockImplementation(async () => [
      ...serverMessages,
    ]);
    vi.mocked(api.createMessage).mockImplementation(async () => {
      serverMessages.push(persistedUserMsg);
      return persistedUserMsg;
    });
    vi.mocked(api.sendPrompt)
      .mockRejectedValueOnce(new Error("Upstream 503"))
      .mockResolvedValueOnce(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Run diagnostics");
    await user.click(screen.getByRole("button", { name: "Send" }));

    const failedStatus = await screen.findByTestId(
      "optimistic-message-status-failed",
    );
    expect(failedStatus).toHaveTextContent("Failed to send");
    expect(failedStatus).toHaveTextContent("Upstream 503");
    // Only ONE bubble rendered (attached to persisted server message)
    expect(screen.getAllByText("Run diagnostics")).toHaveLength(1);

    await user.click(screen.getByTestId("optimistic-retry-btn"));

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(2);
      expect(
        screen.queryByTestId("optimistic-message-status-failed"),
      ).not.toBeInTheDocument();
    });
    // createMessage was NOT called a second time!
    expect(api.createMessage).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("Run diagnostics")).toHaveLength(1);
  });

  it("supports Edit (restore to empty composer), Copy (when composer has draft), and Dismiss on failed messages", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    vi.mocked(api.createMessage).mockRejectedValue(new Error("Offline"));

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Draft to preserve");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await screen.findByTestId("optimistic-message-status-failed");

    // Composer is empty -> shows Edit button that restores text into composer
    expect(screen.getByTestId("optimistic-restore-btn")).toBeInTheDocument();

    // Typing a new draft switches Edit to Copy so we don't overwrite the active draft
    await user.type(textarea, "New draft in progress");
    expect(
      screen.queryByTestId("optimistic-restore-btn"),
    ).not.toBeInTheDocument();
    const copyBtn = screen.getByTestId("optimistic-copy-btn");
    await user.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("Draft to preserve");

    // Clear composer -> Edit returns and restores the failed message back into composer
    await user.clear(textarea);
    await user.click(screen.getByTestId("optimistic-restore-btn"));
    expect(textarea).toHaveValue("Draft to preserve");
    expect(
      screen.queryByTestId("optimistic-message-status-failed"),
    ).not.toBeInTheDocument();

    // Submit again (fails again) and Dismiss removes the failed bubble
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByTestId("optimistic-message-status-failed");
    await user.click(screen.getByTestId("optimistic-dismiss-btn"));
    expect(
      screen.queryByTestId("optimistic-message-status-failed"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Draft to preserve")).not.toBeInTheDocument();
  });

  it("preserves attached quotes and image attachments in the optimistic bubble at 0ms", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-a1",
        session_id: "s1",
        role: "assistant",
        content: "Here is the stack trace line",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.createMessage).mockImplementation(
      () => new Promise<Message>(() => {}),
    );

    const { container } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    await screen.findByText("Here is the stack trace line");
    await user.click(screen.getByRole("button", { name: "Quote message" }));

    // Also attach a file so both quote badge + attachment preview appear at 0ms
    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const sampleFile = new File(["log line 1"], "crash.log", {
      type: "text/plain",
    });
    await user.upload(fileInput, sampleFile);
    await screen.findByText("crash.log");

    const textarea = screen.getByPlaceholderText("Type a message...");
    await user.type(textarea, "Please inspect this");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(
      screen.getByTestId("optimistic-message-status-sending"),
    ).toBeInTheDocument();
    expect(screen.getByText("Please inspect this")).toBeInTheDocument();
    expect(screen.getByTestId("sent-quote-badge")).toHaveTextContent(
      "Here is the stack trace line",
    );
    expect(
      screen.getByRole("button", { name: "Download crash.log" }),
    ).toBeInTheDocument();
  });

  it("shows queued follow-up messages immediately in PendingMessagesBar while enqueuePendingMessage RPC is pending", async () => {
    const user = userEvent.setup();
    let resolvePrompt!: () => void;
    let resolveEnqueue!: (state: {
      items: Array<{
        id: string;
        text: string;
        attachments: [];
        quotedSnippets: [];
        browserComments: [];
        diffComments: [];
        createdAt: number;
      }>;
      paused: boolean;
      priorityId: null;
    }) => void;

    vi.mocked(api.createMessage).mockResolvedValue({
      id: "m-first",
      session_id: "s1",
      role: "user",
      content: "First task",
      created_at: new Date().toISOString(),
    });
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-first",
        session_id: "s1",
        role: "user",
        content: "First task",
        created_at: new Date().toISOString(),
      },
    ]);
    vi.mocked(api.sendPrompt).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    vi.mocked(api.enqueuePendingMessage).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveEnqueue = resolve;
        }),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "First task");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Stop generation" }),
      ).toBeInTheDocument();
    });

    // Empty while busy: Stop lives on the docked working status bar above <form>,
    // while muted Send/Queue button stays alone inside <form>
    const form = textarea.closest("form")!;
    const workingBar = screen.getByTestId("working-status-bar");
    expect(workingBar.nextElementSibling).toBe(form);
    const stopBtn = within(workingBar).getByTestId("composer-stop-btn");
    expect(within(form).queryByTestId("composer-stop-btn")).not.toBeInTheDocument();
    expect(stopBtn).toBeEnabled();

    const idleQueueBtn = within(form).getByTestId("composer-queue-submit-btn");
    expect(idleQueueBtn).toBeDisabled();
    expect(idleQueueBtn).toHaveAttribute("aria-label", "Queue next message");

    const busyInput = screen.getByPlaceholderText(/Working…/i);
    fireEvent.change(busyInput, { target: { value: "Queued follow-up" } });
    const activeQueueBtn = within(form).getByTestId("composer-queue-submit-btn");
    expect(activeQueueBtn).toBeEnabled();
    expect(activeQueueBtn).toHaveAttribute("aria-label", "Queue message");
    expect(within(form).queryByTestId("composer-stop-btn")).not.toBeInTheDocument();
    await user.click(activeQueueBtn);

    // Immediately visible in PendingMessagesBar even before enqueuePendingMessage resolves!
    const pendingBar = screen.getByTestId("pending-messages-bar");
    expect(within(pendingBar).getByText("Queued follow-up")).toBeInTheDocument();

    // Backend confirms queue state -> reconciles to 1 item with zero duplicates
    await act(async () => {
      resolveEnqueue({
        items: [
          {
            id: "backend-q-1",
            text: "Queued follow-up",
            attachments: [],
            quotedSnippets: [],
            browserComments: [],
            diffComments: [],
            createdAt: Date.now(),
          },
        ],
        paused: false,
        priorityId: null,
      });
    });

    expect(
      within(screen.getByTestId("pending-messages-bar")).getAllByTestId(
        "pending-message-item",
      ),
    ).toHaveLength(1);

    resolvePrompt();
  });

  it("keeps a failed unpersisted message separate from a later identical succeeded send", async () => {
    const user = userEvent.setup();
    const serverMessages: Message[] = [];
    vi.mocked(api.listMessagesForSession).mockImplementation(async () => [
      ...serverMessages,
    ]);
    vi.mocked(api.createMessage)
      .mockRejectedValueOnce(new Error("Offline"))
      .mockImplementationOnce(async () => {
        const msg: Message = {
          id: "m-ok-2",
          session_id: "s1",
          role: "user",
          content: "ok",
          created_at: new Date().toISOString(),
        };
        serverMessages.push(msg);
        return msg;
      });
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    // First "ok" fails before persisting
    await user.type(textarea, "ok");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByTestId("optimistic-message-status-failed");

    // User retypes and sends "ok" again -> succeeds
    await user.type(textarea, "ok");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(api.sendPrompt).toHaveBeenCalledTimes(1);
    });

    // Succeeded message (m-ok-2) has NO failed status; old failed optimistic bubble remains separate
    const succeededEl = document.querySelector('[data-message-id="m-ok-2"]');
    expect(succeededEl).toBeTruthy();
    expect(succeededEl).not.toHaveAttribute("data-optimistic-status", "failed");
    expect(
      screen.getAllByTestId("optimistic-message-status-failed"),
    ).toHaveLength(1);
    expect(screen.getAllByText("ok")).toHaveLength(2);
  });

  it("handles backend pending-<ms>-<seq> IDs, WS pending-messages-updated during in-flight enqueue, and guards mid-flight controls", async () => {
    const user = userEvent.setup();
    let pendingUpdatedCb:
      | ((e: { payload: Record<string, unknown> }) => void)
      | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "pending-messages-updated") {
        pendingUpdatedCb = cb as unknown as (e: {
          payload: Record<string, unknown>;
        }) => void;
      }
      return () => {};
    });

    const backendItem1 = {
      id: "pending-1700000000001-1",
      text: "Existing backend queued item",
      attachments: [] as [],
      quotedSnippets: [] as [],
      browserComments: [] as [],
      diffComments: [] as [],
      createdAt: 1700000000001,
    };
    const backendItem2 = {
      id: "pending-1700000000002-2",
      text: "Second queued item",
      attachments: [] as [],
      quotedSnippets: [] as [],
      browserComments: [] as [],
      diffComments: [] as [],
      createdAt: 1700000000002,
    };

    vi.mocked(api.getPendingMessages).mockResolvedValue({
      items: [backendItem1],
      paused: false,
      priorityId: null,
    });
    vi.mocked(api.getSessionLiveState).mockResolvedValue({
      sessionId: "s1",
      isRunning: true,
      startedAtMs: Date.now(),
      streamingText: "",
      streamingThought: "",
      toolCalls: [],
      subagents: [],
      plan: [],
      compactions: [],
    });

    let resolveEnqueue!: (state: {
      items: typeof backendItem1[];
      paused: boolean;
      priorityId: null;
    }) => void;
    vi.mocked(api.enqueuePendingMessage).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveEnqueue = resolve;
        }),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    const bar = await screen.findByTestId("pending-messages-bar");
    expect(
      within(bar).getByText("Existing backend queued item"),
    ).toBeInTheDocument();

    // Queue a second message while backend enqueue RPC is still pending
    const busyInput = screen.getByPlaceholderText(/Working…/i);
    fireEvent.change(busyInput, { target: { value: "Second queued item" } });
    await user.click(screen.getByTestId("composer-queue-submit-btn"));

    const itemsMidFlight = within(
      screen.getByTestId("pending-messages-bar"),
    ).getAllByTestId("pending-message-item");
    expect(itemsMidFlight).toHaveLength(2);
    const optimisticRow = itemsMidFlight[1];
    expect(optimisticRow).toHaveAttribute("data-syncing", "true");

    // Mid-flight optimistic row disables Send now & Remove so client-only ID cannot hit backend
    expect(
      within(optimisticRow).getByTestId("pending-send-now-btn"),
    ).toBeDisabled();
    expect(
      within(optimisticRow).getByRole("button", {
        name: "Remove pending message",
      }),
    ).toBeDisabled();
    expect(api.removePendingMessage).not.toHaveBeenCalled();
    expect(api.sendPendingMessageNow).not.toHaveBeenCalled();

    // WS pending-messages-updated fires while enqueue is still in flight:
    // backendItem1 was dispatched (removed from backend), MUST NOT be resurrected,
    // AND our in-flight optimistic item MUST NOT be wiped out!
    act(() => {
      pendingUpdatedCb?.({
        payload: {
          sessionId: "s1",
          items: [],
          paused: false,
          priorityId: null,
          dispatched: true,
          dispatchedMessageId: backendItem1.id,
        },
      });
    });

    const barAfterWs = screen.getByTestId("pending-messages-bar");
    expect(
      within(barAfterWs).queryByText("Existing backend queued item"),
    ).not.toBeInTheDocument();
    expect(
      within(barAfterWs).getByText("Second queued item"),
    ).toBeInTheDocument();

    // Enqueue RPC resolves with authoritative backend state -> backendItem1 stays gone,
    // backendItem2 replaces the optimistic item cleanly and controls become enabled
    await act(async () => {
      resolveEnqueue({
        items: [backendItem2],
        paused: false,
        priorityId: null,
      });
    });

    const finalRows = within(
      screen.getByTestId("pending-messages-bar"),
    ).getAllByTestId("pending-message-item");
    expect(finalRows).toHaveLength(1);
    expect(
      within(finalRows[0]).getByText("Second queued item"),
    ).toBeInTheDocument();
    expect(finalRows[0]).not.toHaveAttribute("data-syncing");
    expect(
      within(finalRows[0]).getByTestId("pending-send-now-btn"),
    ).toBeEnabled();
  });

  it("preserves captainExecutionPreference when retrying a failed message while Captain is busy", async () => {
    const user = userEvent.setup();
    let captainStatusCb:
      | ((e: { payload: Record<string, unknown> }) => void)
      | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "captain-status") {
        captainStatusCb = cb as unknown as (e: {
          payload: Record<string, unknown>;
        }) => void;
      }
      return () => {};
    });

    vi.mocked(api.createMessage).mockRejectedValueOnce(new Error("Offline"));
    let resolveEnqueue!: (state: {
      items: Array<{
        id: string;
        text: string;
        attachments: [];
        quotedSnippets: [];
        browserComments: [];
        diffComments: [];
        createdAt: number;
      }>;
      paused: boolean;
      priorityId: null;
    }) => void;
    vi.mocked(api.enqueuePendingMessage).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveEnqueue = resolve;
        }),
    );

    render(
      <SessionView
        session={captainSession}
        onBack={vi.fn()}
        settings={{
          ...(await import("../settings")).DEFAULT_SETTINGS,
          captainDelegationPreference: "teamwork",
        }}
      />,
    );

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Coordinate full release");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await screen.findByTestId("optimistic-message-status-failed");

    // Captain becomes busy (e.g. wakeup turn starts) before user clicks Retry
    act(() => {
      captainStatusCb?.({
        payload: {
          sessionId: captainSession.id,
          state: "working",
          summary: "Reviewing updates",
          activeChildCount: 1,
          activeTurnKind: "wakeup",
          consecutiveWakeups: 1,
          loopGuardPaused: false,
          updatedAt: new Date().toISOString(),
        },
      });
    });

    await user.click(screen.getByTestId("optimistic-retry-btn"));

    // Queued immediately in PendingMessagesBar while enqueue RPC is pending
    const bar = screen.getByTestId("pending-messages-bar");
    expect(
      within(bar).getByText("Coordinate full release"),
    ).toBeInTheDocument();
    expect(
      within(bar).getByTestId("pending-message-item"),
    ).toHaveAttribute("data-syncing", "true");

    expect(api.enqueuePendingMessage).toHaveBeenCalledWith(
      captainSession.id,
      expect.objectContaining({
        text: "Coordinate full release",
        promptText: expect.stringContaining("<execution_preference>"),
      }),
    );

    await act(async () => {
      resolveEnqueue({
        items: [
          {
            id: "pending-cap-retry-1",
            text: "Coordinate full release",
            attachments: [],
            quotedSnippets: [],
            browserComments: [],
            diffComments: [],
            createdAt: Date.now(),
          },
        ],
        paused: false,
        priorityId: null,
      });
    });

    expect(
      within(screen.getByTestId("pending-messages-bar")).getByTestId(
        "pending-message-item",
      ),
    ).not.toHaveAttribute("data-syncing");
  });

  it("keeps Captain workstreams off the composer on failed send until Edit is clicked", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listCaptainWorkstreams).mockResolvedValue([
      {
        sessionId: "ws-auth",
        title: "Auth refactor",
        projectId: "p1",
        projectName: "helix-api",
        agentConnectionId: "a1",
        worktreeBranch: "feat/auth",
        worktreePath: "/tmp/wt-auth",
        isRunning: true,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        dismissedAt: null,
        lastMessagePreview: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);
    vi.mocked(api.createMessage).mockRejectedValueOnce(
      new Error("Temporary network error"),
    );

    render(<SessionView session={captainSession} onBack={vi.fn()} />);

    const textarea = await screen.findByPlaceholderText("Type a message...");
    fireEvent.change(textarea, { target: { value: "#auth", selectionStart: 5 } });
    await screen.findByTestId("hash-workstream-picker");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(
      screen.getByTestId("composer-workstream-chip-ws-auth"),
    ).toBeInTheDocument();

    fireEvent.change(textarea, {
      target: { value: "Check auth status", selectionStart: 17 },
    });
    await user.click(screen.getByRole("button", { name: "Send" }));

    await screen.findByTestId("optimistic-message-status-failed");

    // Composer MUST stay clean (no stale workstream chip leaked!)
    expect(
      screen.queryByTestId("composer-workstream-chip-ws-auth"),
    ).not.toBeInTheDocument();
    // Since composer is empty, Edit button is shown
    await user.click(screen.getByTestId("optimistic-restore-btn"));

    // Clicking Edit restores both text and the workstream chip!
    expect(textarea).toHaveValue("Check auth status");
    expect(
      screen.getByTestId("composer-workstream-chip-ws-auth"),
    ).toBeInTheDocument();
  });

  it("replaces the initial loading skeleton immediately with the optimistic bubble if the user submits while history is still loading", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockImplementation(
      () => new Promise<Message[]>(() => {}),
    );
    vi.mocked(api.createMessage).mockImplementation(
      () => new Promise<Message>(() => {}),
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();

    const textarea = await screen.findByPlaceholderText("Type a message...");
    await user.type(textarea, "Sent before history finished loading");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(
      screen.queryByTestId("messages-loading-state"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Sent before history finished loading"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("optimistic-message-status-sending"),
    ).toHaveTextContent("Sending…");
  });
});
