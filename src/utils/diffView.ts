import type { ParsedDiffLine } from "./diffComments";

export type DiffViewMode = "unified" | "split";

export const DIFF_VIEW_MODE_STORAGE_KEY = "helix_diff_view_mode";

export function isDiffViewMode(value: unknown): value is DiffViewMode {
  return value === "unified" || value === "split";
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
