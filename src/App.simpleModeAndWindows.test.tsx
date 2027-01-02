import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import { clearNativeBrowserCacheForTest, hasPendingBrowserAutoOpen } from "./components/BrowserPanel";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";
import type { Project, Session } from "./types";
import { DEFAULT_SETTINGS, PINNED_SESSIONS_STORAGE_KEY, SETTINGS_STORAGE_KEY } from "./settings";
import { APPEARANCE_STORAGE_KEY, CUSTOM_THEMES_STORAGE_KEY, DEFAULT_APPEARANCE } from "./themes";
import { appTestState, resetAppMocks } from "./appTestHelpers";

vi.mock("./utils/soundAlerts", () => ({
  SOUND_ALERT_COOLDOWN_MS: 800,
  playSoundAlert: vi.fn(() => true),
  resetSoundAlertState: vi.fn(),
}));

vi.mock("./utils/desktopNotifications", () => ({
  isDesktopNotificationSupported: vi.fn(() => true),
  getDesktopNotificationPermission: vi.fn(() => "granted"),
  requestDesktopNotificationPermission: vi.fn().mockResolvedValue("granted"),
  focusHelixWindow: vi.fn().mockResolvedValue(undefined),
  showSessionNotification: vi.fn(() => null),
}));

vi.mock("./components/SessionTabBar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/SessionTabBar")>();
  const Actual = actual.default;
  const WrappedSessionTabBar: typeof Actual = (props) => {
    appTestState.latestTabBarProps = {
      sessionActivity: props.sessionActivity,
      focusedSessionId: props.focusedSessionId,
    };
    return React.createElement(Actual, props);
  };
  return {
    ...actual,
    default: WrappedSessionTabBar,
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("./backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: vi.fn(() => "local"),
    getActiveRemoteBackend: vi.fn(() => null),
    pairRemoteBackend: vi.fn(),
  };
});

vi.mock("./updater", () => ({
  FALLBACK_APP_VERSION: "0.1.1",
  getAppVersion: vi.fn().mockResolvedValue("0.1.1"),
  checkForAppUpdate: vi.fn(),
}));

vi.mock("./api", async () => {
  const { createAppApiMock } = await import("./appTestHelpers");
  return createAppApiMock();
});

describe("App (simple mode, preferences & windows)", () => {
  beforeEach(() => {
    resetAppMocks({ api, backend, updater, listen });
  });

  it("opens the Usage report from the Helix menu in Advanced mode", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(
      await screen.findByRole("button", { name: "Helix menu" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Usage" }));

    const usageDialog = await screen.findByRole("dialog", {
      name: "Usage & Statistics",
    });
    expect(usageDialog).toBeInTheDocument();
    expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();
    expect(api.getUsageReport).toHaveBeenCalledWith("7d");

    await user.click(
      within(usageDialog).getByRole("button", { name: "Close usage report" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Usage & Statistics" }),
      ).not.toBeInTheDocument();
    });
  });

  it("shows the title bar update pill without a full-width banner and opens an update popover", async () => {
    const user = userEvent.setup();
    const install = vi.fn().mockResolvedValue(undefined);
    vi.mocked(updater.checkForAppUpdate).mockResolvedValue({
      version: "0.2.0",
      currentVersion: "0.1.1",
      notes: "Faster sync\nFixed login bug",
      install,
    });

    render(<App />);

    const chromeBtn = await screen.findByRole("button", {
      name: "Update v0.2.0",
    });
    expect(chromeBtn).toHaveTextContent("Update v0.2.0");
    expect(chromeBtn).toHaveAttribute("aria-haspopup", "dialog");
    expect(chromeBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByText("Helix v0.2.0 is available"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Dismiss update notification" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Update & Restart" }),
    ).not.toBeInTheDocument();

    await user.click(chromeBtn);
    expect(install).not.toHaveBeenCalled();
    expect(chromeBtn).toHaveAttribute("aria-expanded", "true");
    const popover = await screen.findByRole("dialog", {
      name: "Update available",
    });
    expect(
      within(popover).getByText("Helix v0.2.0 is available"),
    ).toBeInTheDocument();
    expect(
      within(popover).queryByText("Release notes"),
    ).not.toBeInTheDocument();
    expect(
      within(popover).queryByTestId("titlebar-update-release-notes"),
    ).not.toBeInTheDocument();
    expect(
      within(popover).queryByText("Faster sync"),
    ).not.toBeInTheDocument();

    await user.click(
      within(popover).getByRole("button", { name: "Update & Restart" }),
    );
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("detaches a session to a new window without disconnecting ACP, focuses it on sidebar click, and reattaches on event", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const s1 = {
      id: "s-detach-1",
      project_id: null,
      title: "Detachable Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1]);
    vi.mocked(api.openSessionWindow).mockResolvedValue(undefined);
    vi.mocked(api.focusSessionWindow).mockResolvedValue(true);

    render(<App />);

    // Open session in main window
    await user.click(await screen.findByText("Detachable Chat"));
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();

    // Detach via header button -> opens native window, removes tab, does NOT disconnect ACP
    await user.click(
      screen.getByRole("button", { name: "Pop out to window" }),
    );
    expect(api.openSessionWindow).toHaveBeenCalledWith(
      "s-detach-1",
      "Detachable Chat",
    );
    expect(api.disconnectSessionAcp).not.toHaveBeenCalledWith("s-detach-1");
    expect(
      screen.queryByPlaceholderText("Type a message..."),
    ).not.toBeInTheDocument();

    // Clicking the session in sidebar while detached focuses the detached window instead of re-opening
    await user.click(screen.getByText("Detachable Chat"));
    expect(api.focusSessionWindow).toHaveBeenCalledWith("s-detach-1");
    expect(
      screen.queryByPlaceholderText("Type a message..."),
    ).not.toBeInTheDocument();

    // Emitting session-reattach brings it back into the main window
    for (const cb of handlers.get("session-reattach") ?? []) {
      cb({ payload: { sessionId: "s-detach-1" } });
    }
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("popout-error-toast")).not.toBeInTheDocument();
  });

  it("keeps the source tab open and shows an error toast when pop-out window fails to open", async () => {
    const user = userEvent.setup();
    const consoleErrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const s1: Session = {
        id: "s-detach-fail",
        project_id: null,
        title: "Stay Open Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      };
      vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1]);
      vi.mocked(api.openSessionWindow).mockRejectedValue(
        new Error("WebView2 environment options mismatch"),
      );

      render(<App />);

      await user.click(await screen.findByText("Stay Open Chat"));
      expect(
        await screen.findByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();

      await user.click(
        screen.getByRole("button", { name: "Pop out to window" }),
      );

      expect(api.openSessionWindow).toHaveBeenCalledWith(
        "s-detach-fail",
        "Stay Open Chat",
      );

      // Error toast is displayed and the user stays on their chat (NOT dumped on Mission Control)
      const toast = await screen.findByTestId("popout-error-toast");
      expect(toast).toHaveTextContent(
        /Failed to open pop-out window: WebView2 environment options mismatch/i,
      );
      expect(
        screen.getByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();

      // Dismissing the error toast clears it while keeping the chat open
      await user.click(
        screen.getByRole("button", { name: "Dismiss pop-out error" }),
      );
      expect(
        screen.queryByTestId("popout-error-toast"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it("disables Pop out to window and ignores rapid spam clicks while openSessionWindow is in flight", async () => {
    const user = userEvent.setup();
    const s1: Session = {
      id: "s-spam-popout",
      project_id: null,
      title: "Teamwork Session",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1]);

    let resolveOpen!: () => void;
    vi.mocked(api.openSessionWindow).mockImplementation(
      () =>
        new Promise<void>((res) => {
          resolveOpen = res;
        }),
    );

    render(<App />);

    await user.click(await screen.findByText("Teamwork Session"));
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();

    const popoutBtn = screen.getByRole("button", { name: "Pop out to window" });
    await user.click(popoutBtn);
    expect(popoutBtn).toBeDisabled();

    // Rapid second/third clicks while in flight must NOT call openSessionWindow again
    await user.click(popoutBtn);
    await user.click(popoutBtn);
    expect(api.openSessionWindow).toHaveBeenCalledTimes(1);

    resolveOpen();
    await waitFor(() => {
      expect(
        screen.queryByPlaceholderText("Type a message..."),
      ).not.toBeInTheDocument();
    });
  });

  it("reattaches a non-captain session into the Simple Mode overlay drawer without replacing Captain", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const captainSession: Session = {
      id: "cap-simple-reattach",
      project_id: null,
      title: "Workspace Captain",
      session_kind: "captain",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const teamworkSession: Session = {
      id: "tw-simple-reattach",
      project_id: null,
      title: "Teamwork Audit Run",
      session_kind: "standard",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:04:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      captainSession,
      teamworkSession,
    ]);

    render(<App />);

    // Switch to Simple Mode -> lands on primary Workspace Captain
    await user.click(await screen.findByTestId("ui-mode-simple"));
    await waitFor(() => {
      expect(screen.getByTestId("simple-mode-bar")).toBeInTheDocument();
    });

    // Emit session-reattach twice for the same non-captain Teamwork session
    for (const cb of handlers.get("session-reattach") ?? []) {
      cb({ payload: { sessionId: teamworkSession.id } });
      cb({ payload: { sessionId: teamworkSession.id } });
    }

    // Should open in the Simple Mode overlay drawer (which has "Pop out to window")
    await waitFor(() => {
      expect(screen.getByTestId("simple-workstream-drawer")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Pop out to window" }),
      ).toBeInTheDocument();
      expect(screen.getAllByText("Teamwork Audit Run").length).toBeGreaterThan(0);
    });

    // Duplicate reattach must not push duplicate entries: a single Back click closes the drawer
    await user.click(screen.getByTestId("simple-workstream-back"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("simple-workstream-drawer"),
      ).not.toBeInTheDocument();
    });
  });

  it("hides Pop out to new window on primary Captain chat in Simple Mode, but keeps it in Advanced Mode and for normal chats", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-simple-popout-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const normalChat: Session = {
      id: "norm-chat-popout-1",
      project_id: null,
      title: "Normal Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:04:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      workspaceCaptain,
      normalChat,
    ]);

    render(<App />);

    // Switch to Simple Mode -> lands on primary Workspace Captain
    await user.click(await screen.findByTestId("ui-mode-simple"));
    await waitFor(() => {
      expect(screen.getByTestId("simple-mode-bar")).toBeInTheDocument();
    });
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();

    // Pop out button MUST be hidden on primary Captain chat in Simple Mode
    expect(
      screen.queryByRole("button", { name: "Pop out to window" }),
    ).not.toBeInTheDocument();

    // Switch to Advanced Mode -> Pop out button IS visible on Captain chat
    await user.click(screen.getByTestId("ui-mode-advanced"));
    await waitFor(() => {
      expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Pop out to window" }),
    ).toBeInTheDocument();

    // Open a normal chat in Advanced Mode -> Pop out button IS visible
    await user.click(await screen.findByText("Normal Chat"));
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Pop out to window" }),
    ).toBeInTheDocument();
  });

  it("closes native WebView on idle tab close and session delete, keeps busy tab WebView alive until idle, and defers background visible:true opens", async () => {
    clearNativeBrowserCacheForTest();
    const user = userEvent.setup();
    const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      const wrapped = cb as (event: { payload: unknown }) => void;
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
      };
    });
    const emit = (eventName: string, payload: unknown) => {
      act(() => {
        listeners.get(eventName)?.forEach((fn) => fn({ payload }));
      });
    };

    const sIdle = {
      id: "sess-idle",
      project_id: null,
      title: "Idle Browser Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sBusy = {
      id: "sess-busy",
      project_id: null,
      title: "Busy Browser Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sDelete = {
      id: "sess-delete",
      project_id: null,
      title: "Delete Browser Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      sIdle,
      sBusy,
      sDelete,
    ]);
    vi.mocked(api.deleteSession).mockResolvedValue(undefined);

    render(<App />);

    // Open all 3 sessions in single-tab mode (sDelete is focused, sIdle & sBusy are background tabs)
    await user.click(await screen.findByText("Idle Browser Chat"));
    await user.click(screen.getByText("Busy Browser Chat"));
    await user.click(screen.getByText("Delete Browser Chat"));

    // Background tab receives native-browser-agent-open with visible:true -> deferred via pending flag
    emit("native-browser-agent-open", {
      sessionId: "sess-idle",
      url: "https://deferred.example",
      visible: true,
    });
    expect(hasPendingBrowserAutoOpen("sess-idle")).toBe(true);

    // Background tab receives visible:false -> NOT marked pending
    emit("native-browser-agent-open", {
      sessionId: "sess-busy",
      url: "https://silent.example",
      visible: false,
    });
    expect(hasPendingBrowserAutoOpen("sess-busy")).toBe(false);

    // Mark sBusy as actively running via prompt-update delta
    emit("prompt-update", {
      session_id: "sess-busy",
      type: "delta",
      delta: "working...",
    });
    await waitFor(() => {
      expect(appTestState.latestTabBarProps?.sessionActivity?.["sess-busy"]?.isLoading).toBe(
        true,
      );
    });

    vi.mocked(api.nativeBrowserClose).mockClear();
    vi.mocked(api.nativeBrowserHide).mockClear();

    // Closing IDLE tab calls nativeBrowserClose immediately and clears pending state
    await user.click(
      screen.getByRole("button", { name: "Close tab Idle Browser Chat" }),
    );
    expect(api.nativeBrowserClose).toHaveBeenCalledWith("sess-idle");
    expect(hasPendingBrowserAutoOpen("sess-idle")).toBe(false);

    // Closing BUSY tab hides WebView and keeps it alive (does NOT call nativeBrowserClose yet)
    await user.click(
      screen.getByRole("button", { name: "Close tab Busy Browser Chat" }),
    );
    expect(api.nativeBrowserClose).not.toHaveBeenCalledWith("sess-busy");
    expect(api.nativeBrowserHide).toHaveBeenCalledWith("sess-busy");

    // Once the busy agent finishes while the tab is still closed, nativeBrowserClose is called
    emit("prompt-update", {
      session_id: "sess-busy",
      type: "stop",
      stop_reason: "end_turn",
    });
    await waitFor(() => {
      expect(api.nativeBrowserClose).toHaveBeenCalledWith("sess-busy");
    });

    // Deleting a session always calls nativeBrowserClose
    await user.click(
      screen.getByRole("button", { name: "Delete Delete Browser Chat" }),
    );
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("sess-delete");
      expect(api.nativeBrowserClose).toHaveBeenCalledWith("sess-delete");
    });
  });

  it("survives a corrupted persisted remote backend URL on startup and allows recovery via Backends & Paired Devices", async () => {
    const user = userEvent.setup();
    const brokenRemote = {
      id: "remote-corrupt-1",
      name: "Broken Remote",
      url: "192.168.1.99:7878",
      token: "",
    };
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([brokenRemote]),
    );
    localStorage.setItem("helix_active_backend", "remote-corrupt-1");
    vi.mocked(backend.getActiveBackendId).mockImplementation(() => {
      return localStorage.getItem("helix_active_backend") || "local";
    });
    vi.mocked(backend.getActiveRemoteBackend).mockImplementation(() => {
      const id = localStorage.getItem("helix_active_backend");
      return (
        backend.listRemoteBackends().find((b) => b.id === id) ?? null
      );
    });
    vi.mocked(api.listProjects).mockRejectedValue(
      new Error("Invalid server URL"),
    );

    render(<App />);

    // App stays alive and shows the recovery banner instead of crashing to a blank screen
    expect(
      await screen.findByText(/Invalid server URL for/i),
    ).toBeInTheDocument();

    // User can open Backends & Paired Devices directly from the banner
    await user.click(
      screen.getByRole("button", { name: /Open Backends & Paired Devices/i }),
    );
    const backendsDialog = screen.getByRole("dialog", {
      name: "Backends & Paired Devices",
    });
    expect(backendsDialog).toBeInTheDocument();
    expect(within(backendsDialog).getByText("Broken Remote")).toBeInTheDocument();
    expect(within(backendsDialog).getByText("Invalid URL")).toBeInTheDocument();

    // Remove the corrupted server and recover back to Local
    await user.click(
      within(backendsDialog).getByRole("button", {
        name: "Remove Broken Remote",
      }),
    );

    expect(backend.listRemoteBackends()).toEqual([]);
    expect(
      screen.queryByText(/Invalid server URL for/i),
    ).not.toBeInTheDocument();
  });

  it("hydrates UI preferences and pinned sessions from SQLite on startup", async () => {
    const customTheme = {
      id: "custom-aurora-1" as const,
      name: "Aurora",
      polarity: "dark" as const,
      basePresetId: "nord" as const,
      overrides: { primary: "180 80% 50%" },
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    };
    const remoteSettings = {
      ...DEFAULT_SETTINGS,
      compactMessages: true,
      soundAlertPreset: "soft-chime" as const,
    };
    const remoteAppearance = {
      ...DEFAULT_APPEARANCE,
      colorMode: "dark" as const,
      darkPreset: customTheme.id,
      fontSize: "comfortable" as const,
    };

    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: remoteSettings,
      hasSavedSettings: true,
      appearance: remoteAppearance,
      hasSavedAppearance: true,
      customThemes: [customTheme],
      hasSavedCustomThemes: true,
      pinnedSessionIds: ["s-pin-1"],
      hasSavedPinnedSessions: true,
    });

    render(<App />);

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-theme")).toBe(
        customTheme.id,
      );
      expect(document.documentElement.getAttribute("data-font-size")).toBe(
        "comfortable",
      );
    });

    // Hydrated values are mirrored to localStorage cache without overwriting SQLite
    expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}")).toMatchObject({
      compactMessages: true,
      soundAlertPreset: "soft-chime",
    });
    expect(JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) || "[]")).toEqual([
      "s-pin-1",
    ]);
    expect(api.updateUiSettings).not.toHaveBeenCalled();
    expect(api.updateUiAppearance).not.toHaveBeenCalled();
    expect(api.saveCustomThemes).not.toHaveBeenCalled();
    expect(api.setPinnedSessions).not.toHaveBeenCalled();
  });

  it("migrates existing localStorage preferences and pinned sessions to SQLite on first run", async () => {
    const localSettings = { ...DEFAULT_SETTINGS, defaultUseWorktree: true };
    const localAppearance = {
      ...DEFAULT_APPEARANCE,
      colorMode: "light" as const,
      lightPreset: "warm-alabaster" as const,
    };
    const localTheme = {
      id: "custom-local-1" as const,
      name: "Local Sunset",
      polarity: "dark" as const,
      basePresetId: "tokyo-night" as const,
      overrides: {},
      createdAt: "2026-12-22T00:00:00Z",
      updatedAt: "2026-12-22T00:00:00Z",
    };

    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(localSettings));
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(localAppearance));
    localStorage.setItem(
      CUSTOM_THEMES_STORAGE_KEY,
      JSON.stringify({ version: 1, themes: [localTheme] }),
    );
    localStorage.setItem(
      PINNED_SESSIONS_STORAGE_KEY,
      JSON.stringify(["s-local-1", "s-local-2"]),
    );

    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: { ...DEFAULT_SETTINGS },
      hasSavedSettings: false,
      appearance: { ...DEFAULT_APPEARANCE },
      hasSavedAppearance: false,
      customThemes: [],
      hasSavedCustomThemes: false,
      pinnedSessionIds: [],
      hasSavedPinnedSessions: false,
    });

    render(<App />);

    await waitFor(() => {
      expect(api.updateUiSettings).toHaveBeenCalledWith(localSettings);
      expect(api.updateUiAppearance).toHaveBeenCalledWith(localAppearance);
      expect(api.saveCustomThemes).toHaveBeenCalledWith([localTheme]);
      expect(api.setPinnedSessions).toHaveBeenCalledWith([
        "s-local-1",
        "s-local-2",
      ]);
    });
  });

  it("updates live on ui-preferences-updated events without echoing back to SQLite", async () => {
    localStorage.removeItem(SETTINGS_STORAGE_KEY);
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {
        listeners.delete(eventName);
      };
    });

    render(<App />);

    await waitFor(() => {
      expect(listeners.has("ui-preferences-updated")).toBe(true);
    });

    const emit = listeners.get("ui-preferences-updated")!;
    act(() => {
      emit({
        payload: {
          kind: "appearance",
          appearance: {
            ...DEFAULT_APPEARANCE,
            colorMode: "light",
            lightPreset: "catppuccin-latte",
            fontSize: "large",
          },
          updatedAt: "2026-12-22T19:30:00Z",
        },
      });
      emit({
        payload: {
          kind: "settings",
          settings: {
            ...DEFAULT_SETTINGS,
            compactMessages: true,
          },
          updatedAt: "2026-12-22T19:30:01Z",
        },
      });
      emit({
        payload: {
          kind: "pinned_sessions",
          pinnedSessionIds: ["s-live-1", "s-live-2"],
          updatedAt: "2026-12-22T19:30:02Z",
        },
      });
    });

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-theme")).toBe(
        "catppuccin-latte",
      );
      expect(document.documentElement.getAttribute("data-font-size")).toBe(
        "large",
      );
    });
    expect(
      JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}"),
    ).toMatchObject({ compactMessages: true });
    expect(
      JSON.parse(localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY) || "[]"),
    ).toEqual(["s-live-1", "s-live-2"]);

    // Live sync events must not echo back to SQLite
    expect(api.updateUiAppearance).not.toHaveBeenCalled();
    expect(api.updateUiSettings).not.toHaveBeenCalled();
    expect(api.setPinnedSessions).not.toHaveBeenCalled();
  });

  it("recovers cleanly from corrupt localStorage JSON on first run and applies live custom_themes events", async () => {
    localStorage.setItem(SETTINGS_STORAGE_KEY, "{corrupt-json");
    localStorage.setItem(APPEARANCE_STORAGE_KEY, "not-valid-json");
    localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, "{bad");
    localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, "{\"not\":\"an-array\"}");

    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      listeners.set(eventName, cb as (event: { payload: unknown }) => void);
      return () => {
        listeners.delete(eventName);
      };
    });

    vi.mocked(api.getUiPreferences).mockResolvedValue({
      settings: { ...DEFAULT_SETTINGS },
      hasSavedSettings: false,
      appearance: { ...DEFAULT_APPEARANCE },
      hasSavedAppearance: false,
      customThemes: [],
      hasSavedCustomThemes: false,
      pinnedSessionIds: [],
      hasSavedPinnedSessions: false,
    });

    render(<App />);

    await waitFor(() => {
      expect(api.updateUiSettings).toHaveBeenCalledWith(DEFAULT_SETTINGS);
      expect(api.updateUiAppearance).toHaveBeenCalledWith(DEFAULT_APPEARANCE);
      expect(api.setPinnedSessions).toHaveBeenCalledWith([]);
    });

    vi.mocked(api.saveCustomThemes).mockClear();

    const liveTheme = {
      id: "custom-live-1" as const,
      name: "Live Synced Theme",
      polarity: "dark" as const,
      basePresetId: "nord" as const,
      overrides: { primary: "210 100% 50%" },
      createdAt: "2026-12-22T19:40:00Z",
      updatedAt: "2026-12-22T19:40:00Z",
    };

    const emit = listeners.get("ui-preferences-updated")!;
    act(() => {
      emit({
        payload: {
          kind: "custom_themes",
          customThemes: [liveTheme],
          updatedAt: "2026-12-22T19:40:00Z",
        },
      });
    });

    await waitFor(() => {
      const stored = JSON.parse(
        localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY) || "{}",
      );
      expect(stored.themes).toHaveLength(1);
      expect(stored.themes[0].id).toBe("custom-live-1");
    });
    expect(api.saveCustomThemes).not.toHaveBeenCalled();
  });

  it("hides disabled sidebar workspace nav items while keeping them accessible via configurable keyboard shortcuts", async () => {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        showSidebarMissionControl: false,
        showSidebarWorkflows: false,
        showSidebarInbox: false,
        showSidebarPullRequests: false,
        showSidebarIssues: false,
        workspaceShortcuts: {
          missionControl: "Alt+1",
          inbox: "Alt+2",
          pullRequests: "Alt+3",
          issues: "Alt+4",
        },
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    // Sidebar workspace nav should be completely hidden when all 5 items are disabled
    expect(
      screen.queryByTestId("sidebar-workspace-nav"),
    ).not.toBeInTheDocument();

    // Custom shortcut Alt+2 still opens UnifiedInboxView
    fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    // Custom shortcut Alt+1 still opens MissionControlView
    fireEvent.keyDown(window, { key: "1", code: "Digit1", altKey: true });
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();
  });

  it("controls sidebar Workflows visibility directly via showSidebarWorkflows independently of other sidebar toggles", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        showSidebarMissionControl: false,
        showSidebarWorkflows: true,
        showSidebarInbox: false,
        showSidebarPullRequests: false,
        showSidebarIssues: false,
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    // Workflows stays visible even when all 4 other sidebar nav toggles are off
    expect(screen.getByTestId("sidebar-workspace-nav")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-nav-workflows")).toBeInTheDocument();

    // Open Settings -> Navigation and toggle Show Workflows off
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("tab", { name: "Navigation" }));
    const wfToggle = screen.getByRole("switch", { name: "Show Workflows" });
    expect(wfToggle).toHaveAttribute("aria-checked", "true");
    await user.click(wfToggle);

    // Workflows nav item is now hidden from the sidebar
    await waitFor(() => {
      expect(
        screen.queryByTestId("sidebar-nav-workflows"),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("sidebar-workspace-nav"),
    ).not.toBeInTheDocument();

    // Toggling Show Workflows back on restores the sidebar button
    await user.click(screen.getByRole("switch", { name: "Show Workflows" }));
    await waitFor(() => {
      expect(screen.getByTestId("sidebar-nav-workflows")).toBeInTheDocument();
    });
  });

  it("propagates session-updated title changes for remote worker chats from New Chat in tab bar and sidebar", async () => {
    const user = userEvent.setup();
    const listeners = new Map<
      string,
      Set<(event: { payload: unknown }) => void>
    >();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const fn = cb as (event: { payload: unknown }) => void;
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName)!.add(fn);
      return () => {
        listeners.get(eventName)?.delete(fn);
      };
    });

    const remoteSession = {
      id: "s-remote-47",
      project_id: "p1",
      title: "New Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      worker_node_id: "w-linux-1",
      remote_working_dir: "~/repos/helix",
      created_at: "2026-01-03T10:00:00Z",
      updated_at: "2026-01-03T10:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "/tmp/alpha",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([remoteSession]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);

    render(<App />);

    // Open the remote worker session currently titled "New Chat"
    await user.click(await screen.findByText("New Chat"));
    await waitFor(() => {
      expect((listeners.get("session-updated")?.size ?? 0) > 0).toBe(true);
    });

    // Emit provisional session-updated event (as emitted on first remote turn)
    act(() => {
      for (const cb of listeners.get("session-updated") ?? []) {
        cb({
          payload: {
            ...remoteSession,
            title: "Investigate why Linux CI fails",
            updated_at: "2026-01-03T10:00:05Z",
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        screen.getAllByText("Investigate why Linux CI fails").length,
      ).toBeGreaterThanOrEqual(2);
    });

    // Emit refined LLM/ACP session-updated event after first response completes
    act(() => {
      for (const cb of listeners.get("session-updated") ?? []) {
        cb({
          payload: {
            ...remoteSession,
            title: "Linux CI Musl Build Fix",
            updated_at: "2026-01-03T10:00:12Z",
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        screen.getAllByText("Linux CI Musl Build Fix").length,
      ).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText("New Chat")).not.toBeInTheDocument();
    });
  });

  it("prunes child worker sessions and refreshes Inbox and project activity when deleting a Teamwork parent session", async () => {
    const user = userEvent.setup();
    const project: Project = {
      id: "p-del-tw",
      name: "Core",
      description: "",
      instructions: "",
      working_dir: "C:\\core",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const parentSess: Session = {
      id: "s-tw-parent",
      project_id: "p-del-tw",
      title: "Teamwork Parent",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const workerSess: Session = {
      id: "s-tw-worker",
      project_id: "p-del-tw",
      parent_session_id: "s-tw-parent",
      title: "[T1] Worker",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      parentSess,
      workerSess,
    ]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "teamwork:t-1",
          kind: "teamwork_blocked",
          projectId: "p-del-tw",
          projectName: "Core",
          projectAccentColor: null,
          sessionId: "s-tw-parent",
          sessionTitle: "Teamwork Parent",
          title: "Worker failed",
          subtitle: null,
          createdAt: "2026-01-01T00:00:02Z",
          payload: {
            runId: "run-1",
            taskId: "t-1",
            sessionId: "s-tw-parent",
            runStatus: "paused",
            taskStatus: "failed",
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    // Expand Core project in sidebar
    await user.click(await screen.findByRole("button", { name: "Toggle Core" }));
    expect(await screen.findByText("Teamwork Parent")).toBeInTheDocument();

    const inboxCallsBefore = vi.mocked(api.getInboxSummary).mock.calls.length;
    const rollupCallsBefore = vi.mocked(api.getProjectActivityRollup).mock.calls.length;

    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 0,
      unreadNotificationsCount: 0,
      totalBadgeCount: 0,
      snoozedSessionsCount: 0,
      actionNeeded: [],
      snoozedSessions: [],
    });

    await user.click(
      screen.getByRole("button", { name: "Delete Teamwork Parent" }),
    );

    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("s-tw-parent");
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        inboxCallsBefore,
      );
      expect(
        vi.mocked(api.getProjectActivityRollup).mock.calls.length,
      ).toBeGreaterThan(rollupCallsBefore);
    });
    expect(screen.queryByText("Teamwork Parent")).not.toBeInTheDocument();
    expect(screen.queryByText("[T1] Worker")).not.toBeInTheDocument();
  });

  it("refreshes Inbox summary and project activity rollup on project lifecycle change and ws-reconnected", async () => {
    const user = userEvent.setup();
    const localListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, handler) => {
      const set = localListeners.get(eventName) ?? new Set();
      set.add(handler as (event: { payload: unknown }) => void);
      localListeners.set(eventName, set);
      return () => {
        set.delete(handler as (event: { payload: unknown }) => void);
      };
    });
    const project: Project = {
      id: "p-life",
      name: "Billing",
      description: "",
      instructions: "",
      working_dir: "C:\\billing",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask",
      lifecycle_status: "active",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.setProjectLifecycleStatus).mockResolvedValue({
      ...project,
      lifecycle_status: "archived",
    });

    render(<App />);

    await screen.findByRole("button", { name: "Toggle Billing" });
    const inboxBeforeArchive = vi.mocked(api.getInboxSummary).mock.calls.length;
    const rollupBeforeArchive = vi.mocked(api.getProjectActivityRollup).mock.calls.length;

    // Open project actions menu and Archive
    await user.click(
      screen.getByRole("button", { name: "Project actions for Billing" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: /Archive project/i }),
    );

    await waitFor(() => {
      expect(api.setProjectLifecycleStatus).toHaveBeenCalledWith(
        "p-life",
        "archived",
      );
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        inboxBeforeArchive,
      );
      expect(
        vi.mocked(api.getProjectActivityRollup).mock.calls.length,
      ).toBeGreaterThan(rollupBeforeArchive);
    });

    // ws-reconnected should also refresh both inbox summary and project activity rollup
    const inboxBeforeReconnect = vi.mocked(api.getInboxSummary).mock.calls.length;
    const rollupBeforeReconnect = vi.mocked(api.getProjectActivityRollup).mock.calls.length;

    act(() => {
      for (const cb of localListeners.get("ws-reconnected") ?? []) {
        cb({ payload: undefined });
      }
    });

    await waitFor(() => {
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        inboxBeforeReconnect,
      );
      expect(
        vi.mocked(api.getProjectActivityRollup).mock.calls.length,
      ).toBeGreaterThan(rollupBeforeReconnect);
    });
  });

  it("removes deleted project from projects list and sidebar when inbox:updated arrives with reason project_deleted", async () => {
    const inboxListeners: Array<(evt: any) => void> = [];
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxListeners.push(cb);
      return () => {};
    });

    const projectA = {
      id: "p-keep",
      name: "Keep Project",
      description: "",
      instructions: "",
      working_dir: "",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      lifecycle_status: "active" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const projectB = {
      id: "p-gone",
      name: "Deleted Remotely",
      description: "",
      instructions: "",
      working_dir: "",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      lifecycle_status: "active" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([projectA, projectB]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);

    render(<App />);

    expect(
      await screen.findByRole("button", { name: "Toggle Deleted Remotely" }),
    ).toBeInTheDocument();

    act(() => {
      for (const cb of inboxListeners) {
        cb({ reason: "project_deleted", projectId: "p-gone", sessionId: null });
      }
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Toggle Deleted Remotely" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Toggle Keep Project" }),
    ).toBeInTheDocument();
  });

  it("switches cleanly between Advanced Mode and Simple Mode over shared state", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-ws-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);

    render(<App />);

    // Starts in Advanced Mode: sidebar toggle and tab bar are present, SimpleModeBar is absent
    expect(
      await screen.findByRole("button", { name: "Toggle sidebar" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();

    // Switch to Simple Mode from the top-bar segmented pill
    await user.click(screen.getByTestId("ui-mode-simple"));

    await waitFor(() => {
      expect(screen.getByTestId("simple-mode-bar")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: "Toggle sidebar" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );

    // Open Inbox in Simple Mode via the center view switcher and return to Captain in one click
    await user.click(screen.getByTestId("simple-view-inbox"));
    expect(await screen.findByTestId("simple-inbox-back")).toBeInTheDocument();
    await user.click(screen.getByTestId("simple-inbox-back"));
    await waitFor(() => {
      expect(screen.queryByTestId("simple-inbox-back")).not.toBeInTheDocument();
    });

    // Switch back to Advanced Mode
    await user.click(screen.getByTestId("ui-mode-advanced"));
    await waitFor(() => {
      expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Toggle sidebar" }),
    ).toBeInTheDocument();
  });

  it("uses the TitleBar Captain switcher and hides the SimpleModeBar row and static header badge on mobile in Simple Mode", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const workspaceCaptain: Session = {
        id: "cap-hybrid-mobile",
        project_id: null,
        title: "Workspace Captain",
        agent_connection_id: null,
        acp_session_id: null,
        session_kind: "captain",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      };
      localStorage.setItem(
        SETTINGS_STORAGE_KEY,
        JSON.stringify({
          ...DEFAULT_SETTINGS,
          onboardingCompleted: true,
          uiMode: "simple",
        }),
      );
      vi.mocked(api.listProjects).mockResolvedValue([]);
      vi.mocked(api.listStandaloneSessions).mockResolvedValue([
        workspaceCaptain,
      ]);

      render(<App />);

      const titleBar = await screen.findByTestId("title-bar");
      const slot = await screen.findByTestId("titlebar-simple-captain");
      const trigger = within(slot).getByTestId("simple-captain-switcher");
      expect(trigger).toHaveAttribute("data-captain-variant", "top");
      expect(trigger).toHaveTextContent("Workspace Captain");
      expect(titleBar.contains(slot)).toBe(true);
      expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();

      await screen.findByTestId("captain-workstreams-toggle");
      const header = document.querySelector('[data-pane-header="true"]');
      expect(header).not.toBeNull();
      expect(
        screen.queryByTestId("session-captain-badge"),
      ).not.toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("keeps the Captain switcher in SimpleModeBar and hides the static header badge on desktop in Simple Mode", async () => {
    const workspaceCaptain: Session = {
      id: "cap-hybrid-desktop",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        uiMode: "simple",
      }),
    );
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      workspaceCaptain,
    ]);

    render(<App />);

    const simpleBar = await screen.findByTestId("simple-mode-bar");
    const trigger = within(simpleBar).getByTestId("simple-captain-switcher");
    expect(trigger).toHaveAttribute("data-captain-variant", "bar");
    expect(trigger).toHaveTextContent("Workspace Captain");
    expect(screen.queryByTestId("titlebar-simple-captain")).not.toBeInTheDocument();
    await screen.findByTestId("captain-workstreams-toggle");
    const header = document.querySelector('[data-pane-header="true"]');
    expect(header).not.toBeNull();
    expect(
      screen.queryByTestId("session-captain-badge"),
    ).not.toBeInTheDocument();
    expect(
      within(header as HTMLElement).queryByRole("button", {
        name: "Rename chat",
      }),
    ).not.toBeInTheDocument();
  });

  it("renames the active Captain from the Simple Mode Captain switcher menu", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-hybrid-rename",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const renamedCaptain: Session = {
      ...workspaceCaptain,
      title: "Renamed Captain",
      updated_at: "2026-01-01T00:06:00Z",
    };
    vi.mocked(api.updateSessionTitle).mockResolvedValue(renamedCaptain);
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        uiMode: "simple",
      }),
    );
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      workspaceCaptain,
    ]);

    render(<App />);

    await screen.findByTestId("captain-workstreams-toggle");
    const simpleBar = await screen.findByTestId("simple-mode-bar");
    const trigger = within(simpleBar).getByTestId("simple-captain-switcher");
    await user.click(trigger);
    const menu = await screen.findByTestId("simple-captain-switcher-menu");
    await user.click(within(menu).getByTestId("simple-captain-rename-btn"));
    const input = within(menu).getByTestId(
      "simple-captain-rename-input",
    ) as HTMLInputElement;
    expect(input.value).toBe("Workspace Captain");

    await user.clear(input);
    await user.type(input, "Renamed Captain");
    await user.click(within(menu).getByTestId("simple-captain-rename-save"));

    await waitFor(() => {
      expect(api.updateSessionTitle).toHaveBeenCalledWith(
        "cap-hybrid-rename",
        "Renamed Captain",
      );
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("simple-captain-switcher-menu"),
      ).not.toBeInTheDocument();
    });
    expect(
      within(simpleBar).getByTestId("simple-captain-switcher"),
    ).toHaveTextContent("Renamed Captain");
  });

  it("auto-launches FirstRunWizardModal when onboardingCompleted is false and persists skip", async () => {
    const user = userEvent.setup();
    localStorage.removeItem(SETTINGS_STORAGE_KEY);

    render(<App />);

    expect(
      await screen.findByTestId("first-run-wizard-modal"),
    ).toBeInTheDocument();

    await user.click(screen.getByTestId("wizard-skip-button"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("first-run-wizard-modal"),
      ).not.toBeInTheDocument();
    });
    expect(
      JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}"),
    ).toMatchObject({ onboardingCompleted: true });
  });

  it("completes FirstRunWizardModal in Simple Mode, persists settings, and lands in Workspace Captain", async () => {
    const user = userEvent.setup();
    localStorage.removeItem(SETTINGS_STORAGE_KEY);

    const workspaceCaptain: Session = {
      id: "cap-wizard-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);

    render(<App />);

    await screen.findByTestId("first-run-wizard-modal");

    // Step 1 -> Step 2
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-2");
    expect(screen.getByTestId("wizard-mode-simple")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Step 2 -> Step 3
    await user.click(screen.getByTestId("wizard-next-button"));
    await screen.findByTestId("wizard-step-3");

    // Skip project and start in Workspace Captain
    await user.click(screen.getByTestId("wizard-skip-project"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("first-run-wizard-modal"),
      ).not.toBeInTheDocument();
    });
    expect(
      JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || "{}"),
    ).toMatchObject({
      onboardingCompleted: true,
      uiMode: "simple",
    });
    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );
  });

  it("allows reopening the First-Run Setup Wizard from Settings", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Open Settings from sidebar button and navigate to Captain tab
    const settingsBtn = await screen.findByRole("button", { name: "Settings" });
    await user.click(settingsBtn);

    const captainTab = await screen.findByRole("tab", { name: "Captain" });
    await user.click(captainTab);

    const launchWizardBtn = await screen.findByTestId(
      "reopen-onboarding-wizard-button",
    );
    await user.click(launchWizardBtn);

    expect(
      await screen.findByTestId("first-run-wizard-modal"),
    ).toBeInTheDocument();
  });

  it("opens ProjectCreateModal from Command Palette New Project action in Standard Mode and Simple Mode", async () => {
    const user = userEvent.setup();
    const workspaceCaptain: Session = {
      id: "cap-ws-new-proj",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([workspaceCaptain]);

    render(<App />);

    // Standard (Advanced) Mode: open Command Palette via Ctrl+K
    expect(
      await screen.findByRole("button", { name: "Toggle sidebar" }),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(
      await screen.findByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();

    const stdSearch = screen.getByLabelText("Search commands, projects, and chats");
    await user.type(stdSearch, "create project");
    await user.click(screen.getByText("New Project"));

    // Palette closes and Create Project modal opens
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).not.toBeInTheDocument();
    });
    expect(
      await screen.findByRole("dialog", { name: "Create project" }),
    ).toBeInTheDocument();

    // Close Create Project modal
    await user.click(screen.getByRole("button", { name: "Close create project" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Create project" }),
      ).not.toBeInTheDocument();
    });

    // Switch to Simple Mode (sidebar hidden, SimpleModeBar visible)
    await user.click(screen.getByTestId("ui-mode-simple"));
    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Toggle sidebar" }),
    ).not.toBeInTheDocument();

    // Open Command Palette via Ctrl+K in Simple Mode
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(
      await screen.findByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();

    const simpleSearch = screen.getByLabelText(
      "Search commands, projects, and chats",
    );
    await user.type(simpleSearch, "add project");
    await user.click(screen.getByText("New Project"));

    // Palette closes and Create Project modal is rendered and accessible in Simple Mode
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).not.toBeInTheDocument();
    });
    expect(
      await screen.findByRole("dialog", { name: "Create project" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Create a Project")).toBeInTheDocument();
  });

  it("wires AdvancedModeBottomNav, MobileTabSwitcherSheet, MobileAdvancedMoreSheet, and mobile sidebar drawer in Advanced Mode", async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    // Simulate a mobile portrait viewport (< 768px)
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const s1: Session = {
        id: "mob-s1",
        project_id: null,
        title: "Workspace Captain",
        agent_connection_id: null,
        acp_session_id: null,
        session_kind: "captain",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      };
      const s2: Session = {
        id: "mob-s2",
        project_id: null,
        title: "Mobile Refactor",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:06:00Z",
      };
      const newChatSession: Session = {
        id: "mob-s3",
        project_id: null,
        title: "Fresh Mobile Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:07:00Z",
      };

      vi.mocked(api.listProjects).mockResolvedValue([]);
      vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2]);
      vi.mocked(api.createSession).mockResolvedValue(newChatSession);

      render(<App />);

      // Bottom nav is present in Advanced Mode
      const bottomNav = await screen.findByTestId("advanced-mode-bottom-nav");
      expect(bottomNav).toBeInTheDocument();
      expect(bottomNav.className).toContain("md:hidden");

      // Open mobile sidebar drawer via bottom nav Sessions button and close via mobile-sidebar-close
      await user.click(screen.getByTestId("advanced-bottom-sessions"));
      const mobileCloseBtn = await screen.findByTestId("mobile-sidebar-close");
      expect(mobileCloseBtn).toBeInTheDocument();

      // Open a session from the mobile sidebar drawer
      await user.click(screen.getByText("Mobile Refactor"));
      await waitFor(() => {
        expect(
          screen.getByTestId("mobile-current-tab-trigger"),
        ).toHaveTextContent("Mobile Refactor");
      });

      // Re-open sidebar and dismiss via the mobile close button
      await user.click(screen.getByTestId("advanced-bottom-sessions"));
      await user.click(await screen.findByTestId("mobile-sidebar-close"));
      expect(
        screen.getByTestId("advanced-bottom-sessions"),
      ).toHaveAttribute("aria-pressed", "false");

      // Open MobileTabSwitcherSheet via TitleBar current-tab trigger and create a New Chat
      await user.click(screen.getByTestId("mobile-current-tab-trigger"));
      expect(
        await screen.findByTestId("mobile-tab-switcher-sheet"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("mobile-tab-item-session-mob-s2"),
      ).toBeInTheDocument();

      await user.click(screen.getByTestId("mobile-tab-switcher-new-chat"));
      await waitFor(() => {
        expect(api.createSession).toHaveBeenCalledTimes(1);
      });
      expect(
        screen.queryByTestId("mobile-tab-switcher-sheet"),
      ).not.toBeInTheDocument();

      // Open MobileTabSwitcherSheet via bottom nav Tabs button and close Mobile Refactor tab
      await user.click(screen.getByTestId("advanced-bottom-tabs"));
      const switcherSheet = await screen.findByTestId(
        "mobile-tab-switcher-sheet",
      );
      expect(switcherSheet).toBeInTheDocument();
      await user.click(
        within(switcherSheet).getByRole("button", {
          name: "Close tab Mobile Refactor",
        }),
      );
      await waitFor(() => {
        expect(
          screen.queryByTestId("mobile-tab-item-session-mob-s2"),
        ).not.toBeInTheDocument();
      });
      await user.click(
        within(switcherSheet).getByRole("button", {
          name: "Close tab switcher",
        }),
      );

      // Navigate to Board (Mission Control) and Inbox via bottom nav
      await user.click(screen.getByTestId("advanced-bottom-mission-control"));
      await waitFor(() => {
        expect(
          screen.getByTestId("advanced-bottom-mission-control"),
        ).toHaveAttribute("aria-current", "page");
      });

      await user.click(screen.getByTestId("advanced-bottom-inbox"));
      await waitFor(() => {
        expect(screen.getByTestId("advanced-bottom-inbox")).toHaveAttribute(
          "aria-current",
          "page",
        );
      });

      // Open MobileAdvancedMoreSheet and launch Settings
      await user.click(screen.getByTestId("advanced-bottom-more"));
      expect(
        await screen.findByTestId("mobile-advanced-more-sheet"),
      ).toBeInTheDocument();
      await user.click(screen.getByTestId("mobile-more-settings"));
      expect(
        await screen.findByRole("dialog", { name: /Settings/i }),
      ).toBeInTheDocument();
      await user.keyboard("{Escape}");

      // Switching to Simple Mode hides AdvancedModeBottomNav and moves the Captain switcher into TitleBar
      await user.click(screen.getByTestId("ui-mode-toggle-mobile"));
      await waitFor(() => {
        expect(
          screen.queryByTestId("advanced-mode-bottom-nav"),
        ).not.toBeInTheDocument();
      });
      expect(screen.queryByTestId("simple-mode-bar")).not.toBeInTheDocument();
      const mobileSlot = await screen.findByTestId("titlebar-simple-captain");
      expect(
        within(mobileSlot).getByTestId("simple-captain-switcher"),
      ).toHaveAttribute("data-captain-variant", "top");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("unmounts Simple Mode session drawer on switching to Captain Chat so Captain Workstreams cards and buttons remain clickable", async () => {
    const user = userEvent.setup();
    const project = {
      id: "proj-simple-ws",
      name: "helix-acp",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\helix-acp",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const captainSession: Session = {
      id: "cap-simple-ws",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const workerSession: Session = {
      id: "ws-simple-1",
      project_id: "proj-simple-ws",
      title: "Fix drawer clicks",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "standard",
      parent_session_id: "cap-simple-ws",
      created_at: "2026-01-01T00:01:00Z",
      updated_at: "2026-01-01T00:04:00Z",
    };

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        uiMode: "simple",
      }),
    );

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([captainSession]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([workerSession]);
    vi.mocked(api.listCaptainWorkstreams).mockResolvedValue([
      {
        sessionId: "ws-simple-1",
        title: "Fix drawer clicks",
        projectId: "proj-simple-ws",
        projectName: "helix-acp",
        agentConnectionId: null,
        state: "ready",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        workstreamStatus: "ready",
        worktreeBranch: "fix/drawer-clicks",
        worktreePath: null,
        lastMessagePreview: "All checks passing",
        createdAt: "2026-01-01T00:01:00Z",
        updatedAt: "2026-01-01T00:04:00Z",
      },
    ]);
    vi.mocked(api.dismissCaptainWorkstream).mockResolvedValue(workerSession);

    render(<App />);

    // Wait for Simple Mode bar and Captain Chat
    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();

    // Open Workstreams from Captain Chat and open the workstream in the Simple Mode drawer
    const wsToggle = await screen.findByTestId("captain-workstreams-toggle");
    await user.click(wsToggle);
    const wsDrawer = await screen.findByTestId("captain-workstreams-drawer");
    await user.click(
      within(wsDrawer).getByRole("button", {
        name: "Open workstream Fix drawer clicks",
      }),
    );

    // Simple Mode session slide-over drawer opens above everything (z-[48])
    const simpleDrawer = await screen.findByTestId("simple-workstream-drawer");
    expect(simpleDrawer.className).toContain("z-[48]");

    // Open the side panel inside the Simple Mode drawer and verify Back to Chat works
    await user.click(
      within(simpleDrawer).getByTestId("simple-expand-controls-toggle"),
    );
    await user.click(
      within(simpleDrawer).getByRole("button", { name: "Toggle side panel" }),
    );
    const sidePanel = await within(simpleDrawer).findByRole("complementary", {
      name: "Side panel",
    });
    expect(sidePanel).toHaveAttribute("data-overlay-panel", "true");
    await user.click(
      within(sidePanel).getByRole("button", { name: "Back to chat" }),
    );
    await waitFor(() => {
      expect(
        within(simpleDrawer).queryByRole("complementary", {
          name: "Side panel",
        }),
      ).not.toBeInTheDocument();
    });

    // Switch back to Captain Chat via SimpleModeBar -> drawer cleanly unmounts
    await user.click(screen.getByTestId("simple-view-chat"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("simple-workstream-drawer"),
      ).not.toBeInTheDocument();
    });

    // Workstreams panel buttons are fully clickable
    const activeWsDrawer = await screen.findByTestId(
      "captain-workstreams-drawer",
    );
    const menuTrigger = within(activeWsDrawer).getByTestId(
      "captain-workstream-menu-trigger-ws-simple-1",
    );
    await user.click(menuTrigger);
    const dismissBtn = screen.getByTestId(
      "captain-workstream-dismiss-ws-simple-1",
    );
    await user.click(dismissBtn);
    expect(api.dismissCaptainWorkstream).toHaveBeenCalledWith("ws-simple-1");
  });

  it("renders Helix app menu and Captain switcher in top-level portals above an open child session overlay and keeps all actions interactive", async () => {
    const user = userEvent.setup();
    const project = {
      id: "proj-portal-overlay",
      name: "helix-acp",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\helix-acp",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const captainSession: Session = {
      id: "cap-portal-1",
      project_id: null,
      title: "Workspace Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:05:00Z",
    };
    const secondCaptainSession: Session = {
      id: "cap-portal-2",
      project_id: "proj-portal-overlay",
      title: "helix-acp Captain",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "captain",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:03:00Z",
    };
    const workerSession: Session = {
      id: "ws-portal-child",
      project_id: "proj-portal-overlay",
      title: "Child workstream overlay",
      agent_connection_id: null,
      acp_session_id: null,
      session_kind: "standard",
      parent_session_id: "cap-portal-1",
      created_at: "2026-01-01T00:01:00Z",
      updated_at: "2026-01-01T00:04:00Z",
    };

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        uiMode: "simple",
      }),
    );

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([captainSession]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      secondCaptainSession,
      workerSession,
    ]);
    vi.mocked(api.listCaptainWorkstreams).mockResolvedValue([
      {
        sessionId: "ws-portal-child",
        title: "Child workstream overlay",
        projectId: "proj-portal-overlay",
        projectName: "helix-acp",
        agentConnectionId: null,
        state: "ready",
        isRunning: false,
        hasPendingPermission: false,
        hasPendingQuestion: false,
        workstreamStatus: "ready",
        worktreeBranch: "fix/portal-menu",
        worktreePath: null,
        lastMessagePreview: "Ready for review",
        createdAt: "2026-01-01T00:01:00Z",
        updatedAt: "2026-01-01T00:04:00Z",
      },
    ]);

    render(<App />);

    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();

    // Open a child workstream session overlay (`← Back to Captain`)
    await user.click(await screen.findByTestId("captain-workstreams-toggle"));
    const wsDrawer = await screen.findByTestId("captain-workstreams-drawer");
    await user.click(
      within(wsDrawer).getByRole("button", {
        name: "Open workstream Child workstream overlay",
      }),
    );

    const simpleDrawer = await screen.findByTestId("simple-workstream-drawer");
    expect(simpleDrawer.className).toContain("z-[48]");

    // 1) Open the top-left Helix app menu while the child session overlay is open
    const titleBar = screen.getByTestId("title-bar");
    await user.click(screen.getByRole("button", { name: "Helix menu" }));

    const helixMenu = screen.getByTestId("helix-app-menu");
    expect(titleBar.contains(helixMenu)).toBe(false);
    expect(helixMenu.parentElement).toBe(document.body);
    expect(helixMenu.className).toContain("z-[49]");
    expect(
      within(helixMenu).getByRole("menuitem", { name: /New Quick Chat/i }),
    ).toBeInTheDocument();
    expect(
      within(helixMenu).getByRole("menuitem", { name: /Settings/i }),
    ).toBeInTheDocument();

    // Triggering Ctrl+K (Command Palette, z-50) while Helix menu is open closes the menu
    // via focusin and keeps Command Palette above both the drawer and header menus
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const paletteDialog = await screen.findByRole("dialog", {
      name: /Command palette/i,
    });
    expect(paletteDialog.parentElement?.className).toContain("z-50");
    await waitFor(() => {
      expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();
    });
    // Pressing Escape now closes Command Palette (not hijacked by Helix menu)
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /Command palette/i }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-workstream-drawer")).toBeInTheDocument();

    // Reopen Helix menu: Escape closes the Helix menu without closing the child session overlay
    await user.click(screen.getByRole("button", { name: "Helix menu" }));
    expect(screen.getByTestId("helix-app-menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();
    expect(screen.getByTestId("simple-workstream-drawer")).toBeInTheDocument();

    // Clicking Settings from the Helix menu opens Settings cleanly above the overlay
    await user.click(screen.getByRole("button", { name: "Helix menu" }));
    await user.click(screen.getByRole("menuitem", { name: /Settings/i }));
    const settingsDialog = await screen.findByRole("dialog", {
      name: /Settings/i,
    });
    expect(settingsDialog).toBeInTheDocument();
    expect(settingsDialog.className).toContain("z-[60]");
    await user.click(
      within(settingsDialog).getByRole("button", { name: /Close settings/i }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /Settings/i }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-workstream-drawer")).toBeInTheDocument();

    // Clicking Usage from the Helix menu opens the usage report above the overlay
    await user.click(screen.getByRole("button", { name: "Helix menu" }));
    await user.click(screen.getByRole("menuitem", { name: "Usage" }));
    const usageDialog = await screen.findByRole("dialog", {
      name: "Usage & Statistics",
    });
    expect(usageDialog.className).toContain("z-50");
    expect(screen.queryByTestId("helix-app-menu")).not.toBeInTheDocument();
    expect(api.getUsageReport).toHaveBeenCalledWith("7d");
    expect(
      await within(usageDialog).findByText("No recorded turns yet"),
    ).toBeInTheDocument();
    await user.click(
      within(usageDialog).getByRole("button", { name: "Close usage report" }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Usage & Statistics" }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-workstream-drawer")).toBeInTheDocument();

    // 2) Open the SimpleModeBar Captain switcher menu while the child session overlay is open
    const simpleBar = screen.getByTestId("simple-mode-bar");
    await user.click(screen.getByTestId("simple-captain-switcher"));
    const switcherMenu = screen.getByTestId("simple-captain-switcher-menu");
    expect(simpleBar.contains(switcherMenu)).toBe(false);
    expect(switcherMenu.parentElement).toBe(document.body);
    expect(switcherMenu.className).toContain("z-[49]");

    // Selecting another Captain thread from the switcher dismisses the overlay and switches threads
    await user.click(
      within(switcherMenu).getByRole("menuitem", { name: /helix-acp Captain/i }),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("simple-workstream-drawer"),
      ).not.toBeInTheDocument();
    });
  });

  it("handles Phase 1 App shortcuts: Mod+B sidebar toggle (yielding in terminal), Mod+Shift+[/] tab cycling, desktop Mod+1-9 jump, ?/Mod+/ cheat-sheet modal, and IME guard", async () => {
    render(<App />);

    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    // Sidebar starts open on desktop -> Mod+B toggles it closed and back open
    const toggleSidebarBtn = screen.getByRole("button", {
      name: "Toggle sidebar",
    });
    expect(toggleSidebarBtn).toHaveAttribute("aria-pressed", "true");

    // IME composing event must be ignored
    fireEvent.keyDown(window, {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      isComposing: true,
    });
    expect(toggleSidebarBtn).toHaveAttribute("aria-pressed", "true");

    // Terminal focus yields Ctrl+B (e.g. for tmux on Win/Linux)
    const termPanel = document.createElement("div");
    termPanel.setAttribute("data-terminal-panel", "true");
    const termTextarea = document.createElement("textarea");
    termTextarea.className = "xterm-helper-textarea";
    termPanel.appendChild(termTextarea);
    document.body.appendChild(termPanel);
    try {
      termTextarea.focus();
      fireEvent.keyDown(termTextarea, {
        key: "b",
        code: "KeyB",
        ctrlKey: true,
      });
      expect(toggleSidebarBtn).toHaveAttribute("aria-pressed", "true");
    } finally {
      termPanel.remove();
    }

    // Outside terminal -> Mod+B toggles sidebar
    fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true });
    expect(toggleSidebarBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true });
    expect(toggleSidebarBtn).toHaveAttribute("aria-pressed", "true");

    // Open Inbox alongside Mission Control so there are 2 tabs to cycle and direct-jump
    fireEvent.keyDown(window, {
      key: "i",
      code: "KeyI",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    // Mod+Shift+[ switches back to previous tab (Mission Control)
    fireEvent.keyDown(window, {
      key: "{",
      code: "BracketLeft",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();

    // Mod+Shift+] switches forward to next tab (Inbox)
    fireEvent.keyDown(window, {
      key: "}",
      code: "BracketRight",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    // Desktop-only Mod+1 jumps directly to tab 1 (Mission Control)
    fireEvent.keyDown(window, {
      key: "1",
      code: "Digit1",
      ctrlKey: true,
    });
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();

    // Pressing ? outside editable elements opens the Keyboard Shortcuts cheat-sheet modal
    fireEvent.keyDown(window, { key: "?" });
    expect(
      await screen.findByRole("dialog", { name: "Keyboard Shortcuts" }),
    ).toBeInTheDocument();

    // Mod+/ toggles it closed
    fireEvent.keyDown(window, { key: "/", code: "Slash", ctrlKey: true });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Keyboard Shortcuts" }),
      ).not.toBeInTheDocument();
    });
  });
});
