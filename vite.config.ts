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

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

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
