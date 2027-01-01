import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;
const rawPort = process.env.HELIX_VITE_PORT ?? process.env.VITE_PORT;
const parsedPort =
  rawPort !== undefined && rawPort !== "" ? Number(rawPort) : undefined;
const devPort =
  parsedPort !== undefined &&
  Number.isInteger(parsedPort) &&
  parsedPort >= 0 &&
  parsedPort <= 65535
    ? parsedPort
    : 1420;
const strictPortEnv =
  process.env.HELIX_VITE_STRICT_PORT ?? process.env.VITE_STRICT_PORT;
const strictPort =
  devPort === 0
    ? false
    : strictPortEnv !== undefined && strictPortEnv !== ""
      ? !["0", "false", "no", "off"].includes(strictPortEnv.toLowerCase())
      : true;

const INITIAL_TAG = "$initial" as const;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

  build: {
    // The single acyclic app chunk is ~3.4 MB minified; warn well above it
    // instead of reintroducing unsafe cyclic chunk splitting.
    chunkSizeWarningLimit: 4000,
    rolldownOptions: {
      // Tailwind's content globs are narrowed in tailwind.config.js; the
      // generic plugin-timing summary is not actionable in normal builds.
      checks: {
        bundlerTimings: false,
      },
      output: {
        codeSplitting: {
          groups: [
            // Vendor libraries shared by the initial bundle. Anything not
            // matched here (and statically imported) falls into `vendor`.
            {
              name: "vendor-react",
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
              priority: 50,
            },
            {
              name: "vendor-i18n",
              test: /[\\/]node_modules[\\/](?:i18next|react-i18next)[\\/]/,
              priority: 50,
            },
            {
              name: "vendor-markdown",
              test: /[\\/]node_modules[\\/](?:react-markdown|remark-.*|micromark.*|mdast-.*|hast-.*|unified|bail|trough|vfile.*|unist-.*|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities.*|devlop|inline-style-parser|style-to-object|markdown-table|ccount|escape-string-regexp|extend|@ungap|trim-lines|html-url-attributes|is-plain-obj|zod)[\\/]/,
              priority: 50,
            },
            {
              name: "vendor-icons",
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
              priority: 50,
            },
            {
              name: "vendor",
              test: /[\\/]node_modules[\\/]/,
              tags: [INITIAL_TAG],
              priority: 10,
              maxSize: 300_000,
            },
            // One chunk per bundled locale so no translation file pushes a
            // chunk over Vite's 500 kB default warning limit.
            {
              name: "locale-en",
              test: /[\\/]src[\\/]locales[\\/]en[\\/]/,
              priority: 30,
            },
            {
              name: "locale-zh-CN",
              test: /[\\/]src[\\/]locales[\\/]zh-CN[\\/]/,
              priority: 30,
            },
            {
              name: "locale-es",
              test: /[\\/]src[\\/]locales[\\/]es[\\/]/,
              priority: 30,
            },
            {
              name: "locale-de",
              test: /[\\/]src[\\/]locales[\\/]de[\\/]/,
              priority: 30,
            },
            {
              name: "locale-fr",
              test: /[\\/]src[\\/]locales[\\/]fr[\\/]/,
              priority: 30,
            },
            // Keep static app modules in one acyclic chunk. Splitting them
            // with maxSize produces cyclic app-* chunks whose cross-chunk
            // top-level imports can evaluate before initialization (SVG asset
            // URLs became undefined, so agent icons rendered without src).
            {
              name: "app",
              test: /[\\/]src[\\/]/,
              tags: [INITIAL_TAG],
            },
          ],
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port by default; allow HELIX_VITE_PORT / VITE_PORT overrides for parallel workstreams
  server: {
    port: devPort,
    strictPort,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: devPort > 0 ? devPort + 1 : undefined,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching Rust sources, build targets, and git worktrees
      ignored: [
        "**/src-tauri/**",
        "**/.helix-worktrees/**",
        "**/crates/**",
        "**/target/**",
      ],
    },
  },
}));
