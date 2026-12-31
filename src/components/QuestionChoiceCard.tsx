import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Circle,
  Dot,
  HelpCircle,
  Send,
  Square,
} from "lucide-react";
import i18n from "../i18n";
import type { Message, ToolCallState } from "../types";
import { cn } from "../lib/utils";
import { stripMarkdown } from "../utils/stripMarkdown";
import MarkdownMessage, { type FileOpenRange } from "./MarkdownMessage";
import { Button } from "./ui/button";

export interface ParsedQuestion {
  header?: string;
  question: string;
  options: string[];
  isMultiSelect: boolean;
}

interface QuestionAnswerState {
  selected: string[];
  customEnabled: boolean;
  customText: string;
}

interface OptionDisplayParts {
  label: string;
  description: string;
  isRecommended: boolean;
}

/**
 * Splits folded `"Label — description"` option strings (used by ask_question and
 * Workflow AI Builder clarifying questions) into a display label + description
 * without changing the underlying option value used for selection/matching.
 */
function splitOptionForDisplay(opt: string): OptionDisplayParts {
  const isRecommended = /\(Recommended\)/i.test(opt);
  const withoutRecommended = opt.replace(/\(Recommended\)/gi, "").trim();
  const sepIndex = withoutRecommended.indexOf(" — ");
  if (sepIndex > 0) {
    const label = withoutRecommended.slice(0, sepIndex).trim();
    const description = withoutRecommended.slice(sepIndex + 3).trim();
    if (label && description) {
      return { label, description, isRecommended };
    }
  }
  return {
    label: withoutRecommended || opt,
    description: "",
    isRecommended,
  };
}

function normalizeOption(opt: unknown): string | null {
  if (typeof opt === "string") {
    const trimmed = opt.trim();
    return trimmed || null;
  }
  if (opt && typeof opt === "object") {
    const obj = opt as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const desc =
      typeof obj.description === "string" ? obj.description.trim() : "";
    if (label && desc) return `${label} — ${desc}`;
    if (label) return label;
    if (typeof obj.name === "string" && obj.name.trim()) return obj.name.trim();
  }
  return null;
}

function parseQuestionsFromRawObject(
  parsed: unknown,
  allowEmptyOptions = false,
): ParsedQuestion[] {
  if (!parsed || typeof parsed !== "object") return [];
  const list = Array.isArray((parsed as { questions?: unknown }).questions)
    ? ((parsed as { questions: unknown[] }).questions)
    : null;
  if (!list) return [];
  const results: ParsedQuestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const header =
      typeof obj.header === "string" && obj.header.trim()
        ? obj.header.trim()
        : undefined;
    const q = typeof obj.question === "string" ? obj.question.trim() : "";
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const options = rawOpts
      .map(normalizeOption)
      .filter((v): v is string => v !== null);
    if (!q || (!allowEmptyOptions && options.length === 0)) continue;
    const isMultiSelect = Boolean(obj.is_multi_select ?? obj.multiSelect);
    results.push({
      ...(header ? { header } : {}),
      question: q,
      options,
      isMultiSelect,
    });
  }
  return results;
}

function parseQuestionsFromToolCommand(
  raw: string,
  allowEmptyOptions = false,
): ParsedQuestion[] {
  try {
    const parsed = JSON.parse(raw);
    return parseQuestionsFromRawObject(parsed, allowEmptyOptions);
  } catch {
    return [];
  }
}

function parseMarkdownBracketChoices(content: string): ParsedQuestion[] {
  const lines = content.split(/\r?\n/);
  const optionIndices: number[] = [];
  const options: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(?:[-*]\s+)?\[(\d+)\]\s+(.+?)\s*$/);
    if (m) {
      optionIndices.push(i);
      options.push(m[2].trim());
    }
  }

  if (options.length < 2) return [];

  let questionTitle = i18n.t("common:questionCard.defaultQuestionTitle");
  for (let i = optionIndices[0] - 1; i >= 0; i--) {
    const candidate = lines[i].trim();
    if (candidate) {
      questionTitle = candidate.replace(/^#+\s*/, "");
      break;
    }
  }

  return [
    {
      question: questionTitle,
      options,
      isMultiSelect: false,
    },
  ];
}

function hasRecordedQuestionAnswer(output: unknown): boolean {
  if (typeof output !== "string") return false;
  const trimmed = output.trim();
  if (!trimmed) return false;
  // ACP ask_question responses return structured answer lines like "A1: ..."
  if (/^A\d+:/m.test(trimmed)) return true;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      ("answers" in parsed || "answer" in parsed || "selected" in parsed)
    ) {
      return true;
    }
  } catch {
    // not JSON
  }
  return false;
}

interface AskQuestionToolInfo {
  toolCallId?: string;
  status?: string;
  output?: string;
  questions: ParsedQuestion[];
}

export function isAskQuestionToolCall(tc: {
  name?: string;
  title?: string;
  command?: string;
}): boolean {
  const label = `${tc.name ?? ""} ${tc.title ?? ""}`;
  return /ask.*question/i.test(label) || Boolean(tc.command?.includes('"questions"'));
}

function isActiveToolStatus(status?: string): boolean {
  const lower = (status ?? "").trim().toLowerCase();
  return lower === "pending" || lower === "in_progress" || lower === "running";
}

function parseAskQuestionToolPayload(
  tc: {
    toolCallId?: string;
    name?: string;
    title?: string;
    status?: string;
    command?: string;
    rawInput?: unknown;
    output?: string;
  },
  allowEmptyOptions = false,
): AskQuestionToolInfo | null {
  if (!isAskQuestionToolCall(tc)) {
    return null;
  }
  let questions =
    typeof tc.command === "string"
      ? parseQuestionsFromToolCommand(tc.command, allowEmptyOptions)
      : [];
  if (questions.length === 0 && tc.rawInput !== undefined) {
    questions = parseQuestionsFromRawObject(tc.rawInput, allowEmptyOptions);
  }
  return {
    toolCallId: typeof tc.toolCallId === "string" ? tc.toolCallId : undefined,
    status: typeof tc.status === "string" ? tc.status : undefined,
    output: typeof tc.output === "string" ? tc.output : undefined,
    questions,
  };
}

/**
 * Normalizes a persisted `ask_question` tool call's display status so that:
 * - Once answered (a subsequent user message, subsequent tool call, or recorded
 *   answer exists), it renders as `"completed"` instead of spinning forever.
 * - While awaiting user input at the end of a finished turn, it renders as
 *   `"awaiting_answer"` instead of a spinning `"running"` indicator.
 */
export function normalizePersistedAskQuestionToolCall(
  messages: Message[],
  messageIdx: number,
  tc: ToolCallState,
): ToolCallState {
  if (!isAskQuestionToolCall(tc) || !isActiveToolStatus(tc.status)) {
    return tc;
  }

  if (hasRecordedQuestionAnswer(tc.output)) {
    return { ...tc, status: "completed" };
  }

  const info = parseAskQuestionToolPayload(tc);
  for (let j = messageIdx + 1; j < messages.length; j++) {
    const later = messages[j];
    if (later.role === "user" || later.role === "tool") {
      return { ...tc, status: "completed" };
    }
    if (later.role === "assistant" && later.content.trim()) {
      const stripped =
        info && info.questions.length > 0
          ? stripRenderedQuestionsFromContent(later.content, info.questions)
          : later.content;
      if (stripped.trim().length > 0) {
        return { ...tc, status: "completed" };
      }
    }
  }

  return { ...tc, status: "awaiting_answer" };
}

export interface AnsweredQuestionMatch {
  toolIndex: number | null;
  questions: ParsedQuestion[];
}

export interface ExtractAnsweredQuestionsOptions {
  /**
   * When true (e.g. Captain sessions), only treat the user message as answering
   * the preceding question if its text matches one of the options or explicitly
   * references the question header/prompt. Unrelated follow-up messages are
   * left as normal chat bubbles so the question remains visible & answerable.
   */
  requireExplicitMatch?: boolean;
  answerContent?: string;
}

function hasCaptainQuestionMetadata(msg: Message): boolean {
  if (!msg.metadata_json) return false;
  try {
    const parsed = JSON.parse(msg.metadata_json) as {
      captainMessageKind?: unknown;
    };
    return parsed?.captainMessageKind === "question";
  } catch {
    return false;
  }
}

/**
 * Extracts the `ParsedQuestion[]` (and source tool message index, if any) from
 * the turn immediately preceding a user message so answered questions can be
 * rendered in `AnsweredQuestionCard`.
 */
export function extractAnsweredQuestionMatchForUserMessage(
  messages: Message[],
  userIndex: number,
  options?: ExtractAnsweredQuestionsOptions,
): AnsweredQuestionMatch | null {
  if (userIndex <= 0 || messages[userIndex]?.role !== "user") {
    return null;
  }

  let prevUserIdx = -1;
  for (let i = userIndex - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      prevUserIdx = i;
      break;
    }
  }

  const priorToolCallIds = new Set<string>();
  for (let i = 0; i <= prevUserIdx; i++) {
    if (messages[i].role !== "tool") continue;
    try {
      const parsed = JSON.parse(messages[i].content) as { toolCallId?: unknown };
      if (typeof parsed?.toolCallId === "string" && parsed.toolCallId) {
        priorToolCallIds.add(parsed.toolCallId);
      }
    } catch {
      // ignore invalid tool JSON
    }
  }

  const prevTurn = messages.slice(prevUserIdx + 1, userIndex);
  const answerText = (options?.answerContent ?? messages[userIndex].content).trim();

  let skippedUnrelatedTool = false;
  for (let i = prevTurn.length - 1; i >= 0; i--) {
    const msg = prevTurn[i];
    if (msg.role !== "tool") continue;
    const isCaptainQ = hasCaptainQuestionMetadata(msg);
    const info = parseAskQuestionToolMessage(msg.content, isCaptainQ);
    if (!info || info.questions.length === 0) {
      skippedUnrelatedTool = true;
      continue;
    }
    if (!isCaptainQ && skippedUnrelatedTool) {
      // Standard sessions retain latest-tool-only semantics: a later tool
      // call means the earlier question was superseded/answered.
      break;
    }
    const isCompletionOfPriorTurn = Boolean(
      info.toolCallId && priorToolCallIds.has(info.toolCallId),
    );
    const statusLower = (info.status ?? "").toLowerCase();
    const hasFollowUpAssistantReply =
      !isCaptainQ &&
      statusLower === "completed" &&
      prevTurn.slice(i + 1).some((later) => {
        if (later.role !== "assistant" || !later.content.trim()) return false;
        const stripped = stripRenderedQuestionsFromContent(
          later.content,
          info.questions,
        );
        return stripped.trim().length > 0;
      });

    if (!isCompletionOfPriorTurn && !hasFollowUpAssistantReply) {
      if (
        options?.requireExplicitMatch &&
        !doesUserReplyAnswerQuestions(info.questions, answerText)
      ) {
        return null;
      }
      return {
        toolIndex: prevUserIdx + 1 + i,
        questions: info.questions,
      };
    }
    break;
  }

  for (let i = prevTurn.length - 1; i >= 0; i--) {
    const msg = prevTurn[i];
    if (msg.role === "assistant" && msg.content.trim()) {
      const parsed = parseMarkdownBracketChoices(msg.content);
      if (parsed.length > 0) {
        if (
          options?.requireExplicitMatch &&
          !doesUserReplyAnswerQuestions(parsed, answerText)
        ) {
          return null;
        }
        return { toolIndex: null, questions: parsed };
      }
      break;
    }
  }

  return null;
}

/**
 * Extracts the `ParsedQuestion[]` from the turn immediately preceding a user
 * message so answered questions can be rendered in `AnsweredQuestionCard`.
 */
export function extractAnsweredQuestionsForUserMessage(
  messages: Message[],
  userIndex: number,
  options?: ExtractAnsweredQuestionsOptions,
): ParsedQuestion[] {
  return (
    extractAnsweredQuestionMatchForUserMessage(messages, userIndex, options)
      ?.questions ?? []
  );
}

function parseAskQuestionToolMessage(
  content: string,
  allowEmptyOptions = false,
): AskQuestionToolInfo | null {
  try {
    const tc = JSON.parse(content) as {
      toolCallId?: string;
      name?: string;
      title?: string;
      status?: string;
      command?: string;
      rawInput?: unknown;
      output?: string;
    };
    return parseAskQuestionToolPayload(tc, allowEmptyOptions);
  } catch {
    return null;
  }
}

/**
 * Returns the index in `messages` of the `role === "tool"` ask_question message
 * that is currently pending at the bottom of the timeline, or `null` if none.
 */
export function findPendingQuestionToolIndex(messages: Message[]): number | null {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const priorToolCallIds = new Set<string>();
  for (let i = 0; i <= lastUserIdx; i++) {
    if (messages[i].role !== "tool") continue;
    try {
      const parsed = JSON.parse(messages[i].content) as { toolCallId?: unknown };
      if (typeof parsed?.toolCallId === "string" && parsed.toolCallId) {
        priorToolCallIds.add(parsed.toolCallId);
      }
    } catch {
      // ignore invalid tool JSON
    }
  }

  const tail = messages.slice(lastUserIdx + 1);
  let skippedUnrelatedTool = false;
  for (let i = tail.length - 1; i >= 0; i--) {
    const msg = tail[i];
    if (msg.role !== "tool") continue;
    const isCaptainQ = hasCaptainQuestionMetadata(msg);
    const info = parseAskQuestionToolMessage(msg.content, isCaptainQ);
    if (!info || info.questions.length === 0) {
      skippedUnrelatedTool = true;
      continue;
    }
    if (!isCaptainQ && skippedUnrelatedTool) {
      break;
    }
    const statusLower = (info.status ?? "").toLowerCase();
    const isCompletionOfPriorTurn = Boolean(
      info.toolCallId && priorToolCallIds.has(info.toolCallId),
    );
    const hasCompletedOutput =
      statusLower === "completed" && Boolean(info.output?.trim());
    const hasFollowUpAssistantReply =
      !isCaptainQ &&
      statusLower === "completed" &&
      tail.slice(i + 1).some((later) => {
        if (later.role !== "assistant" || !later.content.trim()) return false;
        const stripped = stripRenderedQuestionsFromContent(
          later.content,
          info.questions,
        );
        return stripped.trim().length > 0;
      });

    if (
      hasRecordedQuestionAnswer(info.output) ||
      isCompletionOfPriorTurn ||
      hasCompletedOutput ||
      hasFollowUpAssistantReply
    ) {
      break;
    }
    return lastUserIdx + 1 + i;
  }

  return null;
}

/**
 * Extracts `ParsedQuestion[]` for a persisted `ask_question` / `captain_ask_user`
 * tool message so it can be rendered as an inline question card instead of
 * collapsing to a bare `ask_question [other] [completed]` tool pill.
 *
 * Returns `[]` if the tool call is a completion duplicate of a prior turn's
 * `toolCallId` or already contains a recorded answer in `tc.output`.
 */
export function extractInlineAskQuestionsForToolMessage(
  messages: Message[],
  toolIndex: number,
  tc: ToolCallState,
  options?: { allowEmptyOptions?: boolean },
): ParsedQuestion[] {
  const info = parseAskQuestionToolPayload(tc, Boolean(options?.allowEmptyOptions));
  if (!info || info.questions.length === 0) {
    return [];
  }
  if (hasRecordedQuestionAnswer(info.output)) {
    return [];
  }
  if (info.toolCallId) {
    for (let i = 0; i < toolIndex; i++) {
      if (messages[i].role !== "tool") continue;
      try {
        const parsed = JSON.parse(messages[i].content) as { toolCallId?: unknown };
        if (parsed?.toolCallId === info.toolCallId) {
          return [];
        }
      } catch {
        // ignore invalid tool JSON
      }
    }
  }
  return info.questions;
}

/**
 * Scans user messages after `toolIndex` for a later explicit answer to an
 * inline unanswered question (e.g. after the user sent an unrelated message or
 * image attachment first, and later clicked an option on the inline card).
 */
export function findLaterAnswerMessageForQuestions(
  messages: Message[],
  toolIndex: number,
  questions: ParsedQuestion[],
  excludeUserIndices?: Set<number>,
): Message | null {
  if (questions.length === 0) return null;
  for (let i = toolIndex + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "user") continue;
    if (excludeUserIndices?.has(i)) continue;
    const text = msg.content.trim();
    if (!text) continue;
    if (doesUserReplyAnswerQuestions(questions, text)) {
      return msg;
    }
  }
  return null;
}

export function findLaterAnswerForQuestions(
  messages: Message[],
  toolIndex: number,
  questions: ParsedQuestion[],
  excludeUserIndices?: Set<number>,
): string | null {
  return (
    findLaterAnswerMessageForQuestions(
      messages,
      toolIndex,
      questions,
      excludeUserIndices,
    )?.content.trim() ?? null
  );
}

export function extractPendingQuestions(messages: Message[]): ParsedQuestion[] {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  // Collect toolCallIds from earlier turns so a completion update for an
  // already-answered ask_question does not re-trigger the choice UI.
  const priorToolCallIds = new Set<string>();
  for (let i = 0; i <= lastUserIdx; i++) {
    if (messages[i].role !== "tool") continue;
    try {
      const parsed = JSON.parse(messages[i].content) as { toolCallId?: unknown };
      if (typeof parsed?.toolCallId === "string" && parsed.toolCallId) {
        priorToolCallIds.add(parsed.toolCallId);
      }
    } catch {
      // ignore invalid tool JSON
    }
  }

  const tail = messages.slice(lastUserIdx + 1);

  let skippedUnrelatedTool = false;
  for (let i = tail.length - 1; i >= 0; i--) {
    const msg = tail[i];
    if (msg.role !== "tool") continue;
    const isCaptainQ = hasCaptainQuestionMetadata(msg);
    const info = parseAskQuestionToolMessage(msg.content, isCaptainQ);
    if (!info || info.questions.length === 0) {
      skippedUnrelatedTool = true;
      continue;
    }
    if (!isCaptainQ && skippedUnrelatedTool) {
      break;
    }
    const statusLower = (info.status ?? "").toLowerCase();
    const isCompletionOfPriorTurn = Boolean(
      info.toolCallId && priorToolCallIds.has(info.toolCallId),
    );
    const hasCompletedOutput =
      statusLower === "completed" && Boolean(info.output?.trim());
    const hasFollowUpAssistantReply =
      !isCaptainQ &&
      statusLower === "completed" &&
      tail.slice(i + 1).some((later) => {
        if (later.role !== "assistant" || !later.content.trim()) return false;
        const stripped = stripRenderedQuestionsFromContent(
          later.content,
          info.questions,
        );
        return stripped.trim().length > 0;
      });

    if (
      hasRecordedQuestionAnswer(info.output) ||
      isCompletionOfPriorTurn ||
      hasCompletedOutput ||
      hasFollowUpAssistantReply
    ) {
      break;
    }
    return info.questions;
  }

  for (let i = tail.length - 1; i >= 0; i--) {
    const msg = tail[i];
    if (msg.role === "assistant" && msg.content.trim()) {
      const parsed = parseMarkdownBracketChoices(msg.content);
      if (parsed.length > 0) return parsed;
      break;
    }
  }

  return [];
}

/**
 * Extracts any `ask_question` tool questions belonging to the same turn as
 * `assistantIndex` (including in-flight `liveToolCalls` for the latest turn)
 * so duplicated fallback text stays stripped during streaming, while pending,
 * and after the user has answered.
 */
export function extractQuestionsForAssistantMessage(
  messages: Message[],
  assistantIndex: number,
  liveToolCalls?: Array<{
    toolCallId?: string;
    name?: string;
    title?: string;
    status?: string;
    command?: string;
    output?: string;
  }>,
): ParsedQuestion[] {
  let turnStart = 0;
  for (let i = assistantIndex - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      turnStart = i + 1;
      break;
    }
  }
  let turnEnd = messages.length;
  for (let i = assistantIndex + 1; i < messages.length; i++) {
    if (messages[i].role === "user") {
      turnEnd = i;
      break;
    }
  }

  const collected: ParsedQuestion[] = [];
  for (let i = turnStart; i < turnEnd; i++) {
    if (messages[i].role !== "tool") continue;
    const info = parseAskQuestionToolMessage(messages[i].content);
    if (info && info.questions.length > 0) {
      collected.push(...info.questions);
    }
  }

  if (turnEnd === messages.length && liveToolCalls && liveToolCalls.length > 0) {
    for (const tc of liveToolCalls) {
      const info = parseAskQuestionToolPayload(tc);
      if (info && info.questions.length > 0) {
        collected.push(...info.questions);
      }
    }
  }

  return collected;
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeHeadingLine(line: string): string {
  return normalizeText(
    line
      .trim()
      .replace(/^#+\s*/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/^\*\*(.+)\*\*$/, "$1")
      .replace(/^__(.+)__$/, "$1"),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips duplicated question prompts and `[1]` / `[2]` option lists from an
 * assistant message when `QuestionChoiceCard` is already rendering those exact
 * questions as interactive UI.
 */
export function stripRenderedQuestionsFromContent(
  content: string,
  questions: ParsedQuestion[],
): string {
  if (questions.length === 0 || !content.trim()) return content;

  const questionNorms = new Set(questions.map((q) => normalizeText(q.question)));
  const optionNorms = new Set<string>();
  for (const q of questions) {
    for (const opt of q.options) {
      const norm = normalizeText(opt);
      if (norm) optionNorms.add(norm);
      const withoutRec = normalizeText(opt.replace("(Recommended)", ""));
      if (withoutRec) optionNorms.add(withoutRec);
    }
  }

  const lines = content.split(/\r?\n/);
  const removed = new Array<boolean>(lines.length).fill(false);

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(?:[-*]\s+)?\[\d+\]\s+(.+?)\s*$/);
    if (!m) continue;
    const optText = normalizeText(m[1]);
    const optWithoutRec = normalizeText(m[1].replace("(Recommended)", ""));
    if (optionNorms.has(optText) || optionNorms.has(optWithoutRec)) {
      removed[i] = true;
    }
  }

  const nextNonBlankIsRemoved = (startIdx: number): boolean => {
    for (let j = startIdx + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      return removed[j];
    }
    return false;
  };

  for (let i = 0; i < lines.length; i++) {
    if (removed[i] || !lines[i].trim()) continue;
    if (!nextNonBlankIsRemoved(i)) continue;

    if (questionNorms.has(normalizeHeadingLine(lines[i]))) {
      removed[i] = true;
      continue;
    }

    // Handle ACP streams where the question prompt is appended inline to the
    // end of the preceding sentence without a newline.
    for (const q of questions) {
      const qTrimmed = q.question.trim();
      if (!qTrimmed) continue;
      const suffixRe = new RegExp(
        `(?:^|\\s)(?:\\*\\*)?${escapeRegExp(qTrimmed)}(?:\\*\\*)?\\s*$`,
        "i",
      );
      if (suffixRe.test(lines[i])) {
        const trimmedLine = lines[i].replace(suffixRe, "").trimEnd();
        lines[i] = trimmedLine;
        if (!trimmedLine.trim()) {
          removed[i] = true;
        }
        break;
      }
    }
  }

  const kept = lines.filter((_, idx) => !removed[idx]);
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

interface QuestionChoiceCardProps {
  questions: ParsedQuestion[];
  disabled?: boolean;
  onSubmit: (answer: string) => void;
  /**
   * When true (e.g. Captain sessions), custom free-text answers to a single
   * question are prefixed with the question header/prompt so they remain
   * unambiguously linked to the question in the timeline.
   */
  prefixCustomAnswer?: boolean;
  sessionId?: string;
  onOpenFile?: (path: string, range?: FileOpenRange) => void;
  knownFiles?: Array<{ name: string; path: string }>;
}

export function QuestionChoiceCard({
  questions,
  disabled = false,
  onSubmit,
  prefixCustomAnswer = false,
  sessionId,
  onOpenFile,
  knownFiles,
}: QuestionChoiceCardProps) {
  const { t } = useTranslation("common");
  const [answers, setAnswers] = useState<Record<number, QuestionAnswerState>>(
    {},
  );

  const getAnswer = (idx: number): QuestionAnswerState =>
    answers[idx] ?? {
      selected: [],
      customEnabled: (questions[idx]?.options.length ?? 0) === 0,
      customText: "",
    };

  const toggleOption = (qIdx: number, opt: string, isMulti: boolean) => {
    setAnswers((prev) => {
      const cur = prev[qIdx] ?? {
        selected: [],
        customEnabled: false,
        customText: "",
      };
      if (!isMulti) {
        return {
          ...prev,
          [qIdx]: { ...cur, selected: [opt], customEnabled: false },
        };
      }
      const exists = cur.selected.includes(opt);
      return {
        ...prev,
        [qIdx]: {
          ...cur,
          selected: exists
            ? cur.selected.filter((x) => x !== opt)
            : [...cur.selected, opt],
        },
      };
    });
  };

  const toggleCustom = (qIdx: number, isMulti: boolean) => {
    setAnswers((prev) => {
      const cur = prev[qIdx] ?? {
        selected: [],
        customEnabled: false,
        customText: "",
      };
      if (!isMulti) {
        return {
          ...prev,
          [qIdx]: { ...cur, selected: [], customEnabled: true },
        };
      }
      return {
        ...prev,
        [qIdx]: { ...cur, customEnabled: !cur.customEnabled },
      };
    });
  };

  const resolveAnswerText = (qIdx: number): string => {
    const a = getAnswer(qIdx);
    const parts = [...a.selected];
    if (a.customEnabled && a.customText.trim()) {
      parts.push(a.customText.trim());
    }
    return parts.join(", ");
  };

  const answeredCount = questions.reduce(
    (count, _, idx) =>
      count + (resolveAnswerText(idx).trim().length > 0 ? 1 : 0),
    0,
  );
  const allAnswered =
    questions.length > 0 && answeredCount === questions.length;

  const handleSubmit = () => {
    if (!allAnswered || disabled) return;
    if (questions.length === 1) {
      const a = getAnswer(0);
      const isCustomOnly =
        a.selected.length === 0 &&
        a.customEnabled &&
        a.customText.trim().length > 0;
      const raw = resolveAnswerText(0);
      onSubmit(
        prefixCustomAnswer && isCustomOnly
          ? formatInlineQuestionAnswer(questions, [raw])
          : raw,
      );
      return;
    }
    const formatted = questions
      .map((q, idx) => `${idx + 1}. ${q.question}: ${resolveAnswerText(idx)}`)
      .join("\n");
    onSubmit(formatted);
  };

  return (
    <div className="rounded-xl border border-primary/30 bg-card/90 p-3.5 space-y-4 shadow-sm text-xs">
      {questions.map((q, qIdx) => {
        const state = getAnswer(qIdx);
        return (
          <div key={`${q.question}-${qIdx}`} className="space-y-2">
            {q.header && (
              <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-primary/90">
                <span>{q.header}</span>
              </div>
            )}
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-1.5 min-w-0 flex-1 font-medium text-sm text-foreground">
                <span className="inline-flex items-center h-[1.375em] shrink-0">
                  <HelpCircle className="h-4 w-4 text-primary shrink-0" />
                </span>
                <MarkdownMessage
                  content={q.question}
                  variant="compact"
                  preserveLineBreaks
                  sessionId={sessionId}
                  onOpenFile={onOpenFile}
                  knownFiles={knownFiles}
                  className="flex-1 min-w-0 text-sm text-foreground"
                />
              </div>
              {q.options.length > 0 && (
                <span className="text-[11px] text-muted-foreground shrink-0 mt-0.5">
                  {q.isMultiSelect
                    ? t("questionCard.selectMultiple")
                    : t("questionCard.selectOne")}
                </span>
              )}
            </div>

            <div className="space-y-1.5">
              {q.options.map((opt) => {
                const isSelected = state.selected.includes(opt);
                const {
                  label: cleanLabel,
                  description: optionDescription,
                  isRecommended,
                } = splitOptionForDisplay(opt);

                return (
                  <div
                    key={opt}
                    role="button"
                    tabIndex={disabled ? -1 : 0}
                    aria-disabled={disabled || undefined}
                    aria-pressed={isSelected}
                    onClick={(e) => {
                      if (disabled) return;
                      if (
                        e.target instanceof HTMLElement &&
                        e.target.closest("a, button")
                      ) {
                        return;
                      }
                      toggleOption(qIdx, opt, q.isMultiSelect);
                    }}
                    onKeyDown={(e) => {
                      if (disabled) return;
                      if (
                        e.target instanceof HTMLElement &&
                        e.target.closest("a, button")
                      ) {
                        return;
                      }
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggleOption(qIdx, opt, q.isMultiSelect);
                      }
                    }}
                    className={cn(
                      "w-full flex items-start justify-between gap-2 px-3 py-2 rounded-lg border text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      disabled ? "opacity-50 pointer-events-none" : "cursor-pointer",
                      isSelected
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border/70 bg-background/60 hover:bg-accent/50 text-foreground/90",
                    )}
                  >
                    <span className="flex items-start gap-2 min-w-0 flex-1">
                      <span className="inline-flex items-center h-[1.375em] shrink-0">
                        {q.isMultiSelect ? (
                          isSelected ? (
                            <CheckSquare className="h-4 w-4 text-primary shrink-0" />
                          ) : (
                            <Square className="h-4 w-4 text-muted-foreground shrink-0" />
                          )
                        ) : isSelected ? (
                          <Dot className="h-4 w-4 text-primary shrink-0 scale-150" />
                        ) : (
                          <Circle className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                        <MarkdownMessage
                          content={cleanLabel || opt}
                          variant="inline"
                          stopLinkPropagation
                          sessionId={sessionId}
                          onOpenFile={onOpenFile}
                          knownFiles={knownFiles}
                          className="min-w-0 leading-snug"
                        />
                        {optionDescription && (
                          <MarkdownMessage
                            content={optionDescription}
                            variant="inline"
                            stopLinkPropagation
                            sessionId={sessionId}
                            onOpenFile={onOpenFile}
                            knownFiles={knownFiles}
                            className="min-w-0 text-[11px] leading-snug text-muted-foreground"
                          />
                        )}
                      </span>
                    </span>
                    {isRecommended && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/15 text-primary font-medium shrink-0">
                        {t("questionCard.recommended")}
                      </span>
                    )}
                  </div>
                );
              })}

              <div
                className={cn(
                  "rounded-lg border transition-colors",
                  state.customEnabled
                    ? "border-primary bg-primary/10"
                    : "border-border/70 bg-background/60",
                )}
              >
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={state.customEnabled}
                  onClick={() => toggleCustom(qIdx, q.isMultiSelect)}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-accent/40 rounded-lg cursor-pointer"
                >
                  {q.isMultiSelect ? (
                    state.customEnabled ? (
                      <CheckSquare className="h-4 w-4 text-primary shrink-0" />
                    ) : (
                      <Square className="h-4 w-4 text-muted-foreground shrink-0" />
                    )
                  ) : state.customEnabled ? (
                    <Dot className="h-4 w-4 text-primary shrink-0 scale-150" />
                  ) : (
                    <Circle className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  )}
                  <span className="font-medium">{t("questionCard.customAnswer")}</span>
                </button>

                {state.customEnabled && (
                  <div className="px-3 pb-2.5">
                    <input
                      type="text"
                      aria-label={t("questionCard.customAnswerAria", {
                        question: stripMarkdown(q.question) || q.question,
                      })}
                      placeholder={t("questionCard.customAnswerPlaceholder")}
                      value={state.customText}
                      disabled={disabled}
                      onChange={(e) =>
                        setAnswers((prev) => ({
                          ...prev,
                          [qIdx]: {
                            ...getAnswer(qIdx),
                            customEnabled: true,
                            customText: e.target.value,
                          },
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && allAnswered) {
                          e.preventDefault();
                          handleSubmit();
                        }
                      }}
                      className="w-full px-2.5 py-1.5 rounded border border-border bg-background text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })}

      <div className="flex items-center justify-between gap-2 pt-1">
        {questions.length > 1 && (
          <span
            data-testid="question-card-progress"
            className="text-[10.5px] text-muted-foreground tabular-nums"
          >
            {allAnswered
              ? t("questionCard.allAnswered")
              : t("questionCard.progress", {
                  answered: answeredCount,
                  total: questions.length,
                })}
          </span>
        )}
        <Button
          type="button"
          size="xs"
          disabled={!allAnswered || disabled}
          onClick={handleSubmit}
        >
          {allAnswered ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Send className="h-3.5 w-3.5" />
          )}
          {t("questionCard.submitAnswer")}
        </Button>
      </div>
    </div>
  );
}

export interface MatchedQuestionAnswer {
  question: ParsedQuestion;
  selectedOptions: string[];
  customAnswer: string | null;
  rawAnswer: string;
}

function normalizeOptionForMatch(value: string): string {
  return normalizeText(value.replace(/\(recommended\)/gi, ""));
}

function stripQuestionPrefix(question: ParsedQuestion, rawAnswer: string): {
  stripped: string;
  matchedPrefix: boolean;
} {
  const trimmed = rawAnswer.trim();
  if (!trimmed) return { stripped: "", matchedPrefix: false };
  const prefixes: string[] = [];
  if (question.header?.trim()) {
    prefixes.push(question.header.trim());
  }
  const plainQ = stripMarkdown(question.question).trim();
  if (plainQ) prefixes.push(plainQ);
  if (question.question.trim() && question.question.trim() !== plainQ) {
    prefixes.push(question.question.trim());
  }
  for (const prefix of prefixes) {
    const re = new RegExp(
      `^(?:\\[?Re:\\s*)?${escapeRegExp(prefix)}\\]?\\s*(?::|—|–|-)\\s*`,
      "i",
    );
    if (re.test(trimmed)) {
      return {
        stripped: trimmed.replace(re, "").trim(),
        matchedPrefix: true,
      };
    }
  }
  return { stripped: trimmed, matchedPrefix: false };
}

/**
 * Formats a clean reply string when the user answers a historical/inline
 * `captain_ask_user` question card (referencing the question header or prompt
 * + the selected option or custom reply).
 */
export function formatInlineQuestionAnswer(
  questions: ParsedQuestion[],
  answers: string[],
): string {
  if (questions.length === 1) {
    const q = questions[0];
    const raw = (answers[0] ?? "").trim();
    const clean = raw.replace(/\(recommended\)/gi, "").trim() || raw;
    const label =
      q.header?.trim() || stripMarkdown(q.question).trim() || q.question.trim();
    return label ? `${label}: ${clean}` : clean;
  }
  return questions
    .map((q, idx) => {
      const raw = (answers[idx] ?? "").trim();
      const clean = raw.replace(/\(recommended\)/gi, "").trim() || raw;
      const label =
        q.header?.trim() || stripMarkdown(q.question).trim() || q.question.trim();
      return `${idx + 1}. ${label}: ${clean}`;
    })
    .join("\n");
}

/**
 * Returns true if `rawReply` clearly answers `questions` — either by matching
 * at least one option or by explicitly referencing the question header/prompt.
 */
export function doesUserReplyAnswerQuestions(
  questions: ParsedQuestion[],
  rawReply: string,
): boolean {
  const trimmed = rawReply.trim();
  if (!trimmed || questions.length === 0) return false;

  const matched = matchAnsweredQuestions(questions, trimmed);
  if (matched.some((m) => m.selectedOptions.length > 0)) {
    return true;
  }

  for (const q of questions) {
    const { stripped, matchedPrefix } = stripQuestionPrefix(q, trimmed);
    if (matchedPrefix && stripped.length > 0) {
      return true;
    }
  }

  if (questions.length > 1) {
    const numberedLine = /^\s*1\.\s+(.+?):/m;
    if (numberedLine.test(trimmed)) {
      return true;
    }
  }

  return false;
}

function matchSingleQuestionAnswer(
  question: ParsedQuestion,
  rawAnswer: string,
): MatchedQuestionAnswer {
  const { stripped: trimmed } = stripQuestionPrefix(question, rawAnswer);
  if (!trimmed) {
    return { question, selectedOptions: [], customAnswer: null, rawAnswer: trimmed };
  }

  const normAnswer = normalizeText(trimmed);
  const normAnswerNoRec = normalizeOptionForMatch(trimmed);

  // 1. Direct single-option match
  for (const opt of question.options) {
    if (
      normalizeText(opt) === normAnswer ||
      normalizeOptionForMatch(opt) === normAnswerNoRec
    ) {
      return {
        question,
        selectedOptions: [opt],
        customAnswer: null,
        rawAnswer: trimmed,
      };
    }
  }

  // 2. Multi-select (or combined options + custom text) matching longest options first
  const selectedOptions: string[] = [];
  let remaining = trimmed;
  const sortedOptions = [...question.options].sort((a, b) => b.length - a.length);
  for (const opt of sortedOptions) {
    const cleanOpt = opt.replace(/\(recommended\)/gi, "").trim();
    const candidates = [opt.trim(), cleanOpt].filter(Boolean);
    for (const candidate of candidates) {
      const re = new RegExp(
        `(^|,\\s*)${escapeRegExp(candidate)}(?=,\\s*|$)`,
        "i",
      );
      if (re.test(remaining)) {
        selectedOptions.push(opt);
        remaining = remaining
          .replace(re, (_m, lead: string) => (lead ? "" : ""))
          .replace(/^\s*,\s*|\s*,\s*$/g, "")
          .replace(/,\s*,/g, ",")
          .trim();
        break;
      }
    }
  }

  if (selectedOptions.length > 0) {
    // Preserve original option order
    const orderedSelected = question.options.filter((o) =>
      selectedOptions.includes(o),
    );
    return {
      question,
      selectedOptions: orderedSelected,
      customAnswer: remaining || null,
      rawAnswer: trimmed,
    };
  }

  return {
    question,
    selectedOptions: [],
    customAnswer: trimmed,
    rawAnswer: trimmed,
  };
}

export function matchAnsweredQuestions(
  questions: ParsedQuestion[],
  answerContent: string,
): MatchedQuestionAnswer[] {
  const trimmed = answerContent.trim();
  if (questions.length === 0) return [];
  if (questions.length === 1) {
    return [matchSingleQuestionAnswer(questions[0], trimmed)];
  }

  // Parse numbered multi-question format: "1. Question text: Answer text"
  const byNumber = new Map<number, string>();
  const lines = trimmed.split(/\r?\n/);
  let currentNum: number | null = null;
  for (const line of lines) {
    const numbered = line.match(/^\s*(\d+)\.\s+(.+)$/);
    if (numbered) {
      const num = Number.parseInt(numbered[1], 10);
      if (num >= 1 && num <= questions.length) {
        const rest = numbered[2];
        const q = questions[num - 1];
        const qPrefix = `${q.question}:`;
        let ans = "";
        if (rest.toLowerCase().startsWith(qPrefix.toLowerCase())) {
          ans = rest.slice(qPrefix.length).trim();
        } else {
          const colonIdx = rest.indexOf(":");
          ans = colonIdx >= 0 ? rest.slice(colonIdx + 1).trim() : rest.trim();
        }
        byNumber.set(num, ans);
        currentNum = num;
        continue;
      }
    }
    if (currentNum !== null && line.trim()) {
      byNumber.set(currentNum, `${byNumber.get(currentNum) ?? ""}\n${line.trim()}`.trim());
    }
  }

  if (byNumber.size > 0) {
    return questions.map((q, idx) =>
      matchSingleQuestionAnswer(q, byNumber.get(idx + 1) ?? ""),
    );
  }

  // Fallback: unformatted reply to a multi-question prompt
  return questions.map((q, idx) =>
    matchSingleQuestionAnswer(q, idx === 0 ? trimmed : ""),
  );
}

interface AnsweredQuestionCardProps {
  questions: ParsedQuestion[];
  answerContent: string;
  sessionId?: string;
  onOpenFile?: (path: string, range?: FileOpenRange) => void;
  knownFiles?: Array<{ name: string; path: string }>;
  /** Render free-form custom answers as markdown (agent-authored answers only). */
  renderMarkdown?: boolean;
}

export function AnsweredQuestionCard({
  questions,
  answerContent,
  sessionId,
  onOpenFile,
  knownFiles,
  renderMarkdown = false,
}: AnsweredQuestionCardProps) {
  const { t } = useTranslation("common");
  const [showAllOptions, setShowAllOptions] = useState(false);
  const matched = matchAnsweredQuestions(questions, answerContent);

  const totalOptions = questions.reduce((sum, q) => sum + q.options.length, 0);
  const selectedTotal = matched.reduce(
    (sum, m) => sum + m.selectedOptions.length,
    0,
  );
  const hasHiddenOptions = totalOptions > selectedTotal;

  return (
    <div
      data-testid="answered-question-card"
      className="w-full rounded-xl border border-border/80 bg-card/85 p-3.5 space-y-3 shadow-sm text-xs"
    >
      {matched.map((entry, qIdx) => {
        const { question: q, selectedOptions, customAnswer } = entry;
        const optionsToRender = showAllOptions ? q.options : selectedOptions;

        return (
          <div key={`${q.question}-${qIdx}`} className="space-y-2">
            {q.header && (
              <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-primary/90">
                <span>{q.header}</span>
              </div>
            )}
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-1.5 min-w-0 flex-1 font-medium text-sm text-foreground">
                <span className="inline-flex items-center h-[1.375em] shrink-0">
                  <HelpCircle className="h-4 w-4 text-primary shrink-0" />
                </span>
                <MarkdownMessage
                  content={q.question}
                  variant="compact"
                  preserveLineBreaks
                  sessionId={sessionId}
                  onOpenFile={onOpenFile}
                  knownFiles={knownFiles}
                  className="flex-1 min-w-0 text-sm text-foreground"
                />
              </div>
              {qIdx === 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full border border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium shrink-0">
                  <Check className="h-3 w-3" />
                  {t("questionCard.answered")}
                </span>
              )}
            </div>

            <div className="space-y-1.5">
              {optionsToRender.map((opt) => {
                const isSelected = selectedOptions.includes(opt);
                const {
                  label: cleanLabel,
                  description: optionDescription,
                  isRecommended,
                } = splitOptionForDisplay(opt);

                return (
                  <div
                    key={opt}
                    className={cn(
                      "w-full flex items-start justify-between gap-2 px-3 py-2 rounded-lg border text-left",
                      isSelected
                        ? "border-primary/50 bg-primary/10 text-foreground"
                        : "border-border/50 bg-background/40 text-muted-foreground opacity-70",
                    )}
                  >
                    <span className="flex items-start gap-2 min-w-0 flex-1">
                      <span className="inline-flex items-center h-[1.375em] shrink-0">
                        {q.isMultiSelect ? (
                          isSelected ? (
                            <CheckSquare className="h-4 w-4 text-primary shrink-0" />
                          ) : (
                            <Square className="h-4 w-4 text-muted-foreground shrink-0" />
                          )
                        ) : isSelected ? (
                          <Check className="h-4 w-4 text-primary shrink-0" />
                        ) : (
                          <Circle className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                        <MarkdownMessage
                          content={cleanLabel || opt}
                          variant="inline"
                          sessionId={sessionId}
                          onOpenFile={onOpenFile}
                          knownFiles={knownFiles}
                          className="min-w-0 leading-snug"
                        />
                        {optionDescription && (
                          <MarkdownMessage
                            content={optionDescription}
                            variant="inline"
                            sessionId={sessionId}
                            onOpenFile={onOpenFile}
                            knownFiles={knownFiles}
                            className="min-w-0 text-[11px] leading-snug text-muted-foreground"
                          />
                        )}
                      </span>
                    </span>
                    {isRecommended && (
                      <span
                        className={cn(
                          "text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0",
                          isSelected
                            ? "bg-primary/15 text-primary"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {t("questionCard.recommended")}
                      </span>
                    )}
                  </div>
                );
              })}

              {customAnswer && (
                <div
                  className={cn(
                    "w-full flex justify-between gap-2 px-3 py-2 rounded-lg border border-primary/50 bg-primary/10 text-foreground text-left",
                    renderMarkdown ? "items-start" : "items-center",
                  )}
                >
                  <span
                    className={cn(
                      "flex gap-2 min-w-0",
                      renderMarkdown ? "items-start" : "items-center",
                    )}
                  >
                    <Check className="h-4 w-4 text-primary shrink-0" />
                    {renderMarkdown ? (
                      <MarkdownMessage
                        content={customAnswer}
                        variant="compact"
                        sessionId={sessionId}
                        onOpenFile={onOpenFile}
                        knownFiles={knownFiles}
                        className="min-w-0 flex-1 text-xs text-foreground"
                      />
                    ) : (
                      <span className="break-words whitespace-pre-wrap">
                        {customAnswer}
                      </span>
                    )}
                  </span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium shrink-0">
                    {t("questionCard.custom")}
                  </span>
                </div>
              )}
            </div>
          </div>
        );
      })}

      {hasHiddenOptions && (
        <div className="flex justify-end pt-0.5">
          <button
            type="button"
            onClick={() => setShowAllOptions((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            {showAllOptions ? (
              <>
                <ChevronUp className="h-3 w-3" />
                {t("questionCard.hideOtherOptions")}
              </>
            ) : (
              <>
                <ChevronDown className="h-3 w-3" />
                {t("questionCard.showAllOptions", { count: totalOptions })}
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

interface InlineQuestionCardProps {
  questions: ParsedQuestion[];
  disabled?: boolean;
  onSubmit: (answer: string) => void;
  sessionId?: string;
  onOpenFile?: (path: string, range?: FileOpenRange) => void;
  knownFiles?: Array<{ name: string; path: string }>;
}

/**
 * Inline interactive question card rendered directly in the chat timeline for
 * historical/unanswered `captain_ask_user` / `ask_question` messages (e.g. when
 * the user sent an unrelated message or an image attachment before answering).
 *
 * - Single-question single-select: clicking an option dispatches the answer
 *   immediately (1-click reply) referencing the question header + option label.
 * - Multi-select or multi-question: allows toggling options and submitting.
 * - Always provides a Custom answer input for free-text replies.
 */
export function InlineQuestionCard({
  questions,
  disabled = false,
  onSubmit,
  sessionId,
  onOpenFile,
  knownFiles,
}: InlineQuestionCardProps) {
  const { t } = useTranslation("common");
  const isSingleQuickSelect =
    questions.length === 1 &&
    !questions[0].isMultiSelect &&
    questions[0].options.length > 0;

  const [answers, setAnswers] = useState<Record<number, QuestionAnswerState>>(
    {},
  );

  const getAnswer = (idx: number): QuestionAnswerState =>
    answers[idx] ?? {
      selected: [],
      customEnabled: (questions[idx]?.options.length ?? 0) === 0,
      customText: "",
    };

  const toggleOption = (qIdx: number, opt: string, isMulti: boolean) => {
    if (disabled) return;
    if (isSingleQuickSelect) {
      onSubmit(formatInlineQuestionAnswer(questions, [opt]));
      return;
    }
    setAnswers((prev) => {
      const cur = prev[qIdx] ?? {
        selected: [],
        customEnabled: false,
        customText: "",
      };
      if (!isMulti) {
        return {
          ...prev,
          [qIdx]: { ...cur, selected: [opt], customEnabled: false },
        };
      }
      const exists = cur.selected.includes(opt);
      return {
        ...prev,
        [qIdx]: {
          ...cur,
          selected: exists
            ? cur.selected.filter((x) => x !== opt)
            : [...cur.selected, opt],
        },
      };
    });
  };

  const toggleCustom = (qIdx: number, isMulti: boolean) => {
    setAnswers((prev) => {
      const cur = prev[qIdx] ?? {
        selected: [],
        customEnabled: false,
        customText: "",
      };
      if (!isMulti) {
        return {
          ...prev,
          [qIdx]: { ...cur, selected: [], customEnabled: !cur.customEnabled },
        };
      }
      return {
        ...prev,
        [qIdx]: { ...cur, customEnabled: !cur.customEnabled },
      };
    });
  };

  const resolveAnswerText = (qIdx: number): string => {
    const a = getAnswer(qIdx);
    const parts = [...a.selected];
    if (a.customEnabled && a.customText.trim()) {
      parts.push(a.customText.trim());
    }
    return parts.join(", ");
  };

  const allAnswered =
    questions.length > 0 &&
    questions.every((_, idx) => resolveAnswerText(idx).trim().length > 0);

  const handleSubmit = () => {
    if (!allAnswered || disabled) return;
    const perQuestion = questions.map((_, idx) => resolveAnswerText(idx));
    onSubmit(formatInlineQuestionAnswer(questions, perQuestion));
  };

  const showSubmitFooter =
    !isSingleQuickSelect || getAnswer(0).customEnabled;

  return (
    <div
      data-testid="inline-question-card"
      className="w-full rounded-xl border border-amber-500/35 bg-card/90 p-3.5 space-y-3 shadow-sm text-xs"
    >
      {questions.map((q, qIdx) => {
        const state = getAnswer(qIdx);
        return (
          <div key={`${q.question}-${qIdx}`} className="space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="space-y-1 min-w-0 flex-1">
                {q.header && (
                  <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-primary/90">
                    <span>{q.header}</span>
                  </div>
                )}
                <div className="flex items-start gap-1.5 min-w-0 font-medium text-sm text-foreground">
                  <span className="inline-flex items-center h-[1.375em] shrink-0">
                    <HelpCircle className="h-4 w-4 text-amber-500 shrink-0" />
                  </span>
                  <MarkdownMessage
                    content={q.question}
                    variant="compact"
                    preserveLineBreaks
                    sessionId={sessionId}
                    onOpenFile={onOpenFile}
                    knownFiles={knownFiles}
                    className="flex-1 min-w-0 text-sm text-foreground"
                  />
                </div>
              </div>
              {qIdx === 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full border border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium shrink-0">
                  {t("questionCard.unanswered")}
                </span>
              )}
            </div>

            <div className="space-y-1.5">
              {q.options.map((opt) => {
                const isSelected = state.selected.includes(opt);
                const {
                  label: cleanLabel,
                  description: optionDescription,
                  isRecommended,
                } = splitOptionForDisplay(opt);

                return (
                  <div
                    key={opt}
                    role="button"
                    tabIndex={disabled ? -1 : 0}
                    aria-disabled={disabled || undefined}
                    aria-pressed={isSingleQuickSelect ? undefined : isSelected}
                    onClick={(e) => {
                      if (disabled) return;
                      if (
                        e.target instanceof HTMLElement &&
                        e.target.closest("a, button")
                      ) {
                        return;
                      }
                      toggleOption(qIdx, opt, q.isMultiSelect);
                    }}
                    onKeyDown={(e) => {
                      if (disabled) return;
                      if (
                        e.target instanceof HTMLElement &&
                        e.target.closest("a, button")
                      ) {
                        return;
                      }
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggleOption(qIdx, opt, q.isMultiSelect);
                      }
                    }}
                    className={cn(
                      "w-full flex items-start justify-between gap-2 px-3 py-2 rounded-lg border text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      disabled ? "opacity-50 pointer-events-none" : "cursor-pointer",
                      isSelected
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border/70 bg-background/60 hover:border-primary/50 hover:bg-accent/50 text-foreground/90",
                    )}
                  >
                    <span className="flex items-start gap-2 min-w-0 flex-1">
                      <span className="inline-flex items-center h-[1.375em] shrink-0">
                        {q.isMultiSelect ? (
                          isSelected ? (
                            <CheckSquare className="h-4 w-4 text-primary shrink-0" />
                          ) : (
                            <Square className="h-4 w-4 text-muted-foreground shrink-0" />
                          )
                        ) : isSelected ? (
                          <Dot className="h-4 w-4 text-primary shrink-0 scale-150" />
                        ) : (
                          <Circle className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                        <MarkdownMessage
                          content={cleanLabel || opt}
                          variant="inline"
                          stopLinkPropagation
                          sessionId={sessionId}
                          onOpenFile={onOpenFile}
                          knownFiles={knownFiles}
                          className="min-w-0 leading-snug"
                        />
                        {optionDescription && (
                          <MarkdownMessage
                            content={optionDescription}
                            variant="inline"
                            stopLinkPropagation
                            sessionId={sessionId}
                            onOpenFile={onOpenFile}
                            knownFiles={knownFiles}
                            className="min-w-0 text-[11px] leading-snug text-muted-foreground"
                          />
                        )}
                      </span>
                    </span>
                    {isRecommended && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/15 text-primary font-medium shrink-0">
                        {t("questionCard.recommended")}
                      </span>
                    )}
                  </div>
                );
              })}

              <div
                className={cn(
                  "rounded-lg border transition-colors",
                  state.customEnabled
                    ? "border-primary bg-primary/10"
                    : "border-border/70 bg-background/60",
                )}
              >
                {q.options.length > 0 && (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={state.customEnabled}
                    onClick={() => toggleCustom(qIdx, q.isMultiSelect)}
                    className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-accent/40 rounded-lg cursor-pointer"
                  >
                    {q.isMultiSelect ? (
                      state.customEnabled ? (
                        <CheckSquare className="h-4 w-4 text-primary shrink-0" />
                      ) : (
                        <Square className="h-4 w-4 text-muted-foreground shrink-0" />
                      )
                    ) : state.customEnabled ? (
                      <Dot className="h-4 w-4 text-primary shrink-0 scale-150" />
                    ) : (
                      <Circle className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    )}
                    <span className="font-medium">{t("questionCard.customAnswer")}</span>
                  </button>
                )}

                {state.customEnabled && (
                  <div className={q.options.length > 0 ? "px-3 pb-2.5" : "p-2.5"}>
                    <input
                      type="text"
                      aria-label={t("questionCard.customAnswerAria", {
                        question: stripMarkdown(q.question) || q.question,
                      })}
                      placeholder={t("questionCard.replyPlaceholder")}
                      value={state.customText}
                      disabled={disabled}
                      onChange={(e) =>
                        setAnswers((prev) => ({
                          ...prev,
                          [qIdx]: {
                            ...getAnswer(qIdx),
                            customEnabled: true,
                            customText: e.target.value,
                          },
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && allAnswered) {
                          e.preventDefault();
                          handleSubmit();
                        }
                      }}
                      className="w-full px-2.5 py-1.5 rounded border border-border bg-background text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })}

      {showSubmitFooter && (
        <div className="flex justify-end pt-1">
          <Button
            type="button"
            size="xs"
            disabled={!allAnswered || disabled}
            onClick={handleSubmit}
          >
            {allAnswered ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            {t("questionCard.sendAnswer")}
          </Button>
        </div>
      )}
    </div>
  );
}
