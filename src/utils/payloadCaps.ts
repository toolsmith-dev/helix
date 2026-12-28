import type {
  AcpConsoleEntry,
  AcpLogEntry,
  AcpSubagentState,
  ToolCallState,
} from "../types";

export const MAX_LIVE_TOOL_FIELD_CHARS = 64 * 1024;
export const MAX_LIVE_SUBAGENT_FIELD_CHARS = 64 * 1024;
export const MAX_CONSOLE_ENTRY_TEXT_CHARS = 64 * 1024;
export const MAX_ACP_LOG_RAW_CHARS = 16 * 1024;
export const MAX_ACP_LOG_SUMMARY_CHARS = 16 * 1024;
export const MAX_SESSION_CONSOLE_ENTRIES = 500;
export const MAX_SESSION_ACP_LOGS = 200;
export const MAX_WORKER_STREAM_TEXT_CHARS = 64 * 1024;

export const LIVE_TOOL_TRUNCATED_SUFFIX = "\n... [truncated]";
export const LIVE_TOOL_TRUNCATED_PREFIX = "... [truncated]\n";
export const CONSOLE_TRUNCATED_PREFIX = "... [truncated]\n";
export const ACP_LOG_TRUNCATED_SUFFIX = "\n... [truncated]";

/** Head-preserving cap that never splits a UTF-16 surrogate pair. */
export function truncateTextHead(
  value: string,
  maxChars: number,
  suffix: string,
): string {
  if (value.length <= maxChars) return value;
  const budget = Math.max(0, maxChars - suffix.length);
  if (budget <= 0) return suffix.slice(0, maxChars);
  let end = budget;
  if (end > 0 && end < value.length) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${value.slice(0, end)}${suffix}`;
}

/** Tail-preserving cap that never splits a UTF-16 surrogate pair. */
export function truncateTextTail(
  value: string,
  maxChars: number,
  prefix: string,
): string {
  if (value.length <= maxChars) return value;
  const budget = Math.max(0, maxChars - prefix.length);
  if (budget <= 0) return prefix.slice(0, maxChars);
  let start = value.length - budget;
  if (start > 0 && start < value.length) {
    const code = value.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return `${prefix}${value.slice(start)}`;
}

export function capLiveToolFieldHead(value?: string): string | undefined {
  if (value === undefined || value.length <= MAX_LIVE_TOOL_FIELD_CHARS) {
    return value;
  }
  return truncateTextHead(
    value,
    MAX_LIVE_TOOL_FIELD_CHARS,
    LIVE_TOOL_TRUNCATED_SUFFIX,
  );
}

export function capLiveToolFieldTail(value?: string): string | undefined {
  if (value === undefined || value.length <= MAX_LIVE_TOOL_FIELD_CHARS) {
    return value;
  }
  return truncateTextTail(
    value,
    MAX_LIVE_TOOL_FIELD_CHARS,
    LIVE_TOOL_TRUNCATED_PREFIX,
  );
}

export function capLiveSubagentState(
  subagent: AcpSubagentState,
): AcpSubagentState {
  const title = capLiveToolFieldHead(subagent.title);
  const description = capLiveToolFieldHead(subagent.description);
  const stopReason = capLiveToolFieldHead(subagent.stopReason);
  const error = capLiveToolFieldHead(subagent.error);
  const cwd = capLiveToolFieldHead(subagent.cwd);
  const prompt = capLiveToolFieldHead(subagent.prompt);
  const output = capLiveToolFieldTail(subagent.output);
  if (
    title === subagent.title &&
    description === subagent.description &&
    stopReason === subagent.stopReason &&
    error === subagent.error &&
    cwd === subagent.cwd &&
    prompt === subagent.prompt &&
    output === subagent.output
  ) {
    return subagent;
  }
  return {
    ...subagent,
    title,
    description,
    stopReason,
    error,
    cwd,
    prompt,
    output,
  };
}

export function normalizeLiveSubagents(
  subagents: readonly AcpSubagentState[],
): AcpSubagentState[] {
  return subagents.map((subagent) => capLiveSubagentState(subagent));
}

export function capLiveToolCall(tc: ToolCallState): ToolCallState {
  const title = capLiveToolFieldHead(tc.title) ?? tc.title;
  const name = capLiveToolFieldHead(tc.name);
  const command = capLiveToolFieldHead(tc.command);
  const output = capLiveToolFieldTail(tc.output);
  if (
    title === tc.title &&
    name === tc.name &&
    command === tc.command &&
    output === tc.output
  ) {
    return tc;
  }
  return {
    ...tc,
    title,
    name,
    command,
    output,
  };
}

export function capConsoleEntryText(
  text: string,
  maxChars = MAX_CONSOLE_ENTRY_TEXT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  return truncateTextTail(text, maxChars, CONSOLE_TRUNCATED_PREFIX);
}

export function capConsoleEntry(entry: AcpConsoleEntry): AcpConsoleEntry {
  const text = capConsoleEntryText(entry.text);
  return text === entry.text ? entry : { ...entry, text };
}

export function capAcpLogEntry(entry: AcpLogEntry): AcpLogEntry {
  const raw = truncateTextHead(
    entry.raw,
    MAX_ACP_LOG_RAW_CHARS,
    ACP_LOG_TRUNCATED_SUFFIX,
  );
  const summary = truncateTextHead(
    entry.summary,
    MAX_ACP_LOG_SUMMARY_CHARS,
    ACP_LOG_TRUNCATED_SUFFIX,
  );
  return raw === entry.raw && summary === entry.summary
    ? entry
    : { ...entry, raw, summary };
}

export function normalizeConsoleEntries(
  entries: readonly AcpConsoleEntry[],
): AcpConsoleEntry[] {
  return entries
    .slice(-MAX_SESSION_CONSOLE_ENTRIES)
    .map((entry) => capConsoleEntry(entry));
}

export function normalizeAcpLogEntries(
  entries: readonly AcpLogEntry[],
): AcpLogEntry[] {
  return entries
    .slice(-MAX_SESSION_ACP_LOGS)
    .map((entry) => capAcpLogEntry(entry));
}

export function appendAcpLogEntry(
  prev: AcpLogEntry[],
  next: AcpLogEntry,
  maxEntries = MAX_SESSION_ACP_LOGS,
): AcpLogEntry[] {
  return [...prev.slice(-(maxEntries - 1)), capAcpLogEntry(next)];
}
