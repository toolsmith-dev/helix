import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_COMPLETED_CONSOLE_ENTRIES,
  MAX_COMPLETED_CONSOLE_TEXT_CHARS,
  MAX_WORKER_STREAM_SESSIONS,
  MAX_WORKER_STREAM_TEXT_CHARS,
  clearWorkerLiveStreaming,
  getWorkerLiveSnapshot,
  getWorkerStreamSessionCount,
  pruneWorkerStreamSession,
  pruneWorkerStreamSessions,
  resetWorkerStreamStoreForTest,
  subscribeWorkerStreamStore,
} from "./workerStreamStore";
import {
  LIVE_TOOL_TRUNCATED_PREFIX,
  LIVE_TOOL_TRUNCATED_SUFFIX,
  MAX_CONSOLE_ENTRY_TEXT_CHARS,
  MAX_LIVE_TOOL_FIELD_CHARS,
} from "../../utils/payloadCaps";

const { listeners } = vi.hoisted(() => ({
  listeners: new Map<string, (ev: { payload: unknown }) => void>(),
}));

vi.mock("../../backend", () => ({
  backendListen: vi.fn((event: string, cb: (ev: { payload: unknown }) => void) => {
    listeners.set(event, cb);
    return Promise.resolve(() => {
      listeners.delete(event);
    });
  }),
}));

describe("workerStreamStore memory bounds and pruning", () => {
  beforeEach(() => {
    listeners.clear();
    resetWorkerStreamStoreForTest();
  });

  it("compacts consoleEntries to a small bounded tail and truncates huge entries when a worker finishes", () => {
    const unsub = subscribeWorkerStreamStore(() => {});
    const totalEntries = MAX_COMPLETED_CONSOLE_ENTRIES + 40;

    for (let i = 0; i < totalEntries; i++) {
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "w-done",
          timestamp: `2026-12-26T20:00:${String(i % 60).padStart(2, "0")}Z`,
          source: "info",
          title: `step-${i}`,
          text:
            i === totalEntries - 1
              ? `${"X".repeat(MAX_COMPLETED_CONSOLE_TEXT_CHARS + 500)}NEWEST`
              : `log line ${i}`,
        },
      });
    }
    listeners.get("prompt-update")?.({
      payload: {
        session_id: "w-done",
        type: "delta",
        delta: "Working on task...",
      },
    });

    expect(getWorkerLiveSnapshot("w-done").consoleEntries).toHaveLength(totalEntries);
    expect(getWorkerLiveSnapshot("w-done").streamingText).toBe("Working on task...");

    // Worker completes
    listeners.get("prompt-update")?.({
      payload: {
        session_id: "w-done",
        type: "done",
      },
    });

    const snap = getWorkerLiveSnapshot("w-done");
    expect(snap.streamingText).toBe("");
    expect(snap.streamingThought).toBe("");
    expect(snap.liveToolCalls).toEqual([]);
    expect(snap.consoleEntries).toHaveLength(MAX_COMPLETED_CONSOLE_ENTRIES);
    expect(snap.consoleEntries[0].text).toBe(
      `log line ${totalEntries - MAX_COMPLETED_CONSOLE_ENTRIES}`,
    );
    const lastEntry = snap.consoleEntries[snap.consoleEntries.length - 1];
    expect(lastEntry.text.startsWith("... [truncated]\n")).toBe(true);
    expect(lastEntry.text.endsWith("NEWEST")).toBe(true);
    expect(lastEntry.text.length).toBeLessThanOrEqual(
      MAX_COMPLETED_CONSOLE_TEXT_CHARS,
    );

    unsub();
  });

  it("caps active worker streaming text, thought, tool payloads, and console text", () => {
    const unsub = subscribeWorkerStreamStore(() => {});

    listeners.get("prompt-update")?.({
      payload: {
        session_id: "w-cap",
        type: "delta",
        delta: `${"d".repeat(MAX_WORKER_STREAM_TEXT_CHARS + 512)}STREAM-END`,
      },
    });
    listeners.get("prompt-update")?.({
      payload: {
        session_id: "w-cap",
        type: "thoughtDelta",
        delta: `${"t".repeat(MAX_WORKER_STREAM_TEXT_CHARS + 512)}THOUGHT-END`,
      },
    });
    listeners.get("acp-console")?.({
      payload: {
        sessionId: "w-cap",
        timestamp: "2026-12-28T18:00:00Z",
        source: "info",
        title: "huge",
        text: `${"a".repeat(MAX_CONSOLE_ENTRY_TEXT_CHARS + 512)}CONSOLE-END`,
      },
    });
    listeners.get("prompt-update")?.({
      payload: {
        session_id: "w-cap",
        type: "toolCall",
        toolCallId: "tc-big",
        title: `Big ${"T".repeat(MAX_LIVE_TOOL_FIELD_CHARS + 64)}`,
        status: "failed",
        command: `cargo run ${"c".repeat(MAX_LIVE_TOOL_FIELD_CHARS + 64)}`,
        output: `${"o".repeat(MAX_LIVE_TOOL_FIELD_CHARS + 64)}OUTPUT-END`,
      },
    });

    const snap = getWorkerLiveSnapshot("w-cap");
    expect(snap.streamingText.length).toBeLessThanOrEqual(
      MAX_WORKER_STREAM_TEXT_CHARS,
    );
    expect(snap.streamingText.startsWith("... [truncated]\n")).toBe(true);
    expect(snap.streamingText.endsWith("STREAM-END")).toBe(true);
    expect(snap.streamingThought.length).toBeLessThanOrEqual(
      MAX_WORKER_STREAM_TEXT_CHARS,
    );
    expect(snap.streamingThought.startsWith("... [truncated]\n")).toBe(true);
    expect(snap.streamingThought.endsWith("THOUGHT-END")).toBe(true);

    const consoleText = snap.consoleEntries[0].text;
    expect(consoleText.length).toBeLessThanOrEqual(MAX_CONSOLE_ENTRY_TEXT_CHARS);
    expect(consoleText.startsWith("... [truncated]\n")).toBe(true);
    expect(consoleText.endsWith("CONSOLE-END")).toBe(true);

    const tc = snap.liveToolCalls[0];
    expect(tc.title.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(tc.title.startsWith("Big ")).toBe(true);
    expect(tc.title.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);
    expect(tc.command?.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(tc.command?.startsWith("cargo run ")).toBe(true);
    expect(tc.command?.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);
    expect(tc.output?.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(tc.output?.startsWith(LIVE_TOOL_TRUNCATED_PREFIX)).toBe(true);
    expect(tc.output?.endsWith("OUTPUT-END")).toBe(true);

    unsub();
  });

  it("compacts consoleEntries when clearWorkerLiveStreaming is called", () => {
    const unsub = subscribeWorkerStreamStore(() => {});
    for (let i = 0; i < MAX_COMPLETED_CONSOLE_ENTRIES + 15; i++) {
      listeners.get("acp-console")?.({
        payload: {
          sessionId: "w-clear",
          timestamp: "2026-12-26T20:00:00Z",
          source: "info",
          title: `c-${i}`,
          text: `entry ${i}`,
        },
      });
    }

    clearWorkerLiveStreaming("w-clear");
    expect(getWorkerLiveSnapshot("w-clear").consoleEntries).toHaveLength(
      MAX_COMPLETED_CONSOLE_ENTRIES,
    );
    unsub();
  });

  it("evicts oldest completed sessions first when exceeding MAX_WORKER_STREAM_SESSIONS while keeping active ones", () => {
    const unsub = subscribeWorkerStreamStore(() => {});

    // Create 3 active sessions first
    for (let i = 0; i < 3; i++) {
      listeners.get("prompt-update")?.({
        payload: {
          session_id: `active-${i}`,
          type: "delta",
          delta: `running ${i}`,
        },
      });
    }

    // Fill beyond MAX_WORKER_STREAM_SESSIONS with completed sessions
    for (let i = 0; i < MAX_WORKER_STREAM_SESSIONS + 5; i++) {
      const sid = `completed-${i}`;
      listeners.get("prompt-update")?.({
        payload: {
          session_id: sid,
          type: "delta",
          delta: `work ${i}`,
        },
      });
      listeners.get("prompt-update")?.({
        payload: {
          session_id: sid,
          type: "done",
        },
      });
    }

    expect(getWorkerStreamSessionCount()).toBe(MAX_WORKER_STREAM_SESSIONS);

    // All 3 active sessions should still be intact
    for (let i = 0; i < 3; i++) {
      expect(getWorkerLiveSnapshot(`active-${i}`).streamingText).toBe(
        `running ${i}`,
      );
    }

    // Oldest completed sessions should have been evicted
    expect(getWorkerLiveSnapshot("completed-0").doneVersion).toBe(0);
    // Most recent completed session should remain
    expect(
      getWorkerLiveSnapshot(`completed-${MAX_WORKER_STREAM_SESSIONS + 4}`)
        .doneVersion,
    ).toBe(1);

    unsub();
  });

  it("prunes deleted or non-retained sessions cleanly", () => {
    const notify = vi.fn();
    const unsub = subscribeWorkerStreamStore(notify);

    listeners.get("prompt-update")?.({
      payload: { session_id: "s-active", type: "delta", delta: "live" },
    });
    listeners.get("prompt-update")?.({
      payload: { session_id: "s-done-1", type: "delta", delta: "a" },
    });
    listeners.get("prompt-update")?.({
      payload: { session_id: "s-done-1", type: "done" },
    });
    listeners.get("prompt-update")?.({
      payload: { session_id: "s-done-2", type: "delta", delta: "b" },
    });
    listeners.get("prompt-update")?.({
      payload: { session_id: "s-done-2", type: "done" },
    });

    notify.mockClear();
    pruneWorkerStreamSession("s-done-1");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(getWorkerLiveSnapshot("s-done-1").doneVersion).toBe(0);
    expect(getWorkerStreamSessionCount()).toBe(2);

    // Prune non-retained completed sessions only -> keeps s-active, removes s-done-2
    const removed = pruneWorkerStreamSessions(["other"], {
      completedOnly: true,
    });
    expect(removed).toBe(1);
    expect(getWorkerLiveSnapshot("s-done-2").doneVersion).toBe(0);
    expect(getWorkerLiveSnapshot("s-active").streamingText).toBe("live");
    expect(getWorkerStreamSessionCount()).toBe(1);

    unsub();
  });
});
