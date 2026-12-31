import { describe, expect, it } from "vitest";
import {
  auditThemeContrast,
  formatContrastRatio,
  THEME_CONTRAST_PAIRS,
  WCAG_AA_NORMAL_TEXT_MIN_RATIO,
} from "./themeContrast";
import {
  clonePresetToCustomTheme,
  contrastRatio,
  getPresetById,
  hexToHsl,
  resolveCustomThemeAsPreset,
  THEME_TOKEN_KEYS,
  type CustomTheme,
  type ThemeTokens,
} from "./themes";

describe("theme contrast audit", () => {
  it("computes #000000 on #ffffff as 21:1 and passes the audit", () => {
    const black = hexToHsl("#000000");
    const white = hexToHsl("#ffffff");
    expect(black).not.toBeNull();
    expect(white).not.toBeNull();
    expect(contrastRatio(black!, white!)).toBeCloseTo(21, 5);
    expect(formatContrastRatio(contrastRatio(black!, white!))).toBe("21.00:1");

    const tokens: ThemeTokens = {
      ...getPresetById("helix-paper").tokens,
      background: black!,
      foreground: white!,
      "code-bg": black!,
    };
    const audit = auditThemeContrast(tokens);
    expect(audit.threshold).toBe(WCAG_AA_NORMAL_TEXT_MIN_RATIO);
    expect(audit.passes).toBe(true);
    expect(audit.failures).toEqual([]);

    const canvas = audit.results.find((result) => result.id === "canvas");
    expect(canvas).toBeDefined();
    expect(canvas!.ratio).toBeCloseTo(21, 5);
    expect(canvas!.passes).toBe(true);
  });

  it("flags the known 3.49:1 teal primary pair in both dark and light variants", () => {
    // #1c989c on #ffffff: the teal primary/primary-foreground pair from QA.
    expect(contrastRatio("182 70% 36%", "0 0% 100%")).toBeCloseTo(3.49, 2);

    for (const basePresetId of ["tron-grid", "helix-paper"] as const) {
      const theme: CustomTheme = {
        ...clonePresetToCustomTheme(basePresetId, "Teal Custom"),
        overrides: {
          primary: "182 70% 36%",
          "primary-foreground": "0 0% 100%",
        },
      };
      const audit = auditThemeContrast(resolveCustomThemeAsPreset(theme).tokens);

      expect(audit.passes).toBe(false);
      expect(audit.failures).toHaveLength(1);
      const failure = audit.failures[0];
      expect(failure).toMatchObject({
        id: "primary",
        foregroundToken: "primary-foreground",
        backgroundToken: "primary",
        passes: false,
      });
      expect(failure.ratio).toBeCloseTo(3.49, 2);
      expect(formatContrastRatio(failure.ratio)).toBe("3.49:1");
    }
  });

  it("audits every semantic text/background pair and fails equal-color tokens", () => {
    const flatTokens = Object.fromEntries(
      THEME_TOKEN_KEYS.map((key) => [key, "0 0% 50%"]),
    ) as ThemeTokens;
    const audit = auditThemeContrast(flatTokens);

    expect(audit.passes).toBe(false);
    expect(audit.results).toHaveLength(THEME_CONTRAST_PAIRS.length);
    expect(audit.failures.map((result) => result.id)).toEqual(
      THEME_CONTRAST_PAIRS.map((pair) => pair.id),
    );
    for (const failure of audit.failures) {
      expect(failure.ratio).toBeCloseTo(1, 5);
      expect(failure.passes).toBe(false);
    }
  });

  it("treats invalid token colors as failing pairs with an unformatted ratio", () => {
    const tokens: ThemeTokens = {
      ...getPresetById("helix-paper").tokens,
      foreground: "not-a-color",
    };
    const audit = auditThemeContrast(tokens);
    const canvas = audit.results.find((result) => result.id === "canvas");

    expect(audit.passes).toBe(false);
    expect(canvas).toBeDefined();
    expect(canvas!.ratio).toBeNull();
    expect(canvas!.passes).toBe(false);
    expect(formatContrastRatio(null)).toBe("—");
  });
});
