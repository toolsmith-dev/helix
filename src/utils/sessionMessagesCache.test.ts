import { afterEach, describe, expect, it } from "vitest";
import {
  clearAllCachedSessionMessages,
  clearCachedSessionMessages,
  clearCachedSessionMessagesForBackend,
  getCachedSessionMessages,
  getCachedSessionMessagesCount,
  MAX_SESSION_MESSAGES_CACHE_ENTRIES,
  setCachedSessionMessages,
} from "./sessionMessagesCache";
import type { Message } from "../types";

function makeMessage(id: string, sessionId: string, content = `msg-${id}`): Message {
  return {
    id,
    session_id: sessionId,
    role: "assistant",
    content,
    created_at: "2026-12-29T00:00:00Z",
  };
}

describe("sessionMessagesCache", () => {
  afterEach(() => {
    clearAllCachedSessionMessages();
  });

  it("isolates cached messages by (backendId, sessionId) and returns defensive copies", () => {
    const localMsgs = [makeMessage("m1", "s1", "local hello")];
    const remoteMsgs = [makeMessage("m2", "s1", "remote hello")];

    setCachedSessionMessages("local", "s1", localMsgs);
    setCachedSessionMessages("remote-1", "s1", remoteMsgs, {
      totalMessageCount: 42,
      hasMore: true,
    });

    const localEntry = getCachedSessionMessages("local", "s1");
    expect(localEntry?.messages).toEqual(localMsgs);
    expect(localEntry?.totalMessageCount).toBe(1);

    // Mutating returned array does not corrupt the cache
    localEntry?.messages.push(makeMessage("mutated", "s1", "bad"));
    expect(getCachedSessionMessages("local", "s1")?.messages).toHaveLength(1);

    const remoteEntry = getCachedSessionMessages("remote-1", "s1");
    expect(remoteEntry?.messages).toEqual(remoteMsgs);
    expect(remoteEntry?.totalMessageCount).toBe(42);
    expect(remoteEntry?.hasMore).toBe(true);
    expect(getCachedSessionMessages("remote-2", "s1")).toBeUndefined();
  });

  it("strips transient streaming-* and optimistic-* messages when caching", () => {
    setCachedSessionMessages("local", "s1", [
      makeMessage("m1", "s1", "persisted"),
      makeMessage("streaming-12345", "s1", "partial stream"),
      makeMessage("optimistic-user-12345-1", "s1", "optimistic send"),
    ]);

    const entry = getCachedSessionMessages("local", "s1");
    expect(entry?.messages.map((m) => m.id)).toEqual(["m1"]);
  });

  it("evicts least-recently-used entries beyond MAX_SESSION_MESSAGES_CACHE_ENTRIES", () => {
    for (let i = 0; i < MAX_SESSION_MESSAGES_CACHE_ENTRIES; i++) {
      setCachedSessionMessages("local", `s-${i}`, [makeMessage(`m-${i}`, `s-${i}`)]);
    }
    expect(getCachedSessionMessagesCount()).toBe(MAX_SESSION_MESSAGES_CACHE_ENTRIES);

    // Touch s-0 so it becomes most recently used; s-1 becomes oldest
    expect(getCachedSessionMessages("local", "s-0")?.messages[0].id).toBe("m-0");

    setCachedSessionMessages("local", "s-new", [makeMessage("m-new", "s-new")]);

    expect(getCachedSessionMessagesCount()).toBe(MAX_SESSION_MESSAGES_CACHE_ENTRIES);
    expect(getCachedSessionMessages("local", "s-1")).toBeUndefined();
    expect(getCachedSessionMessages("local", "s-0")?.messages[0].id).toBe("m-0");
    expect(getCachedSessionMessages("local", "s-new")?.messages[0].id).toBe("m-new");
  });

  it("clears entries by sessionId, by backendId, or globally", () => {
    setCachedSessionMessages("local", "s1", [makeMessage("m1", "s1")]);
    setCachedSessionMessages("remote-1", "s1", [makeMessage("m2", "s1")]);
    setCachedSessionMessages("remote-1", "s2", [makeMessage("m3", "s2")]);

    clearCachedSessionMessages("s1", "local");
    expect(getCachedSessionMessages("local", "s1")).toBeUndefined();
    expect(getCachedSessionMessages("remote-1", "s1")).toBeDefined();

    // Omitting backendId clears matching sessionId across all backends
    setCachedSessionMessages("local", "s1", [makeMessage("m1", "s1")]);
    clearCachedSessionMessages("s1");
    expect(getCachedSessionMessages("local", "s1")).toBeUndefined();
    expect(getCachedSessionMessages("remote-1", "s1")).toBeUndefined();
    expect(getCachedSessionMessages("remote-1", "s2")).toBeDefined();

    setCachedSessionMessages("local", "s3", [makeMessage("m4", "s3")]);
    clearCachedSessionMessagesForBackend("remote-1");
    expect(getCachedSessionMessages("remote-1", "s2")).toBeUndefined();
    expect(getCachedSessionMessages("local", "s3")).toBeDefined();

    clearAllCachedSessionMessages();
    expect(getCachedSessionMessagesCount()).toBe(0);
  });
});
