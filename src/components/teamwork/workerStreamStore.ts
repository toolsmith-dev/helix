import type { AcpConsoleEntry, ToolCallState } from "../../types";
import { backendListen } from "../../backend";
import { appendConsoleEntry } from "../../utils/consoleEntries";
import {
  capLiveToolCall,
  MAX_WORKER_STREAM_TEXT_CHARS,
  truncateTextTail,
} from "../../utils/payloadCaps";

export { MAX_WORKER_STREAM_TEXT_CHARS };

export interface WorkerPromptUpdate {
  session_id: string;
  type: "delta" | "thoughtDelta" | "toolCall" | "done" | string;
  delta?: string;
  toolCallId?: string;
  title?: string;
  name?: string;
  status?: string;
  kind?: string;
  command?: string;
  output?: string;
}

export interface WorkerLiveSnapshot {
  streamingText: string;
  streamingThought: string;
  liveToolCalls: ToolCallState[];
  consoleEntries: AcpConsoleEntry[];
  doneVersion: number;
}

export function isFileToolCall(
  name?: string,
  title?: string,
  kind?: string,
): boolean {
  const n = (name || "").toLowerCase();
  const k = (kind || "").toLowerCase();
  if (
    n === "read_file" ||
    n === "write_file" ||
    n === "edit_file" ||
    n === "view_file" ||
    n === "create_file" ||
    n === "replace_file_content" ||
    n === "multi_replace_file_content" ||
    k === "read" ||
    k === "edit" ||
    k === "write"
  ) {
    return true;
  }
  return Boolean(title && title.startsWith("File "));
}

export const MAX_WORKER_STREAM_SESSIONS = 24;
export const MAX_COMPLETED_CONSOLE_ENTRIES = 25;
export const MAX_COMPLETED_CONSOLE_TEXT_CHARS = 4096;
const WORKER_STREAM_TRUNCATED_PREFIX = "... [truncated]\n";

function appendCappedStreamingText(prev: string, delta: string): string {
  if (prev.length + delta.length <= MAX_WORKER_STREAM_TEXT_CHARS) {
    return prev + delta;
  }
  return truncateTextTail(
    prev + delta,
    MAX_WORKER_STREAM_TEXT_CHARS,
    WORKER_STREAM_TRUNCATED_PREFIX,
  );
}

const EMPTY_SNAPSHOT: WorkerLiveSnapshot = {
  streamingText: "",
  streamingThought: "",
  liveToolCalls: [],
  consoleEntries: [],
  doneVersion: 0,
};

const sessionStates = new Map<string, WorkerLiveSnapshot>();
const completedSessions = new Set<string>();
const subscribers = new Set<() => void>();
let unlistenPrompt: (() => void) | null = null;
let unlistenConsole: (() => void) | null = null;
let listenersAttached = false;
let attachGeneration = 0;

function notifySubscribers() {
  for (const cb of subscribers) {
    cb();
  }
}

function compactCompletedConsoleEntries(
  entries: AcpConsoleEntry[],
): AcpConsoleEntry[] {
  if (entries.length === 0) return entries;
  const tail =
    entries.length > MAX_COMPLETED_CONSOLE_ENTRIES
      ? entries.slice(-MAX_COMPLETED_CONSOLE_ENTRIES)
      : entries;
  let changed = tail !== entries;
  const compacted = tail.map((entry) => {
    if (entry.text.length > MAX_COMPLETED_CONSOLE_TEXT_CHARS) {
      changed = true;
      return {
        ...entry,
        text: truncateTextTail(
          entry.text,
          MAX_COMPLETED_CONSOLE_TEXT_CHARS,
          WORKER_STREAM_TRUNCATED_PREFIX,
        ),
      };
    }
    return entry;
  });
  return changed ? compacted : entries;
}

function evictOverflowSessions() {
  while (sessionStates.size > MAX_WORKER_STREAM_SESSIONS) {
    let victim: string | undefined;
    for (const sid of sessionStates.keys()) {
      if (completedSessions.has(sid)) {
        victim = sid;
        break;
      }
    }
    if (victim === undefined) {
      victim = sessionStates.keys().next().value;
    }
    if (victim === undefined) break;
    sessionStates.delete(victim);
    completedSessions.delete(victim);
  }
}

function setSessionState(sessionId: string, next: WorkerLiveSnapshot) {
  if (sessionStates.has(sessionId)) {
    sessionStates.delete(sessionId);
  }
  sessionStates.set(sessionId, next);
  evictOverflowSessions();
}

function getOrCreate(sessionId: string): WorkerLiveSnapshot {
  let state = sessionStates.get(sessionId);
  if (!state) {
    state = {
      streamingText: "",
      streamingThought: "",
      liveToolCalls: [],
      consoleEntries: [],
      doneVersion: 0,
    };
    setSessionState(sessionId, state);
  }
  return state;
}

function ensureListeners() {
  if (listenersAttached) return;
  listenersAttached = true;
  const gen = ++attachGeneration;

  Promise.resolve(
    backendListen?.<WorkerPromptUpdate>("prompt-update", (event) => {
      const p = event.payload;
      if (!p || !p.session_id) return;
      const prev = getOrCreate(p.session_id);

      if (p.type === "delta" && p.delta) {
        completedSessions.delete(p.session_id);
        setSessionState(p.session_id, {
          ...prev,
          streamingText: appendCappedStreamingText(
            prev.streamingText,
            p.delta,
          ),
        });
        notifySubscribers();
      } else if (p.type === "thoughtDelta" && p.delta) {
        completedSessions.delete(p.session_id);
        setSessionState(p.session_id, {
          ...prev,
          streamingThought: appendCappedStreamingText(
            prev.streamingThought,
            p.delta,
          ),
        });
        notifySubscribers();
      } else if (p.type === "toolCall" && p.toolCallId) {
        completedSessions.delete(p.session_id);
        const callId = p.toolCallId;
        const idx = prev.liveToolCalls.findIndex(
          (t) => t.toolCallId === callId,
        );
        const existing = idx >= 0 ? prev.liveToolCalls[idx] : undefined;
        const resolvedTitle =
          p.title && (p.title !== "Tool call" || !existing?.title)
            ? p.title
            : existing?.title ?? p.name ?? "Tool call";
        const resolvedName = p.name ?? existing?.name;
        const resolvedKind = p.kind ?? existing?.kind;
        const isFile = isFileToolCall(
          resolvedName,
          resolvedTitle,
          resolvedKind,
        );
        const merged: ToolCallState = capLiveToolCall({
          toolCallId: callId,
          title: resolvedTitle,
          name: resolvedName,
          status: p.status ?? existing?.status ?? "pending",
          kind: resolvedKind,
          command: isFile
            ? undefined
            : p.command && p.command.trim()
              ? p.command
              : existing?.command,
          output: isFile
            ? undefined
            : p.output && p.output.trim()
              ? p.output
              : existing?.output,
        });
        const nextCalls =
          idx >= 0
            ? prev.liveToolCalls.map((t, i) => (i === idx ? merged : t))
            : [...prev.liveToolCalls, merged];
        setSessionState(p.session_id, {
          ...prev,
          liveToolCalls: nextCalls,
        });
        notifySubscribers();
      } else if (p.type === "done") {
        completedSessions.add(p.session_id);
        setSessionState(p.session_id, {
          ...prev,
          streamingText: "",
          streamingThought: "",
          liveToolCalls: [],
          consoleEntries: compactCompletedConsoleEntries(prev.consoleEntries),
          doneVersion: prev.doneVersion + 1,
        });
        notifySubscribers();
      }
    }),
  )
    .then((fn) => {
      if (gen !== attachGeneration || subscribers.size === 0) {
        fn?.();
      } else {
        unlistenPrompt = fn ?? null;
      }
    })
    .catch(() => {});

  Promise.resolve(
    backendListen?.<AcpConsoleEntry>("acp-console", (event) => {
      const c = event.payload;
      if (!c || !c.sessionId) return;
      const prev = getOrCreate(c.sessionId);
      const maxEntries = completedSessions.has(c.sessionId)
        ? MAX_COMPLETED_CONSOLE_ENTRIES
        : 200;
      setSessionState(c.sessionId, {
        ...prev,
        consoleEntries: appendConsoleEntry(prev.consoleEntries, c, maxEntries),
      });
      notifySubscribers();
    }),
  )
    .then((fn) => {
      if (gen !== attachGeneration || subscribers.size === 0) {
        fn?.();
      } else {
        unlistenConsole = fn ?? null;
      }
    })
    .catch(() => {});
}

function detachListeners() {
  if (!listenersAttached) return;
  listenersAttached = false;
  attachGeneration += 1;
  unlistenPrompt?.();
  unlistenPrompt = null;
  unlistenConsole?.();
  unlistenConsole = null;
}

export function getWorkerLiveSnapshot(
  sessionId?: string | null,
): WorkerLiveSnapshot {
  if (!sessionId) return EMPTY_SNAPSHOT;
  return sessionStates.get(sessionId) ?? EMPTY_SNAPSHOT;
}

export function clearWorkerLiveStreaming(sessionId?: string | null): void {
  if (!sessionId) return;
  const prev = sessionStates.get(sessionId);
  if (!prev) return;
  completedSessions.add(sessionId);
  const compactedConsole = compactCompletedConsoleEntries(prev.consoleEntries);
  if (
    !prev.streamingText &&
    !prev.streamingThought &&
    prev.liveToolCalls.length === 0 &&
    compactedConsole === prev.consoleEntries
  ) {
    return;
  }
  setSessionState(sessionId, {
    ...prev,
    streamingText: "",
    streamingThought: "",
    liveToolCalls: [],
    consoleEntries: compactedConsole,
  });
  notifySubscribers();
}

export function pruneWorkerStreamSession(sessionId?: string | null): void {
  if (!sessionId) return;
  const existed = sessionStates.delete(sessionId);
  completedSessions.delete(sessionId);
  if (existed) {
    notifySubscribers();
  }
}

export function pruneWorkerStreamSessions(
  retainSessionIds: Iterable<string>,
  options?: { completedOnly?: boolean },
): number {
  const retain = new Set(retainSessionIds);
  const completedOnly = options?.completedOnly ?? false;
  let removed = 0;
  for (const sid of Array.from(sessionStates.keys())) {
    if (retain.has(sid)) continue;
    if (completedOnly && !completedSessions.has(sid)) continue;
    sessionStates.delete(sid);
    completedSessions.delete(sid);
    removed += 1;
  }
  if (removed > 0) {
    notifySubscribers();
  }
  return removed;
}

export function getWorkerStreamSessionCount(): number {
  return sessionStates.size;
}

export function subscribeWorkerStreamStore(listener: () => void): () => void {
  subscribers.add(listener);
  ensureListeners();
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) {
      detachListeners();
    }
  };
}

export function resetWorkerStreamStoreForTest(): void {
  detachListeners();
  sessionStates.clear();
  completedSessions.clear();
  subscribers.clear();
}
