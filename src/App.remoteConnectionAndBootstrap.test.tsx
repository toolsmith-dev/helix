import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";
import type { AgentConnection, Project, Session } from "./types";
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from "./settings";
import { resetAppMocks } from "./appTestHelpers";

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

interface MockSocketInstance {
  readyState: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  close: () => void;
}

const REMOTE_BACKEND: backend.RemoteBackend = {
  id: "remote-win",
  name: "windows (100.117.71.85)",
  url: "http://100.117.71.85:7878",
  token: "tok-mobile",
  os: "windows",
};

const SAMPLE_AGENT: AgentConnection = {
  id: "agent-1",
  name: "Antigravity",
  transport: "stdio",
  config: JSON.stringify({ command: "agy", args: ["acp"] }),
  default_config_options: "{}",
  is_default: true,
  created_at: "2026-01-01T00:00:00Z",
};

const SAMPLE_PROJECT: Project = {
  id: "proj-1",
  name: "Helix",
  description: "",
  instructions: "",
  working_dir: "C:\\dev\\helix-acp",
  default_agent_connection_id: "agent-1",
  default_config_options: "{}",
  permission_policy: "ask",
  memory_bank_id: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const WORKSPACE_CAPTAIN: Session = {
  id: "cap-workspace-1",
  project_id: null,
  title: "Workspace Captain",
  agent_connection_id: "agent-1",
  acp_session_id: null,
  session_kind: "captain",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
};

function installMockWebSocket(): MockSocketInstance[] {
  const sockets: MockSocketInstance[] = [];
  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    constructor(_url: string) {
      sockets.push(this);
    }
    close() {
      this.readyState = 3;
    }
  }
  vi.stubGlobal("WebSocket", MockWebSocket);
  return sockets;
}

function configureRemoteBackendMode() {
  vi.mocked(backend.isTauriEnv).mockReturnValue(false);
  vi.mocked(backend.getActiveBackendId).mockReturnValue(REMOTE_BACKEND.id);
  vi.mocked(backend.getActiveRemoteBackend).mockReturnValue(REMOTE_BACKEND);
  localStorage.setItem("helix_remote_backends", JSON.stringify([REMOTE_BACKEND]));
  localStorage.setItem("helix_active_backend", REMOTE_BACKEND.id);
}

describe("App remote bootstrap & mobile connection handling", () => {
  beforeEach(() => {
    backend.__resetWsStateForTest();
    resetAppMocks({ api, backend, updater, listen });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  afterEach(() => {
    backend.__resetWsStateForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows a calm connecting state while initial remote bootstrap is in flight and never flashes Welcome to Helix", async () => {
    installMockWebSocket();
    configureRemoteBackendMode();
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        uiMode: "simple",
        onboardingCompleted: true,
      }),
    );

    let resolveProjects!: (v: Project[]) => void;
    let resolveAgents!: (v: AgentConnection[]) => void;
    let resolveStandalone!: (v: Session[]) => void;

    vi.mocked(api.listProjects).mockImplementation(
      () => new Promise<Project[]>((res) => { resolveProjects = res; }),
    );
    vi.mocked(api.listAgentConnections).mockImplementation(
      () => new Promise<AgentConnection[]>((res) => { resolveAgents = res; }),
    );
    vi.mocked(api.listStandaloneSessions).mockImplementation(
      () => new Promise<Session[]>((res) => { resolveStandalone = res; }),
    );

    render(<App />);

    // While in flight: calm connecting state, NO Welcome to Helix, NO FirstRunWizardModal
    const loadingEl = screen.getByTestId("workspace-loading-state");
    expect(loadingEl).toHaveTextContent(
      "Connecting to windows (100.117.71.85)…",
    );
    expect(screen.queryByText(/Welcome to Helix/i)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Connect your first ACP-compatible agent/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("first-run-wizard-modal"),
    ).not.toBeInTheDocument();

    // Complete bootstrap with configured agents + Workspace Captain
    await act(async () => {
      resolveProjects([SAMPLE_PROJECT]);
      resolveAgents([SAMPLE_AGENT]);
      resolveStandalone([WORKSPACE_CAPTAIN]);
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("workspace-loading-state"),
      ).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/Welcome to Helix/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );
  });

  it("does NOT fall through to Welcome to Helix or FirstRunWizardModal when initial bootstrap fails with a network error, and recovers on Retry", async () => {
    installMockWebSocket();
    configureRemoteBackendMode();
    // Simulate a fresh mobile browser without local onboardingCompleted
    localStorage.removeItem(SETTINGS_STORAGE_KEY);

    const consoleErrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      vi.mocked(api.getUiPreferences).mockRejectedValueOnce(
        new TypeError("Failed to fetch"),
      );
      vi.mocked(api.listProjects).mockRejectedValueOnce(
        new TypeError("Failed to fetch"),
      );
      vi.mocked(api.listAgentConnections).mockRejectedValueOnce(
        new TypeError("Failed to fetch"),
      );

      render(<App />);

      const errorEl = await screen.findByTestId(
        "workspace-bootstrap-error-state",
      );
      expect(errorEl).toBeInTheDocument();
      // Suppress top ConnectionStatusBanner while full-screen bootstrap error is shown (no duplicate Retry banners)
      expect(
        screen.queryByTestId("connection-status-banner"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/Welcome to Helix/i)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/Connect your first ACP-compatible agent/i),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("first-run-wizard-modal"),
      ).not.toBeInTheDocument();

      // Now server is reachable again -> click Retry
      vi.mocked(api.getUiPreferences).mockResolvedValueOnce({
        settings: {
          ...DEFAULT_SETTINGS,
          uiMode: "advanced",
          onboardingCompleted: true,
        },
        hasSavedSettings: true,
        appearance: {
          themeId: "default",
          colorMode: "system",
          accent: "indigo",
          density: "comfortable",
          radius: "md",
          fontScale: 1,
          chatFontSize: 14,
          codeFontSize: 13,
          chatMaxWidth: "normal",
          messageStyle: "cards",
        } as unknown as Awaited<ReturnType<typeof api.getUiPreferences>>["appearance"],
        hasSavedAppearance: false,
        customThemes: [],
        hasSavedCustomThemes: false,
        pinnedSessionIds: [],
        hasSavedPinnedSessions: false,
      });
      vi.mocked(api.listProjects).mockResolvedValueOnce([SAMPLE_PROJECT]);
      vi.mocked(api.listAgentConnections).mockResolvedValueOnce([SAMPLE_AGENT]);
      vi.mocked(api.listStandaloneSessions).mockResolvedValueOnce([]);

      fireEvent.click(screen.getByTestId("bootstrap-retry-button"));

      await waitFor(() => {
        expect(
          screen.queryByTestId("workspace-bootstrap-error-state"),
        ).not.toBeInTheDocument();
      });
      expect(screen.queryByText(/Welcome to Helix/i)).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("first-run-wizard-modal"),
      ).not.toBeInTheDocument();
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it("renders Welcome to Helix only after bootstrap succeeds with 0 configured agents", async () => {
    installMockWebSocket();
    configureRemoteBackendMode();

    let resolveAgents!: (v: AgentConnection[]) => void;
    vi.mocked(api.listProjects).mockResolvedValueOnce([]);
    vi.mocked(api.listAgentConnections).mockImplementationOnce(
      () => new Promise<AgentConnection[]>((res) => { resolveAgents = res; }),
    );

    render(<App />);
    expect(screen.getByTestId("workspace-loading-state")).toBeInTheDocument();
    expect(screen.queryByText(/Welcome to Helix/i)).not.toBeInTheDocument();

    await act(async () => {
      resolveAgents([]);
    });

    expect(await screen.findByText(/Welcome to Helix/i)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Configure your first ACP agent" }),
    ).toBeInTheDocument();
  });

  it("shows reconnecting (1/3 -> 2/3 -> 3/3) banner, transitions to manual Retry banner after 3 failures, and recovers cleanly on Retry and online", async () => {
    vi.useFakeTimers();
    const sockets = installMockWebSocket();
    configureRemoteBackendMode();

    vi.mocked(api.listProjects).mockResolvedValue([SAMPLE_PROJECT]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([SAMPLE_AGENT]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([WORKSPACE_CAPTAIN]);

    render(<App />);

    // Flush initial bootstrap promises
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sockets.length).toBeGreaterThanOrEqual(1);
    act(() => {
      sockets[0].readyState = 1;
      sockets[0].onopen?.();
    });
    expect(
      screen.queryByTestId("connection-status-banner"),
    ).not.toBeInTheDocument();

    // Disconnect -> Reconnecting (1/3)
    act(() => {
      sockets[0].readyState = 3;
      sockets[0].onclose?.();
    });
    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "Disconnected — Reconnecting (1/3)…",
    );

    // Attempt 1 fires and fails -> Reconnecting (2/3)
    act(() => {
      vi.advanceTimersByTime(backend.REMOTE_RECONNECT_DELAYS_MS[0]);
    });
    expect(sockets).toHaveLength(2);
    act(() => {
      sockets[1].readyState = 3;
      sockets[1].onclose?.();
    });
    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "Disconnected — Reconnecting (2/3)…",
    );

    // Attempt 2 fires and fails -> Reconnecting (3/3)
    act(() => {
      vi.advanceTimersByTime(backend.REMOTE_RECONNECT_DELAYS_MS[1]);
    });
    expect(sockets).toHaveLength(3);
    act(() => {
      sockets[2].readyState = 3;
      sockets[2].onclose?.();
    });
    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "Disconnected — Reconnecting (3/3)…",
    );

    // Attempt 3 fires and fails -> Disconnected banner with manual Retry
    act(() => {
      vi.advanceTimersByTime(backend.REMOTE_RECONNECT_DELAYS_MS[2]);
    });
    expect(sockets).toHaveLength(4);
    act(() => {
      sockets[3].readyState = 3;
      sockets[3].onclose?.();
    });
    const disconnectedBanner = screen.getByTestId("connection-status-banner");
    expect(disconnectedBanner).toHaveAttribute(
      "data-connection-phase",
      "disconnected",
    );
    expect(disconnectedBanner).toHaveTextContent(
      "Disconnected from windows (100.117.71.85)",
    );
    const retryBtn = screen.getByTestId("connection-retry-button");
    expect(retryBtn).toHaveTextContent("Retry");

    // Click Retry -> resets to (1/3) and immediately opens socket[4]
    const projectsBeforeRetry = vi.mocked(api.listProjects).mock.calls.length;
    const activeBeforeRetry = vi.mocked(api.listActiveSessions).mock.calls.length;
    fireEvent.click(retryBtn);

    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "Disconnected — Reconnecting (1/3)…",
    );
    expect(sockets).toHaveLength(5);

    // Socket opens -> banner disappears and workspace refreshes cleanly
    await act(async () => {
      sockets[4].readyState = 1;
      sockets[4].onopen?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.queryByTestId("connection-status-banner"),
    ).not.toBeInTheDocument();
    expect(vi.mocked(api.listProjects).mock.calls.length).toBeGreaterThan(
      projectsBeforeRetry,
    );
    expect(vi.mocked(api.listActiveSessions).mock.calls.length).toBeGreaterThan(
      activeBeforeRetry,
    );

    // Offline -> disconnected banner -> online auto-triggers reconnect -> clears on open
    act(() => {
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      window.dispatchEvent(new Event("offline"));
    });
    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "Offline — Disconnected from windows (100.117.71.85)",
    );

    act(() => {
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: true,
      });
      window.dispatchEvent(new Event("online"));
    });
    expect(screen.getByTestId("connection-status-banner")).toHaveTextContent(
      "Disconnected — Reconnecting (1/3)…",
    );
    expect(sockets).toHaveLength(6);

    await act(async () => {
      sockets[5].readyState = 1;
      sockets[5].onopen?.();
      await Promise.resolve();
    });
    expect(
      screen.queryByTestId("connection-status-banner"),
    ).not.toBeInTheDocument();
  });

  it("never shows remote disconnect banners in local embedded Tauri mode", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([SAMPLE_PROJECT]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([SAMPLE_AGENT]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    act(() => {
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      window.dispatchEvent(new Event("offline"));
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(
      screen.queryByTestId("connection-status-banner"),
    ).not.toBeInTheDocument();
  });
});
