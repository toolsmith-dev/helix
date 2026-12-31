import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyThemeToDocument,
  DARK_THEME_PRESETS,
  DEFAULT_APPEARANCE,
  getActiveShikiTheme,
  LIGHT_THEME_PRESETS,
} from "../themes";

const { codeToHtmlMock, bundledOptions } = vi.hoisted(() => ({
  codeToHtmlMock: vi.fn(),
  bundledOptions: {
    current: null as null | {
      langs: Record<string, unknown>;
      themes: Record<string, unknown>;
    },
  },
}));

vi.mock("shiki/core", () => ({
  createBundledHighlighter: (options: {
    langs: Record<string, unknown>;
    themes: Record<string, unknown>;
  }) => {
    bundledOptions.current = options;
    return () => Promise.resolve({});
  },
  createSingletonShorthands: () => ({ codeToHtml: codeToHtmlMock }),
}));

vi.mock("shiki/engine/oniguruma", () => ({
  createOnigurumaEngine: () => Promise.resolve({}),
}));

import {
  highlightCodeToHtml,
  highlightCodeToLines,
  mapHelixLanguageToShiki,
} from "./highlightCode";

function fakeShikiHtml(code: string, theme: string): string {
  const lines = code
    .split("\n")
    .map((line) => `<span class="line">${line || " "}</span>`)
    .join("\n");
  return `<pre class="shiki" style="background-color:#24292e" data-theme="${theme}"><code>${lines}</code></pre>`;
}

beforeEach(() => {
  codeToHtmlMock.mockReset();
  codeToHtmlMock.mockImplementation((code: string, options: { theme: string }) =>
    fakeShikiHtml(String(code), options.theme),
  );
});

describe("Shiki fine-grained bundle", () => {
  it("registers every mapped language and preset Shiki theme", async () => {
    await highlightCodeToHtml("const x = 1", "typescript");
    const options = bundledOptions.current;
    expect(options).not.toBeNull();

    const mappedLanguages = new Set(
      [
        "typescript",
        "tsx",
        "javascript",
        "jsx",
        "rust",
        "python",
        "markdown",
        "json",
        "css",
        "html",
        "toml",
        "yaml",
        "sql",
        "shell",
        "powershell",
        "gdscript",
      ].map((language) => mapHelixLanguageToShiki(language)),
    );
    expect(new Set(Object.keys(options!.langs))).toEqual(mappedLanguages);

    const presetThemes = new Set(
      [
        ...Object.values(DARK_THEME_PRESETS),
        ...Object.values(LIGHT_THEME_PRESETS),
      ].map((preset) => preset.shikiTheme),
    );
    expect(new Set(Object.keys(options!.themes))).toEqual(presetThemes);
  });
});

describe("mapHelixLanguageToShiki", () => {
  it("maps known Helix languages and rejects unknown ones", () => {
    expect(mapHelixLanguageToShiki("typescript")).toBe("typescript");
    expect(mapHelixLanguageToShiki("PowerShell")).toBe("powershell");
    expect(mapHelixLanguageToShiki("shell")).toBe("bash");
    expect(mapHelixLanguageToShiki("gdscript")).toBe("python");
    expect(mapHelixLanguageToShiki("cobol")).toBeNull();
  });
});

describe("highlightCodeToHtml", () => {
  it("returns null for unmapped languages, empty code, and oversized input", async () => {
    expect(await highlightCodeToHtml("x", "cobol")).toBeNull();
    expect(await highlightCodeToHtml("", "typescript")).toBeNull();
    expect(
      await highlightCodeToHtml("a".repeat(200_001), "typescript"),
    ).toBeNull();
    expect(codeToHtmlMock).not.toHaveBeenCalled();
  });

  it("passes the requested Shiki theme through to codeToHtml", async () => {
    const html = await highlightCodeToHtml(
      "const a = 1",
      "typescript",
      "github-light-default",
    );
    expect(codeToHtmlMock).toHaveBeenCalledWith("const a = 1", {
      lang: "typescript",
      theme: "github-light-default",
    });
    expect(html).toContain('data-theme="github-light-default"');
  });

  it("strips the Shiki background so code surfaces use --code-bg", async () => {
    const html = await highlightCodeToHtml(
      "let x",
      "rust",
      "github-dark-default",
    );
    expect(html).not.toContain("background-color:#24292e");
    expect(html).toContain("background-color: transparent;");
  });

  it("defaults to the active theme applied via applyThemeToDocument", async () => {
    applyThemeToDocument(
      { ...DEFAULT_APPEARANCE, darkPreset: "tokyo-night" },
      { prefersDark: true },
    );
    expect(getActiveShikiTheme()).toBe("tokyo-night");

    await highlightCodeToHtml("fn main() {}", "rust");
    expect(codeToHtmlMock).toHaveBeenLastCalledWith("fn main() {}", {
      lang: "rust",
      theme: "tokyo-night",
    });

    applyThemeToDocument(
      { ...DEFAULT_APPEARANCE, colorMode: "light" },
      { prefersDark: true },
    );
    await highlightCodeToHtml("fn main() {}", "rust");
    expect(codeToHtmlMock).toHaveBeenLastCalledWith("fn main() {}", {
      lang: "rust",
      theme: "github-light-default",
    });
  });

  it("caches per theme: same theme reuses cache, theme switch re-highlights", async () => {
    const code = "export const cached = true";

    await highlightCodeToHtml(code, "typescript", "github-dark-default");
    await highlightCodeToHtml(code, "typescript", "github-dark-default");
    expect(codeToHtmlMock).toHaveBeenCalledTimes(1);

    await highlightCodeToHtml(code, "typescript", "github-light-default");
    expect(codeToHtmlMock).toHaveBeenCalledTimes(2);
    expect(codeToHtmlMock).toHaveBeenLastCalledWith(code, {
      lang: "typescript",
      theme: "github-light-default",
    });

    // Cached entries remain separate per theme.
    await highlightCodeToHtml(code, "typescript", "github-dark-default");
    expect(codeToHtmlMock).toHaveBeenCalledTimes(2);
  });
});

describe("highlightCodeToLines", () => {
  it("returns one HTML fragment per code line", async () => {
    const lines = await highlightCodeToLines(
      "first\nsecond\nthird",
      "typescript",
      "github-dark-default",
    );
    expect(lines).toEqual(["first", "second", "third"]);
  });

  it("returns null when the line count cannot be parsed", async () => {
    codeToHtmlMock.mockImplementation(() => "<pre><code>no lines here</code></pre>");
    const lines = await highlightCodeToLines("a\nb", "typescript");
    expect(lines).toBeNull();
  });

  it("propagates the explicit theme to the underlying HTML pass", async () => {
    await highlightCodeToLines("x\ny", "json", "nord");
    expect(codeToHtmlMock).toHaveBeenCalledWith("x\ny", {
      lang: "json",
      theme: "nord",
    });
  });
});