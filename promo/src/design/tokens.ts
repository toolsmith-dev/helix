/**
 * Helix Promo Design Tokens, Timing Contract & Real Helix Theme Palettes.
 *
 * Theme presets are extracted directly from `src/themes.ts` so the promo video
 * renders authentic Helix colors, plus the AI-generated `Cyberpunk Neon Glass`
 * showcase theme for Act 5.
 */

import cuesData from "./cues.json";

export const CUES = cuesData;
export const SAFE_ZONES = cuesData.safeZones;
export const CAPTAIN_BLISS_CUES = cuesData.compositions.captainBliss;
export const CAPTAIN_WORKFLOW_CUES = cuesData.compositions.captainWorkflow;
export const SIMPLE_VS_ADVANCED_CUES = cuesData.compositions.simpleVsAdvanced;
export const HELIX_PROMO_CUES = cuesData.compositions.helixPromo;

export type CaptainWorkflowActId =
  | "hook"
  | "dispatch"
  | "workstreamsWakeups"
  | "inboxAlert"
  | "milestoneDiff"
  | "outro";

export type CaptainWorkflowCueKey = keyof typeof CAPTAIN_WORKFLOW_CUES.cues;

export const CAPTAIN_WORKFLOW_DURATION_FRAMES = CAPTAIN_WORKFLOW_CUES.durationFrames;
export const CAPTAIN_WORKFLOW_DURATION_SECONDS = CAPTAIN_WORKFLOW_CUES.durationSeconds;

export const getCaptainWorkflowCueFrame = (key: CaptainWorkflowCueKey): number =>
  CAPTAIN_WORKFLOW_CUES.cues[key].frame;

export const getCaptainWorkflowCueSec = (key: CaptainWorkflowCueKey): number =>
  CAPTAIN_WORKFLOW_CUES.cues[key].sec;

export const getCaptainWorkflowSection = (id: CaptainWorkflowActId) => {
  const section = CAPTAIN_WORKFLOW_CUES.sections.find((s) => s.id === id);
  if (!section) {
    throw new Error(`Unknown captainWorkflow section: ${id}`);
  }
  return section;
};

// ---------------------------------------------------------------------------
// Timing & Rhythm Contract (120 BPM · 30 FPS · 78.0s — driven by cues.json)
// ---------------------------------------------------------------------------

export const FPS = cuesData.fps;
export const BPM = HELIX_PROMO_CUES.bpm;
export const FRAMES_PER_BEAT = HELIX_PROMO_CUES.framesPerBeat; // 15
export const FRAMES_PER_BAR = HELIX_PROMO_CUES.framesPerBar; // 60
export const TOTAL_FRAMES = HELIX_PROMO_CUES.durationFrames; // 2340 (78.0s)
export const TOTAL_DURATION_SECONDS = HELIX_PROMO_CUES.durationSeconds;

export interface ActTiming {
  readonly id: ActId;
  readonly index: number;
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly duration: number;
  readonly startSeconds: number;
  readonly endSeconds: number;
}

export type ActId =
  | "act1"
  | "act2"
  | "act3"
  | "act4"
  | "act5"
  | "act6"
  | "act7"
  | "act8";

export const ACT_TIMING = {
  act1: {
    id: "act1",
    index: 1,
    name: "Agitate",
    start: 0,
    end: 360,
    duration: 360,
    startSeconds: 0,
    endSeconds: 12,
    /** Hard audio/visual silence beat before the drop (0:11.5–0:12.0) */
    silenceStart: 345,
    silenceEnd: 360,
  },
  act2: {
    id: "act2",
    index: 2,
    name: "Reveal",
    start: 360,
    end: 540,
    duration: 180,
    startSeconds: 12,
    endSeconds: 18,
    /** Bass drop lands exactly on frame 360 (0:12.0) */
    bassDropFrame: 360,
  },
  act3: {
    id: "act3",
    index: 3,
    name: "Agent Hub",
    start: 540,
    end: 840,
    duration: 300,
    startSeconds: 18,
    endSeconds: 28,
  },
  act4: {
    id: "act4",
    index: 4,
    name: "Local Voice",
    start: 840,
    end: 1080,
    duration: 240,
    startSeconds: 28,
    endSeconds: 36,
  },
  act5: {
    id: "act5",
    index: 5,
    name: "Themes & AI Theme Builder",
    start: 1080,
    end: 1440,
    duration: 360,
    startSeconds: 36,
    endSeconds: 48,
  },
  act6: {
    id: "act6",
    index: 6,
    name: "Multi-Model Agent Teamwork",
    start: 1440,
    end: 1740,
    duration: 300,
    startSeconds: 48,
    endSeconds: 58,
  },
  act7: {
    id: "act7",
    index: 7,
    name: "Captain Mode & Simple View",
    start: 1740,
    end: 2040,
    duration: 300,
    startSeconds: 58,
    endSeconds: 68,
  },
  act8: {
    id: "act8",
    index: 8,
    name: "Power Bento & Outro CTA",
    start: 2040,
    end: 2340,
    duration: 300,
    startSeconds: 68,
    endSeconds: 78,
  },
} as const;

export const ACT_LIST: readonly ActTiming[] = [
  ACT_TIMING.act1,
  ACT_TIMING.act2,
  ACT_TIMING.act3,
  ACT_TIMING.act4,
  ACT_TIMING.act5,
  ACT_TIMING.act6,
  ACT_TIMING.act7,
  ACT_TIMING.act8,
];

export const beatToFrame = (beat: number): number =>
  Math.round(beat * FRAMES_PER_BEAT);

export const barToFrame = (bar: number): number =>
  Math.round(bar * FRAMES_PER_BAR);

export const secToFrame = (seconds: number): number =>
  Math.round(seconds * FPS);

/** Returns 0..1 progress within the current 15-frame beat. */
export const getBeatPhase = (frame: number): number =>
  (((frame % FRAMES_PER_BEAT) + FRAMES_PER_BEAT) % FRAMES_PER_BEAT) /
  FRAMES_PER_BEAT;

/** Sharp 1 -> 0 impulse on every beat downbeat (exponential decay). */
export const getBeatImpulse = (frame: number, decay = 5.5): number => {
  const phase = getBeatPhase(frame);
  return Math.exp(-phase * decay);
};

// ---------------------------------------------------------------------------
// Composition Dimensions & Safe Areas
// ---------------------------------------------------------------------------

export type PromoFormat = "landscape" | "vertical";

export const FORMAT_SPECS: Record<
  PromoFormat,
  {
    id: string;
    width: number;
    height: number;
    safePaddingX: number;
    safePaddingY: number;
  }
> = {
  landscape: {
    id: "HelixPromoLandscape",
    width: 1920,
    height: 1080,
    safePaddingX: 96,
    safePaddingY: 64,
  },
  vertical: {
    id: "HelixPromoVertical",
    width: 1080,
    height: 1920,
    safePaddingX: 64,
    safePaddingY: 128,
  },
};

// ---------------------------------------------------------------------------
// Media Asset Paths (relative to `promo/public/`, use with `staticFile()`)
// ---------------------------------------------------------------------------

export const MEDIA_PATHS = {
  favicon: "media/favicon.svg",
  demoUnifiedHarness: "media/demo-unified-harness.mp4",
  demoAgentTeamwork: "media/demo-agent-teamwork.mp4",
  shotWorkspace: "media/shot-getting-started-workspace.png",
  shotTeamworkDag: "media/shot-teamwork-drawer-dag.png",
  shotMobilePwa: "media/shot-mobile-pwa-chat.png",
  soundtrack: "audio/soundtrack.wav",
} as const;

// ---------------------------------------------------------------------------
// Typography & Brand Palette
// ---------------------------------------------------------------------------

export const FONT_FAMILIES = {
  display: "'Plus Jakarta Sans', 'Inter', system-ui, -apple-system, sans-serif",
  sans: "'Inter', system-ui, -apple-system, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
} as const;

export const BRAND = {
  /** Tron Grid deep midnight canvas */
  bgDeep: "#060b14",
  /** Helix OLED background */
  bgOled: "#090a0d",
  /** Favicon rounded square fill */
  bgIcon: "#0d1119",
  /** Tron Grid electric cyan */
  electricCyan: "#00d9ff",
  /** Favicon strand 2 cyan */
  cyan: "#38bdf8",
  /** Favicon strand 1 cobalt */
  cobalt: "#60a5fa",
  /** Helix OLED primary cobalt */
  cobaltStrong: "#3b82f6",
  /** Favicon upper node */
  skyLight: "#93c5fd",
  /** Accent palette from Helix `ACCENT_COLOR_PRESETS` */
  violet: "#8b5cf6",
  emerald: "#10b981",
  amber: "#f59e0b",
  rose: "#f43f5e",
  tangerine: "#f97316",
  magentaNeon: "#f43ff0",
  /** Surfaces & typography */
  textPrimary: "#f8fafc",
  textSecondary: "#94a3b8",
  textMuted: "#64748b",
  borderSubtle: "rgba(148, 163, 184, 0.18)",
  borderCyan: "rgba(56, 189, 248, 0.32)",
} as const;

// ---------------------------------------------------------------------------
// Real Helix Theme Palettes (extracted from `src/themes.ts`)
// + Cyberpunk Neon Glass (AI Theme Builder showcase)
// ---------------------------------------------------------------------------

export type ThemePolarity = "dark" | "light";

export interface ThemeGlassSettings {
  enabled: boolean;
  surfaceOpacity: number;
  popoverOpacity: number;
  blurPx: number;
  borderOpacity: number;
  ambientGlow: number;
}

export interface PromoThemeTokens {
  background: string;
  foreground: string;
  card: string;
  "card-foreground": string;
  popover: string;
  "popover-foreground": string;
  primary: string;
  "primary-foreground": string;
  secondary: string;
  "secondary-foreground": string;
  muted: string;
  "muted-foreground": string;
  accent: string;
  "accent-foreground": string;
  destructive: string;
  "destructive-foreground": string;
  border: string;
  input: string;
  ring: string;
  "code-bg": string;
  "code-border": string;
}

export type PromoThemeId =
  | "tron-grid"
  | "helix-oled"
  | "midnight-slate"
  | "tokyo-night"
  | "catppuccin-mocha"
  | "nord"
  | "high-contrast-dark"
  | "helix-paper"
  | "warm-alabaster"
  | "catppuccin-latte"
  | "rose-pine-dawn"
  | "high-contrast-light"
  | "cyberpunk-neon-glass";

export interface PromoThemePreset {
  id: PromoThemeId;
  polarity: ThemePolarity;
  label: string;
  description: string;
  metaThemeColor: string;
  accentHex: string;
  secondaryGlowHex?: string;
  tokens: PromoThemeTokens;
  glass?: ThemeGlassSettings;
}

const DARK_DESTRUCTIVE = "0 72% 51%";
const LIGHT_DESTRUCTIVE = "0 72% 41%";
const DESTRUCTIVE_FOREGROUND = "0 0% 98%";
const NEAR_WHITE = "0 0% 98%";
const NEAR_BLACK = "240 10% 6%";

/** Convert a Helix HSL triplet (`"218.6 53.8% 5.1%"`) to a CSS `hsl(...)` string. */
export const hsl = (triplet: string, alpha?: number): string =>
  alpha === undefined ? `hsl(${triplet})` : `hsl(${triplet} / ${alpha})`;

export const HELIX_THEMES: Record<PromoThemeId, PromoThemePreset> = {
  "tron-grid": {
    id: "tron-grid",
    polarity: "dark",
    label: "Tron Grid",
    description: "Deep midnight navy with electric cyan grid accents.",
    metaThemeColor: "#060b14",
    accentHex: "#00d9ff",
    tokens: {
      background: "218.6 53.8% 5.1%",
      foreground: "202.8 100% 94.3%",
      card: "218.4 53.2% 9.2%",
      "card-foreground": "202.8 100% 94.3%",
      popover: "217.7 52.2% 13.1%",
      "popover-foreground": "201 100% 96.1%",
      primary: "189.2 100% 50%",
      "primary-foreground": "203.5 79.3% 5.7%",
      secondary: "216.3 51.1% 18.4%",
      "secondary-foreground": "200 100% 90%",
      muted: "216.9 49.4% 15.5%",
      "muted-foreground": "205.6 46.6% 68.4%",
      accent: "207 63.8% 18.4%",
      "accent-foreground": "186.1 100% 71.2%",
      destructive: "3.6 72.5% 45.7%",
      "destructive-foreground": "12 100% 98%",
      border: "210.5 56.2% 20.6%",
      input: "210.4 55.7% 25.7%",
      ring: "189.2 100% 50%",
      "code-bg": "220 60% 3.9%",
      "code-border": "207.1 65.8% 21.8%",
    },
  },
  "helix-oled": {
    id: "helix-oled",
    polarity: "dark",
    label: "Helix OLED",
    description: "Deep OLED black with crisp cobalt accents.",
    metaThemeColor: "#090a0d",
    accentHex: "#3b82f6",
    tokens: {
      background: "225 18% 4.3%",
      foreground: "0 0% 98%",
      card: "228 15% 6.5%",
      "card-foreground": "0 0% 98%",
      popover: "228 14% 8.5%",
      "popover-foreground": "0 0% 98%",
      primary: "217.2 91.2% 59.8%",
      "primary-foreground": "222.2 47.4% 11.2%",
      secondary: "228 10% 13%",
      "secondary-foreground": "0 0% 98%",
      muted: "228 10% 13%",
      "muted-foreground": "225 8% 64%",
      accent: "228 10% 13%",
      "accent-foreground": "0 0% 98%",
      destructive: DARK_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "228 10% 16%",
      input: "228 10% 16%",
      ring: "217.2 91.2% 59.8%",
      "code-bg": "228 16% 5.5%",
      "code-border": "228 10% 16%",
    },
  },
  "midnight-slate": {
    id: "midnight-slate",
    polarity: "dark",
    label: "Midnight Slate",
    description: "Elevated cool charcoal with soft slate contrast.",
    metaThemeColor: "#11151d",
    accentHex: "#4d9bff",
    tokens: {
      background: "222 24% 9%",
      foreground: "210 25% 96%",
      card: "222 22% 12%",
      "card-foreground": "210 25% 96%",
      popover: "222 20% 14.5%",
      "popover-foreground": "210 25% 96%",
      primary: "213 94% 64%",
      "primary-foreground": NEAR_WHITE,
      secondary: "220 18% 17%",
      "secondary-foreground": "210 25% 96%",
      muted: "220 18% 17%",
      "muted-foreground": "215 16% 65%",
      accent: "220 18% 17%",
      "accent-foreground": "210 25% 96%",
      destructive: DARK_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "220 16% 21%",
      input: "220 16% 21%",
      ring: "213 94% 64%",
      "code-bg": "222 26% 7.5%",
      "code-border": "220 16% 21%",
    },
  },
  "tokyo-night": {
    id: "tokyo-night",
    polarity: "dark",
    label: "Tokyo Night",
    description: "Indigo-tinted twilight with electric periwinkle.",
    metaThemeColor: "#161722",
    accentHex: "#7aa2f7",
    tokens: {
      background: "235 21% 11%",
      foreground: "227 68% 88%",
      card: "234 21% 14%",
      "card-foreground": "227 68% 88%",
      popover: "234 20% 17%",
      "popover-foreground": "227 68% 88%",
      primary: "221 89% 72%",
      "primary-foreground": NEAR_WHITE,
      secondary: "235 19% 20%",
      "secondary-foreground": "227 68% 88%",
      muted: "235 19% 20%",
      "muted-foreground": "229 22% 60%",
      accent: "235 19% 20%",
      "accent-foreground": "227 68% 88%",
      destructive: DARK_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "235 18% 24%",
      input: "235 18% 24%",
      ring: "221 89% 72%",
      "code-bg": "236 23% 9%",
      "code-border": "235 18% 24%",
    },
  },
  "catppuccin-mocha": {
    id: "catppuccin-mocha",
    polarity: "dark",
    label: "Catppuccin Mocha",
    description: "Warm dark espresso with pastel lavender.",
    metaThemeColor: "#1e1e2e",
    accentHex: "#b4befe",
    tokens: {
      background: "240 21% 15%",
      foreground: "226 64% 88%",
      card: "240 21% 12%",
      "card-foreground": "226 64% 88%",
      popover: "237 16% 20%",
      "popover-foreground": "226 64% 88%",
      primary: "232 97% 85%",
      "primary-foreground": NEAR_BLACK,
      secondary: "237 16% 23%",
      "secondary-foreground": "226 64% 88%",
      muted: "237 16% 23%",
      "muted-foreground": "228 24% 68%",
      accent: "237 16% 23%",
      "accent-foreground": "226 64% 88%",
      destructive: DARK_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "234 14% 28%",
      input: "234 14% 28%",
      ring: "232 97% 85%",
      "code-bg": "240 23% 10%",
      "code-border": "234 14% 28%",
    },
  },
  nord: {
    id: "nord",
    polarity: "dark",
    label: "Nord",
    description: "Arctic polar night with frost cyan.",
    metaThemeColor: "#272c36",
    accentHex: "#88c0d0",
    tokens: {
      background: "220 16% 18%",
      foreground: "218 27% 92%",
      card: "222 16% 22%",
      "card-foreground": "218 27% 92%",
      popover: "220 17% 25%",
      "popover-foreground": "218 27% 92%",
      primary: "193 43% 67%",
      "primary-foreground": NEAR_BLACK,
      secondary: "220 16% 28%",
      "secondary-foreground": "218 27% 92%",
      muted: "220 16% 28%",
      "muted-foreground": "219 18% 68%",
      accent: "220 16% 28%",
      "accent-foreground": "218 27% 92%",
      destructive: DARK_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "220 16% 32%",
      input: "220 16% 32%",
      ring: "193 43% 67%",
      "code-bg": "220 18% 15%",
      "code-border": "220 16% 32%",
    },
  },
  "high-contrast-dark": {
    id: "high-contrast-dark",
    polarity: "dark",
    label: "High Contrast Dark",
    description: "Pure black with WCAG AAA borders and text.",
    metaThemeColor: "#000000",
    accentHex: "#52a8ff",
    tokens: {
      background: "0 0% 0%",
      foreground: "0 0% 100%",
      card: "0 0% 4%",
      "card-foreground": "0 0% 100%",
      popover: "0 0% 7%",
      "popover-foreground": "0 0% 100%",
      primary: "210 100% 66%",
      "primary-foreground": NEAR_WHITE,
      secondary: "0 0% 14%",
      "secondary-foreground": "0 0% 100%",
      muted: "0 0% 14%",
      "muted-foreground": "0 0% 78%",
      accent: "0 0% 14%",
      "accent-foreground": "0 0% 100%",
      destructive: "0 90% 60%",
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "0 0% 42%",
      input: "0 0% 42%",
      ring: "210 100% 66%",
      "code-bg": "0 0% 3%",
      "code-border": "0 0% 42%",
    },
  },
  "helix-paper": {
    id: "helix-paper",
    polarity: "light",
    label: "Helix Paper",
    description: "Crisp daylight white with neutral zinc chrome.",
    metaThemeColor: "#ffffff",
    accentHex: "#2563eb",
    tokens: {
      background: "0 0% 100%",
      foreground: "240 10% 6%",
      card: "240 10% 98.5%",
      "card-foreground": "240 10% 6%",
      popover: "0 0% 100%",
      "popover-foreground": "240 10% 6%",
      primary: "221.2 83.2% 53.3%",
      "primary-foreground": "210 40% 98%",
      secondary: "240 5% 95%",
      "secondary-foreground": "240 10% 6%",
      muted: "240 5% 95%",
      "muted-foreground": "240 4% 43%",
      accent: "240 5% 95%",
      "accent-foreground": "240 10% 6%",
      destructive: LIGHT_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "240 6% 88%",
      input: "240 6% 88%",
      ring: "221.2 83.2% 53.3%",
      "code-bg": "240 6% 96.5%",
      "code-border": "240 6% 88%",
    },
  },
  "warm-alabaster": {
    id: "warm-alabaster",
    polarity: "light",
    label: "Warm Alabaster",
    description: "Soft paper tone engineered for long reading sessions.",
    metaThemeColor: "#f9f7f3",
    accentHex: "#1b67da",
    tokens: {
      background: "40 25% 97%",
      foreground: "30 14% 12%",
      card: "40 22% 94.5%",
      "card-foreground": "30 14% 12%",
      popover: "40 25% 98%",
      "popover-foreground": "30 14% 12%",
      primary: "217 78% 48%",
      "primary-foreground": NEAR_WHITE,
      secondary: "38 18% 91%",
      "secondary-foreground": "30 14% 12%",
      muted: "38 18% 91%",
      "muted-foreground": "30 8% 42%",
      accent: "38 18% 91%",
      "accent-foreground": "30 14% 12%",
      destructive: LIGHT_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "36 14% 84%",
      input: "36 14% 84%",
      ring: "217 78% 48%",
      "code-bg": "38 20% 93%",
      "code-border": "36 14% 84%",
    },
  },
  "catppuccin-latte": {
    id: "catppuccin-latte",
    polarity: "light",
    label: "Catppuccin Latte",
    description: "Cool pastel cream with crisp indigo.",
    metaThemeColor: "#eff1f5",
    accentHex: "#4259fb",
    tokens: {
      background: "220 23% 95%",
      foreground: "234 16% 25%",
      card: "220 22% 92%",
      "card-foreground": "234 16% 25%",
      popover: "220 23% 97%",
      "popover-foreground": "234 16% 25%",
      primary: "231 97% 62%",
      "primary-foreground": NEAR_WHITE,
      secondary: "223 16% 87%",
      "secondary-foreground": "234 16% 25%",
      muted: "223 16% 87%",
      "muted-foreground": "233 12% 42%",
      accent: "223 16% 87%",
      "accent-foreground": "234 16% 25%",
      destructive: LIGHT_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "225 14% 80%",
      input: "225 14% 80%",
      ring: "231 97% 62%",
      "code-bg": "220 21% 90%",
      "code-border": "225 14% 80%",
    },
  },
  "rose-pine-dawn": {
    id: "rose-pine-dawn",
    polarity: "light",
    label: "Rosé Pine Dawn",
    description: "Warm sunlit ivory with muted pine accents.",
    metaThemeColor: "#faf4ed",
    accentHex: "#31748f",
    tokens: {
      background: "32 57% 95%",
      foreground: "248 19% 30%",
      card: "35 100% 98%",
      "card-foreground": "248 19% 30%",
      popover: "32 45% 97%",
      "popover-foreground": "248 19% 30%",
      primary: "197 49% 38%",
      "primary-foreground": NEAR_WHITE,
      secondary: "33 43% 90%",
      "secondary-foreground": "248 19% 30%",
      muted: "33 43% 90%",
      "muted-foreground": "248 12% 45%",
      accent: "33 43% 90%",
      "accent-foreground": "248 19% 30%",
      destructive: LIGHT_DESTRUCTIVE,
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "32 25% 84%",
      input: "32 25% 84%",
      ring: "197 49% 38%",
      "code-bg": "33 42% 92%",
      "code-border": "32 25% 84%",
    },
  },
  "high-contrast-light": {
    id: "high-contrast-light",
    polarity: "light",
    label: "High Contrast Light",
    description: "Pure white with stark borders and WCAG AAA contrast.",
    metaThemeColor: "#ffffff",
    accentHex: "#0040c2",
    tokens: {
      background: "0 0% 100%",
      foreground: "0 0% 0%",
      card: "0 0% 98%",
      "card-foreground": "0 0% 0%",
      popover: "0 0% 100%",
      "popover-foreground": "0 0% 0%",
      primary: "220 100% 38%",
      "primary-foreground": NEAR_WHITE,
      secondary: "0 0% 93%",
      "secondary-foreground": "0 0% 0%",
      muted: "0 0% 93%",
      "muted-foreground": "0 0% 22%",
      accent: "0 0% 93%",
      "accent-foreground": "0 0% 0%",
      destructive: "0 90% 36%",
      "destructive-foreground": DESTRUCTIVE_FOREGROUND,
      border: "0 0% 28%",
      input: "0 0% 28%",
      ring: "220 100% 38%",
      "code-bg": "0 0% 96%",
      "code-border": "0 0% 28%",
    },
  },
  "cyberpunk-neon-glass": {
    id: "cyberpunk-neon-glass",
    polarity: "dark",
    label: "Cyberpunk Neon Glass",
    description:
      "AI-generated translucent obsidian glass with electric magenta & cyan neon glow.",
    metaThemeColor: "#0a0414",
    accentHex: "#f43ff0",
    secondaryGlowHex: "#00f0ff",
    tokens: {
      background: "272 68% 5%",
      foreground: "296 100% 96%",
      card: "274 52% 11%",
      "card-foreground": "296 100% 96%",
      popover: "276 50% 14%",
      "popover-foreground": "296 100% 97%",
      primary: "301 90% 60%",
      "primary-foreground": "272 70% 6%",
      secondary: "270 46% 18%",
      "secondary-foreground": "188 100% 84%",
      muted: "272 42% 16%",
      "muted-foreground": "282 32% 72%",
      accent: "188 94% 48%",
      "accent-foreground": "272 70% 6%",
      destructive: "348 92% 58%",
      "destructive-foreground": NEAR_WHITE,
      border: "301 76% 42%",
      input: "286 60% 28%",
      ring: "188 100% 50%",
      "code-bg": "274 62% 7%",
      "code-border": "188 85% 38%",
    },
    glass: {
      enabled: true,
      surfaceOpacity: 0.58,
      popoverOpacity: 0.68,
      blurPx: 20,
      borderOpacity: 0.48,
      ambientGlow: 0.82,
    },
  },
};

export const DARK_THEME_IDS: readonly PromoThemeId[] = [
  "tron-grid",
  "helix-oled",
  "midnight-slate",
  "tokyo-night",
  "catppuccin-mocha",
  "nord",
  "high-contrast-dark",
];

export const LIGHT_THEME_IDS: readonly PromoThemeId[] = [
  "helix-paper",
  "warm-alabaster",
  "catppuccin-latte",
  "rose-pine-dawn",
  "high-contrast-light",
];

/** Curated showcase order for Act 5 theme cycling + AI Theme Builder climax. */
export const SHOWCASE_THEME_IDS: readonly PromoThemeId[] = [
  "tron-grid",
  "tokyo-night",
  "catppuccin-mocha",
  "nord",
  "helix-paper",
  "rose-pine-dawn",
  "cyberpunk-neon-glass",
];
