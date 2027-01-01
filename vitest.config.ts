import os from "node:os";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Cap workers at 8 on high-core machines to avoid jsdom/CPU contention while
// respecting smaller CI runners (e.g., 4-core GitHub Actions ubuntu-latest).
const maxWorkers = Math.max(1, Math.min(os.availableParallelism(), 8));

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    // vmThreads creates jsdom once per worker instead of once per test file
    // while preserving full per-file module isolation (no vi.mock leaks).
    pool: "vmThreads",
    maxWorkers,
    css: false,
    // Heavy App/SessionView/SettingsModal tests run near 10s under parallel
    // worker load; keep enough margin so slow CI hosts do not flake.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: "./src/test/setup.ts",
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.mjs"],
  },
});
