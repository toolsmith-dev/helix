import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canCheckForUpdates,
  checkForAppUpdate,
  FALLBACK_APP_VERSION,
  getAppVersion,
  isConnectionResetDuringRestartError,
  updateRuntime,
  type UpdateInstallStatus,
} from "./updater";
import * as backend from "./backend";
import * as api from "./api";

const mockCheck = vi.fn();
const mockRelaunch = vi.fn();
const mockGetVersion = vi.fn();

vi.mock("./backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(),
    isLocalBackend: vi.fn(),
    getActiveRemoteBackend: vi.fn(),
    backendListen: vi.fn(),
  };
});

vi.mock("./api", () => ({
  checkServerUpdate: vi.fn(),
  applyServerUpdate: vi.fn(),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: (...args: unknown[]) => mockGetVersion(...args),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: (...args: unknown[]) => mockCheck(...args),
}));

vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: (...args: unknown[]) => mockRelaunch(...args),
}));

describe("updater", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue(null);
    vi.mocked(backend.backendListen).mockResolvedValue(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns null outside Tauri when no remote backend is connected", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    expect(canCheckForUpdates()).toBe(false);
    expect(await checkForAppUpdate()).toBeNull();
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it("returns null when no desktop update is available", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    mockCheck.mockResolvedValue(null);
    expect(await checkForAppUpdate()).toBeNull();
    expect(mockCheck).toHaveBeenCalledTimes(1);
  });

  it("returns UpdateInfo and tracks download progress before relaunching", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    const downloadAndInstall = vi.fn(
      async (cb: (ev: { event: string; data?: Record<string, number> }) => void) => {
        cb({ event: "Started", data: { contentLength: 200 } });
        cb({ event: "Progress", data: { chunkLength: 100 } });
        cb({ event: "Progress", data: { chunkLength: 100 } });
        cb({ event: "Finished" });
      },
    );
    mockCheck.mockResolvedValue({
      version: "0.2.0",
      currentVersion: "0.1.0",
      body: "Bug fixes",
      date: "2026-12-13",
      downloadAndInstall,
    });
    mockRelaunch.mockResolvedValue(undefined);

    const info = await checkForAppUpdate();
    expect(info).not.toBeNull();
    expect(info?.target).toBe("desktop");
    expect(info?.version).toBe("0.2.0");
    expect(info?.currentVersion).toBe("0.1.0");

    const percentages: Array<number | null> = [];
    await info!.install((p) => percentages.push(p));

    expect(downloadAndInstall).toHaveBeenCalledTimes(1);
    expect(percentages).toEqual([0, 50, 100, 100]);
    expect(mockRelaunch).toHaveBeenCalledTimes(1);
  });

  it("checks headless helix-server updates when connected to a remote backend", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-1",
      name: "Home Server",
      url: "http://192.168.1.10:7878",
      token: "tok",
    });
    vi.mocked(api.checkServerUpdate).mockResolvedValue({
      currentVersion: "0.1.71",
      latestVersion: "0.1.72",
      updateAvailable: true,
      platform: "linux-x64",
      downloadUrl: "https://example.invalid/helix-server-linux-x64.tar.gz",
      notes: "Server improvements",
      pubDate: "2026-12-20T00:00:00Z",
      selfUpdateSupported: true,
    });

    expect(canCheckForUpdates()).toBe(true);
    const info = await checkForAppUpdate();
    expect(info).not.toBeNull();
    expect(info?.target).toBe("server");
    expect(info?.version).toBe("0.1.72");
    expect(info?.currentVersion).toBe("0.1.71");
    expect(info?.notes).toBe("Server improvements");
  });

  it("returns null when remote server reports selfUpdateSupported: false", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-unsupported",
      name: "Unsupported",
      url: "http://192.168.1.10:7878",
      token: "tok",
    });
    vi.mocked(api.checkServerUpdate).mockResolvedValue({
      currentVersion: "0.1.138",
      latestVersion: "0.1.139",
      updateAvailable: true,
      platform: "windows-x86_64",
      selfUpdateSupported: false,
    });

    expect(await checkForAppUpdate()).toBeNull();
  });

  it("applies remote desktop update, streams progress stages, polls /api/health, and reloads", async () => {
    vi.useFakeTimers();
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-desktop",
      name: "My Desktop",
      url: "http://192.168.1.20:7878/",
      token: "tok",
    });
    vi.mocked(api.checkServerUpdate).mockResolvedValue({
      currentVersion: "0.1.138",
      latestVersion: "0.1.139",
      updateAvailable: true,
      platform: "windows-x86_64",
      notes: "Remote desktop release",
      pubDate: "2026-12-29T00:00:00Z",
      selfUpdateSupported: true,
      target: "desktop",
    });

    let listenerCb:
      | ((event: {
          payload: { stage?: string; percent?: number | null; message?: string };
        }) => void)
      | null = null;
    const unlisten = vi.fn();
    vi.mocked(backend.backendListen).mockImplementation(async (_event, cb) => {
      listenerCb = cb as typeof listenerCb;
      return unlisten;
    });

    vi.mocked(api.applyServerUpdate).mockImplementation(async () => {
      listenerCb?.({
        payload: { stage: "downloading", percent: 45, message: "Downloading..." },
      });
      listenerCb?.({
        payload: { stage: "verifying", percent: 100, message: "Verifying..." },
      });
      listenerCb?.({
        payload: { stage: "installing", percent: 100, message: "Installing..." },
      });
      listenerCb?.({
        payload: { stage: "restarting", percent: 100, message: "Restarting..." },
      });
      return { updated: true, version: "0.1.139", restarting: true };
    });

    const reloadMock = vi
      .spyOn(updateRuntime, "reload")
      .mockImplementation(() => {});

    const fetchMock = vi
      .fn()
      // 1st poll: still old version before process exits
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ version: "0.1.138" }),
      })
      // 2nd poll: restarting (connection refused)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      // 3rd poll: new version online
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ version: "0.1.139" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const info = await checkForAppUpdate();
    expect(info?.target).toBe("desktop");
    expect(info?.version).toBe("0.1.139");

    const percents: Array<number | null> = [];
    const statuses: UpdateInstallStatus[] = [];
    const installPromise = info!.install(
      (p) => percents.push(p),
      (s) => statuses.push(s),
    );

    await vi.runAllTimersAsync();
    await installPromise;

    expect(fetchMock).toHaveBeenCalledWith(
      "http://192.168.1.20:7878/api/health",
      { cache: "no-store" },
    );
    expect(percents).toContain(45);
    expect(percents[percents.length - 1]).toBe(100);
    expect(statuses.map((s) => s.stage)).toEqual([
      "downloading",
      "downloading",
      "verifying",
      "installing",
      "restarting",
      "restarting",
    ]);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("handles connection reset during apply_server_update by polling /api/health until updated version returns", async () => {
    vi.useFakeTimers();
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-desktop",
      name: "My Desktop",
      url: "http://192.168.1.20:7878",
      token: "tok",
    });
    vi.mocked(api.checkServerUpdate).mockResolvedValue({
      currentVersion: "0.1.138",
      latestVersion: "0.1.139",
      updateAvailable: true,
      platform: "windows-x86_64",
      selfUpdateSupported: true,
      target: "desktop",
    });
    vi.mocked(api.applyServerUpdate).mockRejectedValue(
      new TypeError("Failed to fetch"),
    );

    const reloadMock = vi
      .spyOn(updateRuntime, "reload")
      .mockImplementation(() => {});

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ version: "0.1.139" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const info = await checkForAppUpdate();
    const statuses: UpdateInstallStatus[] = [];
    const installPromise = info!.install(undefined, (s) => statuses.push(s));

    await vi.runAllTimersAsync();
    await installPromise;

    expect(statuses.some((s) => s.stage === "restarting")).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces server RPC errors immediately without polling /api/health", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-desktop",
      name: "My Desktop",
      url: "http://192.168.1.20:7878",
      token: "tok",
    });
    vi.mocked(api.checkServerUpdate).mockResolvedValue({
      currentVersion: "0.1.138",
      latestVersion: "0.1.139",
      updateAvailable: true,
      platform: "windows-x86_64",
      selfUpdateSupported: true,
      target: "desktop",
    });
    vi.mocked(api.applyServerUpdate).mockRejectedValue(
      new Error("An update is already in progress."),
    );

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const info = await checkForAppUpdate();
    await expect(info!.install()).rejects.toThrow(
      "An update is already in progress.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts restart polling immediately if server emits stage=error", async () => {
    vi.useFakeTimers();
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-desktop",
      name: "My Desktop",
      url: "http://192.168.1.20:7878",
      token: "tok",
    });
    vi.mocked(api.checkServerUpdate).mockResolvedValue({
      currentVersion: "0.1.138",
      latestVersion: "0.1.139",
      updateAvailable: true,
      platform: "windows-x86_64",
      selfUpdateSupported: true,
      target: "desktop",
    });

    let listenerCb:
      | ((event: {
          payload: { stage?: string; percent?: number | null; message?: string };
        }) => void)
      | null = null;
    vi.mocked(backend.backendListen).mockImplementation(async (_event, cb) => {
      listenerCb = cb as typeof listenerCb;
      return () => {};
    });
    vi.mocked(api.applyServerUpdate).mockResolvedValue({
      updated: true,
      version: "0.1.139",
      restarting: true,
    });

    const fetchMock = vi.fn().mockImplementation(async () => {
      listenerCb?.({
        payload: {
          stage: "error",
          message: "Failed to launch update installer: UAC canceled",
        },
      });
      return { ok: true, json: async () => ({ version: "0.1.138" }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const info = await checkForAppUpdate();
    const installPromise = info!.install();
    const rejection = expect(installPromise).rejects.toThrow(
      "Failed to launch update installer: UAC canceled",
    );
    await vi.runAllTimersAsync();
    await rejection;
  });

  it("classifies connection reset errors accurately", () => {
    expect(isConnectionResetDuringRestartError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isConnectionResetDuringRestartError(new Error("Load failed"))).toBe(true);
    expect(isConnectionResetDuringRestartError(new Error("RPC apply_server_update received a non-JSON response (502)"))).toBe(true);
    expect(isConnectionResetDuringRestartError(new Error("An update is already in progress."))).toBe(false);
    expect(isConnectionResetDuringRestartError(new Error("Remote authentication failed (401)."))).toBe(false);
  });

  it("reads app version from Tauri and falls back outside Tauri or on error", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    expect(await getAppVersion()).toBe(FALLBACK_APP_VERSION);
    expect(mockGetVersion).not.toHaveBeenCalled();

    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    mockGetVersion.mockResolvedValue("0.1.5");
    expect(await getAppVersion()).toBe("0.1.5");

    mockGetVersion.mockRejectedValue(new Error("unavailable"));
    expect(await getAppVersion()).toBe(FALLBACK_APP_VERSION);
  });
});
