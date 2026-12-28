import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import TeamworkWorkerStream from "./TeamworkWorkerStream";
import { listMessagesForSession } from "../../api";
import {
  resetWorkerStreamStoreForTest,
  subscribeWorkerStreamStore,
} from "./workerStreamStore";
import {
  CONSOLE_ENTRIES_CHUNK,
  INITIAL_CONSOLE_ENTRIES,
  INITIAL_TRANSCRIPT_UNITS,
  TRANSCRIPT_UNITS_CHUNK,
} from "../../utils/tailWindow";
import type { Message, TeamworkTask } from "../../types";

const { listeners } = vi.hoisted(() => ({
  listeners: new Map<string, (ev: { payload: unknown }) => void>(),
}));

vi.mock("../../api", () => ({
  listMessagesForSession: vi.fn().mockResolvedValue([
    {
      id: "m1",
      session_id: "ws1",
      role: "user",
      content: "Assignment prompt",
      created_at: "",
    },
    {
      id: "m2",
      session_id: "ws1",
      role: "assistant",
      content: "Initial analysis complete.",
      created_at: "",
    },
    {
      id: "m3",
      session_id: "ws1",
      role: "changes",
      content: JSON.stringify([
        {
          path: "pyproject.toml",
          status: "added",
          added: 28,
          removed: 0,
          diff: "@@ -1,0 +1,28 @@\n+[project]\n+name = \"mdnotes\"",
        },
      ]),
      created_at: "",
    },
  ]),
}));

vi.mock("../../backend", () => ({
  backendListen: vi.fn((event: string, cb: (ev: { payload: unknown }) => void) => {
    listeners.set(event, cb);
    return Promise.resolve(() => {
      listeners.delete(event);
    });
  }),
}));

const defaultMessages: Message[] = [
  {
    id: "m1",
    session_id: "ws1",
    role: "user",
    content: "Assignment prompt",
    created_at: "",
  },
  {
    id: "m2",
    session_id: "ws1",
    role: "assistant",
    content: "Initial analysis complete.",
    created_at: "",
  },
  {
    id: "m3",
    session_id: "ws1",
    role: "changes",
    content: JSON.stringify([
      {
        path: "pyproject.toml",
        status: "added",
        added: 28,
        removed: 0,
        diff: "@@ -1,0 +1,28 @@\n+[project]\n+name = \"mdnotes\"",
      },
    ]),
    created_at: "",
  },
];

const task: TeamworkTask = {
  id: "t1",
  run_id: "run-1",
  task_key: "T1",
  title: "Implement parser",
  description: "",
  acceptance_criteria: "",
  assigned_role: "implementer",
  agent_connection_id: null,
  depends_on_json: "[]",
  status: "in_progress",
  use_worktree: false,
  worker_session_id: "ws1",
  worktree_branch: null,
  worktree_merged: false,
  retry_count: 0,
  max_retries: 2,
  result_summary: null,
  rework_feedback: null,
  position: 0,
  created_at: "",
  updated_at: "",
};

describe("TeamworkWorkerStream", () => {
  beforeEach(() => {
    resetWorkerStreamStoreForTest();
    vi.mocked(listMessagesForSession).mockResolvedValue(defaultMessages);
  });

  it("streams live deltas, thoughts, tool calls, and console logs for the worker session", async () => {
    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
      expect(screen.getByText("1 file changed")).toBeInTheDocument();
      expect(screen.getByText("pyproject.toml")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /pyproject\.toml/i }));
    expect(screen.getByText(/\+\[project\]/)).toBeInTheDocument();

    act(() => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "ws1",
          type: "thoughtDelta",
          delta: "Checking edge cases",
        },
      });
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "ws1",
          type: "toolCall",
          toolCallId: "tc-1",
          title: "Running pytest",
          status: "in_progress",
          command: "pytest -q",
        },
      });
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "ws1",
          type: "delta",
          delta: "Writing parser tests now.",
        },
      });
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-13T21:10:00Z",
          source: "info",
          title: "bash",
          text: "69 passed in 0.2s",
        },
      });
    });

    expect(screen.getByText("Thinking…")).toBeInTheDocument();
    expect(screen.getByText("Running pytest")).toBeInTheDocument();
    expect(screen.getByText("Writing parser tests now.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /console \(1\)/i }));
    expect(screen.getByText("69 passed in 0.2s")).toBeInTheDocument();
  });

  it("reloads messages on task completion, stops tool spinners, and preserves console logs across worker switches", async () => {
    const { rerender } = render(
      <TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    act(() => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "ws1",
          type: "toolCall",
          toolCallId: "tc-spin",
          title: "Long running script",
          status: "in_progress",
        },
      });
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-13T21:11:00Z",
          source: "info",
          title: "tripo",
          text: "Model exported",
        },
      });
    });

    expect(screen.getByText("Long running script")).toBeInTheDocument();

    // Switch to another worker session, then back to ws1: console cache should persist
    const otherTask: TeamworkTask = {
      ...task,
      id: "t2",
      task_key: "T2",
      worker_session_id: "ws2",
    };
    rerender(
      <TeamworkWorkerStream task={otherTask} onOpenWorkerSession={vi.fn()} />,
    );
    expect(screen.getByRole("button", { name: /console \(0\)/i })).toBeInTheDocument();

    rerender(
      <TeamworkWorkerStream
        task={{ ...task, status: "completed" }}
        onOpenWorkerSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /console \(1\)/i }),
      ).toBeInTheDocument();
    });
    // Live tool call spinner cleared when task transitioned to completed
    expect(screen.queryByText("Long running script")).not.toBeInTheDocument();
  });

  it("retains live streaming output when navigating away and back while a worker is still running", async () => {
    const keepaliveUnsub = subscribeWorkerStreamStore(() => {});
    const { rerender } = render(
      <TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    act(() => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "ws1",
          type: "delta",
          delta: "Still streaming live chunks...",
        },
      });
    });
    expect(
      screen.getByText("Still streaming live chunks..."),
    ).toBeInTheDocument();

    // Switch to another worker while ws1 is still in_progress, then switch back
    rerender(
      <TeamworkWorkerStream
        task={{ ...task, id: "t2", task_key: "T2", worker_session_id: "ws2" }}
        onOpenWorkerSession={vi.fn()}
      />,
    );
    rerender(
      <TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />,
    );

    expect(
      screen.getByText("Still streaming live chunks..."),
    ).toBeInTheDocument();
    keepaliveUnsub();
  });

  it("renders file tool calls as lightweight non-expanding relative-path rows and opens them on click", async () => {
    const onOpenWorkspaceFile = vi.fn();
    render(
      <TeamworkWorkerStream
        task={task}
        workspaceDir="C:\\temp\\test-agents-2"
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onOpenWorkerSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    act(() => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "ws1",
          type: "toolCall",
          toolCallId: "tc-file-1",
          name: "write_file",
          kind: "write",
          title: "File /C:/temp/test-agents-2/src/timer/controller.test.ts",
          status: "completed",
          command: JSON.stringify({
            Path: "/C:/temp/test-agents-2/src/timer/controller.test.ts",
            Content: "SUPER_SECRET_RAW_PAYLOAD_NOT_IN_DOM",
          }),
        },
      });
    });

    const fileBtn = screen.getByRole("button", {
      name: /src\/timer\/controller\.test\.ts/i,
    });
    expect(fileBtn).toBeInTheDocument();
    expect(screen.getByText("Write")).toBeInTheDocument();
    expect(
      screen.queryByText(/SUPER_SECRET_RAW_PAYLOAD_NOT_IN_DOM/),
    ).not.toBeInTheDocument();

    fireEvent.click(fileBtn);
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith(
      "C:/temp/test-agents-2/src/timer/controller.test.ts",
    );
    expect(
      screen.queryByText(/SUPER_SECRET_RAW_PAYLOAD_NOT_IN_DOM/),
    ).not.toBeInTheDocument();
  });

  it("coalesces streamed thought console chunks into a single console entry", async () => {
    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    act(() => {
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-14T18:00:00Z",
          source: "thought",
          title: null,
          text: "Checking",
        },
      });
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-14T18:00:01Z",
          source: "thought",
          title: null,
          text: " edge",
        },
      });
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-14T18:00:02Z",
          source: "thought",
          title: null,
          text: " cases",
        },
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /console \(1\)/i }));
    expect(screen.getByText("Checking edge cases")).toBeInTheDocument();
  });

  it("renders a human-readable role label and treats running status as active", () => {
    render(
      <TeamworkWorkerStream
        task={{
          ...task,
          assigned_role: "ui_polish_implementer",
          status: "running",
        }}
        onOpenWorkerSession={vi.fn()}
      />,
    );

    expect(screen.getByText("UI Polish Implementer")).toBeInTheDocument();
    expect(screen.queryByText("ui_polish_implementer")).toBeNull();
    expect(screen.getByText(/Live/)).toBeInTheDocument();
  });

  it("collapses consecutive polling tool calls and pins the active long-running task banner", async () => {
    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    act(() => {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: "ws1",
          type: "toolCall",
          toolCallId: "tc-test",
          title: "cargo test --workspace",
          status: "in_progress",
          command: "cargo test --workspace",
        },
      });
      for (let i = 1; i <= 4; i++) {
        listeners.get("prompt-update")?.({
          payload: {
            session_id: "ws1",
            type: "toolCall",
            toolCallId: `tc-poll-${i}`,
            name: "manage_task",
            title: "Run manage_task",
            status: i === 4 ? "in_progress" : "completed",
            output: `poll ${i}`,
          },
        });
      }
    });

    // Pinned banner highlights the real long-running task, not manage_task
    const banner = screen.getByTestId("worker-active-task-banner");
    expect(banner).toHaveTextContent("Running");
    expect(banner).toHaveTextContent("cargo test --workspace");
    expect(banner).not.toHaveTextContent("Run manage_task");

    // All 4 consecutive Run manage_task calls collapse into a single ×4 row
    expect(screen.getByText("×4")).toBeInTheDocument();
    expect(screen.getAllByText("Run manage_task")).toHaveLength(1);

    // Expanding the collapsed group reveals the individual checks
    fireEvent.click(screen.getByRole("button", { name: /Run manage_task/i }));
    expect(screen.getAllByText("Run manage_task")).toHaveLength(5);
  });

  const mockScrollMetrics = (
    el: HTMLElement,
    getScrollHeight: () => number,
    clientHeight = 100,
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

  it("windows worker console entries to the tail with load-earlier scroll preservation", async () => {
    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    const total = 120;
    act(() => {
      for (let i = 0; i < total; i++) {
        listeners.get("acp-console")?.({
          payload: {
            sessionId: "ws1",
            timestamp: `2026-12-28T18:00:${String(i % 60).padStart(2, "0")}Z`,
            source: "info",
            title: `step-${i}`,
            text: `worker-console-${i}`,
          },
        });
      }
    });

    fireEvent.click(
      screen.getByRole("button", { name: /console \(120\)/i }),
    );
    const scroll = screen.getByTestId("worker-console-scroll");
    const renderedCount = () =>
      scroll.querySelectorAll('[data-testid="worker-console-entry"]').length;

    expect(renderedCount()).toBe(INITIAL_CONSOLE_ENTRIES);
    expect(screen.getByText("worker-console-119")).toBeInTheDocument();
    expect(
      screen.getByText(`worker-console-${total - INITIAL_CONSOLE_ENTRIES}`),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        `worker-console-${total - INITIAL_CONSOLE_ENTRIES - 1}`,
      ),
    ).not.toBeInTheDocument();

    mockScrollMetrics(scroll, () => renderedCount() * 100, 500, 800);
    const firstHidden = total - INITIAL_CONSOLE_ENTRIES;
    fireEvent.click(
      screen.getByRole("button", {
        name: new RegExp(`Load earlier \\(${firstHidden} hidden\\)`, "i"),
      }),
    );
    const afterFirst = Math.min(
      total,
      INITIAL_CONSOLE_ENTRIES + CONSOLE_ENTRIES_CHUNK,
    );
    expect(renderedCount()).toBe(afterFirst);
    expect(scroll.scrollTop).toBe(800 + CONSOLE_ENTRIES_CHUNK * 100);
    expect(screen.getByText(`worker-console-${total - afterFirst}`)).toBeInTheDocument();

    const remaining = total - afterFirst;
    fireEvent.click(
      screen.getByRole("button", {
        name: new RegExp(`Load earlier \\(${remaining} hidden\\)`, "i"),
      }),
    );
    expect(renderedCount()).toBe(total);
    expect(screen.getByText("worker-console-0")).toBeInTheDocument();
  });

  it("auto-follows worker console/transcript near bottom and respects autoScrollChat off", async () => {
    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    // Transcript follows streaming updates while near bottom.
    const transcript = screen.getByTestId("worker-transcript-scroll");
    mockScrollMetrics(transcript, () => 2000, 500, 1500);
    fireEvent.scroll(transcript);
    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "delta", delta: "Live chunk" },
      });
    });
    expect(transcript.scrollTop).toBe(2000);

    transcript.scrollTop = 100;
    fireEvent.scroll(transcript);
    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "delta", delta: " another chunk" },
      });
    });
    expect(transcript.scrollTop).toBe(100);
    const transcriptJump = screen.getByRole("button", {
      name: "Jump to latest messages",
    });
    expect(transcriptJump).toHaveTextContent("New messages");
    fireEvent.click(transcriptJump);
    expect(transcript.scrollTop).toBe(2000);

    // Console panel follows only near bottom and stops when scrolled up.
    let emitted = 0;
    act(() => {
      for (let i = 0; i < 60; i++) {
        emitted += 1;
        listeners.get("acp-console")?.({
          payload: {
            sessionId: "ws1",
            timestamp: "2026-12-28T18:00:00Z",
            source: "info",
            title: `c-${i}`,
            text: `worker-console-${i}`,
          },
        });
      }
    });
    fireEvent.click(
      screen.getByRole("button", { name: /console \(60\)/i }),
    );
    const consoleScroll = screen.getByTestId("worker-console-scroll");
    mockScrollMetrics(consoleScroll, () => emitted * 100, 50, emitted * 100 - 50);
    fireEvent.scroll(consoleScroll);

    act(() => {
      emitted += 1;
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-28T18:00:01Z",
          source: "info",
          title: "c-live",
          text: "worker-console-live",
        },
      });
    });
    expect(consoleScroll.scrollTop).toBe(emitted * 100);

    consoleScroll.scrollTop = 20;
    fireEvent.scroll(consoleScroll);
    act(() => {
      emitted += 1;
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-28T18:00:02Z",
          source: "info",
          title: "c-live-2",
          text: "worker-console-live-2",
        },
      });
    });
    expect(consoleScroll.scrollTop).toBe(20);
    const consoleJump = screen.getByRole("button", {
      name: "Jump to latest messages",
    });
    expect(consoleJump).toHaveTextContent("New messages");
    fireEvent.click(consoleJump);
    expect(consoleScroll.scrollTop).toBe(emitted * 100);

    // With autoScrollChat off, neither surface follows new output.
    const { unmount } = render(
      <TeamworkWorkerStream
        task={task}
        onOpenWorkerSession={vi.fn()}
        autoScrollChat={false}
      />,
    );
    await waitFor(() => {
      expect(
        screen.getAllByText("Initial analysis complete.").length,
      ).toBeGreaterThanOrEqual(2);
    });
    const offTranscripts = screen.getAllByTestId("worker-transcript-scroll");
    const offTranscript = offTranscripts[offTranscripts.length - 1];
    mockScrollMetrics(offTranscript, () => 2000, 500, 1500);
    fireEvent.scroll(offTranscript);
    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "delta", delta: " off chunk" },
      });
    });
    expect(offTranscript.scrollTop).toBe(1500);
    unmount();
  });

  it("windows grouped worker transcript to the tail, loads earlier in chunks with scroll restoration, and keeps tool groups intact", async () => {
    const toolMessages: Message[] = Array.from({ length: 15 }, (_, i) => ({
      id: `tool-${i}`,
      session_id: "ws1",
      role: "tool",
      content: JSON.stringify({
        toolCallId: `tc-${i}`,
        title: "Run manage_task",
        name: "manage_task",
        status: "completed",
        output: `poll ${i}`,
      }),
      created_at: "",
    }));
    const assistantMessages: Message[] = Array.from({ length: 80 }, (_, i) => ({
      id: `assistant-${i}`,
      session_id: "ws1",
      role: "assistant",
      content: `Assistant reply ${i}`,
      created_at: "",
    }));
    vi.mocked(listMessagesForSession).mockResolvedValue([
      ...toolMessages,
      ...assistantMessages,
    ]);

    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText("Assistant reply 79")).toBeInTheDocument();
    });

    const transcript = screen.getByTestId("worker-transcript-scroll");
    const renderedCount = () =>
      transcript.querySelectorAll('[data-testid="worker-transcript-entry"]')
        .length;

    // 1 grouped tool unit + 80 assistant units = 81 units; 30-unit tail renders assistants 50..79.
    expect(renderedCount()).toBe(INITIAL_TRANSCRIPT_UNITS);
    expect(screen.getByText("Assistant reply 50")).toBeInTheDocument();
    expect(screen.queryByText("Assistant reply 49")).not.toBeInTheDocument();
    expect(screen.queryByText("×15")).not.toBeInTheDocument();
    // Hidden messages = 15 tool messages in the hidden group + 50 hidden assistant messages.
    expect(
      screen.getByRole("button", { name: /Load earlier \(65 hidden\)/i }),
    ).toBeInTheDocument();

    mockScrollMetrics(transcript, () => renderedCount() * 100, 500, 500);
    fireEvent.click(
      screen.getByRole("button", { name: /Load earlier \(65 hidden\)/i }),
    );

    expect(renderedCount()).toBe(
      INITIAL_TRANSCRIPT_UNITS + TRANSCRIPT_UNITS_CHUNK,
    );
    expect(screen.getByText("Assistant reply 20")).toBeInTheDocument();
    expect(screen.queryByText("Assistant reply 19")).not.toBeInTheDocument();
    expect(screen.queryByText("×15")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Load earlier \(35 hidden\)/i }),
    ).toBeInTheDocument();
    expect(transcript.scrollTop).toBe(
      500 + TRANSCRIPT_UNITS_CHUNK * 100,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Load earlier \(35 hidden\)/i }),
    );

    expect(renderedCount()).toBe(81);
    expect(screen.getByText("Assistant reply 0")).toBeInTheDocument();
    expect(transcript.scrollTop).toBe(
      500 + (81 - INITIAL_TRANSCRIPT_UNITS) * 100,
    );
    expect(
      screen.queryByRole("button", { name: /Load earlier/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("×15")).toBeInTheDocument();
    expect(screen.getAllByText("Run manage_task")).toHaveLength(1);

    fireEvent.click(
      screen.getByRole("button", { name: /Run manage_task/i }),
    );
    expect(screen.getAllByText("Run manage_task")).toHaveLength(16);
  });

  it("keeps the pinned transcript entry and rebuilds tool grouping when task completion appends persisted messages", async () => {
    const assistantMessages: Message[] = Array.from({ length: 80 }, (_, i) => ({
      id: `assistant-${i}`,
      session_id: "ws1",
      role: "assistant",
      content: `Assistant reply ${i}`,
      created_at: "",
    }));
    vi.mocked(listMessagesForSession).mockResolvedValue(assistantMessages);

    const { rerender } = render(
      <TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Assistant reply 79")).toBeInTheDocument();
    });

    const transcript = screen.getByTestId("worker-transcript-scroll");
    mockScrollMetrics(transcript, () => 10000, 500, 100);
    fireEvent.scroll(transcript);
    expect(screen.getByText("Assistant reply 50")).toBeInTheDocument();

    const appendedTools: Message[] = Array.from({ length: 3 }, (_, i) => ({
      id: `live-tool-${i}`,
      session_id: "ws1",
      role: "tool",
      content: JSON.stringify({
        toolCallId: `live-tc-${i}`,
        title: "Run manage_task",
        name: "manage_task",
        status: "completed",
        output: `live poll ${i}`,
      }),
      created_at: "",
    }));
    const appendedAssistant: Message = {
      id: "assistant-80",
      session_id: "ws1",
      role: "assistant",
      content: "Assistant reply 80",
      created_at: "",
    };
    vi.mocked(listMessagesForSession).mockResolvedValue([
      ...assistantMessages,
      ...appendedTools,
      appendedAssistant,
    ]);

    rerender(
      <TeamworkWorkerStream
        task={{ ...task, status: "completed" }}
        onOpenWorkerSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Assistant reply 80")).toBeInTheDocument();
    });
    expect(transcript.scrollTop).toBe(100);
    expect(screen.getByText("Assistant reply 50")).toBeInTheDocument();
    expect(screen.queryByText("Assistant reply 49")).not.toBeInTheDocument();
    expect(screen.getByText("×3")).toBeInTheDocument();
    expect(screen.getAllByText("Run manage_task")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: /Load earlier \(50 hidden\)/i }),
    ).toBeInTheDocument();
  });

  it("auto-follows persisted transcript appends while at the bottom", async () => {
    const assistantMessages: Message[] = Array.from({ length: 80 }, (_, i) => ({
      id: `assistant-${i}`,
      session_id: "ws1",
      role: "assistant",
      content: `Assistant reply ${i}`,
      created_at: "",
    }));
    vi.mocked(listMessagesForSession).mockResolvedValue(assistantMessages);

    const { rerender } = render(
      <TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Assistant reply 79")).toBeInTheDocument();
    });

    const transcript = screen.getByTestId("worker-transcript-scroll");
    let scrollHeight = 10000;
    mockScrollMetrics(transcript, () => scrollHeight, 500, 9500);
    fireEvent.scroll(transcript);

    const appended: Message[] = ["Assistant reply 80", "Assistant reply 81"].map(
      (content, i) => ({
        id: `assistant-${80 + i}`,
        session_id: "ws1",
        role: "assistant",
        content,
        created_at: "",
      }),
    );
    vi.mocked(listMessagesForSession).mockResolvedValue([
      ...assistantMessages,
      ...appended,
    ]);
    scrollHeight = 10200;

    rerender(
      <TeamworkWorkerStream
        task={{ ...task, status: "completed" }}
        onOpenWorkerSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Assistant reply 81")).toBeInTheDocument();
    });
    expect(transcript.scrollTop).toBe(10200);
  });

  it("resets the transcript tail window on doneVersion reload", async () => {
    const assistantMessages: Message[] = Array.from({ length: 80 }, (_, i) => ({
      id: `assistant-${i}`,
      session_id: "ws1",
      role: "assistant",
      content: `Assistant reply ${i}`,
      created_at: "",
    }));
    vi.mocked(listMessagesForSession).mockResolvedValue(assistantMessages);

    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText("Assistant reply 79")).toBeInTheDocument();
    });

    const transcript = screen.getByTestId("worker-transcript-scroll");
    mockScrollMetrics(transcript, () => 10000, 500, 100);
    fireEvent.scroll(transcript);
    expect(screen.getByText("Assistant reply 50")).toBeInTheDocument();

    const reloaded: Message[] = Array.from({ length: 90 }, (_, i) => ({
      id: `assistant-${i}`,
      session_id: "ws1",
      role: "assistant",
      content: `Assistant reply ${i}`,
      created_at: "",
    }));
    vi.mocked(listMessagesForSession).mockResolvedValueOnce(reloaded);

    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "done" },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Assistant reply 89")).toBeInTheDocument();
    });
    // doneVersion reload clears messages first, so the old pinned anchor is
    // intentionally reset and the fresh list renders its initial tail.
    expect(screen.queryByText("Assistant reply 50")).not.toBeInTheDocument();
    expect(screen.getByText("Assistant reply 60")).toBeInTheDocument();
  });

  it("preserves the transcript window while following at bottom and when scrolled up during live appends", async () => {
    const assistantMessages: Message[] = Array.from({ length: 80 }, (_, i) => ({
      id: `assistant-${i}`,
      session_id: "ws1",
      role: "assistant",
      content: `Assistant reply ${i}`,
      created_at: "",
    }));
    vi.mocked(listMessagesForSession).mockResolvedValue(assistantMessages);

    render(<TeamworkWorkerStream task={task} onOpenWorkerSession={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText("Assistant reply 79")).toBeInTheDocument();
    });

    const transcript = screen.getByTestId("worker-transcript-scroll");
    mockScrollMetrics(transcript, () => 10000, 500, 9500);
    fireEvent.scroll(transcript);

    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "delta", delta: "Live chunk one" },
      });
    });
    expect(transcript.scrollTop).toBe(10000);

    // Scroll up: the first visible entry stays pinned while live output arrives.
    transcript.scrollTop = 100;
    fireEvent.scroll(transcript);
    expect(screen.getByText("Assistant reply 50")).toBeInTheDocument();
    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "delta", delta: " Live chunk two" },
      });
    });
    expect(transcript.scrollTop).toBe(100);
    expect(screen.getByText("Assistant reply 50")).toBeInTheDocument();
    const jump = screen.getByRole("button", {
      name: "Jump to latest messages",
    });
    expect(jump).toHaveTextContent("New messages");

    fireEvent.click(jump);
    expect(transcript.scrollTop).toBe(10000);
    expect(
      screen.queryByRole("button", { name: "Jump to latest messages" }),
    ).not.toBeInTheDocument();

    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "delta", delta: " Live chunk three" },
      });
    });
    expect(transcript.scrollTop).toBe(10000);
  });

  it("does not auto-follow worker console or transcript when autoScrollChat is off", async () => {
    render(
      <TeamworkWorkerStream
        task={task}
        onOpenWorkerSession={vi.fn()}
        autoScrollChat={false}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Initial analysis complete.")).toBeInTheDocument();
    });

    const transcript = screen.getByTestId("worker-transcript-scroll");
    mockScrollMetrics(transcript, () => 2000, 500, 1500);
    fireEvent.scroll(transcript);
    act(() => {
      listeners.get("prompt-update")?.({
        payload: { session_id: "ws1", type: "delta", delta: "Off transcript chunk" },
      });
    });
    expect(transcript.scrollTop).toBe(1500);

    const total = 60;
    act(() => {
      for (let i = 0; i < total; i++) {
        listeners.get("acp-console")?.({
          payload: {
            sessionId: "ws1",
            timestamp: "2026-12-28T18:00:00Z",
            source: "info",
            title: `c-${i}`,
            text: `worker-console-${i}`,
          },
        });
      }
    });
    fireEvent.click(screen.getByRole("button", { name: /console \(60\)/i }));
    const consoleScroll = screen.getByTestId("worker-console-scroll");
    mockScrollMetrics(consoleScroll, () => 6000, 100, 5900);
    fireEvent.scroll(consoleScroll);

    act(() => {
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-28T18:00:01Z",
          source: "info",
          title: "c-live",
          text: "worker-console-live",
        },
      });
    });
    expect(consoleScroll.scrollTop).toBe(5900);
    const consolePanel = within(consoleScroll.parentElement!);
    const jump = consolePanel.getByRole("button", {
      name: "Jump to latest messages",
    });
    expect(jump).toHaveTextContent("New messages");
    expect(screen.getByRole("button", { name: /console \(61\)/i })).toBeInTheDocument();

    fireEvent.click(jump);
    expect(consoleScroll.scrollTop).toBe(6000);
    act(() => {
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "ws1",
          timestamp: "2026-12-28T18:00:02Z",
          source: "info",
          title: "c-live-2",
          text: "worker-console-live-2",
        },
      });
    });
    expect(consoleScroll.scrollTop).toBe(6000);
    expect(
      consolePanel.getByRole("button", { name: "Jump to latest messages" }),
    ).toBeInTheDocument();
  });
});
