import pkg from "../package.json";
import { applyServerUpdate, checkServerUpdate } from "./api";
import {
  backendListen,
  getActiveRemoteBackend,
  isLocalBackend,
  isTauriEnv,
  isValidServerUrl,
} from "./backend";

export const FALLBACK_APP_VERSION = pkg.version;

export function canCheckForUpdates(): boolean {
  return isTauriEnv() || getActiveRemoteBackend() !== null;
}

export async function getAppVersion(): Promise<string> {
  if (!isTauriEnv()) {
    return FALLBACK_APP_VERSION;
  }

  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    return await getVersion();
  } catch {
    return FALLBACK_APP_VERSION;
  }
}

export type UpdateInstallStage =
  | "downloading"
  | "verifying"
  | "installing"
  | "restarting";

export interface UpdateInstallStatus {
  stage: UpdateInstallStage;
  percent: number | null;
  message?: string;
}

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes?: string | null;
  date?: string | null;
  target?: "desktop" | "server";
  install: (
    onProgress?: (percent: number | null) => void,
    onStatus?: (status: UpdateInstallStatus) => void,
  ) => Promise<void>;
}

const DEFAULT_RESTART_INITIAL_DELAY_MS = 1_500;
const DEFAULT_RESTART_POLL_INTERVAL_MS = 1_000;
const DEFAULT_RESTART_TIMEOUT_MS = 90_000;

export function isConnectionResetDuringRestartError(err: unknown): boolean {
  if (err instanceof TypeError) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("failed to fetch") ||
    msg.includes("load failed") ||
    msg.includes("networkerror") ||
    msg.includes("network error") ||
    msg.includes("fetch failed") ||
    msg.includes("connection reset") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("aborted") ||
    msg.includes("(502)") ||
    msg.includes("(503)") ||
    msg.includes("(504)")
  );
}

interface WaitForServerRestartOptions {
  timeoutMs?: number;
  initialDelayMs?: number;
  pollIntervalMs?: number;
  getAbortError?: () => string | null;
}

async function waitForServerRestart(
  baseUrl: string,
  expectedVersion: string,
  options: WaitForServerRestartOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_RESTART_INITIAL_DELAY_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_RESTART_POLL_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  // Give the server/desktop app a moment to begin shutting down before polling
  if (initialDelayMs > 0) {
    await new Promise((r) => setTimeout(r, initialDelayMs));
  }
  while (Date.now() < deadline) {
    const abortError = options.getAbortError?.();
    if (abortError) {
      throw new Error(abortError);
    }
    try {
      const resp = await fetch(`${baseUrl}/api/health`, { cache: "no-store" });
      if (resp.ok) {
        const data = (await resp.json()) as { version?: string };
        if (!expectedVersion || data.version === expectedVersion) {
          return true;
        }
      }
    } catch {
      // Server/app is restarting; keep polling
    }
    const abortAfterFetch = options.getAbortError?.();
    if (abortAfterFetch) {
      throw new Error(abortAfterFetch);
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return false;
}

export const updateRuntime = {
  reload(): void {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  },
};

export async function checkForAppUpdate(): Promise<UpdateInfo | null> {
  // 1. Desktop app connected to local backend -> Tauri updater
  if (isLocalBackend()) {
    const [{ check }, { relaunch }] = await Promise.all([
      import("@tauri-apps/plugin-updater"),
      import("@tauri-apps/plugin-process"),
    ]);

    const update = await check();
    if (!update) {
      return null;
    }

    return {
      version: update.version,
      currentVersion: update.currentVersion,
      notes: update.body,
      date: update.date,
      target: "desktop",
      install: async (onProgress, onStatus) => {
        let totalBytes = 0;
        let downloadedBytes = 0;

        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            totalBytes = event.data.contentLength ?? 0;
            downloadedBytes = 0;
            const pct = totalBytes > 0 ? 0 : null;
            onProgress?.(pct);
            onStatus?.({ stage: "downloading", percent: pct });
          } else if (event.event === "Progress") {
            downloadedBytes += event.data.chunkLength;
            if (totalBytes > 0) {
              const pct = Math.min(
                100,
                Math.round((downloadedBytes / totalBytes) * 100),
              );
              onProgress?.(pct);
              onStatus?.({ stage: "downloading", percent: pct });
            } else {
              onProgress?.(null);
              onStatus?.({ stage: "downloading", percent: null });
            }
          } else if (event.event === "Finished") {
            onProgress?.(100);
            onStatus?.({ stage: "installing", percent: 100 });
          }
        });

        onStatus?.({ stage: "restarting", percent: 100 });
        await relaunch();
      },
    };
  }

  // 2. Web / PWA or Desktop connected to a remote Helix desktop app or headless helix-server
  const remote = getActiveRemoteBackend();
  if (!remote || !isValidServerUrl(remote.url)) {
    return null;
  }

  const info = await checkServerUpdate();
  if (!info.updateAvailable || !info.selfUpdateSupported) {
    return null;
  }

  const target: "desktop" | "server" =
    info.target === "desktop" ? "desktop" : "server";
  const baseUrl = remote.url.replace(/\/+$/, "");

  return {
    version: info.latestVersion,
    currentVersion: info.currentVersion,
    notes: info.notes ?? info.releaseNotes ?? null,
    date: info.pubDate,
    target,
    install: async (onProgress, onStatus) => {
      onProgress?.(0);
      onStatus?.({ stage: "downloading", percent: 0 });
      let unlisten: (() => void) | null = null;
      let remoteStageError: string | null = null;
      try {
        unlisten = await backendListen<{
          stage?: string;
          percent?: number | null;
          message?: string;
        }>("server:update-progress", (event) => {
          const stage = event.payload?.stage;
          const pct = event.payload?.percent;
          const message = event.payload?.message;
          if (stage === "error") {
            remoteStageError = message?.trim() || "Update failed.";
            return;
          }
          if (typeof pct === "number") {
            onProgress?.(pct);
          }
          if (
            stage === "downloading" ||
            stage === "verifying" ||
            stage === "installing" ||
            stage === "restarting"
          ) {
            onStatus?.({
              stage,
              percent: typeof pct === "number" ? pct : null,
              message,
            });
          }
        });
      } catch {
        // Progress streaming is optional
      }

      try {
        let connectionResetErr: unknown = null;
        try {
          const result = await applyServerUpdate();
          if (result && result.updated === false) {
            throw new Error(result.message || "Already up to date.");
          }
        } catch (err) {
          if (isConnectionResetDuringRestartError(err)) {
            connectionResetErr = err;
          } else {
            throw err;
          }
        }

        onProgress?.(100);
        onStatus?.({
          stage: "restarting",
          percent: 100,
          message:
            target === "desktop"
              ? "Restarting & waiting for Helix to come back online..."
              : "Restarting & waiting for Helix Server to come back online...",
        });

        const restarted = await waitForServerRestart(baseUrl, info.latestVersion, {
          getAbortError: () => remoteStageError,
        });
        if (!restarted) {
          if (connectionResetErr) {
            throw connectionResetErr;
          }
          throw new Error(
            target === "desktop"
              ? "Update started, but Helix did not come back online in time. Refresh the page once it finishes restarting."
              : "Update started, but Helix Server did not come back online in time. Refresh the page once it finishes restarting.",
          );
        }

        if (typeof window !== "undefined" && !isTauriEnv()) {
          updateRuntime.reload();
        }
      } finally {
        unlisten?.();
      }
    },
  };
}
