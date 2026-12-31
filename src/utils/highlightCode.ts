import { getActiveShikiTheme } from "../themes";

const SHIKI_LANG_MAP: Record<string, string> = {
  typescript: "typescript",
  tsx: "tsx",
  javascript: "javascript",
  jsx: "jsx",
  rust: "rust",
  python: "python",
  markdown: "markdown",
  json: "json",
  css: "css",
  html: "html",
  toml: "toml",
  yaml: "yaml",
  sql: "sql",
  shell: "bash",
  powershell: "powershell",
  gdscript: "python",
};

// Fine-grained Shiki bundle: only load the languages and themes this app can
// request instead of `shiki/bundle/web` (which emits every web grammar,
// including unused ones such as C++ that exceed Vite's 500 kB chunk limit).
// Dynamic imports are required here: Shiki and each grammar/theme are loaded
// on demand in the browser only when a code block needs highlighting.
const SHIKI_LANGS = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
} as const;

const SHIKI_THEMES = {
  nord: () => import("shiki/themes/nord.mjs"),
  "github-dark-default": () => import("shiki/themes/github-dark-default.mjs"),
  "github-dark-high-contrast": () =>
    import("shiki/themes/github-dark-high-contrast.mjs"),
  "github-light-default": () => import("shiki/themes/github-light-default.mjs"),
  "github-light-high-contrast": () =>
    import("shiki/themes/github-light-high-contrast.mjs"),
  "tokyo-night": () => import("shiki/themes/tokyo-night.mjs"),
  "catppuccin-mocha": () => import("shiki/themes/catppuccin-mocha.mjs"),
  "catppuccin-latte": () => import("shiki/themes/catppuccin-latte.mjs"),
  "vitesse-light": () => import("shiki/themes/vitesse-light.mjs"),
  "rose-pine-dawn": () => import("shiki/themes/rose-pine-dawn.mjs"),
} as const;

type ShikiCodeToHtml = (
  code: string,
  options: { lang: string; theme: string },
) => Promise<string>;

let shikiCodeToHtmlPromise: Promise<ShikiCodeToHtml> | null = null;

async function loadShikiCodeToHtml(): Promise<ShikiCodeToHtml> {
  if (!shikiCodeToHtmlPromise) {
    shikiCodeToHtmlPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/oniguruma"),
    ])
      .then(([core, oniguruma]) => {
        const createHighlighter = core.createBundledHighlighter({
          langs: SHIKI_LANGS,
          themes: SHIKI_THEMES,
          engine: () => oniguruma.createOnigurumaEngine(import("shiki/wasm")),
        });
        return core.createSingletonShorthands(createHighlighter)
          .codeToHtml as ShikiCodeToHtml;
      })
      .catch((error) => {
        shikiCodeToHtmlPromise = null;
        throw error;
      });
  }
  return shikiCodeToHtmlPromise;
}

const MAX_CACHE_ENTRIES = 30;
const highlightCache = new Map<string, string>();

export function mapHelixLanguageToShiki(language: string): string | null {
  return SHIKI_LANG_MAP[language.toLowerCase()] ?? null;
}

export async function highlightCodeToHtml(
  code: string,
  language: string,
  theme: string = getActiveShikiTheme(),
): Promise<string | null> {
  const shikiLang = mapHelixLanguageToShiki(language);
  if (!shikiLang || !code || code.length > 200_000) {
    return null;
  }

  const cacheKey = `${theme}:${shikiLang}:${code}`;
  const cached = highlightCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const codeToHtml = await loadShikiCodeToHtml();
    const html = await codeToHtml(code, {
      lang: shikiLang,
      theme,
    });
    const transparentHtml = html.replace(
      /background-color:\s*#[0-9a-fA-F]+;?/g,
      "background-color: transparent;",
    );
    if (highlightCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = highlightCache.keys().next().value;
      if (oldestKey !== undefined) {
        highlightCache.delete(oldestKey);
      }
    }
    highlightCache.set(cacheKey, transparentHtml);
    return transparentHtml;
  } catch {
    return null;
  }
}

export async function highlightCodeToLines(
  code: string,
  language: string,
  theme: string = getActiveShikiTheme(),
): Promise<string[] | null> {
  const html = await highlightCodeToHtml(code, language, theme);
  if (!html) return null;

  const lineCount = code.split(/\r?\n/).length;
  const matches = Array.from(
    html.matchAll(/<span class="line">([\s\S]*?)<\/span>(?=\n|<\/code>)/g),
  );
  if (matches.length !== lineCount) {
    return null;
  }
  return matches.map((m) => m[1]);
}
