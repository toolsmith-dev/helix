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
  "retry eventually passed",
  "retry eventually worked",
  "retry eventually completed successfully",
  "retry has eventually succeeded",
  "retry has eventually passed",
  "retry has eventually completed successfully",
  "retry finally succeeded",
  "retry was successful",
  "retry worked",
  "retry working",
  "retry now works",
  "retry now succeeds",
  "retry finally worked",
  "retry passed",
  "retry passes",
  "retry has passed",
  "retry is successful",
  "retry now successful",
  "retry completed successfully",
  "retry successfully completed",
  "retry has completed successfully",
  "attempt succeeded",
  "attempt passed",
  "attempt is successful",
  "attempt now successful",
  "attempt finally worked",
  "attempt completed successfully",
  "attempt eventually passed",
  "attempt eventually worked",
  "attempt eventually completed successfully",
  "attempt has eventually succeeded",
  "attempt has eventually passed",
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
  "retry eventually passed",
  "retry eventually worked",
  "retry eventually completed successfully",
  "retry has eventually succeeded",
  "retry has eventually passed",
  "retry has eventually completed successfully",
  "retry finally succeeded",
  "retry was successful",
  "retry worked",
  "retry is working",
  "retry passed",
  "retry is successful",
  "retry now successful",
  "retry finally worked",
  "retry completed successfully",
  "retry successfully completed",
  "retry has completed successfully",
  "attempt succeeded",
  "attempt passed",
  "attempt is successful",
  "attempt now successful",
  "attempt finally worked",
  "attempt completed successfully",
  "attempt has succeeded",
  "attempt has passed",
  "attempt was successful",
  "attempt finally succeeded",
  "attempt eventually succeeded",
  "attempt eventually passed",
  "attempt eventually worked",
  "attempt eventually completed successfully",
  "attempt has eventually succeeded",
  "attempt has eventually passed",
  "attempt has eventually completed successfully",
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

const BANNER_NEGATION_WORDS: Record<string, true> = {
  not: true,
  never: true,
  no: true,
  cannot: true,
  "can't": true,
  "won't": true,
  "wouldn't": true,
  "didn't": true,
  "doesn't": true,
  "don't": true,
  "hasn't": true,
  "haven't": true,
  "hadn't": true,
  "wasn't": true,
  "weren't": true,
  "isn't": true,
  "aren't": true,
  "couldn't": true,
  "shouldn't": true,
  "mightn't": true,
  "mustn't": true,
};

const BANNER_OBJECT_NOUNS: Record<string, true> = {
  bug: true,
  bugs: true,
  test: true,
  tests: true,
  handling: true,
  case: true,
  cases: true,
  issue: true,
  issues: true,
  worker: true,
  workers: true,
  attempt: true,
  attempts: true,
  call: true,
  calls: true,
  request: true,
  requests: true,
  response: true,
  responses: true,
  message: true,
  messages: true,
  error: true,
  errors: true,
  timeout: true,
  limit: true,
  config: true,
  configuration: true,
  policy: true,
  logic: true,
  code: true,
  path: true,
  paths: true,
  handler: true,
  handlers: true,
  middleware: true,
  layer: true,
  guard: true,
  interface: true,
  implementation: true,
  feature: true,
  flow: true,
  workflow: true,
  job: true,
  jobs: true,
};

const BANNER_HISTORICAL_FAILURE_MARKERS: Record<string, true> = {
  twice: true,
  once: true,
  previously: true,
  earlier: true,
};

const BANNER_SEGMENT_CONJUNCTIONS: Record<string, true> = {
  but: true,
  then: true,
  and: true,
  so: true,
  plus: true,
  afterward: true,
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

function bannerTokens(text: string): string[] {
  return text
    .split(/\s+/)
    .map((word) =>
      word
        .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
        .toLowerCase(),
    )
    .filter(Boolean);
}

function isNegatedFailureToken(tokens: string[], index: number): boolean {
  return tokens
    .slice(Math.max(0, index - 2), index)
    .some((token) => BANNER_NEGATION_WORDS[token] === true);
}

function isHistoricalFailureToken(tokens: string[], index: number): boolean {
  const next = tokens[index + 1] ?? "";
  if (BANNER_HISTORICAL_FAILURE_MARKERS[next] === true) return true;
  const start = Math.max(0, index - 6);
  for (let afterPos = index - 1; afterPos >= start; afterPos -= 1) {
    if (tokens[afterPos] !== "after") continue;
    const hasSuccessBefore = tokens
      .slice(0, afterPos)
      .some((token) =>
        ["succeeded", "passed", "worked", "fixed", "resolved"].includes(token),
      );
    if (!hasSuccessBefore) continue;
    const between = tokens.slice(afterPos + 1, index);
    if (between.length === 0) continue;
    if (between.length === 1 && between[0] === "it") return true;
    const descriptorOnly = between.every((token) =>
      [
        "the",
        "a",
        "an",
        "my",
        "our",
        "some",
        "this",
        "another",
        "first",
        "initial",
        "previous",
        "earlier",
        "last",
        "recent",
        "original",
        "prior",
        "second",
        "third",
        "next",
        "single",
        "one",
        "attempt",
        "try",
        "retry",
      ].includes(token),
    );
    if (
      descriptorOnly &&
      between.some((token) =>
        ["attempt", "try", "retry"].includes(token),
      )
    ) {
      return true;
    }
  }
  return false;
}

function isObjectNounAfterFailure(tokens: string[], index: number): boolean {
  const next = tokens[index + 1] ?? "";
  return BANNER_OBJECT_NOUNS[next] === true;
}

function failureSignalsInSegment(segment: string): [boolean, boolean] {
  const tokens = bannerTokens(segment);
  let terminal = false;
  let negated = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const isCodePair =
      (token === "exit" || token === "status" || token === "error") &&
      tokens[index + 1] === "code";
    const isStandalone =
      BANNER_FAILURE_CONTINUATION_WORDS[token] === true &&
      token !== "error" &&
      token !== "errors";
    if (!isCodePair && !isStandalone) continue;
    if (isNegatedFailureToken(tokens, index)) {
      negated = true;
      continue;
    }
    if (isStandalone && isObjectNounAfterFailure(tokens, index)) continue;
    if (isHistoricalFailureToken(tokens, index)) continue;
    terminal = true;
  }
  return [terminal, negated];
}

function startsWithFailureContinuation(rest: string): boolean {
  const tokens = bannerTokens(rest);
  const first = tokens[0] ?? "";
  const second = tokens[1] ?? "";
  if (
    (first === "exit" || first === "status" || first === "error") &&
    second === "code"
  ) {
    return true;
  }
  let index = 0;
  let negated = false;
  while (index < tokens.length) {
    const token = tokens[index];
    if (BANNER_NEGATION_WORDS[token] === true) {
      negated = true;
      index += 1;
      continue;
    }
    if (BANNER_FAILURE_AUXILIARIES[token] === true) {
      index += 1;
      continue;
    }
    break;
  }
  if (negated) return false;
  const token = tokens[index] ?? "";
  const next = tokens[index + 1] ?? "";
  if (
    (token === "exit" || token === "status" || token === "error") &&
    next === "code"
  ) {
    return true;
  }
  if (
    BANNER_FAILURE_CONTINUATION_WORDS[token] === true &&
    token !== "error" &&
    token !== "errors"
  ) {
    if (BANNER_OBJECT_NOUNS[next] === true) return false;
    return true;
  }
  return false;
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

function bannerSuccessClaimIsNegative(candidate: string): boolean {
  const tokens = bannerTokens(candidate.replace(/[:=]/gu, " "));
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (
      ![
        "passed",
        "succeeded",
        "successful",
        "successfully",
        "worked",
        "works",
        "working",
      ].includes(token)
    ) {
      continue;
    }
    const next = tokens[index + 1];
    if (!next) continue;
    if (next === "no" || next === "zero") {
      const after = tokens[index + 2];
      if (
        !["failures", "errors", "warnings", "issues"].includes(after ?? "")
      ) {
        return true;
      }
      continue;
    }
    if (next === "not") {
      const after = tokens[index + 2];
      if (after !== "only") return true;
      continue;
    }
    if (["false", "none", "never"].includes(next)) {
      return true;
    }
    if (/^\d+$/u.test(next) && Number(next) === 0) {
      const after = tokens[index + 2];
      if (!["failures", "errors", "warnings", "issues"].includes(after ?? "")) {
        return true;
      }
    }
  }
  return false;
}

function isBarePositiveSuccessSegment(candidate: string): boolean {
  const tokens = bannerTokens(candidate);
  return (
    tokens.length === 1 &&
    (tokens[0] === "succeeded" || tokens[0] === "passed")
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
  if (bannerSuccessClaimIsNegative(candidate)) return false;
  if (isBarePositiveSuccessSegment(candidate)) return true;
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

type BannerSegmentKind = "healthy" | "failure" | "neutral";

function splitBannerSegments(rest: string): string[] {
  const segments: string[] = [];
  for (const piece of rest.split(/[;,—–\-\n\r]/u)) {
    for (const sentencePiece of piece.split(". ")) {
      let current: string[] = [];
      for (const word of sentencePiece.split(/\s+/)) {
        if (!word) continue;
        const cleaned = word
          .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
          .toLowerCase();
        if (BANNER_SEGMENT_CONJUNCTIONS[cleaned] === true) {
          if (current.length > 0) {
            segments.push(current.join(" "));
            current = [];
          }
        } else {
          current.push(word);
        }
      }
      if (current.length > 0) segments.push(current.join(" "));
    }
  }
  return segments;
}

function classifyBannerSegment(segment: string): BannerSegmentKind {
  const [terminalFailure, negatedFailure] = failureSignalsInSegment(segment);
  const remediation = isBannerRemediationContinuation(segment);
  if (terminalFailure) return "failure";
  if (remediation || negatedFailure) return "healthy";
  return "neutral";
}

function tailReadsHealthy(rest: string): boolean {
  let lastHealthy: number | null = null;
  let lastFailure: number | null = null;
  splitBannerSegments(rest).forEach((segment, index) => {
    const kind = classifyBannerSegment(segment);
    if (kind === "healthy") lastHealthy = index;
    if (kind === "failure") lastFailure = index;
  });
  if (lastHealthy === null) return false;
  if (lastFailure === null) return true;
  return lastHealthy > lastFailure;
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
    return !tailReadsHealthy(after);
  }
  if (".!?;,—–-".includes(first)) {
    const after = trimmed.replace(/^[.!?;,—–\-\s]+/u, "");
    return !tailReadsHealthy(after);
  }
  if (first === "(" || first === "[") return true;
  if (tailReadsHealthy(trimmed)) return false;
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

const TERMINAL_BANNER_DECORATION_EXCLUDED_CHARS =
  "\"'`“”‘’«»><[]{}|\\#~/$@%^&=+_";

function isTerminalBannerDecoration(char: string): boolean {
  if (/^\s$/u.test(char)) return true;
  if (/[\p{L}\p{N}]/u.test(char)) return false;
  return !TERMINAL_BANNER_DECORATION_EXCLUDED_CHARS.includes(char);
}

function trimTerminalBannerDecoration(text: string): string {
  let end = 0;
  for (const char of text) {
    if (!isTerminalBannerDecoration(char)) break;
    end += char.length;
  }
  return text.slice(end);
}

function normalizeTerminalContentForClassification(text: string): string {
  let normalized = text.trim().toLowerCase();
  for (;;) {
    const before = normalized;
    normalized = trimTerminalBannerDecoration(normalized);
    for (const wrapper of [
      "provider error:",
      "provider error -",
      "provider error –",
      "provider error —",
      "api error:",
      "api error -",
      "billing error:",
      "billing error -",
      "request error:",
      "request error -",
      "service error:",
      "service error -",
      "error:",
      "error -",
      "error –",
      "error —",
      "warning:",
      "warning -",
      "warning –",
      "warning —",
      "notice:",
      "your ",
      "you are ",
      "you're ",
      "youre ",
    ]) {
      if (normalized.startsWith(wrapper)) {
        normalized = normalized.slice(wrapper.length).trimStart();
        break;
      }
    }
    if (normalized === before) break;
  }
  return normalized.split(/\s+/u).filter(Boolean).join(" ");
}

const TERMINAL_CREDIT_PHRASES: ReadonlyArray<string> = [
  "ai credits balance is too low",
  "ai credit balance is too low",
  "credits balance is too low",
  "credit balance is too low",
  "insufficient credits",
  "run out of credits",
  "credits exhausted",
  "no credits remaining",
  "no credits available",
  "no credits left",
  "out of credits",
  "no credits",
];

const TERMINAL_CREDIT_FAILURE_PREFIXES: ReadonlyArray<string> = [
  "account is",
  "account has",
  "accounts are",
  "accounts have",
  "balance is",
  "balances are",
  "plan is",
  "plan has",
  "plans are",
  "subscription is",
  "subscription has",
  "subscriptions are",
  "workspace is",
  "workspace has",
  "team is",
  "team has",
  "organization is",
  "organization has",
  "organisation is",
  "organisation has",
  "org is",
  "org has",
  "provider is",
  "provider has",
  "service is",
  "api is",
  "api has",
  "api key is",
  "key is",
  "key has",
  "model is",
  "model has",
  "agent is",
  "agent has",
  "the account is",
  "the account has",
  "the accounts are",
  "the accounts have",
  "the balance is",
  "the balance has",
  "the balances are",
  "the plan is",
  "the plan has",
  "the plans are",
  "the subscription is",
  "the subscription has",
  "the subscriptions are",
  "the workspace is",
  "the workspace has",
  "the team is",
  "the team has",
  "the organization is",
  "the organization has",
  "the organisation is",
  "the organisation has",
  "the org is",
  "the org has",
  "you have",
  "you've",
  "youve",
  "you had",
  "failed",
  "failed:",
  "failed due to",
  "failed because of",
  "failed with",
  "failure",
  "failure:",
  "failure due to",
  "failure because of",
  "request failed",
  "request failed:",
  "request failed due to",
  "request failed with",
  "request failed because of",
  "generation failed",
  "generation failed:",
  "generation failed due to",
  "generation failed with",
  "generation failed because of",
];

const TERMINAL_CREDIT_BANNER_TAILS: ReadonlyArray<string> = [
  "to continue",
  "on your account",
  "top up",
  "top up your account",
  "add credits",
  "add more credits",
  "purchase credits",
  "purchase more credits",
  "buy credits",
  "upgrade",
  "upgrade your plan",
  "try again",
  "try again later",
  "retry",
  "retry later",
  "contact support",
  "check your billing",
];

const TERMINAL_CREDIT_FAILURE_ADVERBS: ReadonlyArray<string> = [
  " currently",
  " now",
  " already",
  " completely",
  " entirely",
];

function terminalCreditSuffixIsCodeParenthetical(suffix: string): boolean {
  const trimmed = suffix.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return false;
  const inner = trimmed.slice(1, -1).trim();
  let code = inner.startsWith("code") ? inner.slice(4).trim() : inner;
  if (code.startsWith(":")) code = code.slice(1).trim();
  return code.length > 0 && Array.from(code).every((c) => /[0-9-]/.test(c));
}

function terminalCreditPhraseSuffixIsBanner(suffix: string): boolean {
  const raw = suffix
    .trim()
    .replace(/[\s.!?:;,—–\-…]+$/u, "")
    .trimEnd();
  if (!raw) return true;
  if (terminalCreditSuffixIsCodeParenthetical(raw)) return true;
  const tail = raw.replace(/^[\s,;:.!?—–\-•…]+/u, "");
  if (!tail) return true;
  if (TERMINAL_CREDIT_BANNER_TAILS.includes(tail)) return true;
  if (
    tail.startsWith("please ") &&
    TERMINAL_CREDIT_BANNER_TAILS.includes(tail.slice("please ".length))
  ) {
    return true;
  }
  if (tail.startsWith("in the ")) {
    const rest = tail.slice("in the ".length);
    let env: string | null = null;
    if (rest.endsWith(" backend")) env = rest.slice(0, -8).trim();
    else if (rest.endsWith(" environment")) env = rest.slice(0, -12).trim();
    if (
      env !== null &&
      env.length > 0 &&
      env.split(/\s+/u).length <= 4 &&
      Array.from(env).every((c) => /[A-Za-z0-9 _-]/.test(c))
    ) {
      return true;
    }
  }
  return false;
}

function normalizedTerminalCreditPrefix(prefix: string): string {
  let trimmed = prefix.trimEnd();
  for (const adverb of TERMINAL_CREDIT_FAILURE_ADVERBS) {
    if (trimmed.endsWith(adverb)) {
      trimmed = trimmed.slice(0, -adverb.length).trimEnd();
    }
  }
  return trimmed;
}

function terminalCreditPhraseMatches(normalized: string): boolean {
  const rejectedPositions = new Set<number>();
  for (const phrase of TERMINAL_CREDIT_PHRASES) {
    let from = 0;
    for (;;) {
      const pos = normalized.indexOf(phrase, from);
      if (pos < 0) break;
      from = pos + 1;
      if (rejectedPositions.has(pos)) continue;
      const prefix = normalizedTerminalCreditPrefix(
        normalized.slice(0, pos),
      );
      const suffix = normalized.slice(pos + phrase.length);
      if (!terminalCreditPhraseSuffixIsBanner(suffix)) {
        rejectedPositions.add(pos);
        continue;
      }
      if (
        prefix.length === 0 ||
        TERMINAL_CREDIT_FAILURE_PREFIXES.includes(prefix)
      ) {
        return true;
      }
    }
  }
  return false;
}

function classifyDecoratedCreditBanner(
  text: string,
): PendingTurnFailureCategory | null {
  const normalized = normalizeTerminalContentForClassification(text);
  if (!normalized) return null;
  const first = Array.from(normalized)[0] ?? "";
  if (
    !/[\p{L}\p{N}]/u.test(first) &&
    !isTerminalBannerDecoration(first)
  ) {
    return null;
  }
  return terminalCreditPhraseMatches(normalized) ? "credits" : null;
}

/**
 * Classify assistant content that is a terminal failure banner. Uses the same
 * decoration/wrapper-aware credit detection as the backend before anchoring the
 * first non-empty line, while all following lines participate in remediation
 * detection so healthy multi-line replies return null.
 */
export function classifyTerminalFailureBanner(
  content: string,
): PendingTurnFailureCategory | null {
  const credit = classifyDecoratedCreditBanner(content);
  if (credit) return credit;
  const normalized = normalizeTerminalContentForClassification(content);
  if (!normalized) return null;
  const first = Array.from(normalized)[0] ?? "";
  if (
    !/[\p{L}\p{N}]/u.test(first) &&
    !isTerminalBannerDecoration(first)
  ) {
    return null;
  }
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
    // Backend classify_failure_text() also persists model_error and tool_error;
    // the preflight has no dedicated category for them, so surface them under
    // provider_unavailable rather than falling back to unknown.
    case "model_error":
    case "tool_error":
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
