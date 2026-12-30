import type { Message, Session } from "../types";

export type PendingTurnFailureCategory =
  | "credits"
  | "quota"
  | "rate_limit"
  | "provider_unavailable"
  | "auth"
  | "unknown";

export interface PendingTurnPreflight {
  /** Id of the unanswered user message that triggered the preflight. */
  messageId: string;
  failureCategory: PendingTurnFailureCategory;
  /** True when the backend already durably replayed this request once. */
  alreadyReplayed: boolean;
}

type CompletionFields = Pick<
  Session,
  "completion_state" | "failure_category" | "completion_error"
>;

/**
 * Anchored prefixes that identify assistant content which is really a terminal
 * provider failure banner (for example `⚠ Your AI credits balance is too low to
 * continue.`) rather than a normal reply. Mirrors the backend's
 * `classify_terminal_content` anchors so ordinary replies that merely mention
 * rate limits do not trigger the preflight.
 */
const TERMINAL_CONTENT_ANCHORS: ReadonlyArray<[string, PendingTurnFailureCategory]> =
  [
    ["ai credits balance is too low to continue", "credits"],
    ["credit balance is too low to continue", "credits"],
    ["credits balance is too low", "credits"],
    ["you have exceeded your quota for this plan", "quota"],
    ["you have exceeded your quota", "quota"],
    ["quota exceeded", "quota"],
    ["quota has been exceeded", "quota"],
    ["insufficient quota", "quota"],
    ["out of quota", "quota"],
    ["insufficient credits", "credits"],
    ["out of credits", "credits"],
    ["credits exhausted", "credits"],
    ["rate limit exceeded", "rate_limit"],
    ["too many requests", "rate_limit"],
    ["service unavailable", "provider_unavailable"],
    ["provider unavailable", "provider_unavailable"],
    ["internal server error", "provider_unavailable"],
    ["authentication failed", "auth"],
    ["auth expired", "auth"],
    ["invalid api key", "auth"],
  ];

const BANNER_PREFIXES: ReadonlyArray<[string, PendingTurnFailureCategory]> = [
  ["ai credits balance is too low", "credits"],
  ["credit balance is too low", "credits"],
  ["credits balance is too low", "credits"],
  ["you have exceeded your quota", "quota"],
  ["quota exceeded", "quota"],
  ["rate limit exceeded", "rate_limit"],
  ["too many requests", "rate_limit"],
  ["api error", "provider_unavailable"],
  ["request failed", "provider_unavailable"],
  ["service unavailable", "provider_unavailable"],
  ["provider unavailable", "provider_unavailable"],
  ["insufficient credits", "credits"],
  ["out of credits", "credits"],
];

const FAILED_TOOL_STATUSES: Record<string, true> = {
  failed: true,
  error: true,
  cancelled: true,
  canceled: true,
  killed: true,
  stopped: true,
};
const PENDING_TOOL_STATUSES: Record<string, true> = {
  "": true,
  pending: true,
  in_progress: true,
  running: true,
};

function messageHasAttachments(message: Message): boolean {
  const raw = message.attachments?.trim();
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

function isChatMessage(message: Message): boolean {
  if (message.role === "user") {
    // Attachment-only user messages have empty content but are still real turns.
    return message.content.trim().length > 0 || messageHasAttachments(message);
  }
  return message.role === "assistant" && message.content.trim().length > 0;
}

function isAskQuestionToolName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === "ask_question" || normalized === "run ask_question";
}

function parseToolMessage(message: Message): { name: string; status: string } | null {
  if (message.role !== "tool") return null;
  try {
    const parsed = JSON.parse(message.content) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const rawName =
      typeof obj.name === "string" && obj.name.trim()
        ? obj.name.trim()
        : typeof obj.title === "string"
          ? obj.title.trim()
          : "";
    if (!rawName) return null;
    const status =
      typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
    return { name: rawName, status };
  } catch {
    return null;
  }
}

function isPendingAskQuestionToolMessage(message: Message): boolean {
  const tool = parseToolMessage(message);
  return Boolean(
    tool &&
      isAskQuestionToolName(tool.name) &&
      PENDING_TOOL_STATUSES[tool.status] === true,
  );
}

function isFailedToolMessage(message: Message): boolean {
  const tool = parseToolMessage(message);
  return Boolean(tool && FAILED_TOOL_STATUSES[tool.status] === true);
}

/**
 * Classify assistant content that is a terminal failure banner. Returns null for
 * normal assistant replies, even when they discuss quota/rate-limit topics.
 */
export function classifyTerminalFailureBanner(
  content: string,
): PendingTurnFailureCategory | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/^[^\p{L}\p{N}]+/u, "");
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  const undecorated = lower.startsWith("your ") ? lower.slice(5) : lower;
  for (const [prefix, category] of TERMINAL_CONTENT_ANCHORS) {
    if (lower.startsWith(prefix) || undecorated.startsWith(prefix)) {
      return category;
    }
  }
  for (const [prefix, category] of BANNER_PREFIXES) {
    if (undecorated.startsWith(prefix)) {
      return category;
    }
  }
  return null;
}

function mapFailureCategory(
  raw: string | null | undefined,
): PendingTurnFailureCategory | null {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (!normalized) return null;
  switch (normalized) {
    case "credits":
    case "credits_exceeded":
      return "credits";
    case "quota":
    case "quota_exceeded":
      return "quota";
    case "rate_limit":
    case "rate_limited":
    case "rate_limit_exceeded":
      return "rate_limit";
    case "auth":
    case "auth_expired":
    case "auth_failed":
      return "auth";
    case "provider_unavailable":
    case "provider_error":
      return "provider_unavailable";
    default:
      return null;
  }
}

function categoryFromErrorText(
  raw: string | null | undefined,
): PendingTurnFailureCategory | null {
  const lower = (raw ?? "").toLowerCase();
  if (!lower.trim()) return null;
  if (lower.includes("credit")) return "credits";
  if (lower.includes("quota")) return "quota";
  if (
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("429")
  ) {
    return "rate_limit";
  }
  if (
    lower.includes("authenticat") ||
    lower.includes("auth expired") ||
    lower.includes("api key")
  ) {
    return "auth";
  }
  if (
    lower.includes("unavailable") ||
    lower.includes("provider") ||
    lower.includes("model error")
  ) {
    return "provider_unavailable";
  }
  return null;
}

/**
 * Returns the failure category when a recorded completion state represents a
 * failed turn. `completed`, `running`, `cancelled`/`canceled`, and empty states
 * are not failures.
 */
function completionStateFailureCategory(
  session: CompletionFields,
): PendingTurnFailureCategory | null {
  const state = (session.completion_state ?? "").trim().toLowerCase();
  if (
    !state ||
    state === "completed" ||
    state === "running" ||
    state === "cancelled" ||
    state === "canceled"
  ) {
    return null;
  }
  return (
    mapFailureCategory(session.failure_category) ??
    mapFailureCategory(state) ??
    categoryFromErrorText(session.completion_error) ??
    "unknown"
  );
}

function completionStateIsCancelled(session: CompletionFields): boolean {
  const state = (session.completion_state ?? "").trim().toLowerCase();
  return state === "cancelled" || state === "canceled";
}

function completionStateIsCompletedOrRunning(
  session: CompletionFields,
): boolean {
  const state = (session.completion_state ?? "").trim().toLowerCase();
  return state === "completed" || state === "running";
}

function messageWasHandoffReplayed(message: Message): boolean {
  const raw = message.metadata_json;
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const replay = (parsed as Record<string, unknown>).handoffReplay;
    return replay !== undefined && replay !== null;
  } catch {
    return false;
  }
}

/**
 * Frontend mirror of the backend's pending-request detection, used to show the
 * ContextTransferModal preflight before the switch runs.
 *
 * The last user chat message is pending when:
 * - there is no trailing assistant reply and the turn was not cancelled, or
 * - the last trailing assistant reply is a terminal failure banner, or the
 *   session's recorded completion state is a failure.
 *
 * Backend replay remains authoritative, so a missed preflight does not drop the
 * request (the modal defaults replay to enabled anyway).
 */
export function detectPendingTurnPreflight(
  session: CompletionFields,
  messages: Message[],
): PendingTurnPreflight | null {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isChatMessage(messages[i]) && messages[i].role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex < 0) return null;

  const pendingMessage = messages[lastUserIndex];
  const trailingMessages = messages.slice(lastUserIndex + 1);
  const trailingAssistants = trailingMessages.filter(
    (message) => isChatMessage(message) && message.role === "assistant",
  );
  const trailingTools = trailingMessages.filter(
    (message) => message.role === "tool",
  );
  const pendingAskQuestion = trailingTools.some(
    isPendingAskQuestionToolMessage,
  );
  const toolOnlyAnswered =
    trailingTools.length > 0 && !trailingTools.some(isFailedToolMessage);
  const stateFailure = completionStateFailureCategory(session);

  let failureCategory: PendingTurnFailureCategory | null = null;
  if (trailingAssistants.length === 0) {
    if (completionStateIsCancelled(session)) return null;
    if (stateFailure) {
      failureCategory = stateFailure;
    } else if (completionStateIsCompletedOrRunning(session)) {
      // A normal completed/running turn can be tool-only (including a pending
      // ask_question card) without any assistant chat message; it is not pending.
      return null;
    } else if (pendingAskQuestion || toolOnlyAnswered) {
      return null;
    } else {
      failureCategory = "unknown";
    }
  } else {
    const lastAssistant = trailingAssistants[trailingAssistants.length - 1];
    failureCategory =
      classifyTerminalFailureBanner(lastAssistant.content) ?? stateFailure;
    if (!failureCategory) return null;
  }

  return {
    messageId: pendingMessage.id,
    failureCategory,
    alreadyReplayed: messageWasHandoffReplayed(pendingMessage),
  };
}
