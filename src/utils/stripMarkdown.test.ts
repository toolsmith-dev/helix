import { describe, expect, it } from "vitest";
import { stripMarkdown, stripMarkdownToPlainText } from "./stripMarkdown";

describe("stripMarkdown", () => {
  it("strips headings, bold, italic, and inline code from a realistic workstream preview", () => {
    const input =
      "## Verdict: **Ready to Approve** *(pending Frontend CI green)* Commit `b081573` looks clean.";
    expect(stripMarkdown(input)).toBe(
      "Verdict: Ready to Approve (pending Frontend CI green) Commit b081573 looks clean.",
    );
  });

  it("strips links, images, strikethrough, and blockquotes", () => {
    const input = [
      "> See [PR #59](https://github.com/org/repo/pull/59) and ![badge](https://img.shields.io/ci.svg) ~~old~~.",
    ].join("\n");
    expect(stripMarkdown(input)).toBe("See PR #59 and badge old.");
  });

  it("strips unordered, ordered, and task list markers across multiple lines", () => {
    const input = [
      "- [x] Fix login bug",
      "- Add unit tests",
      "1. Run cargo test",
      "2) Push branch",
    ].join("\n");
    expect(stripMarkdown(input)).toBe(
      "Fix login bug Add unit tests Run cargo test Push branch",
    );
  });

  it("unwraps fenced code blocks and preserves snake_case identifiers", () => {
    const input = [
      "Updated `session_kind` and `_private`:",
      "```ts",
      "const my_var_name = true;",
      "```",
      "Now _really_ fast and __done__.",
    ].join("\n");
    expect(stripMarkdown(input)).toBe(
      "Updated session_kind and _private: const my_var_name = true; Now really fast and done.",
    );
  });

  it("returns empty string for empty or divider-only input", () => {
    expect(stripMarkdown("")).toBe("");
    expect(stripMarkdown("---")).toBe("");
    expect(stripMarkdown("   \n\n   ")).toBe("");
  });
});

describe("stripMarkdownToPlainText", () => {
  it("strips bold, inline code, links, and bullets for hover tooltips", () => {
    const input =
      "Shipped **PR [#109](https://github.com/toolsmith-dev/helix/pull/109)** in `ActionNeededCard.tsx`";
    expect(stripMarkdownToPlainText(input)).toBe(
      "Shipped PR #109 in ActionNeededCard.tsx",
    );
  });

  it("handles null, undefined, and empty inputs safely", () => {
    expect(stripMarkdownToPlainText(null)).toBe("");
    expect(stripMarkdownToPlainText(undefined)).toBe("");
    expect(stripMarkdownToPlainText("")).toBe("");
  });
});
