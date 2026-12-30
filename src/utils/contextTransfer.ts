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

const STRICT_BANNER_ANCHORS: ReadonlyArray<
  [string, PendingTurnFailureCategory]
> = [
  ["ai credits balance is too low to continue", "credits"],
  ["credit balance is too low to continue", "credits"],
  ["credits balance is too low to continue", "credits"],
  ["credit balance is too low", "credits"],
  ["credits balance is too low", "credits"],
  ["you have exceeded your quota", "quota"],
  ["you've exceeded your quota", "quota"],
  ["you have reached your usage limit", "quota"],
  ["you've reached your usage limit", "quota"],
  ["you have reached your limit", "quota"],
  ["you've reached your limit", "quota"],
];

// Failure prefixes that can also begin healthy remediation sentences, so they
// only count as banners when followed by a banner-like tail.
const AMBIGUOUS_BANNER_ANCHORS: ReadonlyArray<
  [string, PendingTurnFailureCategory]
> = [
  ["failed to generate", "provider_unavailable"],
  ["request failed", "provider_unavailable"],
  ["insufficient credits", "credits"],
  ["out of credits", "credits"],
  ["credits exhausted", "credits"],
  ["insufficient quota", "quota"],
  ["out of quota", "quota"],
  ["you have no credits", "credits"],
  ["credit limit exceeded", "credits"],
];

const WEAK_BANNER_ANCHORS: ReadonlyArray<
  [string, PendingTurnFailureCategory]
> = [
  ["http 429 too many requests", "rate_limit"],
  ["http 503 service unavailable", "provider_unavailable"],
  ["http 502 bad gateway", "provider_unavailable"],
  ["http 504 gateway timeout", "provider_unavailable"],
  ["http 500 internal server error", "provider_unavailable"],
  ["http 401 unauthorized", "auth"],
  ["http 403 forbidden", "auth"],
  ["http 500", "provider_unavailable"],
  ["http 502", "provider_unavailable"],
  ["http 503", "provider_unavailable"],
  ["http 504", "provider_unavailable"],
  ["http 401", "auth"],
  ["http 403", "auth"],
  ["429 too many requests", "rate_limit"],
  ["503 service unavailable", "provider_unavailable"],
  ["502 bad gateway", "provider_unavailable"],
  ["504 gateway timeout", "provider_unavailable"],
  ["500 internal server error", "provider_unavailable"],
  ["401 unauthorized", "auth"],
  ["http 429", "rate_limit"],
  ["too many requests", "rate_limit"],
  ["quota has been exceeded", "quota"],
  ["quota exceeded", "quota"],
  ["usage limit reached", "quota"],
  ["you have reached your", "quota"],
  ["you've reached your", "quota"],
  ["rate limit exceeded", "rate_limit"],
  ["service unavailable", "provider_unavailable"],
  ["provider unavailable", "provider_unavailable"],
  ["internal server error", "provider_unavailable"],
  ["bad gateway", "provider_unavailable"],
  ["gateway timeout", "provider_unavailable"],
  ["upstream connect error", "provider_unavailable"],
  ["server is overloaded", "provider_unavailable"],
  ["api is overloaded", "provider_unavailable"],
  ["overloaded", "provider_unavailable"],
  ["authentication failed", "auth"],
  ["authentication error", "auth"],
  ["auth expired", "auth"],
  ["invalid api key", "auth"],
  ["invalid credentials", "auth"],
  ["not authenticated", "auth"],
  ["unauthorized", "auth"],
  ["token expired", "auth"],
  ["credentials expired", "auth"],
  ["invalid model", "provider_unavailable"],
  ["unknown model", "provider_unavailable"],
  ["model not found", "provider_unavailable"],
  ["model error", "provider_unavailable"],
  ["model is not available", "provider_unavailable"],
  ["model_unavailable", "provider_unavailable"],
  ["api error", "provider_unavailable"],
  ["provider error", "provider_unavailable"],
  ["something went wrong", "provider_unavailable"],
  ["unable to continue", "provider_unavailable"],
  ["try again later", "provider_unavailable"],
  ["tool execution failed", "provider_unavailable"],
  ["tool call failed", "provider_unavailable"],
  ["tool error", "provider_unavailable"],
  ["mcp tool failed", "provider_unavailable"],
];

const BANNER_REMEDIATION_PREFIXES: ReadonlyArray<string> = [
  "fixed",
  "fix ",
  "fixing",
  "handled",
  "handling",
  "resolved",
  "resolving",
  "added",
  "adding",
  "implemented",
  "implementing",
  "mitigated",
  "mitigating",
  "patched",
  "prevented",
  "reduced",
  "covered",
  "retried",
  "retries",
  "retrying",
  "have been fixed",
  "has been fixed",
  "have been added",
  "has been added",
  "have been handled",
  "has been handled",
  "have been implemented",
  "has been implemented",
  "have been resolved",
  "has been resolved",
  "was fixed",
  "were fixed",
  "was handled",
  "were handled",
  "was resolved",
  "were resolved",
  "was added",
  "were added",
  "was implemented",
  "were implemented",
  "was improved",
  "were improved",
  "is fixed",
  "are fixed",
  "is handled",
  "are handled",
  "is resolved",
  "are resolved",
  "now ",
  "retry succeeded",
  "retry has succeeded",
  "retry eventually succeeded",
  "retry finally succeeded",
  "retry was successful",
  "retry worked",
  "retrying succeeded",
  "retries succeeded",
  "tests",
  "tested",
  "documented",
  "investigated",
  "reproduced",
  "removed",
  "replaced",
  "improved",
  "updated",
  "middleware",
];

const BANNER_REMEDIATION_PHRASES: ReadonlyArray<string> = [
  "was fixed",
  "were fixed",
  "has been fixed",
  "have been fixed",
  "is fixed",
  "are fixed",
  "was handled",
  "were handled",
  "has been handled",
  "have been handled",
  "is handled",
  "are handled",
  "was added",
  "were added",
  "has been added",
  "have been added",
  "was implemented",
  "were implemented",
  "has been implemented",
  "have been implemented",
  "was resolved",
  "were resolved",
  "has been resolved",
  "have been resolved",
  "was improved",
  "were improved",
  "has been improved",
  "have been improved",
  "was patched",
  "were patched",
  "was mitigated",
  "were mitigated",
  "was updated",
  "were updated",
  "was retried",
  "were retried",
  "fixed by ",
  "fixed with ",
  "fixed in ",
  "retry succeeded",
  "retry has succeeded",
  "retry eventually succeeded",
  "retry finally succeeded",
  "retry was successful",
  "retry worked",
  "retry is working",
  "retrying succeeded",
  "retries succeeded",
];

const BANNER_FAILURE_AUXILIARIES: Record<string, true> = {
  are: true,
  is: true,
  was: true,
  were: true,
  be: true,
  been: true,
  being: true,
  have: true,
  has: true,
  had: true,
  will: true,
  would: true,
  should: true,
  could: true,
  can: true,
  may: true,
  might: true,
  do: true,
  does: true,
  did: true,
  not: true,
  never: true,
  still: true,
  remain: true,
  remains: true,
  remained: true,
  yet: true,
  also: true,
  now: true,
  currently: true,
  again: true,
  already: true,
  just: true,
  partially: true,
  mostly: true,
  almost: true,
};

const BANNER_FAILURE_CONTINUATION_WORDS: Record<string, true> = {
  failed: true,
  fail: true,
  failing: true,
  exhausted: true,
  error: true,
  errors: true,
  denied: true,
  unavailable: true,
  timeout: true,
  timed: true,
  refused: true,
  rejected: true,
  stopped: true,
  killed: true,
};

const BANNER_TAIL_WORDS: Record<string, true> = {
  please: true,
  try: true,
  retry: true,
  contact: true,
  upgrade: true,
  purchase: true,
  add: true,
  enable: true,
  wait: true,
  check: true,
  visit: true,
  for: true,
  due: true,
  on: true,
  when: true,
  because: true,
  after: true,
  until: true,
  of: true,
  with: true,
  to: true,
  in: true,
  at: true,
  from: true,
  by: true,
  response: true,
  responses: true,
  error: true,
  errors: true,
  code: true,
  status: true,
  http: true,
  request: true,
  requests: true,
  rate: true,
  limit: true,
  quota: true,
  credits: true,
  credit: true,
  usage: true,
  plan: true,
  billing: true,
  account: true,
  subscription: true,
  could: true,
  cannot: true,
  "can't": true,
};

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

function clauseContainsFailureSignal(clause: string): boolean {
  return clause
    .split(/\s+/)
    .map((word) =>
      word
        .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
        .toLowerCase(),
    )
    .filter(Boolean)
    .some(
      (word) =>
        word !== "error" &&
        word !== "errors" &&
        BANNER_FAILURE_CONTINUATION_WORDS[word] === true,
    );
}

function startsWithFailureContinuation(rest: string): boolean {
  const lower = rest.trimStart().toLowerCase();
  const words = lower
    .split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
  const first = words[0] ?? "";
  const second = words[1] ?? "";
  if (
    (first === "exit" || first === "status" || first === "error") &&
    second === "code"
  ) {
    return true;
  }
  let index = 0;
  while (
    index < words.length &&
    BANNER_FAILURE_AUXILIARIES[words[index]] === true
  ) {
    index += 1;
  }
  const word = words[index] ?? "";
  if (
    (word === "exit" || word === "status" || word === "error") &&
    words[index + 1] === "code"
  ) {
    return true;
  }
  return BANNER_FAILURE_CONTINUATION_WORDS[word] === true;
}

function containsWordBounded(haystack: string, needle: string): boolean {
  const trimmed = needle.trim();
  if (!trimmed) return false;
  let index = 0;
  while (index <= haystack.length - trimmed.length) {
    const found = haystack.indexOf(trimmed, index);
    if (found < 0) return false;
    const before = found > 0 ? haystack[found - 1] : "";
    const after = haystack[found + trimmed.length] ?? "";
    const beforeOk = !before || !/[\p{L}\p{N}]/u.test(before);
    const afterOk = !after || !/[\p{L}\p{N}]/u.test(after);
    if (beforeOk && afterOk) return true;
    index = found + 1;
  }
  return false;
}

function containsBannerRemediationPhrase(candidate: string): boolean {
  return BANNER_REMEDIATION_PHRASES.some((phrase) =>
    containsWordBounded(candidate, phrase),
  );
}

function isBannerRemediationContinuation(rest: string): boolean {
  let candidate = rest.trimStart().toLowerCase();
  const conjunctions = ["and ", "then ", "but ", "so ", "plus ", "afterward "];
  const subjects = [
    "i ",
    "we ",
    "they ",
    "it ",
    "this ",
    "that ",
    "the agent ",
    "the assistant ",
    "the team ",
    "the tests ",
  ];
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const conjunction of conjunctions) {
      if (candidate.startsWith(conjunction)) {
        candidate = candidate.slice(conjunction.length).trimStart();
        changed = true;
      }
    }
    for (const subject of subjects) {
      if (candidate.startsWith(subject)) {
        candidate = candidate.slice(subject.length).trimStart();
        changed = true;
      }
    }
    if (!changed) break;
  }
  if (clauseContainsFailureSignal(candidate)) return false;
  const prefix = BANNER_REMEDIATION_PREFIXES.find((item) =>
    candidate.startsWith(item),
  );
  if (prefix) {
    const remainder = candidate.slice(prefix.length).trimStart();
    if (startsWithFailureContinuation(remainder)) return false;
    return true;
  }
  if (startsWithFailureContinuation(candidate)) return false;
  return containsBannerRemediationPhrase(candidate);
}

function containsBannerRemediationClause(rest: string): boolean {
  const clauses = rest
    .split(/[;,—–\-\n\r]/u)
    .concat(rest.split(". "));
  return clauses.some(isBannerRemediationContinuation);
}

function isBannerAnchorBoundary(rest: string): boolean {
  if (!rest) return true;
  const first = rest[0];
  return !/[\p{L}\p{N}]/u.test(first);
}

function bannerRestLooksLikeBanner(rest: string): boolean {
  const trimmed = rest.trimStart();
  if (!trimmed) return true;
  const first = trimmed[0];
  if (first === ":") {
    const after = trimmed.slice(1).trimStart();
    return (
      !isBannerRemediationContinuation(after) &&
      !containsBannerRemediationClause(after)
    );
  }
  if (".!?;,—–-".includes(first)) {
    const after = trimmed.replace(/^[.!?;,—–\-\s]+/u, "");
    return (
      !isBannerRemediationContinuation(after) &&
      !containsBannerRemediationClause(after)
    );
  }
  if (first === "(" || first === "[") return true;
  if (
    isBannerRemediationContinuation(trimmed) ||
    containsBannerRemediationClause(trimmed)
  ) {
    return false;
  }
  const firstWord =
    trimmed
      .split(/\s+/)[0]
      ?.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
      .toLowerCase() ?? "";
  return BANNER_TAIL_WORDS[firstWord] === true;
}

function combineAnchorRest(rest: string, following: string): string {
  return following.trim().length > 0 ? `${rest}\n${following}` : rest;
}

function classifyBannerLine(
  line: string,
  following: string,
): PendingTurnFailureCategory | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/^[^\p{L}\p{N}]+/u, "");
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  const undecorated = lower.startsWith("your ") ? lower.slice(5) : lower;
  const candidates = [lower, undecorated];

  for (const candidate of candidates) {
    for (const [anchor, category] of STRICT_BANNER_ANCHORS) {
      if (!candidate.startsWith(anchor)) continue;
      const rest = combineAnchorRest(candidate.slice(anchor.length), following);
      if (!isBannerAnchorBoundary(candidate.slice(anchor.length))) continue;
      return bannerRestLooksLikeBanner(rest) ? category : null;
    }
  }

  for (const candidate of candidates) {
    for (const [anchor, category] of AMBIGUOUS_BANNER_ANCHORS) {
      if (!candidate.startsWith(anchor)) continue;
      const rawRest = candidate.slice(anchor.length);
      if (!isBannerAnchorBoundary(rawRest)) continue;
      const rest = combineAnchorRest(rawRest, following);
      return bannerRestLooksLikeBanner(rest) ? category : null;
    }
  }

  for (const candidate of candidates) {
    for (const [anchor, category] of WEAK_BANNER_ANCHORS) {
      if (!candidate.startsWith(anchor)) continue;
      const rawRest = candidate.slice(anchor.length);
      if (!isBannerAnchorBoundary(rawRest)) continue;
      const rest = combineAnchorRest(rawRest, following);
      return bannerRestLooksLikeBanner(rest) ? category : null;
    }
  }

  return null;
}

/**
 * Classify assistant content that is a terminal failure banner. The first
 * non-empty line is anchored, while all following lines participate in
 * remediation detection so healthy multi-line replies return null.
 */
export function classifyTerminalFailureBanner(
  content: string,
): PendingTurnFailureCategory | null {
  const lines = content.split(/\r?\n/);
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstIndex < 0) return null;
  const following = lines.slice(firstIndex + 1).join("\n");
  return classifyBannerLine(lines[firstIndex].trim(), following);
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
  const toolOnlyAnswered = trailingTools.some(
    (message) => !isFailedToolMessage(message),
  );
  const stateFailure = completionStateFailureCategory(session);

  let failureCategory: PendingTurnFailureCategory | null = null;
  if (trailingAssistants.length === 0) {
    // A pending ask_question card (or cancelled turn) is waiting for the user's
    // answer, not an unanswered failed request — even if completion_state says failed.
    if (completionStateIsCancelled(session) || pendingAskQuestion) return null;
    if (stateFailure) {
      failureCategory = stateFailure;
    } else if (completionStateIsCompletedOrRunning(session)) {
      // A normal completed/running turn can be tool-only (including a pending
      // ask_question card) without any assistant chat message; it is not pending.
      return null;
    } else if (toolOnlyAnswered) {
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
