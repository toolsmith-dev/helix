import type { FileChangeEntry } from "../types";
import { parseUnifiedDiff, type ParsedDiffLine } from "./diffComments";

export type DiffViewMode = "unified" | "split";
export type DiffNavMode = "all" | "single";

export const DIFF_VIEW_MODE_STORAGE_KEY = "helix_diff_view_mode";
export const DIFF_HIDE_WHITESPACE_STORAGE_KEY = "helix_diff_hide_whitespace";
export const DIFF_WORD_WRAP_STORAGE_KEY = "helix_diff_word_wrap";
export const DIFF_SIDEBAR_OPEN_STORAGE_KEY = "helix_diff_sidebar_open";
export const DIFF_SIDEBAR_WIDTH_STORAGE_KEY = "helix_diff_sidebar_width";
export const DIFF_SPLIT_RATIO_STORAGE_KEY = "helix_diff_split_ratio";
export const DIFF_NAV_MODE_STORAGE_KEY = "helix_diff_nav_mode";
export const DIFF_TRUNCATED_MARKER = "... [diff truncated]";

export const DEFAULT_DIFF_SPLIT_RATIO = 50;
export const MIN_DIFF_SPLIT_RATIO = 20;
export const MAX_DIFF_SPLIT_RATIO = 80;

export const DEFAULT_DIFF_SIDEBAR_WIDTH = 220;
export const MIN_DIFF_SIDEBAR_WIDTH = 160;
export const MAX_DIFF_SIDEBAR_WIDTH = 440;

export function isDiffViewMode(value: unknown): value is DiffViewMode {
  return value === "unified" || value === "split";
}

export function isDiffNavMode(value: unknown): value is DiffNavMode {
  return value === "all" || value === "single";
}

export function loadDiffViewMode(): DiffViewMode {
  if (typeof window === "undefined") return "unified";
  try {
    const raw = window.localStorage.getItem(DIFF_VIEW_MODE_STORAGE_KEY);
    return isDiffViewMode(raw) ? raw : "unified";
  } catch {
    return "unified";
  }
}

export function saveDiffViewMode(mode: DiffViewMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage quota/security errors
  }
}

export function loadHideWhitespace(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY);
    // Only explicit disabled values turn the option off; missing/invalid values default on.
    return !(raw === "0" || raw === "false");
  } catch {
    return true;
  }
}

export function saveHideWhitespace(hideWhitespace: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIFF_HIDE_WHITESPACE_STORAGE_KEY,
      hideWhitespace ? "true" : "false",
    );
  } catch {
    // ignore storage quota/security errors
  }
}

export function loadDiffWordWrap(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(DIFF_WORD_WRAP_STORAGE_KEY);
    // Only explicit disabled values turn the option off; missing/invalid values default on.
    return !(raw === "0" || raw === "false");
  } catch {
    return true;
  }
}

export function saveDiffWordWrap(wordWrap: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIFF_WORD_WRAP_STORAGE_KEY,
      wordWrap ? "true" : "false",
    );
  } catch {
    // ignore storage quota/security errors
  }
}

export function loadDiffSidebarOpen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(DIFF_SIDEBAR_OPEN_STORAGE_KEY);
    return !(raw === "0" || raw === "false");
  } catch {
    return true;
  }
}

export function saveDiffSidebarOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIFF_SIDEBAR_OPEN_STORAGE_KEY,
      open ? "true" : "false",
    );
  } catch {
    // ignore storage quota/security errors
  }
}

export function loadDiffNavMode(): DiffNavMode {
  if (typeof window === "undefined") return "all";
  try {
    const raw = window.localStorage.getItem(DIFF_NAV_MODE_STORAGE_KEY);
    return isDiffNavMode(raw) ? raw : "all";
  } catch {
    return "all";
  }
}

export function saveDiffNavMode(mode: DiffNavMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DIFF_NAV_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage quota/security errors
  }
}

export function clampDiffSplitRatio(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DIFF_SPLIT_RATIO;
  const clamped = Math.min(
    MAX_DIFF_SPLIT_RATIO,
    Math.max(MIN_DIFF_SPLIT_RATIO, value),
  );
  return Math.round(clamped * 10) / 10;
}

export function loadDiffSplitRatio(): number {
  if (typeof window === "undefined") return DEFAULT_DIFF_SPLIT_RATIO;
  try {
    const raw = window.localStorage.getItem(DIFF_SPLIT_RATIO_STORAGE_KEY);
    if (raw === null || raw.trim() === "") return DEFAULT_DIFF_SPLIT_RATIO;
    const parsed = Number.parseFloat(raw);
    return clampDiffSplitRatio(parsed);
  } catch {
    return DEFAULT_DIFF_SPLIT_RATIO;
  }
}

export function saveDiffSplitRatio(ratio: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIFF_SPLIT_RATIO_STORAGE_KEY,
      String(clampDiffSplitRatio(ratio)),
    );
  } catch {
    // ignore storage quota/security errors
  }
}

export function clampDiffSidebarWidth(
  value: number,
  maxWidth: number = MAX_DIFF_SIDEBAR_WIDTH,
): number {
  if (!Number.isFinite(value)) return DEFAULT_DIFF_SIDEBAR_WIDTH;
  const effectiveMax = Math.max(
    MIN_DIFF_SIDEBAR_WIDTH,
    Math.min(MAX_DIFF_SIDEBAR_WIDTH, Math.round(maxWidth)),
  );
  return Math.round(Math.min(effectiveMax, Math.max(MIN_DIFF_SIDEBAR_WIDTH, value)));
}

export function loadDiffSidebarWidth(): number {
  if (typeof window === "undefined") return DEFAULT_DIFF_SIDEBAR_WIDTH;
  try {
    const raw = window.localStorage.getItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw === null || raw.trim() === "") return DEFAULT_DIFF_SIDEBAR_WIDTH;
    const parsed = Number.parseFloat(raw);
    return clampDiffSidebarWidth(parsed);
  } catch {
    return DEFAULT_DIFF_SIDEBAR_WIDTH;
  }
}

export function saveDiffSidebarWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DIFF_SIDEBAR_WIDTH_STORAGE_KEY,
      String(clampDiffSidebarWidth(width)),
    );
  } catch {
    // ignore storage quota/security errors
  }
}

export function stripDiffTruncationMarker(diff: string): {
  lines: string[];
  hadMarker: boolean;
} {
  if (!diff) return { lines: [], hadMarker: false };
  const trimmedEnd = diff.trimEnd();
  if (trimmedEnd === DIFF_TRUNCATED_MARKER) {
    return { lines: [], hadMarker: true };
  }
  if (trimmedEnd.endsWith(`\n${DIFF_TRUNCATED_MARKER}`)) {
    const withoutMarker = trimmedEnd.slice(
      0,
      trimmedEnd.length - (`\n${DIFF_TRUNCATED_MARKER}`).length,
    );
    return {
      lines: withoutMarker ? withoutMarker.split("\n") : [],
      hadMarker: true,
    };
  }
  if (trimmedEnd.endsWith(DIFF_TRUNCATED_MARKER)) {
    const withoutMarker = trimmedEnd
      .slice(0, trimmedEnd.length - DIFF_TRUNCATED_MARKER.length)
      .trimEnd();
    return {
      lines: withoutMarker ? withoutMarker.split("\n") : [],
      hadMarker: true,
    };
  }
  return { lines: diff.split("\n"), hadMarker: false };
}

/**
 * Returns the display text for a diff line without its +/-/space marker,
 * stripping a trailing CR from CRLF input. Hunk and meta lines are returned
 * as-is (minus any trailing CR).
 */
export function getDiffLineCode(line: ParsedDiffLine): string {
  let raw = line.raw;
  if (raw.endsWith("\r")) raw = raw.slice(0, -1);
  if (line.type === "add" && raw.startsWith("+")) return raw.slice(1);
  if (line.type === "del" && raw.startsWith("-")) return raw.slice(1);
  if (line.type === "context" && raw.startsWith(" ")) return raw.slice(1);
  return raw;
}

export interface SplitDiffRow {
  kind: "hunk" | "meta" | "context" | "change";
  key: string;
  hunkIndex: number;
  /** Full-width line for hunk headers and meta lines; null for paired rows. */
  headerLine: ParsedDiffLine | null;
  /** Left/old column cell. */
  oldLine: ParsedDiffLine | null;
  /** Right/new column cell. */
  newLine: ParsedDiffLine | null;
}

/**
 * Converts parsed unified diff lines into side-by-side rows:
 * - hunk headers and meta lines stay full-width
 * - context lines appear in both columns
 * - contiguous deletion/addition runs are paired line-by-line, with a blank
 *   opposite cell when the runs have unequal lengths
 */
export function buildSplitDiffRows(parsedLines: ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let pendingDeletes: ParsedDiffLine[] = [];
  let pendingAdds: ParsedDiffLine[] = [];
  let pendingHunkIndex = -1;

  const flushChangeBlock = () => {
    const pairCount = Math.max(pendingDeletes.length, pendingAdds.length);
    if (pairCount === 0) return;
    for (let i = 0; i < pairCount; i++) {
      const oldLine = pendingDeletes[i] ?? null;
      const newLine = pendingAdds[i] ?? null;
      rows.push({
        kind: "change",
        key: `${oldLine ? `d${oldLine.rawIndex}` : "d-"}:${
          newLine ? `a${newLine.rawIndex}` : "a-"
        }`,
        hunkIndex:
          oldLine?.hunkIndex ?? newLine?.hunkIndex ?? pendingHunkIndex,
        headerLine: null,
        oldLine,
        newLine,
      });
    }
    pendingDeletes = [];
    pendingAdds = [];
    pendingHunkIndex = -1;
  };

  for (const line of parsedLines) {
    if (line.type === "del") {
      if (pendingDeletes.length === 0 && pendingAdds.length === 0) {
        pendingHunkIndex = line.hunkIndex;
      }
      pendingDeletes.push(line);
      continue;
    }
    if (line.type === "add") {
      if (pendingDeletes.length === 0 && pendingAdds.length === 0) {
        pendingHunkIndex = line.hunkIndex;
      }
      pendingAdds.push(line);
      continue;
    }

    flushChangeBlock();

    if (line.type === "hunk" || line.type === "meta") {
      rows.push({
        kind: line.type,
        key: `${line.type}-${line.rawIndex}`,
        hunkIndex: line.hunkIndex,
        headerLine: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    rows.push({
      kind: "context",
      key: `c-${line.rawIndex}`,
      hunkIndex: line.hunkIndex,
      headerLine: null,
      oldLine: line,
      newLine: line,
    });
  }

  flushChangeBlock();
  return rows;
}

function normalizeWhitespaceLine(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * Myers diff over normalized line sequences, returning matching index pairs.
 * Change blocks are normally small; very large blocks fall back to positional
 * matching to keep memory/time bounded.
 */
function findWhitespaceEquivalentMatches(
  oldCodes: string[],
  newCodes: string[],
): Array<{ oldIndex: number; newIndex: number }> {
  const n = oldCodes.length;
  const m = newCodes.length;
  const matches: Array<{ oldIndex: number; newIndex: number }> = [];
  if (n === 0 || m === 0) return matches;

  if (n + m > 2000) {
    const shared = Math.min(n, m);
    for (let i = 0; i < shared; i++) {
      if (oldCodes[i] === newCodes[i]) {
        matches.push({ oldIndex: i, newIndex: i });
      }
    }
    return matches;
  }

  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const idx = offset + k;
      let x: number;
      if (k === -d || (k !== d && v[idx - 1] < v[idx + 1])) {
        x = v[idx + 1];
      } else {
        x = v[idx - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldCodes[x] === newCodes[y]) {
        x++;
        y++;
      }
      v[idx] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break outer;
      }
    }
  }
  if (foundD < 0) return matches;

  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const vd = trace[d];
    const k = x - y;
    const idx = offset + k;
    const prevK =
      k === -d || (k !== d && vd[idx - 1] < vd[idx + 1]) ? k + 1 : k - 1;
    const prevX = vd[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      matches.push({ oldIndex: x, newIndex: y });
    }
    if (x === prevX) {
      y--;
    } else {
      x--;
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    matches.push({ oldIndex: x, newIndex: y });
  }
  matches.reverse();
  return matches;
}

/**
 * Removes whitespace-only additions/removals from a unified diff, dropping
 * empty hunks and hiding modified files whose only content changes were
 * whitespace. Rebuilt hunk headers preserve the original old/new line numbers
 * of every remaining line. Diffs that contain no whitespace-only changes are
 * returned unchanged, so already-filtered backend diffs stay idempotent.
 */
export function filterChangeForWhitespace(
  entry: FileChangeEntry,
): FileChangeEntry | null {
  if (!entry.diff) return entry;
  const { lines, hadMarker } = stripDiffTruncationMarker(entry.diff);
  if (lines.length === 0) return entry;
  const { hunks, parsedLines } = parseUnifiedDiff(lines);
  if (hunks.length === 0) return entry;

  const removedLineIndexes = new Set<number>();
  for (const hunk of hunks) {
    let blockStart = 0;
    while (blockStart < hunk.lines.length) {
      const startLine = hunk.lines[blockStart];
      if (startLine.type !== "add" && startLine.type !== "del") {
        blockStart++;
        continue;
      }
      const oldLines: ParsedDiffLine[] = [];
      const newLines: ParsedDiffLine[] = [];
      let blockEnd = blockStart;
      while (blockEnd < hunk.lines.length) {
        const line = hunk.lines[blockEnd];
        if (line.type === "del") oldLines.push(line);
        else if (line.type === "add") newLines.push(line);
        else break;
        blockEnd++;
      }
      if (oldLines.length > 0 && newLines.length > 0) {
        const oldCodes = oldLines.map((line) =>
          normalizeWhitespaceLine(getDiffLineCode(line)),
        );
        const newCodes = newLines.map((line) =>
          normalizeWhitespaceLine(getDiffLineCode(line)),
        );
        for (const match of findWhitespaceEquivalentMatches(oldCodes, newCodes)) {
          removedLineIndexes.add(oldLines[match.oldIndex].rawIndex);
          removedLineIndexes.add(newLines[match.newIndex].rawIndex);
        }
      }
      blockStart = blockEnd;
    }
  }
  if (removedLineIndexes.size === 0) return entry;

  const rebuiltLines: string[] = [];
  for (const line of parsedLines) {
    if (line.type === "meta" && line.hunkIndex === -1) {
      rebuiltLines.push(line.raw);
    }
  }
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const hunk of hunks) {
    let oldCursor = hunk.oldStart;
    let newCursor = hunk.newStart;
    let segmentLines: ParsedDiffLine[] = [];
    let segmentOldStart = oldCursor;
    let segmentNewStart = newCursor;
    let removedSinceLastKept = false;

    const flushSegment = () => {
      if (segmentLines.length === 0) return;
      let oldCount = 0;
      let newCount = 0;
      let added = 0;
      let removed = 0;
      for (const line of segmentLines) {
        if (line.oldLine !== null) oldCount++;
        if (line.newLine !== null) newCount++;
        if (line.type === "add") added++;
        else if (line.type === "del") removed++;
      }
      if (added > 0 || removed > 0) {
        const lineOffset = hunk.newStart - hunk.oldStart;
        const oldStart =
          oldCount > 0
            ? segmentOldStart
            : Math.max(0, segmentNewStart - 1 - lineOffset);
        const newStart =
          newCount > 0
            ? segmentNewStart
            : Math.max(0, segmentOldStart - 1 + lineOffset);
        rebuiltLines.push(
          `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
        );
        for (const line of segmentLines) rebuiltLines.push(line.raw);
        totalAdded += added;
        totalRemoved += removed;
      }
      segmentLines = [];
    };

    for (const line of hunk.lines) {
      if (removedLineIndexes.has(line.rawIndex)) {
        if (line.oldLine !== null) oldCursor++;
        if (line.newLine !== null) newCursor++;
        removedSinceLastKept = true;
        continue;
      }
      if (segmentLines.length > 0 && removedSinceLastKept) {
        flushSegment();
        removedSinceLastKept = false;
      }
      if (segmentLines.length === 0) {
        segmentOldStart = oldCursor;
        segmentNewStart = newCursor;
      }
      segmentLines.push(line);
      removedSinceLastKept = false;
      if (line.oldLine !== null) oldCursor++;
      if (line.newLine !== null) newCursor++;
    }
    flushSegment();
  }

  if (totalAdded === 0 && totalRemoved === 0) {
    if (entry.status === "renamed") {
      return { ...entry, added: 0, removed: 0, diff: "" };
    }
    if (entry.status === "modified") {
      return null;
    }
    return entry;
  }

  const rebuiltBody = rebuiltLines.join("\n");
  const filteredDiff =
    hadMarker && rebuiltBody
      ? `${rebuiltBody}\n${DIFF_TRUNCATED_MARKER}`
      : rebuiltBody;
  return {
    ...entry,
    added: totalAdded,
    removed: totalRemoved,
    diff: filteredDiff,
  };
}

export function filterChangesForWhitespace(
  changes: FileChangeEntry[],
): FileChangeEntry[] {
  const filtered: FileChangeEntry[] = [];
  for (const entry of changes) {
    const result = filterChangeForWhitespace(entry);
    if (result !== null) filtered.push(result);
  }
  return filtered;
}
