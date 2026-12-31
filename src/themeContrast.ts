import {
  contrastRatio,
  type ThemeTokenKey,
  type ThemeTokens,
} from "./themes";

/** WCAG 2.x AA minimum contrast ratio for normal-size text. */
export const WCAG_AA_NORMAL_TEXT_MIN_RATIO = 4.5;

export type ThemeContrastPairId =
  | "canvas"
  | "card"
  | "popover"
  | "primary"
  | "secondary"
  | "muted"
  | "accent"
  | "destructive"
  | "code";

export interface ThemeContrastPair {
  id: ThemeContrastPairId;
  /** Foreground (text) token rendered on top of the background token. */
  foregroundToken: ThemeTokenKey;
  /** Background (surface) token behind the text. */
  backgroundToken: ThemeTokenKey;
}

/**
 * Key semantic text/background pairings used across the app shell, cards,
 * sidebar (which sits on the card surface), buttons, menus, and code blocks.
 */
export const THEME_CONTRAST_PAIRS: readonly ThemeContrastPair[] = [
  { id: "canvas", foregroundToken: "foreground", backgroundToken: "background" },
  { id: "card", foregroundToken: "card-foreground", backgroundToken: "card" },
  { id: "popover", foregroundToken: "popover-foreground", backgroundToken: "popover" },
  { id: "primary", foregroundToken: "primary-foreground", backgroundToken: "primary" },
  { id: "secondary", foregroundToken: "secondary-foreground", backgroundToken: "secondary" },
  { id: "muted", foregroundToken: "muted-foreground", backgroundToken: "muted" },
  { id: "accent", foregroundToken: "accent-foreground", backgroundToken: "accent" },
  { id: "destructive", foregroundToken: "destructive-foreground", backgroundToken: "destructive" },
  { id: "code", foregroundToken: "foreground", backgroundToken: "code-bg" },
];

export interface ThemeContrastPairResult extends ThemeContrastPair {
  /** WCAG 2.x contrast ratio in [1, 21], or null when a token is invalid. */
  ratio: number | null;
  passes: boolean;
}

export interface ThemeContrastAudit {
  threshold: number;
  results: ThemeContrastPairResult[];
  failures: ThemeContrastPairResult[];
  passes: boolean;
}

/**
 * Pure WCAG contrast audit over a resolved theme token set. Works for both
 * light and dark variants since it only consumes the semantic tokens.
 */
export function auditThemeContrast(
  tokens: Readonly<ThemeTokens>,
): ThemeContrastAudit {
  const results: ThemeContrastPairResult[] = THEME_CONTRAST_PAIRS.map(
    (pair) => {
      const ratio = contrastRatio(
        tokens[pair.foregroundToken],
        tokens[pair.backgroundToken],
      );
      return {
        ...pair,
        ratio,
        passes: ratio !== null && ratio >= WCAG_AA_NORMAL_TEXT_MIN_RATIO,
      };
    },
  );
  const failures = results.filter((result) => !result.passes);
  return {
    threshold: WCAG_AA_NORMAL_TEXT_MIN_RATIO,
    results,
    failures,
    passes: failures.length === 0,
  };
}

/** Format a contrast ratio for display, e.g. "21.00:1"; "—" when invalid. */
export function formatContrastRatio(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${ratio.toFixed(2)}:1`;
}
