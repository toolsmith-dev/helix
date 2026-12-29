import { useSyncExternalStore } from "react";
import type { PromptAttachment } from "../types";
import type { BrowserElementComment } from "./browserComments";
import type { DiffLineComment } from "./diffComments";

export interface PendingMessage {
  id: string;
  text: string;
  persistedUserContent?: string | null;
  promptText?: string | null;
  attachments: PromptAttachment[];
  quotedSnippets: string[];
  browserComments: BrowserElementComment[];
  diffComments?: DiffLineComment[];
  createdAt: number;
}

export interface PendingMessageInput {
  text: string;
  persistedUserContent?: string | null;
  promptText?: string | null;
  attachments?: PromptAttachment[];
  quotedSnippets?: string[];
  browserComments?: BrowserElementComment[];
  diffComments?: DiffLineComment[];
}

export interface PendingQueueState {
  items: PendingMessage[];
  paused: boolean;
  priorityId: string | null;
}

export interface PendingMessagesUpdatedEvent {
  sessionId: string;
  items: PendingMessage[];
  paused: boolean;
  priorityId: string | null;
  dispatched?: boolean;
  dispatchedMessageId?: string | null;
}

const EMPTY_STATE: PendingQueueState = Object.freeze({
  items: [],
  paused: false,
  priorityId: null,
});

export const OPTIMISTIC_PENDING_ID_PREFIX = "optimistic-pending-";

export function isOptimisticPendingId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_PENDING_ID_PREFIX);
}

const queues = new Map<string, PendingQueueState>();
const listeners = new Map<string, Set<() => void>>();
let nextPendingId = 1;

function createPendingId(optimistic = false): string {
  const prefix = optimistic ? OPTIMISTIC_PENDING_ID_PREFIX : "pending-";
  const id = `${prefix}${Date.now()}-${nextPendingId}`;
  nextPendingId += 1;
  return id;
}

function notify(sessionId: string): void {
  const set = listeners.get(sessionId);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

function setQueueState(sessionId: string, next: PendingQueueState): void {
  if (next.items.length === 0 && !next.paused && next.priorityId === null) {
    queues.delete(sessionId);
  } else {
    queues.set(sessionId, next);
  }
  notify(sessionId);
}

function normalizePendingMessage(msg: PendingMessage): PendingMessage {
  return {
    ...msg,
    text: typeof msg.text === "string" ? msg.text : "",
    ...(msg.persistedUserContent !== undefined
      ? { persistedUserContent: msg.persistedUserContent }
      : {}),
    ...(msg.promptText !== undefined ? { promptText: msg.promptText } : {}),
    attachments: Array.isArray(msg.attachments) ? [...msg.attachments] : [],
    quotedSnippets: Array.isArray(msg.quotedSnippets)
      ? [...msg.quotedSnippets]
      : [],
    browserComments: Array.isArray(msg.browserComments)
      ? [...msg.browserComments]
      : [],
    diffComments: Array.isArray(msg.diffComments) ? [...msg.diffComments] : [],
    createdAt:
      typeof msg.createdAt === "number" && Number.isFinite(msg.createdAt)
        ? msg.createdAt
        : Date.now(),
  };
}

export function replacePendingQueueState(
  sessionId: string,
  state: PendingQueueState | null | undefined,
): void {
  if (!state) {
    setQueueState(sessionId, EMPTY_STATE);
    return;
  }
  const items = Array.isArray(state.items)
    ? state.items.map(normalizePendingMessage)
    : [];
  const paused = items.length === 0 ? false : Boolean(state.paused);
  const priorityId =
    typeof state.priorityId === "string" &&
    items.some((item) => item.id === state.priorityId)
      ? state.priorityId
      : null;
  setQueueState(sessionId, {
    items,
    paused,
    priorityId,
  });
}

export function getPendingQueueState(sessionId: string): PendingQueueState {
  return queues.get(sessionId) ?? EMPTY_STATE;
}

export function subscribePendingQueue(
  sessionId: string,
  listener: () => void,
): () => void {
  let set = listeners.get(sessionId);
  if (!set) {
    set = new Set();
    listeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listeners.delete(sessionId);
    }
  };
}

export function usePendingMessages(sessionId: string): PendingQueueState {
  return useSyncExternalStore(
    (onStoreChange) => subscribePendingQueue(sessionId, onStoreChange),
    () => getPendingQueueState(sessionId),
    () => EMPTY_STATE,
  );
}

export function enqueuePendingMessage(
  sessionId: string,
  input: PendingMessageInput,
  options?: { optimistic?: boolean },
): PendingMessage {
  const current = getPendingQueueState(sessionId);
  const message: PendingMessage = {
    id: createPendingId(Boolean(options?.optimistic)),
    text: input.text,
    ...(input.persistedUserContent !== undefined
      ? { persistedUserContent: input.persistedUserContent }
      : {}),
    ...(input.promptText !== undefined ? { promptText: input.promptText } : {}),
    attachments: input.attachments ? [...input.attachments] : [],
    quotedSnippets: input.quotedSnippets ? [...input.quotedSnippets] : [],
    browserComments: input.browserComments ? [...input.browserComments] : [],
    diffComments: input.diffComments ? [...input.diffComments] : [],
    createdAt: Date.now(),
  };
  setQueueState(sessionId, {
    ...current,
    items: [...current.items, message],
  });
  return message;
}

export function removePendingMessage(
  sessionId: string,
  messageId: string,
): boolean {
  const current = getPendingQueueState(sessionId);
  const nextItems = current.items.filter((item) => item.id !== messageId);
  if (nextItems.length === current.items.length) return false;
  const nextPriorityId =
    current.priorityId === messageId ? null : current.priorityId;
  setQueueState(sessionId, {
    items: nextItems,
    paused: nextItems.length === 0 ? false : current.paused,
    priorityId: nextPriorityId,
  });
  return true;
}

export function dequeuePendingMessageById(
  sessionId: string,
  messageId: string,
): PendingMessage | null {
  const current = getPendingQueueState(sessionId);
  const target = current.items.find((item) => item.id === messageId) ?? null;
  if (!target) return null;
  const nextItems = current.items.filter((item) => item.id !== messageId);
  setQueueState(sessionId, {
    items: nextItems,
    paused: false,
    priorityId: current.priorityId === messageId ? null : current.priorityId,
  });
  return target;
}

export function setPendingQueuePaused(
  sessionId: string,
  paused: boolean,
): void {
  const current = getPendingQueueState(sessionId);
  if (current.items.length === 0 && !paused && current.priorityId === null) {
    return;
  }
  const nextPriorityId = paused ? null : current.priorityId;
  if (current.paused === paused && current.priorityId === nextPriorityId) {
    return;
  }
  setQueueState(sessionId, {
    ...current,
    paused: current.items.length === 0 ? false : paused,
    priorityId: nextPriorityId,
  });
}

export function setPendingPriorityMessage(
  sessionId: string,
  messageId: string | null,
): boolean {
  const current = getPendingQueueState(sessionId);
  if (messageId !== null && !current.items.some((i) => i.id === messageId)) {
    return false;
  }
  setQueueState(sessionId, {
    ...current,
    paused: messageId !== null ? false : current.paused,
    priorityId: messageId,
  });
  return true;
}

/**
 * Dequeues the next pending message to dispatch when a turn finishes.
 * - If `priorityId` is set (from "Send now" while a turn was active), that item is dequeued
 *   even if the turn ended due to cancellation/error.
 * - Otherwise, if `allowAutoDrain` is true and the queue is not paused, the first (FIFO) item is dequeued.
 */
export function dequeueNextPendingMessage(
  sessionId: string,
  options: { allowAutoDrain: boolean },
): PendingMessage | null {
  const current = getPendingQueueState(sessionId);
  if (current.items.length === 0) {
    if (current.paused || current.priorityId !== null) {
      setQueueState(sessionId, EMPTY_STATE);
    }
    return null;
  }

  if (current.priorityId) {
    const target =
      current.items.find((item) => item.id === current.priorityId) ?? null;
    if (target) {
      const nextItems = current.items.filter((item) => item.id !== target.id);
      setQueueState(sessionId, {
        items: nextItems,
        paused: false,
        priorityId: null,
      });
      return target;
    }
    // Priority item was removed; clear stale priorityId and fall through.
    setQueueState(sessionId, {
      ...current,
      priorityId: null,
    });
  }

  const latest = getPendingQueueState(sessionId);
  if (!options.allowAutoDrain || latest.paused || latest.items.length === 0) {
    return null;
  }

  const [first, ...rest] = latest.items;
  setQueueState(sessionId, {
    items: rest,
    paused: false,
    priorityId: null,
  });
  return first;
}

export function clearPendingMessages(sessionId?: string): void {
  if (sessionId !== undefined) {
    queues.delete(sessionId);
    notify(sessionId);
    return;
  }
  const allIds = Array.from(new Set([...queues.keys(), ...listeners.keys()]));
  queues.clear();
  for (const id of allIds) {
    notify(id);
  }
}
