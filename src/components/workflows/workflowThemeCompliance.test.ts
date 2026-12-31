import { describe, expect, it } from "vitest";
import { LIGHT_THEME_PRESETS } from "../../themes";

// Static node imports are unavailable because @types/node is not a project
// dependency, and jsdom's import.meta.url is not a file URL.
const fsSpecifier = ["node", "fs"].join(":");
const pathSpecifier = ["node", "path"].join(":");
const nodeFs = (await import(/* @vite-ignore */ fsSpecifier)) as {
  readFileSync: (filePath: string, encoding: "utf8") => string;
};
const nodePath = (await import(/* @vite-ignore */ pathSpecifier)) as {
  join: (...parts: string[]) => string;
};
// Node globals are untyped because @types/node is not installed in this project.
const nodeGlobal = globalThis as unknown as { process?: { cwd(): string } };
const repoRoot = nodeGlobal.process?.cwd() ?? "";
const indexCssRaw = nodeFs.readFileSync(
  nodePath.join(repoRoot, "src/index.css"),
  "utf8",
);
const tailwindConfigRaw = nodeFs.readFileSync(
  nodePath.join(repoRoot, "tailwind.config.js"),
  "utf8",
);

interface SourceFile {
  relativePath: string;
  source: string;
}

const workflowModules = import.meta.glob("./*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const teamworkModules = import.meta.glob(
  [
    "../teamwork/Workflow*.{ts,tsx}",
    "../teamwork/TeamworkComposerControl.tsx",
    "../teamwork/TeamworkDagGraph.tsx",
    "../teamwork/TeamworkGoalPrompt.tsx",
    "../teamwork/TeamworkTaskModal.tsx",
    "../teamwork/TeamworkRunDurationBadge.tsx",
    "../teamwork/roleVisualMeta.ts",
  ],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
) as Record<string, string>;

const actionNeededModules = import.meta.glob("../ActionNeededCard.tsx", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

// Recently added surfaces outside the workflow folder share the same
// theme-token contract; keep them under the static compliance scan so stock
// Tailwind palette utilities or `dark:` overrides cannot regress.
const recentlyAddedComponentModules = import.meta.glob(
  [
    "../AgentConnectionPanel.tsx",
    "../InterruptedSessionsBanner.tsx",
    "../ContextTransferModal.tsx",
    "../ModelFallbackSettingsSection.tsx",
    "../MissionControlKanbanBoard.tsx",
  ],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
) as Record<string, string>;

// Composer controls rendered inside SessionView/SessionComposer share the same
// theme-token contract; keep them under the static compliance scan so stock
// Tailwind palette utilities or `dark:` overrides cannot regress.
const composerControlModules = import.meta.glob(
  [
    "../SessionComposer.tsx",
    "../UnifiedModelPicker.tsx",
    "../VoiceInputButton.tsx",
    "../LiveTranscriptPreview.tsx",
    "../PendingMessagesBar.tsx",
    "../RemoteWorkersBadge.tsx",
    "../WorkingStatusBar.tsx",
    "../SessionWakeupBar.tsx",
    "../NewChatContextBar.tsx",
    "../captain/CaptainDispatchTargetControl.tsx",
    "../captain/CaptainWakeupsPill.tsx",
  ],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
) as Record<string, string>;

const sessionViewModule = import.meta.glob("../SessionView.tsx", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

function normalizeComponentPath(filePath: string): string {
  if (filePath.startsWith("./")) {
    return `src/components/workflows/${filePath.slice(2)}`;
  }
  if (filePath.startsWith("../teamwork/")) {
    return `src/components/teamwork/${filePath.slice("../teamwork/".length)}`;
  }
  if (filePath.startsWith("../")) {
    return `src/components/${filePath.slice(3)}`;
  }
  return filePath;
}

function collectSources(): SourceFile[] {
  const modules = {
    ...workflowModules,
    ...teamworkModules,
    ...actionNeededModules,
    ...recentlyAddedComponentModules,
    ...composerControlModules,
  };
  return Object.entries(modules)
    .filter(([filePath]) => !/\.test\.tsx?$/.test(filePath))
    .map(([filePath, source]) => ({
      relativePath: normalizeComponentPath(filePath),
      source,
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

const RAW_COLOR_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "raw hex color", regex: /#[0-9a-fA-F]{3,8}\b/g },
  { label: "rgb()/rgba() color", regex: /\brgba?\(\s*(?:\d|\.)/g },
  { label: "literal hsl()/hsla() color", regex: /\bhsla?\(\s*(?:\d|\.)/g },
  { label: "inline gradient", regex: /\b(?:linear|radial|conic)-gradient\(/g },
  {
    label: "gradient utility",
    regex: /\b(?:bg|text)-gradient-[\w-]+/g,
  },
  {
    label: "arbitrary radius utility",
    regex: /\brounded(?:-[trblxyse])?-\[[^\]]+\]/g,
  },
  {
    label: "arbitrary shadow utility",
    regex: /\bshadow-\[[^\]]+\]/g,
  },
  {
    label: "dark: color override",
    regex: /\bdark:[\w\[\]/-]+/g,
  },
];

// Matches Tailwind's stock palette color utilities (e.g. `bg-amber-500/12`,
// `dark:text-emerald-300`), which bypass the app's semantic theme tokens.
const PALETTE_UTILITY_PATTERN =
  /(?:dark:|hover:|focus:|focus-visible:|focus-within:|disabled:|group-hover:)?(?:bg|text|border|ring|from|via|to|fill|stroke|shadow|outline|decoration)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-[0-9]+)?(?:\/[0-9.\[\]]+)?/g;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[ \t;{},])\/\/[^\n]*/gm, "$1");
}

function findViolations(source: string): string[] {
  const code = stripComments(source);
  const violations: string[] = [];
  for (const { label, regex } of RAW_COLOR_PATTERNS) {
    for (const match of code.matchAll(regex)) {
      violations.push(`${label}: ${match[0]}`);
    }
  }
  for (const match of code.matchAll(PALETTE_UTILITY_PATTERN)) {
    // Modal/drawer scrims intentionally use a neutral black overlay; every
    // other stock palette utility must be replaced with a semantic token.
    if (/^bg-black\/\d+$/.test(match[0])) continue;
    violations.push(`raw Tailwind palette utility: ${match[0]}`);
  }
  return violations;
}

function extractCssBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = indexCssRaw.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `missing CSS block ${selector}`).not.toBeNull();
  return match?.[1] ?? "";
}

function parseToneTokens(block: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of block.matchAll(/--(tone-[a-z-]+):\s*([^;]+);/g)) {
    tokens.set(match[1], match[2].replace(/\s+/g, " ").trim());
  }
  return tokens;
}

const TONE_NAMES = [
  "success",
  "warning",
  "info",
  "agent",
  "loop",
  "danger",
] as const;

const HSL_TRIPLET_PATTERN =
  /^\d+(?:\.\d+)? \d+(?:\.\d+)?% \d+(?:\.\d+)?%$/;

interface HslColor {
  h: number;
  s: number;
  l: number;
}

function parseHslTriplet(value: string): HslColor {
  const [h, s, l] = value.replace(/%/g, "").split(/\s+/).map(Number);
  return { h, s, l };
}

function hslToRgb({ h, s, l }: HslColor): [number, number, number] {
  const c = (1 - Math.abs((2 * l) / 100 - 1)) * (s / 100);
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l / 100 - c / 2;
  const sector = Math.floor((((h % 360) + 360) % 360) / 60);
  const [r, g, b] =
    sector === 0
      ? [c, x, 0]
      : sector === 1
        ? [x, c, 0]
        : sector === 2
          ? [0, c, x]
          : sector === 3
            ? [0, x, c]
            : sector === 4
              ? [x, 0, c]
              : [c, 0, x];
  return [r + m, g + m, b + m];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const linearize = (channel: number) =>
    channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  return (
    0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
  );
}

function compositeOver(
  foreground: [number, number, number],
  background: [number, number, number],
  alpha: number,
): [number, number, number] {
  return [
    foreground[0] * alpha + background[0] * (1 - alpha),
    foreground[1] * alpha + background[1] * (1 - alpha),
    foreground[2] * alpha + background[2] * (1 - alpha),
  ];
}

function contrastRatio(
  a: [number, number, number],
  b: [number, number, number],
): number {
  const lumA = relativeLuminance(a);
  const lumB = relativeLuminance(b);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("workflow UI theme compliance", () => {
  const sources = collectSources();

  it("scans the Workflow Library, editor, run views, task inspector, approval gate, and recently added surfaces", () => {
    const paths = sources.map((file) => file.relativePath);
    for (const required of [
      "src/components/workflows/WorkflowLibraryView.tsx",
      "src/components/workflows/WorkflowEditorModal.tsx",
      "src/components/workflows/WorkflowAgentModelFields.tsx",
      "src/components/workflows/WorkflowEditorDagCanvas.tsx",
      "src/components/workflows/WorkflowStepInspector.tsx",
      "src/components/workflows/WorkflowMiniPipelineStrip.tsx",
      "src/components/teamwork/WorkflowLiveRunSections.tsx",
      "src/components/teamwork/WorkflowHumanGateHeroCard.tsx",
      "src/components/teamwork/TeamworkComposerControl.tsx",
      "src/components/teamwork/TeamworkDagGraph.tsx",
      "src/components/teamwork/TeamworkGoalPrompt.tsx",
      "src/components/teamwork/TeamworkTaskModal.tsx",
      "src/components/teamwork/TeamworkRunDurationBadge.tsx",
      "src/components/teamwork/roleVisualMeta.ts",
      "src/components/ActionNeededCard.tsx",
      "src/components/AgentConnectionPanel.tsx",
      "src/components/InterruptedSessionsBanner.tsx",
      "src/components/ContextTransferModal.tsx",
      "src/components/ModelFallbackSettingsSection.tsx",
      "src/components/MissionControlKanbanBoard.tsx",
      "src/components/SessionComposer.tsx",
      "src/components/UnifiedModelPicker.tsx",
      "src/components/VoiceInputButton.tsx",
      "src/components/LiveTranscriptPreview.tsx",
      "src/components/PendingMessagesBar.tsx",
      "src/components/RemoteWorkersBadge.tsx",
      "src/components/WorkingStatusBar.tsx",
      "src/components/SessionWakeupBar.tsx",
      "src/components/NewChatContextBar.tsx",
      "src/components/captain/CaptainDispatchTargetControl.tsx",
      "src/components/captain/CaptainWakeupsPill.tsx",
    ]) {
      expect(paths).toContain(required);
    }
  });

  it("keeps SessionView composer controls on semantic theme tokens", () => {
    const source = Object.values(sessionViewModule)[0] ?? "";
    const startMarker = 'data-testid="composer-column"';
    const endMarker = "{sidePanelPresence.shouldRender && (() => {";
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start);
    expect(start, `missing ${startMarker}`).toBeGreaterThan(-1);
    expect(end, `missing ${endMarker}`).toBeGreaterThan(start);
    const composerRegion = source.slice(start, end);
    expect(findViolations(composerRegion)).toEqual([]);

    const launchButtonClass = composerRegion.match(
      /data-testid="composer-workflow-launch-btn"\s+className="([^"]+)"/,
    )?.[1];
    expect(launchButtonClass).toBeDefined();
    expect(launchButtonClass).toContain("bg-primary");
    expect(launchButtonClass).toContain("text-primary-foreground");
  });

  it("ignores comments when scanning for hardcoded styles", () => {
    expect(
      findViolations(
        '// legacy bg-red-500 dark:text-amber-300 text-white\n/* rounded-[9px] #abcdef */\nconst value = "bg-card text-foreground";',
      ),
    ).toEqual([]);
  });

  it("does not hardcode raw colors, gradients, palette utilities, or arbitrary radii/shadows", () => {
    const violations = sources.flatMap((file) =>
      findViolations(file.source).map(
        (violation) => `${file.relativePath}: ${violation}`,
      ),
    );
    expect(violations).toEqual([]);
  });

  it("defines structured light/dark tonal tokens and Tailwind foreground pairs", () => {
    const rootTokens = parseToneTokens(extractCssBlock(":root"));
    const darkTokens = parseToneTokens(extractCssBlock(".dark"));
    const tailwindCode = stripComments(tailwindConfigRaw);

    for (const tone of TONE_NAMES) {
      for (const tokens of [rootTokens, darkTokens]) {
        const base = tokens.get(`tone-${tone}`);
        const foreground = tokens.get(`tone-${tone}-foreground`);
        expect(base, `--tone-${tone}`).toMatch(HSL_TRIPLET_PATTERN);
        expect(foreground, `--tone-${tone}-foreground`).toMatch(
          HSL_TRIPLET_PATTERN,
        );
      }

      expect(tailwindCode).toMatch(
        new RegExp(
          `\\b${tone}:\\s*\\{[\\s\\S]*?DEFAULT:\\s*"hsl\\(var\\(--tone-${tone}\\) / <alpha-value>\\)"`,
        ),
      );
      expect(tailwindCode).toMatch(
        new RegExp(
          `\\b${tone}:\\s*\\{[\\s\\S]*?foreground:\\s*"hsl\\(var\\(--tone-${tone}-foreground\\) / <alpha-value>\\)"`,
        ),
      );
    }
  });

  it("keeps light-polarity tonal text at WCAG AA contrast across built-in light surfaces and pills", () => {
    const rootTokens = parseToneTokens(extractCssBlock(":root"));
    const lightPresets = Object.values(LIGHT_THEME_PRESETS);
    const alphaTints = [0.07, 0.1, 0.12, 0.15] as const;

    for (const tone of TONE_NAMES) {
      const toneValue = rootTokens.get(`tone-${tone}`);
      expect(toneValue).toBeDefined();
      const toneRgb = hslToRgb(parseHslTriplet(toneValue!));

      for (const preset of lightPresets) {
        const surfaces = [
          ["background", preset.tokens.background],
          ["card", preset.tokens.card],
          ["popover", preset.tokens.popover],
          ["muted", preset.tokens.muted],
          ["secondary", preset.tokens.secondary],
        ] as const;

        for (const [surfaceName, surfaceValue] of surfaces) {
          const surfaceRgb = hslToRgb(parseHslTriplet(surfaceValue));
          const plain = contrastRatio(toneRgb, surfaceRgb);
          expect(
            plain,
            `${tone} on ${preset.id}.${surfaceName} (${plain.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);

          for (const alpha of alphaTints) {
            const tinted = compositeOver(toneRgb, surfaceRgb, alpha);
            const ratio = contrastRatio(toneRgb, tinted);
            expect(
              ratio,
              `${tone} on ${preset.id}.${surfaceName} tint ${alpha} (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });
});
