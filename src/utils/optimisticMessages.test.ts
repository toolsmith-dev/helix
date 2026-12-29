import { describe, expect, it } from "vitest";
import {
  createOptimisticUserMessage,
  formatOptimisticSendError,
  mergeMessagesWithOptimistic,
  pruneConfirmedOptimisticMessages,
  type OptimisticRetryPayload,
} from "./optimisticMessages";
import type { Message } from "../types";

function makePayload(
  overrides: Partial<OptimisticRetryPayload> = {},
): OptimisticRetryPayload {
  return {
    rawText: "Deploy the release",
    persistedUserContent: "Deploy the release",
    promptTextForAgent: "Deploy the release",
    attachments: [],
    quotedSnippets: [],
    browserComments: [],
    diffComments: [],
    pendingWorkstreams: [],
    persistedMessageId: null,
    clearOneShotDispatchTargetOnSuccess: false,
    usingOverride: false,
    ...overrides,
  };
}

describe("optimisticMessages", () => {
  it("creates an optimistic user message preserving attachments and baseline server IDs", () => {
    const baseline: Message[] = [
      {
        id: "m-old",
        session_id: "s1",
        role: "user",
        content: "Deploy the release",
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ];
    const opt = createOptimisticUserMessage({
      sessionId: "s1",
      payload: makePayload({
        attachments: [
          {
            kind: "image",
            mimeType: "image/png",
            data: "abc",
            name: "screen.png",
            size: 1234,
          },
        ],
      }),
      baselineServerMessages: baseline,
      clientId: "optimistic-1",
      nowMs: 1_700_000_000_000,
    });

    expect(opt.clientId).toBe("optimistic-1");
    expect(opt.status).toBe("sending");
    expect(opt.message.id).toBe("optimistic-1");
    expect(opt.message.role).toBe("user");
    expect(opt.message.content).toBe("Deploy the release");
    expect(JSON.parse(opt.message.attachments ?? "[]")).toHaveLength(1);
    expect(opt.baselineServerMessageIds.has("m-old")).toBe(true);
  });

  it("does not falsely deduplicate against older identical messages in baselineServerMessageIds", () => {
    const oldMsg: Message = {
      id: "m-old",
      session_id: "s1",
      role: "user",
      content: "ok",
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const opt = createOptimisticUserMessage({
      sessionId: "s1",
      payload: makePayload({ rawText: "ok", persistedUserContent: "ok" }),
      baselineServerMessages: [oldMsg],
      clientId: "optimistic-2",
    });

    const merged = mergeMessagesWithOptimistic([oldMsg], [opt]);
    expect(merged.messages).toHaveLength(2);
    expect(merged.messages[0].id).toBe("m-old");
    expect(merged.messages[1].id).toBe("optimistic-2");
    expect(merged.optimisticByMessageId.get("optimistic-2")?.status).toBe(
      "sending",
    );
  });

  it("deduplicates cleanly when a matching new server message arrives concurrently", () => {
    const oldMsg: Message = {
      id: "m-old",
      session_id: "s1",
      role: "user",
      content: "ok",
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const newServerMsg: Message = {
      id: "m-new",
      session_id: "s1",
      role: "user",
      content: "ok",
      created_at: new Date().toISOString(),
    };
    const opt = createOptimisticUserMessage({
      sessionId: "s1",
      payload: makePayload({ rawText: "ok", persistedUserContent: "ok" }),
      baselineServerMessages: [oldMsg],
      clientId: "optimistic-3",
    });

    const merged = mergeMessagesWithOptimistic([oldMsg, newServerMsg], [opt]);
    expect(merged.messages).toHaveLength(2);
    expect(merged.messages.map((m) => m.id)).toEqual(["m-old", "m-new"]);
    expect(merged.optimisticByMessageId.get("m-new")?.clientId).toBe(
      "optimistic-3",
    );

    const pruned = pruneConfirmedOptimisticMessages(
      [opt],
      [oldMsg, newServerMsg],
    );
    expect(pruned).toHaveLength(0);
  });

  it("attaches failed optimistic state onto an already-persisted server message without duplicating", () => {
    const persistedMsg: Message = {
      id: "m-persisted",
      session_id: "s1",
      role: "user",
      content: "Run tests",
      created_at: new Date().toISOString(),
    };
    const failedOpt = {
      ...createOptimisticUserMessage({
        sessionId: "s1",
        payload: makePayload({
          rawText: "Run tests",
          persistedUserContent: "Run tests",
          persistedMessageId: "m-persisted",
        }),
        baselineServerMessages: [],
        clientId: "optimistic-4",
      }),
      status: "failed" as const,
      errorMessage: "Gateway timeout",
    };

    const merged = mergeMessagesWithOptimistic([persistedMsg], [failedOpt]);
    expect(merged.messages).toHaveLength(1);
    expect(merged.messages[0].id).toBe("m-persisted");
    expect(merged.optimisticByMessageId.get("m-persisted")?.status).toBe(
      "failed",
    );

    // Failed entries are NEVER pruned by background reloads
    const pruned = pruneConfirmedOptimisticMessages([failedOpt], [persistedMsg]);
    expect(pruned).toHaveLength(1);
    expect(pruned[0].status).toBe("failed");
  });

  it("never lets a failed unpersisted message hijack a later identical succeeded message", () => {
    const failedOpt = {
      ...createOptimisticUserMessage({
        sessionId: "s1",
        payload: makePayload({
          rawText: "ok",
          persistedUserContent: "ok",
          persistedMessageId: null,
        }),
        baselineServerMessages: [],
        clientId: "optimistic-failed-ok",
      }),
      status: "failed" as const,
      errorMessage: "Offline",
    };
    const laterSucceededMsg: Message = {
      id: "m-new-ok",
      session_id: "s1",
      role: "user",
      content: "ok",
      created_at: new Date().toISOString(),
    };

    const merged = mergeMessagesWithOptimistic([laterSucceededMsg], [failedOpt]);
    expect(merged.messages.map((m) => m.id)).toEqual([
      "m-new-ok",
      "optimistic-failed-ok",
    ]);
    // The succeeded message must NOT inherit the failed state
    expect(merged.optimisticByMessageId.has("m-new-ok")).toBe(false);
    expect(
      merged.optimisticByMessageId.get("optimistic-failed-ok")?.status,
    ).toBe("failed");
  });

  it("never falls through to content matching when persistedMessageId is set but absent from serverMessages", () => {
    const otherIdenticalMsg: Message = {
      id: "m-other",
      session_id: "s1",
      role: "user",
      content: "ok",
      created_at: new Date().toISOString(),
    };
    const optWithPersistedId = createOptimisticUserMessage({
      sessionId: "s1",
      payload: makePayload({
        rawText: "ok",
        persistedUserContent: "ok",
        persistedMessageId: "m-missing",
      }),
      baselineServerMessages: [],
      clientId: "optimistic-persisted-missing",
    });

    const merged = mergeMessagesWithOptimistic(
      [otherIdenticalMsg],
      [optWithPersistedId],
    );
    expect(merged.messages.map((m) => m.id)).toEqual([
      "m-other",
      "optimistic-persisted-missing",
    ]);
    expect(merged.optimisticByMessageId.has("m-other")).toBe(false);
  });

  it("formats send errors cleanly with optional localized fallback", () => {
    expect(formatOptimisticSendError(new Error("Network offline"))).toBe(
      "Network offline",
    );
    expect(formatOptimisticSendError("Error: 503 Unavailable")).toBe(
      "503 Unavailable",
    );
    expect(formatOptimisticSendError("")).toBe("Request failed");
    expect(formatOptimisticSendError("", "Anfrage fehlgeschlagen")).toBe(
      "Anfrage fehlgeschlagen",
    );
  });
});
