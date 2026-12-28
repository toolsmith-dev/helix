import { describe, expect, it } from "vitest";
import type {
  AcpConsoleEntry,
  AcpLogEntry,
  AcpSubagentState,
  ToolCallState,
} from "../types";
import {
  ACP_LOG_TRUNCATED_SUFFIX,
  appendAcpLogEntry,
  capAcpLogEntry,
  capConsoleEntryText,
  capLiveSubagentState,
  capLiveToolCall,
  capLiveToolFieldHead,
  capLiveToolFieldTail,
  CONSOLE_TRUNCATED_PREFIX,
  LIVE_TOOL_TRUNCATED_PREFIX,
  LIVE_TOOL_TRUNCATED_SUFFIX,
  MAX_ACP_LOG_RAW_CHARS,
  MAX_ACP_LOG_SUMMARY_CHARS,
  MAX_CONSOLE_ENTRY_TEXT_CHARS,
  MAX_LIVE_SUBAGENT_FIELD_CHARS,
  MAX_LIVE_TOOL_FIELD_CHARS,
  MAX_SESSION_ACP_LOGS,
  MAX_SESSION_CONSOLE_ENTRIES,
  normalizeAcpLogEntries,
  normalizeConsoleEntries,
  normalizeLiveSubagents,
} from "./payloadCaps";

const makeConsoleEntry = (text: string): AcpConsoleEntry => ({
  sessionId: "s1",
  timestamp: "2026-12-28T18:00:00Z",
  source: "info",
  text,
});

const makeLogEntry = (index: number, raw?: string): AcpLogEntry => ({
  sessionId: "s1",
  timestamp: "2026-12-28T18:00:00Z",
  direction: "in",
  summary: `summary-${index}`,
  raw: raw ?? `raw-${index}`,
});

describe("live payload caps", () => {
  it("keeps head for tool title/command and tail for tool output", () => {
    const tc: ToolCallState = {
      toolCallId: "tc-1",
      title: `Title ${"t".repeat(MAX_LIVE_TOOL_FIELD_CHARS + 100)}`,
      name: "run_command",
      status: "failed",
      command: `cargo test ${"c".repeat(MAX_LIVE_TOOL_FIELD_CHARS + 100)}`,
      output: `${"o".repeat(MAX_LIVE_TOOL_FIELD_CHARS + 100)}fatal: final error`,
    };

    const capped = capLiveToolCall(tc);
    expect(capped).not.toBe(tc);
    expect(capped.title.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(capped.title.startsWith("Title ")).toBe(true);
    expect(capped.title.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);
    expect(capped.command?.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(capped.command?.startsWith("cargo test ")).toBe(true);
    expect(capped.command?.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);
    expect(capped.output?.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(capped.output?.startsWith(LIVE_TOOL_TRUNCATED_PREFIX)).toBe(true);
    expect(capped.output?.endsWith("fatal: final error")).toBe(true);
  });

  it("returns the same tool call object when fields are already within budget", () => {
    const tc: ToolCallState = {
      toolCallId: "tc-small",
      title: "read file",
      status: "completed",
      output: "ok",
    };
    expect(capLiveToolCall(tc)).toBe(tc);
  });

  it("does not split UTF-16 surrogate pairs when truncating head or tail", () => {
    const headValue = `HEAD${"🚀".repeat(MAX_LIVE_TOOL_FIELD_CHARS)}`;
    const head = capLiveToolFieldHead(headValue);
    expect(head).toBeDefined();
    expect(head!.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(head!.startsWith("HEAD🚀")).toBe(true);
    expect(head!.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);
    const lastBodyCode = head!.charCodeAt(
      head!.length - LIVE_TOOL_TRUNCATED_SUFFIX.length - 1,
    );
    expect(lastBodyCode >= 0xd800 && lastBodyCode <= 0xdbff).toBe(false);

    const tailValue = `a${"🚀".repeat(MAX_LIVE_TOOL_FIELD_CHARS)}TAIL`;
    const tail = capLiveToolFieldTail(tailValue);
    expect(tail).toBeDefined();
    expect(tail!.length).toBeLessThanOrEqual(MAX_LIVE_TOOL_FIELD_CHARS);
    expect(tail!.startsWith(LIVE_TOOL_TRUNCATED_PREFIX)).toBe(true);
    expect(tail!.endsWith("TAIL")).toBe(true);
    const firstBodyCode = tail!.charCodeAt(LIVE_TOOL_TRUNCATED_PREFIX.length);
    expect(firstBodyCode >= 0xdc00 && firstBodyCode <= 0xdfff).toBe(false);
  });

  it("caps console text from the tail and respects surrogate boundaries", () => {
    const text = `${"a".repeat(MAX_CONSOLE_ENTRY_TEXT_CHARS)}🚀TAIL`;
    const capped = capConsoleEntryText(text);
    expect(capped.length).toBeLessThanOrEqual(MAX_CONSOLE_ENTRY_TEXT_CHARS);
    expect(capped.startsWith(CONSOLE_TRUNCATED_PREFIX)).toBe(true);
    expect(capped.endsWith("🚀TAIL")).toBe(true);
    expect(
      capConsoleEntryText("short text"),
    ).toBe("short text");
  });

  it("treats a backend-capped ACP log raw as a fixed point", () => {
    const backendCapped = `${"x".repeat(
      MAX_ACP_LOG_RAW_CHARS - ACP_LOG_TRUNCATED_SUFFIX.length,
    )}${ACP_LOG_TRUNCATED_SUFFIX}`;
    const entry = makeLogEntry(1, backendCapped);
    expect(backendCapped.length).toBe(MAX_ACP_LOG_RAW_CHARS);
    expect(capAcpLogEntry(entry)).toBe(entry);
    expect(normalizeAcpLogEntries([entry])[0]).toBe(entry);
    expect(
      capAcpLogEntry(capAcpLogEntry(entry)).raw,
    ).toBe(backendCapped);
  });

  it("caps ACP log summary from the head and is idempotent", () => {
    const entry: AcpLogEntry = {
      ...makeLogEntry(2),
      summary: `ERROR-START ${"e".repeat(MAX_ACP_LOG_SUMMARY_CHARS + 128)}`,
    };
    const capped = capAcpLogEntry(entry);
    expect(capped).not.toBe(entry);
    expect(capped.summary.length).toBeLessThanOrEqual(
      MAX_ACP_LOG_SUMMARY_CHARS,
    );
    expect(capped.summary.startsWith("ERROR-START ")).toBe(true);
    expect(capped.summary.endsWith(ACP_LOG_TRUNCATED_SUFFIX)).toBe(true);
    expect(capAcpLogEntry(capped)).toBe(capped);
  });

  it("caps ACP log raw from the head and trims hydrated logs to the last 200", () => {
    const logs = Array.from({ length: MAX_SESSION_ACP_LOGS + 5 }, (_, i) =>
      makeLogEntry(i, i === MAX_SESSION_ACP_LOGS + 4
        ? "r".repeat(MAX_ACP_LOG_RAW_CHARS + 512)
        : undefined),
    );
    const normalized = normalizeAcpLogEntries(logs);
    expect(normalized).toHaveLength(MAX_SESSION_ACP_LOGS);
    expect(normalized[0].summary).toBe("summary-5");
    const last = normalized[normalized.length - 1];
    expect(last.raw.length).toBeLessThanOrEqual(MAX_ACP_LOG_RAW_CHARS);
    expect(last.raw.endsWith(ACP_LOG_TRUNCATED_SUFFIX)).toBe(true);

    expect(capAcpLogEntry(makeLogEntry(0)).raw).toBe("raw-0");

    let appended = normalized;
    for (let i = 0; i < 3; i++) {
      appended = appendAcpLogEntry(
        appended,
        makeLogEntry(1000 + i, "q".repeat(MAX_ACP_LOG_RAW_CHARS + 10)),
      );
    }
    expect(appended).toHaveLength(MAX_SESSION_ACP_LOGS);
    expect(appended[appended.length - 1].summary).toBe("summary-1002");
    expect(appended[appended.length - 1].raw.length).toBeLessThanOrEqual(
      MAX_ACP_LOG_RAW_CHARS,
    );
  });

  it("caps subagent output from the tail and prompt/description from the head", () => {
    const subagent: AcpSubagentState = {
      sessionId: "child-1",
      status: "failed",
      title: `Title ${"t".repeat(MAX_LIVE_SUBAGENT_FIELD_CHARS + 64)}`,
      description: `Description ${"d".repeat(
        MAX_LIVE_SUBAGENT_FIELD_CHARS + 64,
      )}`,
      prompt: `Prompt ${"p".repeat(MAX_LIVE_SUBAGENT_FIELD_CHARS + 64)}`,
      output: `${"o".repeat(MAX_LIVE_SUBAGENT_FIELD_CHARS + 64)}FINAL-SUBAGENT`,
      error: `Error ${"e".repeat(MAX_LIVE_SUBAGENT_FIELD_CHARS + 64)}`,
    };

    const capped = capLiveSubagentState(subagent);
    expect(capped).not.toBe(subagent);
    expect(capped.output?.length).toBeLessThanOrEqual(
      MAX_LIVE_SUBAGENT_FIELD_CHARS,
    );
    expect(capped.output?.startsWith(LIVE_TOOL_TRUNCATED_PREFIX)).toBe(true);
    expect(capped.output?.endsWith("FINAL-SUBAGENT")).toBe(true);
    expect(capped.prompt?.length).toBeLessThanOrEqual(
      MAX_LIVE_SUBAGENT_FIELD_CHARS,
    );
    expect(capped.prompt?.startsWith("Prompt ")).toBe(true);
    expect(capped.prompt?.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);
    expect(capped.description?.startsWith("Description ")).toBe(true);
    expect(capped.description?.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);
    expect(capped.error?.endsWith(LIVE_TOOL_TRUNCATED_SUFFIX)).toBe(true);

    const small: AcpSubagentState = {
      sessionId: "child-small",
      status: "running",
      prompt: "small prompt",
      output: "small output",
    };
    expect(capLiveSubagentState(small)).toBe(small);
    expect(normalizeLiveSubagents([small])).toEqual([small]);
  });

  it("does not split surrogate pairs when capping subagent fields", () => {
    const output = `HEAD${"🚀".repeat(MAX_LIVE_SUBAGENT_FIELD_CHARS)}END`;
    const capped = capLiveSubagentState({
      sessionId: "child-utf8",
      status: "running",
      output,
    }).output!;
    expect(capped.length).toBeLessThanOrEqual(MAX_LIVE_SUBAGENT_FIELD_CHARS);
    expect(capped.startsWith(LIVE_TOOL_TRUNCATED_PREFIX)).toBe(true);
    expect(capped.endsWith("END")).toBe(true);
    const firstBody = capped.charCodeAt(LIVE_TOOL_TRUNCATED_PREFIX.length);
    expect(firstBody >= 0xd800 && firstBody <= 0xdbff).toBe(true);
    expect(firstBody >= 0xdc00 && firstBody <= 0xdfff).toBe(false);
  });

  it("normalizes hydrated console entries: trims count and keeps tail of oversized text", () => {
    const oversized = `${"x".repeat(MAX_CONSOLE_ENTRY_TEXT_CHARS + 512)}END-MARKER`;
    const entries = Array.from(
      { length: MAX_SESSION_CONSOLE_ENTRIES + 3 },
      (_, i) =>
        makeConsoleEntry(
          i === MAX_SESSION_CONSOLE_ENTRIES + 2 ? oversized : `line-${i}`,
        ),
    );
    const normalized = normalizeConsoleEntries(entries);
    expect(normalized).toHaveLength(MAX_SESSION_CONSOLE_ENTRIES);
    expect(normalized[0].text).toBe("line-3");
    const last = normalized[normalized.length - 1];
    expect(last.text.length).toBeLessThanOrEqual(MAX_CONSOLE_ENTRY_TEXT_CHARS);
    expect(last.text.startsWith(CONSOLE_TRUNCATED_PREFIX)).toBe(true);
    expect(last.text.endsWith("END-MARKER")).toBe(true);
  });
});
