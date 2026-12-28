import { describe, expect, it } from "vitest";
import { isMarkdownUserMessage } from "./messageMetadata";

describe("isMarkdownUserMessage", () => {
  it("returns true only when metadata has literal renderMarkdown: true", () => {
    expect(isMarkdownUserMessage(JSON.stringify({ renderMarkdown: true }))).toBe(true);
    expect(
      isMarkdownUserMessage(
        JSON.stringify({ delegatedByCaptainId: "cap-1", renderMarkdown: true }),
      ),
    ).toBe(true);
  });

  it("fails closed for missing, non-boolean, non-object, and malformed metadata", () => {
    expect(isMarkdownUserMessage(undefined)).toBe(false);
    expect(isMarkdownUserMessage(null)).toBe(false);
    expect(isMarkdownUserMessage("")).toBe(false);
    expect(isMarkdownUserMessage("not json")).toBe(false);
    expect(isMarkdownUserMessage("{")).toBe(false);
    expect(isMarkdownUserMessage("null")).toBe(false);
    expect(isMarkdownUserMessage("[]")).toBe(false);
    expect(isMarkdownUserMessage(JSON.stringify({}))).toBe(false);
    expect(isMarkdownUserMessage(JSON.stringify({ renderMarkdown: false }))).toBe(false);
    expect(isMarkdownUserMessage(JSON.stringify({ renderMarkdown: "true" }))).toBe(false);
    expect(isMarkdownUserMessage(JSON.stringify({ renderMarkdown: 1 }))).toBe(false);
  });
});
