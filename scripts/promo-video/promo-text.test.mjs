import { describe, expect, it } from "vitest";
import { EM_DASH, EN_DASH, findEmDashFields, sanitizePromoText } from "./promo-text.mjs";

describe("sanitizePromoText", () => {
  it("replaces em-dashes with spaced plain hyphens", () => {
    expect(sanitizePromoText("Helix Workflows \u2014 Visual DAGs")).toBe(
      "Helix Workflows - Visual DAGs",
    );
    expect(sanitizePromoText("one\u2014two")).toBe("one - two");
    expect(sanitizePromoText("a \u2014 b \u2014 c")).toBe("a - b - c");
    expect(sanitizePromoText("a\u2014 \u2014b")).toBe("a - b");
  });

  it("replaces en-dashes with plain hyphens without adding spaces", () => {
    expect(sanitizePromoText("4\u201320 seconds")).toBe("4-20 seconds");
    expect(sanitizePromoText("Try Helix \u2013 today")).toBe("Try Helix - today");
  });

  it("leaves clean text unchanged and returns non-strings as-is", () => {
    const clean = "Plain hyphens - commas, colons: periods. Keep (parentheses).";
    expect(sanitizePromoText(clean)).toBe(clean);
    expect(sanitizePromoText(null)).toBeNull();
    expect(sanitizePromoText(42)).toBe(42);
  });

  it("uses the U+2014 and U+2013 code points", () => {
    expect(EM_DASH).toBe("\u2014");
    expect(EN_DASH).toBe("\u2013");
  });
});

describe("findEmDashFields", () => {
  it("lists nested object and array paths containing em-dashes", () => {
    const offenders = findEmDashFields({
      title: "Helix \u2014 Demo",
      closingPhrase: "Plain",
      scenes: [
        { caption: "Fast \u2014 safe", narration: "Clean" },
        { caption: "Clean", narration: "Wait \u2014 what" },
      ],
      outro: { narration: "Bye" },
    });
    expect(offenders).toEqual([
      { path: "title", value: "Helix \u2014 Demo" },
      { path: "scenes[0].caption", value: "Fast \u2014 safe" },
      { path: "scenes[1].narration", value: "Wait \u2014 what" },
    ]);
  });

  it("ignores clean text and en-dashes", () => {
    expect(findEmDashFields({ title: "Clean", caption: "Ranges 4\u201320 are fine." })).toEqual([]);
  });
});
