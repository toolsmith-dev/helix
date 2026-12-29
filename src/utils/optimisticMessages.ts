import type { PromptExecutionPreference } from "../api";
import type { Message, PromptAttachment } from "../types";
import type { BrowserElementComment } from "./browserComments";
import type { CaptainWorkstreamRef } from "./captainWorkstreamRefs";
import type { DiffLineComment } from "./diffComments";

export type OptimisticMessageStatus = "sending" | "failed";

export interface OptimisticRetryPayload {
  /** Original raw text typed/submitted by the user (used for Restore/Copy). */
  rawText: string;
  /** Encoded persisted user content (includes comments + chat badges). */
  persistedUserContent: string;
  /** Final prompt text sent to the agent. */
  promptTextForAgent: string;
  attachments: PromptAttachment[];
  quotedSnippets: string[];
  browserComments: BrowserElementComment[];
  diffComments: DiffLineComment[];
  captainExecutionPreference?: PromptExecutionPreference;
  pendingWorkstreams: CaptainWorkstreamRef[];
  /**
   * Set once `createMessage` succeeds so retrying a failed `sendPrompt`
   * does not create a duplicate user message in the database.
   */
  persistedMessageId: string | null;
  /** Whether a one-shot Captain dispatch target override should clear on success. */
  clearOneShotDispatchTargetOnSuccess: boolean;
  /** Whether the original submission came from an override (e.g. quick action / queue). */
  usingOverride: boolean;
}

export interface OptimisticUserMessage {
  clientId: string;
  sessionId: string;
  status: OptimisticMessageStatus;
  errorMessage: string | null;
  createdAt: string;
  createdAtMs: number;
  /** Server message IDs already present before this send started (prevents false dedupe against older identical messages). */
  baselineServerMessageIds: ReadonlySet<string>;
  /** Message-shaped object rendered through the standard user bubble pipeline. */
  message: Message;
  /** Full payload required for 1-click Retry / Restore / Copy. */
  payload: OptimisticRetryPayload;
}

export const OPTIMISTIC_DEDUPE_WINDOW_MS = 120_000;

let nextOptimisticSeq = 1;

export function createOptimisticClientId(): string {
  const id = `optimistic-user-${Date.now()}-${nextOptimisticSeq}`;
  nextOptimisticSeq += 1;
  return id;
}

export function formatOptimisticSendError(
  err: unknown,
  fallback = "Request failed",
): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String(err ?? "");
  const cleaned = raw.replace(/^Error:\s*/i, "").trim();
  return cleaned || fallback;
}

export function createOptimisticUserMessage(params: {
  sessionId: string;
  payload: OptimisticRetryPayload;
  baselineServerMessages: ReadonlyArray<Pick<Message, "id">>;
  clientId?: string;
  nowMs?: number;
}): OptimisticUserMessage {
  const nowMs = params.nowMs ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const clientId = params.clientId ?? createOptimisticClientId();
  const attachmentsJson =
    params.payload.attachments.length > 0
      ? JSON.stringify(params.payload.attachments)
      : undefined;

  return {
    clientId,
    sessionId: params.sessionId,
    status: "sending",
    errorMessage: null,
    createdAt,
    createdAtMs: nowMs,
    baselineServerMessageIds: new Set(
      params.baselineServerMessages.map((m) => m.id),
    ),
    message: {
      id: clientId,
      session_id: params.sessionId,
      role: "user",
      content: params.payload.persistedUserContent,
      ...(attachmentsJson ? { attachments: attachmentsJson } : {}),
      created_at: createdAt,
    },
    payload: {
      ...params.payload,
      attachments: [...params.payload.attachments],
      quotedSnippets: [...params.payload.quotedSnippets],
      browserComments: [...params.payload.browserComments],
      diffComments: [...params.payload.diffComments],
      pendingWorkstreams: [...params.payload.pendingWorkstreams],
    },
  };
}

function parseTimestampMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Finds the persisted server message index that corresponds to an optimistic entry.
 *
 * Matching rules:
 * 1. If `persistedMessageId` is set, strictly match that exact server message ID
 *    (or return `-1` if absent — never fall through to content matching).
 * 2. If `persistedMessageId` is null and `status !== "sending"`, return `-1` so
 *    a failed unpersisted bubble can NEVER hijack a later identical succeeded send.
 * 3. For in-flight unpersisted `"sending"` entries, match a new `role === "user"`
 *    message NOT in `baselineServerMessageIds` with identical encoded content
 *    (handles concurrent WebSocket echoes / reloads arriving before `createMessage`
 *    settles).
 */
export function findMatchingServerMessageIndex(
  serverMessages: ReadonlyArray<Message>,
  optimistic: OptimisticUserMessage,
  claimedServerIds: ReadonlySet<string>,
): number {
  const persistedId = optimistic.payload.persistedMessageId;
  if (persistedId) {
    return serverMessages.findIndex(
      (m) => m.id === persistedId && !claimedServerIds.has(m.id),
    );
  }

  if (optimistic.status !== "sending") {
    return -1;
  }

  for (let i = serverMessages.length - 1; i >= 0; i -= 1) {
    const srv = serverMessages[i];
    if (srv.role !== "user") continue;
    if (claimedServerIds.has(srv.id)) continue;
    if (optimistic.baselineServerMessageIds.has(srv.id)) continue;
    if (srv.content !== optimistic.message.content) continue;

    // Guard against stale matches if server timestamps are far in the future,
    // while allowing mocked/clock-skewed timestamps for newly arrived IDs.
    const srvMs = parseTimestampMs(srv.created_at);
    if (
      srvMs !== null &&
      srvMs > optimistic.createdAtMs + OPTIMISTIC_DEDUPE_WINDOW_MS
    ) {
      continue;
    }
    return i;
  }

  return -1;
}

export interface MergedOptimisticMessagesResult {
  /** Timeline messages with optimistic bubbles merged and strictly deduped. */
  messages: Message[];
  /** Lookup map from rendered `msg.id` (either `clientId` or matched server `id`) to its optimistic state. */
  optimisticByMessageId: Map<string, OptimisticUserMessage>;
}

/**
 * Merges server messages with local optimistic user messages without ever
 * producing duplicate user bubbles:
 * - If a server message matches an optimistic entry (by `persistedMessageId` or
 *   new-arrival content match), the server message is kept in place and annotated
 *   in `optimisticByMessageId` (for example, showing `Failed to send` + `Retry`
 *   on a persisted message whose `sendPrompt` failed, or keeping a single bubble
 *   when a WS echo arrives concurrently).
 * - Unmatched optimistic entries are appended at the end in submission order.
 */
export function mergeMessagesWithOptimistic(
  serverMessages: ReadonlyArray<Message>,
  optimisticMessages: ReadonlyArray<OptimisticUserMessage>,
): MergedOptimisticMessagesResult {
  if (optimisticMessages.length === 0) {
    return {
      messages: serverMessages as Message[],
      optimisticByMessageId: new Map(),
    };
  }

  const claimedServerIds = new Set<string>();
  const optimisticByMessageId = new Map<string, OptimisticUserMessage>();
  const appended: Message[] = [];

  for (const opt of optimisticMessages) {
    const matchIdx = findMatchingServerMessageIndex(
      serverMessages,
      opt,
      claimedServerIds,
    );
    if (matchIdx !== -1) {
      const matched = serverMessages[matchIdx];
      claimedServerIds.add(matched.id);
      optimisticByMessageId.set(matched.id, opt);
    } else {
      optimisticByMessageId.set(opt.clientId, opt);
      appended.push(opt.message);
    }
  }

  if (appended.length === 0) {
    return {
      messages: serverMessages as Message[],
      optimisticByMessageId,
    };
  }

  return {
    messages: [...serverMessages, ...appended],
    optimisticByMessageId,
  };
}

/**
 * Reconciles optimistic entries against a freshly received server message list.
 * Drops any `"sending"` entry that has already been matched by a confirmed server
 * message (and is not still waiting on a local `createMessage` call when `dropMatchedSending` is true),
 * while preserving `"failed"` entries and still-unconfirmed `"sending"` entries.
 */
export function pruneConfirmedOptimisticMessages(
  optimisticMessages: ReadonlyArray<OptimisticUserMessage>,
  serverMessages: ReadonlyArray<Message>,
  options?: { onlyClientIds?: ReadonlySet<string> },
): OptimisticUserMessage[] {
  if (optimisticMessages.length === 0) return [];
  const claimedServerIds = new Set<string>();
  let changed = false;
  const next: OptimisticUserMessage[] = [];

  for (const opt of optimisticMessages) {
    const canPrune =
      opt.status === "sending" &&
      (!options?.onlyClientIds || options.onlyClientIds.has(opt.clientId));
    if (canPrune) {
      const matchIdx = findMatchingServerMessageIndex(
        serverMessages,
        opt,
        claimedServerIds,
      );
      if (matchIdx !== -1) {
        claimedServerIds.add(serverMessages[matchIdx].id);
        changed = true;
        continue;
      }
    }
    next.push(opt);
  }

  return changed ? next : (optimisticMessages as OptimisticUserMessage[]);
}
