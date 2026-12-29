import type { Message } from "../types";

export interface SessionMessagesCacheEntry {
  messages: Message[];
  totalMessageCount?: number;
  hasMore?: boolean;
  updatedAt: number;
}

export const MAX_SESSION_MESSAGES_CACHE_ENTRIES = 12;

const messagesCache = new Map<string, SessionMessagesCacheEntry>();

function normalizeBackendId(backendId: string): string {
  const trimmed = backendId.trim();
  return trimmed.length > 0 ? trimmed : "default";
}

function makeCacheKey(backendId: string, sessionId: string): string {
  return `${normalizeBackendId(backendId)}::${sessionId}`;
}

function filterPersistableMessages(messages: Message[]): Message[] {
  return messages.filter(
    (msg) =>
      !msg.id.startsWith("streaming-") && !msg.id.startsWith("optimistic-"),
  );
}

export function getCachedSessionMessages(
  backendId: string,
  sessionId: string,
): SessionMessagesCacheEntry | undefined {
  if (!sessionId) return undefined;
  const key = makeCacheKey(backendId, sessionId);
  const existing = messagesCache.get(key);
  if (!existing) return undefined;
  // Refresh LRU recency
  messagesCache.delete(key);
  messagesCache.set(key, existing);
  return {
    ...existing,
    messages: [...existing.messages],
  };
}

export function setCachedSessionMessages(
  backendId: string,
  sessionId: string,
  messages: Message[],
  meta?: {
    totalMessageCount?: number;
    hasMore?: boolean;
  },
): void {
  if (!sessionId) return;
  const key = makeCacheKey(backendId, sessionId);
  if (messagesCache.has(key)) {
    messagesCache.delete(key);
  } else if (messagesCache.size >= MAX_SESSION_MESSAGES_CACHE_ENTRIES) {
    const oldestKey = messagesCache.keys().next().value;
    if (oldestKey !== undefined) {
      messagesCache.delete(oldestKey);
    }
  }
  const persisted = filterPersistableMessages(messages);
  messagesCache.set(key, {
    messages: persisted,
    ...(meta?.totalMessageCount !== undefined
      ? { totalMessageCount: meta.totalMessageCount }
      : { totalMessageCount: persisted.length }),
    ...(meta?.hasMore !== undefined ? { hasMore: meta.hasMore } : {}),
    updatedAt: Date.now(),
  });
}

export function clearCachedSessionMessages(
  sessionId: string,
  backendId?: string,
): void {
  if (!sessionId) return;
  if (backendId !== undefined) {
    messagesCache.delete(makeCacheKey(backendId, sessionId));
    return;
  }
  const suffix = `::${sessionId}`;
  for (const key of Array.from(messagesCache.keys())) {
    if (key.endsWith(suffix)) {
      messagesCache.delete(key);
    }
  }
}

export function clearCachedSessionMessagesForBackend(backendId: string): void {
  const prefix = `${normalizeBackendId(backendId)}::`;
  for (const key of Array.from(messagesCache.keys())) {
    if (key.startsWith(prefix)) {
      messagesCache.delete(key);
    }
  }
}

export function clearAllCachedSessionMessages(): void {
  messagesCache.clear();
}

export function getCachedSessionMessagesCount(): number {
  return messagesCache.size;
}
