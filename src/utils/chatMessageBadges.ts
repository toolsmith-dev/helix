import type { AgentSkill, ChatMacro } from "../types";
import type { SentWorkstreamBadge } from "./captainWorkstreamRefs";
import { stripMarkdownToPlainText } from "./stripMarkdown";

export type { SentWorkstreamBadge };

export interface SentMacroBadge {
  trigger: string;
  description?: string;
  expandedText: string;
}

export interface SentSkillBadge {
  name: string;
  description?: string;
}

export interface SentCommandBadge {
  name: string;
  description?: string;
}

export interface SentQuoteBadge {
  text: string;
}

export type ReplyToCardKind = "milestone" | "question" | "alert" | "update";

export interface SentReplyToCardBadge {
  messageId: string;
  title: string;
  kind?: ReplyToCardKind;
  selectedLabel?: string;
}

export type SentDispatchTargetTone =
  | "emerald"
  | "sky"
  | "cyan"
  | "violet"
  | "amber";

export interface SentDispatchTargetBadge {
  summary: string;
  destination?: "local" | "remote" | "cloud_acp";
  tone?: SentDispatchTargetTone;
  workerNodeName?: string;
  projectName?: string;
  agentName?: string;
  modelLabel?: string;
}

const VALID_DISPATCH_TARGET_TONES = new Set<SentDispatchTargetTone>([
  "emerald",
  "sky",
  "cyan",
  "violet",
  "amber",
]);

function normalizeDispatchTargetBadge(
  raw: unknown,
): SentDispatchTargetBadge | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.summary !== "string") return undefined;
  const summary = obj.summary.trim();
  if (!summary) return undefined;
  const entry: SentDispatchTargetBadge = { summary };
  if (
    obj.destination === "local" ||
    obj.destination === "remote" ||
    obj.destination === "cloud_acp"
  ) {
    entry.destination = obj.destination;
  }
  if (
    typeof obj.tone === "string" &&
    VALID_DISPATCH_TARGET_TONES.has(obj.tone as SentDispatchTargetTone)
  ) {
    entry.tone = obj.tone as SentDispatchTargetTone;
  }
  if (typeof obj.workerNodeName === "string" && obj.workerNodeName.trim()) {
    entry.workerNodeName = obj.workerNodeName.trim();
  }
  if (typeof obj.projectName === "string" && obj.projectName.trim()) {
    entry.projectName = obj.projectName.trim();
  }
  if (typeof obj.agentName === "string" && obj.agentName.trim()) {
    entry.agentName = obj.agentName.trim();
  }
  if (typeof obj.modelLabel === "string" && obj.modelLabel.trim()) {
    entry.modelLabel = obj.modelLabel.trim();
  }
  return entry;
}

const VALID_REPLY_TO_CARD_KINDS = new Set<ReplyToCardKind>([
  "milestone",
  "question",
  "alert",
  "update",
]);

function normalizeReplyToCardBadge(
  raw: unknown,
): SentReplyToCardBadge | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.messageId !== "string" || typeof obj.title !== "string") {
    return undefined;
  }
  const messageId = obj.messageId.trim();
  const title = obj.title.trim();
  if (!messageId || !title) return undefined;
  const entry: SentReplyToCardBadge = { messageId, title };
  if (
    typeof obj.kind === "string" &&
    VALID_REPLY_TO_CARD_KINDS.has(obj.kind as ReplyToCardKind)
  ) {
    entry.kind = obj.kind as ReplyToCardKind;
  }
  if (typeof obj.selectedLabel === "string" && obj.selectedLabel.trim()) {
    entry.selectedLabel = obj.selectedLabel.trim();
  }
  return entry;
}

export interface ChatMessageBadges {
  macros?: SentMacroBadge[];
  skill?: SentSkillBadge;
  command?: SentCommandBadge;
  quotes?: SentQuoteBadge[];
  workstreams?: SentWorkstreamBadge[];
  replyToCard?: SentReplyToCardBadge;
  dispatchTarget?: SentDispatchTargetBadge;
}

const BADGES_PREFIX = "<!--HELIX_CHAT_BADGES:";
const BADGES_SUFFIX = "-->";

export function encodeChatBadgesForMessage(
  badges: ChatMessageBadges,
  userText: string,
): string {
  const hasMacros = Boolean(badges.macros && badges.macros.length > 0);
  const hasSkill = Boolean(badges.skill);
  const hasCommand = Boolean(badges.command);
  const normalizedQuotes = (badges.quotes ?? [])
    .map((q) =>
      q && typeof q.text === "string"
        ? { text: q.text.replace(/\r\n/g, "\n").trim() }
        : null,
    )
    .filter((q): q is SentQuoteBadge => Boolean(q && q.text.length > 0));
  const hasQuotes = normalizedQuotes.length > 0;
  const seenWorkstreamIds = new Set<string>();
  const normalizedWorkstreams: SentWorkstreamBadge[] = [];
  for (const ws of badges.workstreams ?? []) {
    if (!ws || typeof ws.sessionId !== "string") continue;
    const sessionId = ws.sessionId.trim();
    if (!sessionId || seenWorkstreamIds.has(sessionId)) continue;
    seenWorkstreamIds.add(sessionId);
    const title =
      typeof ws.title === "string" && ws.title.trim().length > 0
        ? ws.title.trim()
        : sessionId;
    const entry: SentWorkstreamBadge = { sessionId, title };
    if (typeof ws.projectName === "string" && ws.projectName.trim()) {
      entry.projectName = ws.projectName.trim();
    }
    if (typeof ws.worktreeBranch === "string" && ws.worktreeBranch.trim()) {
      entry.worktreeBranch = ws.worktreeBranch.trim();
    }
    if (ws.isProjectCaptain) {
      entry.isProjectCaptain = true;
    }
    normalizedWorkstreams.push(entry);
  }
  const hasWorkstreams = normalizedWorkstreams.length > 0;
  const normalizedReplyToCard = normalizeReplyToCardBadge(badges.replyToCard);
  const hasReplyToCard = Boolean(normalizedReplyToCard);
  const normalizedDispatchTarget = normalizeDispatchTargetBadge(
    badges.dispatchTarget,
  );
  const hasDispatchTarget = Boolean(normalizedDispatchTarget);
  if (
    !hasMacros &&
    !hasSkill &&
    !hasCommand &&
    !hasQuotes &&
    !hasWorkstreams &&
    !hasReplyToCard &&
    !hasDispatchTarget
  ) {
    return userText;
  }

  const normalized: ChatMessageBadges = {};
  if (hasMacros) normalized.macros = badges.macros;
  if (hasSkill) normalized.skill = badges.skill;
  if (hasCommand) normalized.command = badges.command;
  if (hasQuotes) normalized.quotes = normalizedQuotes;
  if (hasWorkstreams) normalized.workstreams = normalizedWorkstreams;
  if (normalizedReplyToCard) normalized.replyToCard = normalizedReplyToCard;
  if (normalizedDispatchTarget) {
    normalized.dispatchTarget = normalizedDispatchTarget;
  }

  // Escape `-->` inside JSON string values so it can never terminate the HTML comment early.
  const payload = JSON.stringify(normalized).replace(/-->/g, "--\\u003e");
  const trimmed = userText.trim();
  return trimmed
    ? `${BADGES_PREFIX}${payload}${BADGES_SUFFIX}\n${trimmed}`
    : `${BADGES_PREFIX}${payload}${BADGES_SUFFIX}`;
}

export function parseChatBadgesFromMessage(content: string): {
  badges: ChatMessageBadges | null;
  cleanContent: string;
} {
  if (!content.startsWith(BADGES_PREFIX)) {
    return { badges: null, cleanContent: content };
  }
  const endIdx = content.indexOf(BADGES_SUFFIX, BADGES_PREFIX.length);
  if (endIdx === -1) {
    return { badges: null, cleanContent: content };
  }
  const jsonStr = content.slice(BADGES_PREFIX.length, endIdx);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return { badges: null, cleanContent: content };
  }
  if (!parsed || typeof parsed !== "object") {
    return { badges: null, cleanContent: content };
  }

  const obj = parsed as Record<string, unknown>;
  const badges: ChatMessageBadges = {};

  if (Array.isArray(obj.macros)) {
    const validMacros = obj.macros.filter(
      (m): m is SentMacroBadge =>
        Boolean(
          m &&
            typeof m === "object" &&
            typeof (m as SentMacroBadge).trigger === "string" &&
            typeof (m as SentMacroBadge).expandedText === "string",
        ),
    );
    if (validMacros.length > 0) {
      badges.macros = validMacros;
    }
  }

  if (
    obj.skill &&
    typeof obj.skill === "object" &&
    typeof (obj.skill as SentSkillBadge).name === "string"
  ) {
    badges.skill = obj.skill as SentSkillBadge;
  }

  if (
    obj.command &&
    typeof obj.command === "object" &&
    typeof (obj.command as SentCommandBadge).name === "string"
  ) {
    badges.command = obj.command as SentCommandBadge;
  }

  if (Array.isArray(obj.quotes)) {
    const validQuotes: SentQuoteBadge[] = [];
    for (const q of obj.quotes) {
      if (typeof q === "string") {
        const trimmed = q.trim();
        if (trimmed.length > 0) {
          validQuotes.push({ text: trimmed });
        }
      } else if (
        q &&
        typeof q === "object" &&
        typeof (q as SentQuoteBadge).text === "string"
      ) {
        const trimmed = (q as SentQuoteBadge).text.trim();
        if (trimmed.length > 0) {
          validQuotes.push({ text: trimmed });
        }
      }
    }
    if (validQuotes.length > 0) {
      badges.quotes = validQuotes;
    }
  }

  if (Array.isArray(obj.workstreams)) {
    const seenWorkstreamIds = new Set<string>();
    const validWorkstreams: SentWorkstreamBadge[] = [];
    for (const raw of obj.workstreams) {
      if (!raw || typeof raw !== "object") continue;
      const ws = raw as Record<string, unknown>;
      if (typeof ws.sessionId !== "string") continue;
      const sessionId = ws.sessionId.trim();
      if (!sessionId || seenWorkstreamIds.has(sessionId)) continue;
      seenWorkstreamIds.add(sessionId);
      const title =
        typeof ws.title === "string" && ws.title.trim().length > 0
          ? ws.title.trim()
          : sessionId;
      const entry: SentWorkstreamBadge = { sessionId, title };
      if (typeof ws.projectName === "string" && ws.projectName.trim()) {
        entry.projectName = ws.projectName.trim();
      }
      if (typeof ws.worktreeBranch === "string" && ws.worktreeBranch.trim()) {
        entry.worktreeBranch = ws.worktreeBranch.trim();
      }
      if (ws.isProjectCaptain === true) {
        entry.isProjectCaptain = true;
      }
      validWorkstreams.push(entry);
    }
    if (validWorkstreams.length > 0) {
      badges.workstreams = validWorkstreams;
    }
  }

  const parsedReplyToCard = normalizeReplyToCardBadge(obj.replyToCard);
  if (parsedReplyToCard) {
    badges.replyToCard = parsedReplyToCard;
  }

  const parsedDispatchTarget = normalizeDispatchTargetBadge(obj.dispatchTarget);
  if (parsedDispatchTarget) {
    badges.dispatchTarget = parsedDispatchTarget;
  }

  if (
    !badges.macros &&
    !badges.skill &&
    !badges.command &&
    !badges.quotes &&
    !badges.workstreams &&
    !badges.replyToCard &&
    !badges.dispatchTarget
  ) {
    return { badges: null, cleanContent: content };
  }

  const cleanContent = content
    .slice(endIdx + BADGES_SUFFIX.length)
    .replace(/^\r?\n/, "");
  return { badges, cleanContent };
}

/**
 * Fallback parser for legacy `/skill-name [args]` user messages persisted before
 * structured chat badges were added.
 */
export function parseLegacySkillSlashMessage(
  content: string,
  agentSkills: AgentSkill[],
): { skill: SentSkillBadge | null; cleanContent: string } {
  const trimmed = content.trim();
  const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) {
    return { skill: null, cleanContent: content };
  }
  const [, rawName, rest = ""] = match;
  const matched = agentSkills.find(
    (s) => !s.shadowedBy && s.name.toLowerCase() === rawName.toLowerCase(),
  );
  if (!matched) {
    return { skill: null, cleanContent: content };
  }
  return {
    skill: {
      name: matched.name,
      description: matched.description || undefined,
    },
    cleanContent: rest.trim(),
  };
}

/**
 * Build SentMacroBadge metadata for attached macros or a leading inline `!trigger [args]`.
 * Returns both the badge list and the clean user-authored text (without the expanded template).
 */
export function resolveMacroBadgesForDisplay(
  attachedMacros: ChatMacro[],
  rawText: string,
  allMacros: ChatMacro[],
  expandedText: string,
): { macros: SentMacroBadge[]; displayText: string } {
  const trimmedRaw = rawText.trim();
  if (attachedMacros.length > 0) {
    return {
      macros: attachedMacros.map((m) => ({
        trigger: m.trigger,
        description: m.description || undefined,
        expandedText:
          attachedMacros.length === 1
            ? expandedText
            : m.template.replace(/\{\{args\}\}/g, "").trim(),
      })),
      displayText: trimmedRaw,
    };
  }

  const leading = trimmedRaw.match(/^!([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (leading) {
    const [, rawTrigger, rest = ""] = leading;
    const matched = allMacros.find(
      (m) => m.trigger.toLowerCase() === rawTrigger.toLowerCase(),
    );
    if (matched) {
      return {
        macros: [
          {
            trigger: matched.trigger,
            description: matched.description || undefined,
            expandedText,
          },
        ],
        displayText: rest.trim(),
      };
    }
  }

  return { macros: [], displayText: expandedText };
}

/**
 * Format a compact single-line preview label for a quote badge pill
 * (first non-empty line with Markdown syntax stripped and whitespace collapsed).
 */
export function formatQuoteBadgePreview(text: string): string {
  const firstNonEmptyLine = text
    .split(/\r?\n/)
    .map((line) => stripMarkdownToPlainText(line))
    .find((line) => line.length > 0);
  if (firstNonEmptyLine) return firstNonEmptyLine;
  return stripMarkdownToPlainText(text);
}
