import type { AcpConsoleEntry } from "../types";
import {
  capConsoleEntryText,
  MAX_CONSOLE_ENTRY_TEXT_CHARS,
} from "./payloadCaps";

export { MAX_CONSOLE_ENTRY_TEXT_CHARS };

/**
 * Appends an ACP console entry while coalescing streamed token/chunk updates
 * (e.g. `thought` deltas or partial `stdout` chunks) onto the previous entry
 * when they belong to the same stream block. Entry text is capped from the
 * tail so the newest output (recent errors) stays visible.
 */
export function appendConsoleEntry(
  prev: AcpConsoleEntry[],
  next: AcpConsoleEntry,
  maxEntries = 200,
): AcpConsoleEntry[] {
  const cappedNext = {
    ...next,
    text: capConsoleEntryText(next.text),
  };
  if (prev.length > 0) {
    const last = prev[prev.length - 1];
    if (
      cappedNext.source === "thought" &&
      last.source === "thought" &&
      (last.title ?? "") === (cappedNext.title ?? "")
    ) {
      return [
        ...prev.slice(0, -1),
        {
          ...last,
          text: capConsoleEntryText(last.text + cappedNext.text),
        },
      ];
    }
    if (
      cappedNext.source === "stdout" &&
      last.source === "stdout" &&
      Boolean(last.title) &&
      last.title === cappedNext.title &&
      !last.text.endsWith("\n")
    ) {
      return [
        ...prev.slice(0, -1),
        {
          ...last,
          text: capConsoleEntryText(last.text + cappedNext.text),
        },
      ];
    }
  }

  if (cappedNext.source === "thought" && cappedNext.text.trim() === "") {
    return prev;
  }

  return [...prev.slice(-(maxEntries - 1)), cappedNext];
}
