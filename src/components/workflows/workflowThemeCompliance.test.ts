import { describe, expect, it } from "vitest";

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

const teamworkModules = import.meta.glob("../teamwork/Workflow*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

function collectSources(): SourceFile[] {
  return [...Object.entries(workflowModules), ...Object.entries(teamworkModules)]
    .filter(([filePath]) => !/\.test\.tsx?$/.test(filePath))
    .map(([filePath, source]) => ({
      relativePath: filePath.replace(/^\.\//, "src/components/workflows/").replace(/^\.\.\//, "src/components/"),
      source,
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

const RAW_COLOR_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "raw hex color", regex: /#[0-9a-fA-F]{3,8}\b/g },
  { label: "rgb()/rgba() color", regex: /\brgba?\(/g },
  { label: "hsl()/hsla() color", regex: /\bhsla?\(/g },
  { label: "inline gradient", regex: /\b(?:linear|radial|conic)-gradient\(/g },
];

// Matches Tailwind's stock palette color utilities (e.g. `bg-amber-500/12`,
// `dark:text-emerald-300`), which bypass the app's semantic theme tokens.
const PALETTE_UTILITY_PATTERN =
  /(?:dark:|hover:|focus:|focus-visible:|focus-within:|disabled:|group-hover:)?(?:bg|text|border|ring|from|via|to|fill|stroke|shadow|outline|decoration)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)(?:-[0-9]+)?(?:\/[0-9.\[\]]+)?/g;

function findViolations(source: string): string[] {
  const violations: string[] = [];
  for (const { label, regex } of RAW_COLOR_PATTERNS) {
    for (const match of source.matchAll(regex)) {
      violations.push(`${label}: ${match[0]}`);
    }
  }
  for (const match of source.matchAll(PALETTE_UTILITY_PATTERN)) {
    // Modal/drawer scrims intentionally use a neutral black overlay; every
    // other stock palette utility must be replaced with a semantic token.
    if (/^bg-black\/\d+$/.test(match[0])) continue;
    violations.push(`raw Tailwind palette utility: ${match[0]}`);
  }
  return violations;
}

describe("workflow UI theme compliance", () => {
  const sources = collectSources();

  it("scans the Workflow Library, editor, run views, and related components", () => {
    const paths = sources.map((file) => file.relativePath);
    expect(paths).toContain(
      "src/components/workflows/WorkflowLibraryView.tsx",
    );
    expect(paths).toContain(
      "src/components/workflows/WorkflowEditorModal.tsx",
    );
    expect(paths).toContain(
      "src/components/workflows/WorkflowEditorDagCanvas.tsx",
    );
    expect(paths).toContain(
      "src/components/workflows/WorkflowStepInspector.tsx",
    );
    expect(paths).toContain(
      "src/components/workflows/WorkflowMiniPipelineStrip.tsx",
    );
    expect(paths).toContain(
      "src/components/teamwork/WorkflowLiveRunSections.tsx",
    );
    expect(paths).toContain(
      "src/components/teamwork/WorkflowHumanGateHeroCard.tsx",
    );
  });

  it("does not hardcode raw colors, gradients, or stock Tailwind palette colors", () => {
    const violations = sources.flatMap((file) =>
      findViolations(file.source).map(
        (violation) => `${file.relativePath}: ${violation}`,
      ),
    );
    expect(violations).toEqual([]);
  });

  it("defines light and dark semantic tone tokens consumed by Tailwind", () => {
    const darkStart = indexCssRaw.indexOf(".dark {");
    expect(darkStart).toBeGreaterThan(0);
    const rootBlock = indexCssRaw.slice(0, darkStart);
    const darkBlock = indexCssRaw.slice(
      darkStart,
      indexCssRaw.indexOf("}", darkStart),
    );

    const toneKeys = [
      "--tone-success",
      "--tone-success-foreground",
      "--tone-warning",
      "--tone-info",
      "--tone-agent",
      "--tone-loop",
      "--tone-danger",
    ];
    for (const key of toneKeys) {
      expect(rootBlock).toContain(`${key}:`);
      expect(darkBlock).toContain(`${key}:`);
    }

    for (const colorName of [
      "success",
      "warning",
      "info",
      "agent",
      "loop",
      "danger",
    ]) {
      expect(tailwindConfigRaw).toContain(`${colorName}:`);
    }
  });
});
