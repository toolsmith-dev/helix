import { afterEach, describe, expect, it } from "vitest";
import type { FileChangeEntry } from "../types";
import { parseUnifiedDiff } from "./diffComments";
import {
  DEFAULT_DIFF_SIDEBAR_WIDTH,
  DEFAULT_DIFF_SPLIT_RATIO,
  DIFF_HIDE_WHITESPACE_STORAGE_KEY,
  DIFF_SIDEBAR_WIDTH_STORAGE_KEY,
  DIFF_SPLIT_RATIO_STORAGE_KEY,
  DIFF_VIEW_MODE_STORAGE_KEY,
  DIFF_WORD_WRAP_STORAGE_KEY,
  MAX_DIFF_SIDEBAR_WIDTH,
  MAX_DIFF_SPLIT_RATIO,
  MIN_DIFF_SIDEBAR_WIDTH,
  MIN_DIFF_SPLIT_RATIO,
  buildSplitDiffRows,
  clampDiffSidebarWidth,
  clampDiffSplitRatio,
  filterChangeForWhitespace,
  filterChangesForWhitespace,
  getDiffLineCode,
  isDiffViewMode,
  loadDiffSidebarWidth,
  loadDiffSplitRatio,
  loadDiffViewMode,
  loadDiffWordWrap,
  loadHideWhitespace,
  saveDiffSidebarWidth,
  saveDiffSplitRatio,
  saveDiffViewMode,
  saveDiffWordWrap,
  saveHideWhitespace,
} from "./diffView";

function splitRowsFor(diff: string) {
  return buildSplitDiffRows(parseUnifiedDiff(diff.split("\n")).parsedLines);
}

describe("diffView", () => {
  afterEach(() => {
    window.localStorage.removeItem(DIFF_VIEW_MODE_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_WORD_WRAP_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_SPLIT_RATIO_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY);
  });

  it("loads unified by default, persists valid modes, and rejects invalid stored values", () => {
    expect(loadDiffViewMode()).toBe("unified");

    saveDiffViewMode("split");
    expect(window.localStorage.getItem(DIFF_VIEW_MODE_STORAGE_KEY)).toBe("split");
    expect(loadDiffViewMode()).toBe("split");

    saveDiffViewMode("unified");
    expect(loadDiffViewMode()).toBe("unified");

    window.localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, "sideways");
    expect(loadDiffViewMode()).toBe("unified");
    expect(isDiffViewMode("sideways")).toBe(false);
    expect(isDiffViewMode("split")).toBe(true);
  });

  it("pairs replacement runs line-by-line and blanks the shorter side", () => {
    const rows = splitRowsFor(
      ["@@ -1,3 +1,1 @@", "-a", "-b", "-c", "+A"].join("\n"),
    );

    expect(rows.map((r) => r.kind)).toEqual([
      "hunk",
      "change",
      "change",
      "change",
    ]);
    expect(rows[0].headerLine?.raw).toBe("@@ -1,3 +1,1 @@");

    const changes = rows.slice(1);
    expect(
      changes.map((r) => [
        r.oldLine ? getDiffLineCode(r.oldLine) : null,
        r.oldLine?.oldLine ?? null,
        r.newLine ? getDiffLineCode(r.newLine) : null,
        r.newLine?.newLine ?? null,
      ]),
    ).toEqual([
      ["a", 1, "A", 1],
      ["b", 2, null, null],
      ["c", 3, null, null],
    ]);

    const additionsHeavy = splitRowsFor(
      ["@@ -1,1 +1,3 @@", "-old", "+one", "+two", "+three"].join("\n"),
    ).slice(1);
    expect(
      additionsHeavy.map((r) => [
        r.oldLine ? getDiffLineCode(r.oldLine) : null,
        r.oldLine?.oldLine ?? null,
        r.newLine ? getDiffLineCode(r.newLine) : null,
        r.newLine?.newLine ?? null,
      ]),
    ).toEqual([
      ["old", 1, "one", 1],
      [null, null, "two", 2],
      [null, null, "three", 3],
    ]);
  });

  it("builds pure additions and pure deletions with a blank opposite cell", () => {
    const added = splitRowsFor(["@@ -0,0 +1,2 @@", "+x", "+y"].join("\n"));
    expect(added.map((r) => r.kind)).toEqual(["hunk", "change", "change"]);
    expect(added.slice(1).map((r) => [r.oldLine, r.newLine?.raw])).toEqual([
      [null, "+x"],
      [null, "+y"],
    ]);
    expect(added.slice(1).map((r) => r.newLine?.newLine)).toEqual([1, 2]);

    const deleted = splitRowsFor(["@@ -1,2 +0,0 @@", "-x", "-y"].join("\n"));
    expect(deleted.slice(1).map((r) => [r.oldLine?.raw, r.newLine])).toEqual([
      ["-x", null],
      ["-y", null],
    ]);
    expect(deleted.slice(1).map((r) => r.oldLine?.oldLine)).toEqual([1, 2]);
  });

  it("keeps context lines in both columns with their old/new line numbers", () => {
    const rows = splitRowsFor(
      [
        "@@ -5,4 +7,5 @@",
        " const keep = 1;",
        "-const old = 2;",
        "+const cur = 2;",
        "+const extra = 3;",
        " return keep;",
      ].join("\n"),
    );

    expect(rows.map((r) => r.kind)).toEqual([
      "hunk",
      "context",
      "change",
      "change",
      "context",
    ]);

    const firstContext = rows[1];
    expect(firstContext.oldLine).toBe(firstContext.newLine);
    expect(firstContext.oldLine?.oldLine).toBe(5);
    expect(firstContext.oldLine?.newLine).toBe(7);
    expect(getDiffLineCode(firstContext.oldLine!)).toBe("const keep = 1;");

    const [replacement, extra] = rows.slice(2, 4);
    expect(getDiffLineCode(replacement.oldLine!)).toBe("const old = 2;");
    expect(replacement.oldLine?.oldLine).toBe(6);
    expect(getDiffLineCode(replacement.newLine!)).toBe("const cur = 2;");
    expect(replacement.newLine?.newLine).toBe(8);
    expect(extra.oldLine).toBeNull();
    expect(getDiffLineCode(extra.newLine!)).toBe("const extra = 3;");
    expect(extra.newLine?.newLine).toBe(9);

    const lastContext = rows[4];
    expect(lastContext.oldLine?.oldLine).toBe(7);
    expect(lastContext.newLine?.newLine).toBe(10);
    expect(getDiffLineCode(lastContext.oldLine!)).toBe("return keep;");
  });

  it("handles multiple hunks without pairing changes across hunk boundaries", () => {
    const rows = splitRowsFor(
      [
        "@@ -1,1 +1,1 @@",
        "-old one",
        "+new one",
        "@@ -10,2 +20,1 @@",
        "-removed a",
        "-removed b",
        "+added c",
      ].join("\n"),
    );

    expect(rows.map((r) => r.kind)).toEqual([
      "hunk",
      "change",
      "hunk",
      "change",
      "change",
    ]);
    expect(rows[0].headerLine?.raw).toBe("@@ -1,1 +1,1 @@");
    expect(rows[2].headerLine?.raw).toBe("@@ -10,2 +20,1 @@");
    expect(rows[0].hunkIndex).toBe(0);
    expect(rows[2].hunkIndex).toBe(1);
    expect(
      rows.slice(3).map((r) => [
        r.oldLine ? getDiffLineCode(r.oldLine) : null,
        r.oldLine?.oldLine ?? null,
        r.newLine ? getDiffLineCode(r.newLine) : null,
        r.newLine?.newLine ?? null,
      ]),
    ).toEqual([
      ["removed a", 10, "added c", 20],
      ["removed b", 11, null, null],
    ]);
  });

  it("preserves meta lines such as headers and no-newline markers as full-width rows", () => {
    const rows = splitRowsFor(
      [
        "diff --git a/file.txt b/file.txt",
        "index 1111111..2222222 100644",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -1 +1 @@",
        "-old",
        "\\ No newline at end of file",
        "+new",
        "\\ No newline at end of file",
      ].join("\n"),
    );

    expect(rows.map((r) => r.kind)).toEqual([
      "meta",
      "meta",
      "meta",
      "meta",
      "hunk",
      "change",
      "meta",
      "change",
      "meta",
    ]);
    expect(rows[0].headerLine?.raw).toBe("diff --git a/file.txt b/file.txt");
    expect(rows[0].oldLine).toBeNull();
    expect(rows[0].newLine).toBeNull();
    expect(
      rows.filter((r) => r.kind === "meta").map((r) => r.headerLine?.raw),
    ).toEqual([
      "diff --git a/file.txt b/file.txt",
      "index 1111111..2222222 100644",
      "--- a/file.txt",
      "+++ b/file.txt",
      "\\ No newline at end of file",
      "\\ No newline at end of file",
    ]);
    // A meta marker between deletion and addition flushes the block and stays visible.
    expect(getDiffLineCode(rows[5].oldLine!)).toBe("old");
    expect(getDiffLineCode(rows[7].newLine!)).toBe("new");
  });

  it("handles CRLF input and empty diff lines", () => {
    const diff = [
      "@@ -1,4 +1,4 @@\r",
      "-old\r",
      "-\r",
      "+new\r",
      "+\r",
      " keep\r",
    ].join("\n");
    const { parsedLines } = parseUnifiedDiff(diff.split("\n"));
    const rows = buildSplitDiffRows(parsedLines);

    expect(rows.map((r) => r.kind)).toEqual([
      "hunk",
      "change",
      "change",
      "context",
    ]);
    expect(rows[0].headerLine && getDiffLineCode(rows[0].headerLine)).toBe(
      "@@ -1,4 +1,4 @@",
    );
    expect(getDiffLineCode(rows[1].oldLine!)).toBe("old");
    expect(getDiffLineCode(rows[1].newLine!)).toBe("new");
    expect(getDiffLineCode(rows[2].oldLine!)).toBe("");
    expect(getDiffLineCode(rows[2].newLine!)).toBe("");
    expect(getDiffLineCode(rows[3].oldLine!)).toBe("keep");
    expect(rows[3].oldLine?.oldLine).toBe(3);
    expect(rows[3].newLine?.newLine).toBe(3);
  });

  it("keeps code text intact when a context line lacks a leading space", () => {
    const parsed = parseUnifiedDiff(["@@ -1 +1 @@", "-a", "+b", "plain"]).parsedLines;
    const rows = buildSplitDiffRows(parsed);
    expect(getDiffLineCode(rows[rows.length - 1].oldLine!)).toBe("plain");
  });

  it("loads hide-whitespace enabled by default, persists it, and only 0/false disables it", () => {
    expect(loadHideWhitespace()).toBe(true);

    saveHideWhitespace(false);
    expect(window.localStorage.getItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY)).toBe(
      "false",
    );
    expect(loadHideWhitespace()).toBe(false);

    window.localStorage.setItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY, "0");
    expect(loadHideWhitespace()).toBe(false);
    window.localStorage.setItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY, "true");
    expect(loadHideWhitespace()).toBe(true);
    window.localStorage.setItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY, "1");
    expect(loadHideWhitespace()).toBe(true);
    window.localStorage.setItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY, "garbage");
    expect(loadHideWhitespace()).toBe(true);

    saveHideWhitespace(true);
    expect(window.localStorage.getItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY)).toBe(
      "true",
    );
  });

  it("loads word-wrap enabled by default, persists toggles, and treats only 0/false as disabled", () => {
    expect(loadDiffWordWrap()).toBe(true);

    saveDiffWordWrap(false);
    expect(window.localStorage.getItem(DIFF_WORD_WRAP_STORAGE_KEY)).toBe(
      "false",
    );
    expect(loadDiffWordWrap()).toBe(false);

    window.localStorage.setItem(DIFF_WORD_WRAP_STORAGE_KEY, "0");
    expect(loadDiffWordWrap()).toBe(false);
    window.localStorage.setItem(DIFF_WORD_WRAP_STORAGE_KEY, "true");
    expect(loadDiffWordWrap()).toBe(true);
    window.localStorage.setItem(DIFF_WORD_WRAP_STORAGE_KEY, "1");
    expect(loadDiffWordWrap()).toBe(true);
    window.localStorage.setItem(DIFF_WORD_WRAP_STORAGE_KEY, "invalid");
    expect(loadDiffWordWrap()).toBe(true);

    saveDiffWordWrap(true);
    expect(window.localStorage.getItem(DIFF_WORD_WRAP_STORAGE_KEY)).toBe(
      "true",
    );
  });

  it("clamps and persists split diff ratio and sidebar width safely", () => {
    expect(loadDiffSplitRatio()).toBe(DEFAULT_DIFF_SPLIT_RATIO);
    expect(clampDiffSplitRatio(5)).toBe(MIN_DIFF_SPLIT_RATIO);
    expect(clampDiffSplitRatio(95)).toBe(MAX_DIFF_SPLIT_RATIO);
    expect(clampDiffSplitRatio(Number.NaN)).toBe(DEFAULT_DIFF_SPLIT_RATIO);

    saveDiffSplitRatio(37.46);
    expect(window.localStorage.getItem(DIFF_SPLIT_RATIO_STORAGE_KEY)).toBe(
      "37.5",
    );
    expect(loadDiffSplitRatio()).toBe(37.5);

    window.localStorage.setItem(DIFF_SPLIT_RATIO_STORAGE_KEY, "not-a-number");
    expect(loadDiffSplitRatio()).toBe(DEFAULT_DIFF_SPLIT_RATIO);

    expect(loadDiffSidebarWidth()).toBe(DEFAULT_DIFF_SIDEBAR_WIDTH);
    expect(clampDiffSidebarWidth(50)).toBe(MIN_DIFF_SIDEBAR_WIDTH);
    expect(clampDiffSidebarWidth(900)).toBe(MAX_DIFF_SIDEBAR_WIDTH);
    expect(clampDiffSidebarWidth(350, 300)).toBe(300);
    expect(clampDiffSidebarWidth(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_DIFF_SIDEBAR_WIDTH,
    );

    saveDiffSidebarWidth(284.4);
    expect(window.localStorage.getItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY)).toBe(
      "284",
    );
    expect(loadDiffSidebarWidth()).toBe(284);

    window.localStorage.setItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY, "");
    expect(loadDiffSidebarWidth()).toBe(DEFAULT_DIFF_SIDEBAR_WIDTH);
  });

  it("hides whitespace-only modified files, keeps added files, and leaves real diffs unchanged", () => {
    const makeEntry = (
      diff: string,
      overrides: Partial<FileChangeEntry> = {},
    ): FileChangeEntry => ({
      path: "src/example.ts",
      status: "modified",
      added: 1,
      removed: 1,
      diff,
      ...overrides,
    });

    const whitespaceOnly = makeEntry(
      ["@@ -1,2 +1,2 @@", "-const x = 1;", "+const x  = 1;", " line2"].join(
        "\n",
      ),
    );
    expect(filterChangeForWhitespace(whitespaceOnly)).toBeNull();

    const untouched = makeEntry("@@ -1 +1 @@\n-old\n+new");
    expect(filterChangeForWhitespace(untouched)).toBe(untouched);

    const added = makeEntry("@@ -0,0 +1 @@\n+   ", {
      status: "added",
      added: 1,
      removed: 0,
    });
    expect(filterChangeForWhitespace(added)).toBe(added);

    const renamed = makeEntry("@@ -1 +1 @@\n-old\n+old  ", {
      status: "renamed",
      added: 1,
      removed: 1,
    });
    expect(filterChangeForWhitespace(renamed)).toMatchObject({
      status: "renamed",
      added: 0,
      removed: 0,
      diff: "",
    });
  });

  it("keeps only real hunks and accurate old/new line numbers in mixed diffs", () => {
    const mixed: FileChangeEntry = {
      path: "src/example.ts",
      status: "modified",
      added: 4,
      removed: 4,
      diff: [
        "@@ -1,5 +1,5 @@",
        " keep1",
        "-old ws",
        "+old  ws",
        " keep2",
        "-real old",
        "+real new",
        " keep3",
      ].join("\n"),
    };

    const filtered = filterChangeForWhitespace(mixed);
    expect(filtered).not.toBeNull();
    expect(filtered!.added).toBe(1);
    expect(filtered!.removed).toBe(1);
    expect(filtered!.diff).not.toContain("old ws");
    expect(filtered!.diff).not.toContain("old  ws");
    expect(filtered!.diff).toContain("@@ -3,3 +3,3 @@");

    const reparsed = parseUnifiedDiff(filtered!.diff.split("\n"));
    expect(
      reparsed.parsedLines.map((line) => ({
        type: line.type,
        oldLine: line.oldLine,
        newLine: line.newLine,
        code: line.type === "hunk" ? line.raw : getDiffLineCode(line),
      })),
    ).toEqual([
      { type: "hunk", oldLine: null, newLine: null, code: "@@ -3,3 +3,3 @@" },
      { type: "context", oldLine: 3, newLine: 3, code: "keep2" },
      { type: "del", oldLine: 4, newLine: null, code: "real old" },
      { type: "add", oldLine: null, newLine: 4, code: "real new" },
      { type: "context", oldLine: 5, newLine: 5, code: "keep3" },
    ]);
  });

  it("matches whitespace-only lines across unequal change blocks and keeps pure deletions", () => {
    const entry: FileChangeEntry = {
      path: "src/example.ts",
      status: "modified",
      added: 2,
      removed: 3,
      diff: [
        "@@ -1,3 +1,2 @@",
        "-alpha beta",
        "-real remove",
        "-gamma",
        "+alpha  beta",
        "+gamma",
      ].join("\n"),
    };

    const filtered = filterChangeForWhitespace(entry);
    expect(filtered).not.toBeNull();
    expect(filtered!.added).toBe(0);
    expect(filtered!.removed).toBe(1);
    expect(filtered!.diff).not.toContain("alpha");
    expect(filtered!.diff).not.toContain("gamma");
    expect(filtered!.diff).toContain("@@ -2,1 +1,0 @@");
    expect(filtered!.diff).toContain("-real remove");

    const parsed = parseUnifiedDiff(filtered!.diff.split("\n")).parsedLines;
    const delLine = parsed.find((line) => line.type === "del");
    expect(delLine?.oldLine).toBe(2);
  });

  it("preserves truncated diff markers when filtering leaves real changes", () => {
    const entry: FileChangeEntry = {
      path: "src/example.ts",
      status: "modified",
      added: 3,
      removed: 3,
      diff: [
        "@@ -1,3 +1,3 @@",
        "-ws old",
        "+ws  old",
        " keep",
        "-real",
        "+real2",
        "... [diff truncated]",
      ].join("\n"),
    };

    const filtered = filterChangeForWhitespace(entry);
    expect(filtered).not.toBeNull();
    expect(filtered!.added).toBe(1);
    expect(filtered!.removed).toBe(1);
    expect(filtered!.diff).toContain("@@ -2,2 +2,2 @@");
    expect(filtered!.diff).toContain("-real");
    expect(filtered!.diff).toContain("+real2");
    expect(filtered!.diff.endsWith("\n... [diff truncated]")).toBe(true);
  });

  it("filters a list of changes and drops whitespace-only files from it", () => {
    const changes: FileChangeEntry[] = [
      {
        path: "src/ws.ts",
        status: "modified",
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const a = 1;\n+const a  = 1;",
      },
      {
        path: "src/real.ts",
        status: "modified",
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;",
      },
    ];
    expect(filterChangesForWhitespace(changes)).toEqual([changes[1]]);
  });
});
