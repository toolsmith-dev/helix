import { afterEach, describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "./diffComments";
import {
  DIFF_VIEW_MODE_STORAGE_KEY,
  buildSplitDiffRows,
  getDiffLineCode,
  isDiffViewMode,
  loadDiffViewMode,
  saveDiffViewMode,
} from "./diffView";

function splitRowsFor(diff: string) {
  return buildSplitDiffRows(parseUnifiedDiff(diff.split("\n")).parsedLines);
}

describe("diffView", () => {
  afterEach(() => {
    window.localStorage.removeItem(DIFF_VIEW_MODE_STORAGE_KEY);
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
});
