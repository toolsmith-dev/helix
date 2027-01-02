import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";
import * as soundAlerts from "./utils/soundAlerts";
import * as desktopNotifications from "./utils/desktopNotifications";
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from "./settings";
import type { Notification as HelixNotification } from "./types";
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

vi.mock("./components/CommandPalette", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/CommandPalette")>();
  const Actual = actual.default;
  const WrappedCommandPalette: typeof Actual = (props) => {
    appTestState.latestCommandPaletteProps = {
      onJumpToNextAttentionTab: props.onJumpToNextAttentionTab,
      attentionTabCount: props.attentionTabCount,
      attentionShortcutLabel: props.attentionShortcutLabel,
    };
    return React.createElement(Actual, props);
  };
  return {
    ...actual,
    default: WrappedCommandPalette,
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

describe("App (workspace, activity & inbox)", () => {
  beforeEach(() => {
    resetAppMocks({ api, backend, updater, listen });
  });

  it("hides an untouched Quick chat from the sidebar and deletes it when its tab is closed", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs-empty",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.createSession).mockResolvedValue(standalone);
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([standalone]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "New chat" }));
    await waitFor(() => {
      expect(
        screen.getByPlaceholderText("Type a message..."),
      ).toBeInTheDocument();
    });

    // Empty quick chat must not appear in the Quick Chats / Recent sidebar list
    const sidebar = screen.getByRole("complementary");
    expect(within(sidebar).queryByText("Quick chat")).not.toBeInTheDocument();

    // Closing the untouched tab deletes the session
    await user.click(screen.getByRole("button", { name: "Close tab Quick chat" }));
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("qs-empty");
    });
    expect(within(sidebar).queryByText("Quick chat")).not.toBeInTheDocument();
  });

  it("promotes a Quick chat into the sidebar once the user types in it and keeps it on close", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs-typed",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.createSession).mockResolvedValue(standalone);
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([standalone]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "New chat" }));
    const composer = await screen.findByPlaceholderText("Type a message...");

    const sidebar = screen.getByRole("complementary");
    expect(within(sidebar).queryByText("Quick chat")).not.toBeInTheDocument();

    await user.type(composer, "Hello");
    await waitFor(() => {
      expect(within(sidebar).getByText("Quick chat")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Close tab Quick chat" }));
    expect(api.deleteSession).not.toHaveBeenCalledWith("qs-typed");
    expect(within(sidebar).getByText("Quick chat")).toBeInTheDocument();
  });

  it("shows teamwork sessions as Working in the sidebar and keeps status across tab switches", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const list = handlers.get(eventName) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(eventName, list);
      return () => {};
    });

    const project = {
      id: "p1",
      name: "Alpha",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\alpha",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      memory_bank_id: null,
      memory_enabled: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess1 = {
      id: "s1",
      project_id: "p1",
      title: "Team Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess2 = {
      id: "s2",
      project_id: "p1",
      title: "Other Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([sess1, sess2]);

    render(<App />);
    const sidebar = screen.getByRole("complementary");
    await within(sidebar).findByText("Team Chat");

    // Emit teamwork:run_updated (running) for Team Chat
    for (const cb of handlers.get("teamwork:run_updated") ?? []) {
      cb({
        payload: {
          id: "run-1",
          session_id: "s1",
          goal_prompt: "Build feature",
          status: "running",
          config_json: "{}",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    }

    await waitFor(() => {
      expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
      expect(within(sidebar).getAllByText("Working")).toHaveLength(2);
    });

    // Open Other Chat and switch tabs — Team Chat stays Working in sidebar
    await user.click(within(sidebar).getByText("Other Chat"));
    await screen.findByPlaceholderText("Type a message...");
    expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
    expect(within(sidebar).getAllByText("Working")).toHaveLength(2);

    // Emit teamwork:run_updated (completed) in background — Working clears
    for (const cb of handlers.get("teamwork:run_updated") ?? []) {
      cb({
        payload: {
          id: "run-1",
          session_id: "s1",
          goal_prompt: "Build feature",
          status: "completed",
          config_json: "{}",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
    }

    await waitFor(() => {
      expect(within(sidebar).queryByTitle("Agent running")).not.toBeInTheDocument();
      expect(within(sidebar).queryByText("Working")).not.toBeInTheDocument();
    });
  });

  it("keeps streaming sessions marked as Working in the sidebar when switching tabs", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      const list = handlers.get(eventName) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(eventName, list);
      return () => {};
    });

    const project = {
      id: "p1",
      name: "Alpha",
      description: "",
      instructions: "",
      working_dir: "C:\\dev\\alpha",
      default_agent_connection_id: null,
      default_config_options: "{}",
      permission_policy: "ask" as const,
      memory_bank_id: null,
      memory_enabled: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess1 = {
      id: "s1",
      project_id: "p1",
      title: "Streaming Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sess2 = {
      id: "s2",
      project_id: "p1",
      title: "Idle Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([sess1, sess2]);

    render(<App />);
    const sidebar = screen.getByRole("complementary");
    await within(sidebar).findByText("Streaming Chat");

    // Open Streaming Chat and start streaming
    await user.click(within(sidebar).getByText("Streaming Chat"));
    await screen.findByPlaceholderText("Type a message...");

    for (const cb of handlers.get("prompt-update") ?? []) {
      cb({ payload: { session_id: "s1", type: "delta", delta: "Working..." } });
    }

    await waitFor(() => {
      expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
      expect(within(sidebar).getAllByText("Working")).toHaveLength(2);
    });

    // Switch to Idle Chat — Streaming Chat stays Working in sidebar
    await user.click(within(sidebar).getByText("Idle Chat"));
    await screen.findByPlaceholderText("Type a message...");
    expect(within(sidebar).getByTitle("Agent running")).toBeInTheDocument();
    expect(within(sidebar).getAllByText("Working")).toHaveLength(2);

    // Background stop event clears Working
    for (const cb of handlers.get("prompt-update") ?? []) {
      cb({ payload: { session_id: "s1", type: "stop" } });
    }

    await waitFor(() => {
      expect(within(sidebar).queryByTitle("Agent running")).not.toBeInTheDocument();
      expect(within(sidebar).queryByText("Working")).not.toBeInTheDocument();
    });
  });

  it("dispatches app-control-request events for theme, side panel, file viewer, settings, and invalid params", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event) ?? [];
        handlers.set(
          event,
          cur.filter((item) => item !== cb),
        );
      };
    });

    vi.mocked(api.listStandaloneSessions).mockResolvedValue([
      {
        id: "s-ctrl",
        project_id: null,
        title: "Controlled Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue([
      "src/App.tsx",
    ]);
    vi.mocked(api.readSessionWorkspaceFile).mockImplementation(
      async (_sessionId, filePath) => {
        if (filePath === "src/App.tsx") {
          return {
            path: "src/App.tsx",
            relativePath: "src/App.tsx",
            content: "export default function App() { return null; }\n",
            sizeBytes: 46,
            isBinary: false,
            truncated: false,
            language: "tsx",
          };
        }
        throw new Error(`No such file: ${filePath}`);
      },
    );

    render(<App />);
    const sidebar = screen.getByRole("complementary");
    await within(sidebar).findByText("Controlled Chat");
    await user.click(within(sidebar).getByText("Controlled Chat"));
    await screen.findByPlaceholderText("Type a message...");

    const emitAppControl = (payload: unknown) => {
      for (const cb of handlers.get("app-control-request") ?? []) {
        cb({ payload });
      }
    };

    // 1. Switch theme to light
    emitAppControl({
      requestId: "req-theme",
      sessionId: "s-ctrl",
      action: "app_set_theme",
      params: { theme: "light" },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-theme",
        true,
        { theme: "light", requested: "light", colorMode: "light" },
        null,
        null,
      );
      expect(document.documentElement.classList.contains("dark")).toBe(false);
    });

    // 2. Open side panel to files tab
    emitAppControl({
      requestId: "req-panel",
      sessionId: "s-ctrl",
      action: "app_set_side_panel",
      params: { tab: "files", width: 500 },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-panel",
        true,
        expect.objectContaining({
          sessionId: "s-ctrl",
          open: true,
          activeTab: "files",
          width: 500,
        }),
        null,
        null,
      );
    });

    // 3. Open an existing file with line range
    emitAppControl({
      requestId: "req-file",
      sessionId: "s-ctrl",
      action: "app_open_file",
      params: { path: "src/App.tsx", startLine: 5, endLine: 15 },
    });
    await waitFor(() => {
      expect(api.readSessionWorkspaceFile).toHaveBeenCalledWith(
        "s-ctrl",
        "src/App.tsx",
      );
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-file",
        true,
        {
          sessionId: "s-ctrl",
          path: "src/App.tsx",
          startLine: 5,
          endLine: 15,
        },
        null,
        null,
      );
    });

    // 3b. Missing file returns structured NOT_FOUND error without crashing
    emitAppControl({
      requestId: "req-file-missing",
      sessionId: "s-ctrl",
      action: "app_open_file",
      params: { path: "src/does-not-exist.ts" },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-file-missing",
        false,
        null,
        "NOT_FOUND",
        expect.stringContaining("src/does-not-exist.ts"),
      );
    });

    // 4. Update chat settings, then atomically resetToDefaults + override
    emitAppControl({
      requestId: "req-settings",
      sessionId: "s-ctrl",
      action: "app_update_settings",
      params: { showThinking: false },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-settings",
        true,
        expect.objectContaining({
          settings: expect.objectContaining({ showThinking: false }),
        }),
        null,
        null,
      );
    });

    emitAppControl({
      requestId: "req-settings-reset-override",
      sessionId: "s-ctrl",
      action: "app_update_settings",
      params: { resetToDefaults: true, compactMessages: true },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-settings-reset-override",
        true,
        expect.objectContaining({
          settings: expect.objectContaining({
            showThinking: true,
            compactMessages: true,
          }),
        }),
        null,
        null,
      );
    });

    // Confirm subsequent app_get_settings reflects the atomic reset + override
    emitAppControl({
      requestId: "req-settings-check",
      sessionId: "s-ctrl",
      action: "app_get_settings",
      params: {},
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-settings-check",
        true,
        expect.objectContaining({
          settings: expect.objectContaining({
            showThinking: true,
            compactMessages: true,
          }),
        }),
        null,
        null,
      );
    });

    // 5. Invalid params return structured error without crashing
    emitAppControl({
      requestId: "req-invalid",
      sessionId: "s-ctrl",
      action: "app_set_theme",
      params: { theme: "neon-purple" },
    });
    await waitFor(() => {
      expect(api.respondAppControl).toHaveBeenCalledWith(
        "req-invalid",
        false,
        null,
        "INVALID_PARAMS",
        expect.any(String),
      );
    });
  });

  it("refreshes projects, sessions, themes, and agents live on app-control-changed events", async () => {
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event) ?? [];
        handlers.set(
          event,
          cur.filter((item) => item !== cb),
        );
      };
    });

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([]);
    vi.mocked(api.getCustomThemes).mockResolvedValue([]);

    const observedWindowScopes: string[] = [];
    const onWindowChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ scope?: string }>).detail;
      if (detail?.scope) observedWindowScopes.push(detail.scope);
    };
    window.addEventListener("helix-app-control-changed", onWindowChanged);

    try {
      render(<App />);
      const sidebar = screen.getByRole("complementary");

      await waitFor(() => {
        expect((handlers.get("app-control-changed") ?? []).length).toBeGreaterThan(0);
      });

      const emitChanged = (scope: string) => {
        for (const cb of handlers.get("app-control-changed") ?? []) {
          cb({ payload: { scope } });
        }
      };

      // Projects live refresh
      vi.mocked(api.listProjects).mockResolvedValueOnce([
        {
          id: "p-ai",
          name: "AI Created Project",
          description: "",
          instructions: "",
          working_dir: "/tmp/ai-proj",
          default_agent_connection_id: null,
          default_config_options: "{}",
          permission_policy: "ask",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);
      vi.mocked(api.listSessionsForProject).mockResolvedValueOnce([]);
      emitChanged("projects");
      expect(
        await within(sidebar).findByText("AI Created Project"),
      ).toBeInTheDocument();

      // Sessions live refresh
      vi.mocked(api.listStandaloneSessions).mockResolvedValueOnce([
        {
          id: "s-ai",
          project_id: null,
          title: "AI Created Chat",
          agent_connection_id: null,
          acp_session_id: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ]);
      emitChanged("sessions");
      expect(
        await within(sidebar).findByText("AI Created Chat"),
      ).toBeInTheDocument();

      // Themes, agents, macros, mcp_servers, settings
      const themesCallsBefore = vi.mocked(api.getCustomThemes).mock.calls.length;
      const agentsCallsBefore = vi.mocked(api.listAgentConnections).mock.calls.length;
      emitChanged("themes");
      emitChanged("agents");
      emitChanged("macros");
      emitChanged("mcp_servers");
      emitChanged("settings");

      await waitFor(() => {
        expect(vi.mocked(api.getCustomThemes).mock.calls.length).toBeGreaterThan(
          themesCallsBefore,
        );
        expect(
          vi.mocked(api.listAgentConnections).mock.calls.length,
        ).toBeGreaterThan(agentsCallsBefore);
      });
      expect(observedWindowScopes).toEqual(
        expect.arrayContaining([
          "projects",
          "sessions",
          "themes",
          "agents",
          "macros",
          "mcp_servers",
          "settings",
        ]),
      );
    } finally {
      window.removeEventListener("helix-app-control-changed", onWindowChanged);
    }
  });

  it("updates session updated_at in Recent sidebar immediately on prompt-update activity", async () => {
    const listeners: Record<string, Array<(e: { payload: unknown }) => void>> =
      {};
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      (listeners[eventName] ??= []).push(
        cb as (e: { payload: unknown }) => void,
      );
      return () => {};
    });

    const olderIso = new Date(Date.now() - 15 * 60_000).toISOString();
    const newerIso = new Date(Date.now() - 5 * 60_000).toISOString();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "/tmp",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: olderIso,
        updated_at: olderIso,
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s-old",
        project_id: "p1",
        title: "Older Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: olderIso,
        updated_at: olderIso,
      },
      {
        id: "s-mid",
        project_id: "p1",
        title: "Middle Chat",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: newerIso,
        updated_at: newerIso,
      },
    ]);

    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText("Older Chat")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Recent$/i }));
    expect(screen.getByText("15m")).toBeInTheDocument();

    for (const cb of listeners["prompt-update"] ?? []) {
      cb({
        payload: {
          session_id: "s-old",
          type: "stop",
          stop_reason: "end_turn",
        },
      });
    }

    await waitFor(() => {
      expect(screen.getByText("now")).toBeInTheDocument();
    });
    expect(screen.queryByText("15m")).toBeNull();
  });

  it("prevents duplicate Quick Chats on rapid clicks and reuses an untouched empty Quick Chat", async () => {
    const user = userEvent.setup();
    const standalone = {
      id: "qs-single",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    let resolveCreate!: (value: typeof standalone) => void;
    vi.mocked(api.createSession).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValue([standalone]);

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    const newChatBtn = screen.getByRole("button", { name: "New chat" });
    // Trigger two rapid clicks while the first createSession is still in flight
    fireEvent.click(newChatBtn);
    fireEvent.click(newChatBtn);

    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(newChatBtn).toBeDisabled();

    resolveCreate(standalone);

    const composer = await screen.findByPlaceholderText("Type a message...");
    await waitFor(() => {
      expect(composer).toHaveFocus();
    });

    // Clicking "New chat" again while the untouched empty Quick Chat is open reuses it
    await user.click(newChatBtn);
    expect(api.createSession).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(composer).toHaveFocus();
    });
  });

  it("prevents duplicate Team sessions on rapid clicks and ignores repeated Ctrl+Shift+N", async () => {
    const teamSession = {
      id: "team-single",
      project_id: null,
      title: "Team session",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "agent-1",
        name: "Antigravity",
        transport: "stdio",
        config: JSON.stringify({ command: "agy", args: ["acp"] }),
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);

    let resolveCreate!: (value: typeof teamSession) => void;
    vi.mocked(api.createSession).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    vi.mocked(api.listStandaloneSessions)
      .mockResolvedValueOnce([])
      .mockResolvedValue([teamSession]);

    render(<App />);
    const teamBtn = await screen.findByRole("button", {
      name: /Orchestrate a Team/i,
    });

    // Double-click and key-repeat should not create multiple team sessions
    fireEvent.click(teamBtn);
    fireEvent.click(teamBtn);
    fireEvent.keyDown(window, {
      key: "N",
      ctrlKey: true,
      shiftKey: true,
      repeat: true,
    });

    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(api.createSession).toHaveBeenCalledWith(null, "Team session");

    resolveCreate(teamSession);

    const composer = await screen.findByPlaceholderText(
      /Describe a complex task for the team/i,
    );
    await waitFor(() => {
      expect(composer).toHaveFocus();
    });

    // Closing an untouched Team session cleans it up
    fireEvent.click(screen.getByRole("button", { name: "Close tab Team session" }));
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("team-single");
    });
  });

  it("remembers the last-used project on New chat and switches projects from the context bar", async () => {
    const user = userEvent.setup();
    const project = {
      id: "p1",
      name: "helix-acp",
      description: "",
      instructions: "",
      working_dir: "/dev/helix-acp",
      default_agent_connection_id: "agent-1",
      default_config_options: "{}",
      permission_policy: "ask" as const,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const quickSession = {
      id: "qs-1",
      project_id: null,
      title: "Quick chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const movedSession = {
      ...quickSession,
      project_id: "p1",
      title: "New chat",
      agent_connection_id: "agent-1",
    };
    const secondProjectSession = {
      id: "ps-2",
      project_id: "p1",
      title: "New chat",
      agent_connection_id: "agent-1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([project]);
    vi.mocked(api.getProject).mockResolvedValue(project);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([]);
    vi.mocked(api.createSession)
      .mockResolvedValueOnce(quickSession)
      .mockResolvedValueOnce(secondProjectSession);
    vi.mocked(api.updateSessionProject).mockResolvedValue(movedSession);
    vi.mocked(api.getProjectGitBranches).mockResolvedValue({
      currentBranch: "main",
      defaultBranch: "main",
      branches: ["main", "feature/ux"],
    });

    render(<App />);
    await waitFor(() => {
      expect(api.listProjects).toHaveBeenCalled();
    });

    // Click New chat -> defaults to Quick chat when no previous choice is stored
    await user.click(screen.getByRole("button", { name: "New chat" }));
    const projectSelector = await screen.findByRole("button", {
      name: "Select project",
    });
    expect(projectSelector).toHaveTextContent("No Project");

    // Switch project to helix-acp from the new chat context bar
    await user.click(projectSelector);
    await user.click(screen.getByRole("menuitemradio", { name: "helix-acp" }));

    await waitFor(() => {
      expect(api.updateSessionProject).toHaveBeenCalledWith("qs-1", "p1", true);
    });
    expect(
      screen.getByRole("button", { name: "Select project" }),
    ).toHaveTextContent("helix-acp");

    // Closing the untouched ephemeral project chat deletes it
    await user.click(screen.getByRole("button", { name: "Close tab New chat" }));
    await waitFor(() => {
      expect(api.deleteSession).toHaveBeenCalledWith("qs-1");
    });

    // Clicking New chat in the sidebar again remembers helix-acp!
    const sidebar = screen.getByRole("complementary");
    await user.click(within(sidebar).getByRole("button", { name: "New chat" }));
    await waitFor(() => {
      expect(api.createSession).toHaveBeenLastCalledWith(
        "p1",
        "New chat",
        "agent-1",
      );
    });
  });

  it("tracks completionState for prompt stop/error, window focus/visibility, tab switching, new runs, tab close, and syncActiveSessions", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    const s1 = {
      id: "s-attn-1",
      project_id: null,
      title: "Alpha Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "s-attn-2",
      project_id: null,
      title: "Beta Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    const s3 = {
      id: "s-attn-3",
      project_id: null,
      title: "Gamma Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:02Z",
      updated_at: "2026-01-01T00:00:02Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2, s3]);

    render(<App />);
    await user.click(await screen.findByText("Alpha Chat"));
    await user.click(screen.getByText("Beta Chat"));
    await user.click(screen.getByText("Gamma Chat"));
    // Gamma Chat (s3) is now focused; s1 and s2 are background tabs.
    expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("s-attn-3");

    // 1. Focused tab in a focused window finishing does NOT set completionState
    emit("prompt-update", { session_id: "s-attn-3", type: "stop" });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState ??
          null,
      ).toBeNull();
    });

    // 2. Background tab finishing sets completionState="finished" with ~6000ms pulse
    const beforeStop = Date.now();
    emit("prompt-update", { session_id: "s-attn-1", type: "stop" });
    await waitFor(() => {
      const act1 = appTestState.latestTabBarProps?.sessionActivity?.["s-attn-1"];
      expect(act1?.completionState).toBe("finished");
      expect(act1?.completionPulseUntil).toBeGreaterThanOrEqual(
        beforeStop + 5500,
      );
      expect(act1?.completionPulseUntil).toBeLessThanOrEqual(
        Date.now() + 6500,
      );
    });

    // 3. Background tab erroring sets completionState="error"
    emit("prompt-update", { session_id: "s-attn-2", type: "error" });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBe("error");
    });

    // 4. syncActiveSessions (via ws-reconnected) preserves unread completionState
    vi.mocked(api.listActiveSessions).mockResolvedValue({
      promptSessionIds: [],
      teamworkSessionIds: [],
      pendingPermissionSessionIds: [],
    });
    emit("ws-reconnected", {});
    await waitFor(() => {
      expect(api.listActiveSessions).toHaveBeenCalledTimes(2);
    });
    expect(
      appTestState.latestTabBarProps?.sessionActivity?.["s-attn-1"]?.completionState,
    ).toBe("finished");
    expect(
      appTestState.latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
    ).toBe("error");

    // 5. Focused tab finishing while window is blurred sets completionState, then clears on window focus
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    emit("prompt-update", { session_id: "s-attn-3", type: "stop" });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBe("finished");
    });

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBeNull();
    });
    // Background tabs remain unread after window focus
    expect(
      appTestState.latestTabBarProps?.sessionActivity?.["s-attn-1"]?.completionState,
    ).toBe("finished");

    // 6. Focused tab erroring while document.visibilityState === "hidden" sets error, then clears on visibilitychange back to visible
    const origVisibility = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    emit("prompt-update", { session_id: "s-attn-3", type: "error" });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBe("error");
    });

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-3"]?.completionState,
      ).toBeNull();
    });
    if (origVisibility) {
      Object.defineProperty(document, "visibilityState", origVisibility);
    }

    // 7. Starting a new run on a background tab clears its completionState
    emit("prompt-update", { session_id: "s-attn-2", type: "delta" });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBeNull();
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-2"]?.isLoading,
      ).toBe(true);
    });

    // 8. Switching to a background tab clears its completionState immediately
    const closeAlphaBtn = screen.getByRole("button", {
      name: "Close tab Alpha Chat",
    });
    const alphaTab = within(closeAlphaBtn.parentElement!).getByRole("button", {
      name: "Alpha Chat",
    });
    await user.click(alphaTab);
    await waitFor(() => {
      expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("s-attn-1");
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-1"]?.completionState,
      ).toBeNull();
    });

    // 9. Closing a tab clears its completionState
    emit("prompt-update", { session_id: "s-attn-2", type: "stop" });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBe("finished");
    });
    await user.click(
      screen.getByRole("button", { name: "Close tab Beta Chat" }),
    );
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["s-attn-2"]?.completionState,
      ).toBeNull();
    });
  });

  it("handles teamwork:run_updated working-to-terminal transitions and ignores non-working terminal events", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    const s1 = {
      id: "tw-1",
      project_id: null,
      title: "Team One",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "tw-2",
      project_id: null,
      title: "Team Two",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2]);

    render(<App />);
    await user.click(await screen.findByText("Team One"));
    await user.click(screen.getByText("Team Two"));
    // Team Two is focused; Team One is background

    // Terminal event without prior working state does NOT mark completion or play sound
    emit("teamwork:run_updated", {
      id: "r0",
      session_id: "tw-1",
      goal_prompt: "Test",
      status: "completed",
    });
    expect(
      appTestState.latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState ?? null,
    ).toBeNull();
    expect(soundAlerts.playSoundAlert).not.toHaveBeenCalled();

    // Working -> completed marks finished and plays sound
    emit("teamwork:run_updated", {
      id: "r1",
      session_id: "tw-1",
      goal_prompt: "Test",
      status: "running",
    });
    emit("teamwork:run_updated", {
      id: "r1",
      session_id: "tw-1",
      goal_prompt: "Test",
      status: "completed",
    });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBe("finished");
    });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledWith("finished", {
      preset: DEFAULT_SETTINGS.soundAlertPreset,
      volume: DEFAULT_SETTINGS.soundAlertVolume,
    });

    // Starting a new teamwork run clears completionState; failing sets error
    emit("teamwork:run_updated", {
      id: "r2",
      session_id: "tw-1",
      goal_prompt: "Test 2",
      status: "planning",
    });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBeNull();
    });
    emit("teamwork:run_updated", {
      id: "r2",
      session_id: "tw-1",
      goal_prompt: "Test 2",
      status: "failed",
    });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBe("error");
    });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledWith("error", {
      preset: DEFAULT_SETTINGS.soundAlertPreset,
      volume: DEFAULT_SETTINGS.soundAlertVolume,
    });

    // Working -> cancelled also sets error
    emit("teamwork:run_updated", {
      id: "r3",
      session_id: "tw-1",
      goal_prompt: "Test 3",
      status: "synthesizing",
    });
    emit("teamwork:run_updated", {
      id: "r3",
      session_id: "tw-1",
      goal_prompt: "Test 3",
      status: "cancelled",
    });
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tw-1"]?.completionState,
      ).toBe("error");
    });
  });

  it("triggers playSoundAlert and showSessionNotification according to settings and focuses tab on notification click", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        soundAlertsEnabled: true,
        soundAlertOnFinish: true,
        soundAlertOnError: false,
        soundAlertOnPermission: true,
        soundAlertOnlyWhenUnfocused: true,
        soundAlertPreset: "crisp-ping",
        soundAlertVolume: 0.75,
        desktopNotificationsEnabled: true,
      }),
    );

    const s1 = {
      id: "alert-1",
      project_id: null,
      title: "Background Session",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const s2 = {
      id: "alert-2",
      project_id: null,
      title: "Focused Session",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1, s2]);

    render(<App />);
    await user.click(await screen.findByText("Background Session"));
    await user.click(screen.getByText("Focused Session"));
    expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("alert-2");

    // Focused tab in focused window: soundAlertOnlyWhenUnfocused suppresses sound; window focused suppresses desktop notification
    emit("prompt-update", { session_id: "alert-2", type: "stop" });
    expect(soundAlerts.playSoundAlert).not.toHaveBeenCalled();
    expect(
      desktopNotifications.showSessionNotification,
    ).not.toHaveBeenCalled();

    // Background tab in focused window: plays sound with preset/volume, does NOT show desktop notification while window is focused
    emit("prompt-update", { session_id: "alert-1", type: "stop" });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(1);
    expect(soundAlerts.playSoundAlert).toHaveBeenLastCalledWith("finished", {
      preset: "crisp-ping",
      volume: 0.75,
    });
    expect(
      desktopNotifications.showSessionNotification,
    ).not.toHaveBeenCalled();

    // Error toggle disabled (soundAlertOnError: false): no sound even on background tab
    emit("prompt-update", { session_id: "alert-1", type: "error" });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(1);

    // Permission request on background tab when window is blurred: plays sound AND shows desktop notification
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    emit("acp-permission-request", {
      requestId: "req-1",
      sessionId: "alert-1",
      toolTitle: "Run command",
      options: [],
    });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(2);
    expect(soundAlerts.playSoundAlert).toHaveBeenLastCalledWith("permission", {
      preset: "crisp-ping",
      volume: 0.75,
    });
    expect(desktopNotifications.showSessionNotification).toHaveBeenCalledTimes(
      1,
    );
    const notifArgs = vi.mocked(desktopNotifications.showSessionNotification)
      .mock.calls[0][0];
    expect(notifArgs.title).toBe("Permission required");
    expect(notifArgs.body).toBe("Background Session");

    // Clicking the notification focuses/selects that session tab
    act(() => {
      notifArgs.onClick?.();
    });
    await waitFor(() => {
      expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("alert-1");
    });
  });

  it("shows exactly one desktop toast per automation terminal notification regardless of focus while preserving generic notification rules", async () => {
    let notifHandler: ((notif: HelixNotification) => void) | null = null;
    vi.mocked(api.onNotificationCreated).mockImplementationOnce(async (cb) => {
      notifHandler = cb;
      return () => {};
    });
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        onboardingCompleted: true,
        desktopNotificationsEnabled: true,
      }),
    );

    render(<App />);
    await waitFor(() => expect(notifHandler).not.toBeNull());

    const makeNotification = (
      overrides: Partial<HelixNotification>,
    ): HelixNotification => ({
      id: "notif-default",
      projectId: "p1",
      sessionId: null,
      kind: "completion",
      urgency: "info",
      title: "Automation completed: Nightly",
      body: "done",
      actionPayloadJson: JSON.stringify({
        automationId: "auto-1",
        runId: "run-1",
        trigger: "manual",
        webhookDeliveryId: null,
      }),
      readAt: null,
      dismissedAt: null,
      createdAt: "2026-01-01T00:00:00Z",
      ...overrides,
    });
    const emitNotification = (notif: HelixNotification) => {
      act(() => {
        notifHandler?.(notif);
      });
    };

    // Window focused + info urgency: automation completion still toasts once.
    emitNotification(
      makeNotification({
        id: "auto-complete",
        title: "Automation completed: Nightly",
        body: "Checks passed",
      }),
    );
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenCalledTimes(1);
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Automation completed: Nightly",
        body: "Checks passed",
        tag: "helix-notif-auto-complete",
      }),
    );

    // Window focused + info urgency: automation failure toasts once, not twice.
    emitNotification(
      makeNotification({
        id: "auto-failed",
        kind: "error",
        title: "Automation failed: Nightly",
        body: "Agent missing",
        actionPayloadJson: JSON.stringify({
          automationId: "auto-1",
          runId: "run-2",
          trigger: "manual",
          webhookDeliveryId: null,
        }),
      }),
    );
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenCalledTimes(2);
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Automation failed: Nightly",
        body: "Agent missing",
        tag: "helix-notif-auto-failed",
      }),
    );

    // Focused generic info notification still does not toast.
    emitNotification(
      makeNotification({
        id: "generic-info",
        kind: "notify_user",
        title: "FYI",
        actionPayloadJson: null,
      }),
    );
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenCalledTimes(2);

    // Focused action_needed notification still toasts.
    emitNotification(
      makeNotification({
        id: "action-1",
        kind: "notify_user",
        urgency: "action_needed",
        title: "Approval needed",
        actionPayloadJson: null,
      }),
    );
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenCalledTimes(3);
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Approval needed",
        tag: "helix-notif-action-1",
      }),
    );

    // Unfocused generic info notification still toasts.
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    emitNotification(
      makeNotification({
        id: "generic-blurred",
        kind: "notify_user",
        title: "FYI unfocused",
        actionPayloadJson: null,
      }),
    );
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenCalledTimes(4);
    expect(
      desktopNotifications.showSessionNotification,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "FYI unfocused",
        tag: "helix-notif-generic-blurred",
      }),
    );
  });

  it("does not show automation desktop toasts when desktop notifications are disabled", async () => {
    let notifHandler: ((notif: HelixNotification) => void) | null = null;
    vi.mocked(api.onNotificationCreated).mockImplementationOnce(async (cb) => {
      notifHandler = cb;
      return () => {};
    });

    render(<App />);
    await waitFor(() => expect(notifHandler).not.toBeNull());

    const emitNotification = (overrides: Partial<HelixNotification>) => {
      act(() => {
        notifHandler?.({
          id: "notif-1",
          projectId: "p1",
          sessionId: null,
          kind: "completion",
          urgency: "info",
          title: "Automation completed: Nightly",
          body: "done",
          actionPayloadJson: JSON.stringify({
            automationId: "auto-1",
            runId: "run-1",
            trigger: "manual",
            webhookDeliveryId: null,
          }),
          readAt: null,
          dismissedAt: null,
          createdAt: "2026-01-01T00:00:00Z",
          ...overrides,
        });
      });
    };

    emitNotification({ id: "auto-complete" });
    emitNotification({
      id: "auto-failed",
      kind: "error",
      title: "Automation failed: Nightly",
      actionPayloadJson: JSON.stringify({
        automationId: "auto-1",
        runId: "run-2",
        trigger: "manual",
        webhookDeliveryId: null,
      }),
    });
    expect(
      desktopNotifications.showSessionNotification,
    ).not.toHaveBeenCalled();
  });

  it("respects soundAlertOnlyWhenUnfocused=false and soundAlertsEnabled=false", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        soundAlertsEnabled: true,
        soundAlertOnFinish: true,
        soundAlertOnlyWhenUnfocused: false,
        soundAlertPreset: "subtle-pop",
        soundAlertVolume: 0.4,
      }),
    );

    const s1 = {
      id: "always-sound-1",
      project_id: null,
      title: "Always Alert Chat",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([s1]);

    const { unmount } = render(<App />);
    await user.click(await screen.findByText("Always Alert Chat"));
    expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("always-sound-1");

    // Plays even on the focused tab in a focused window when soundAlertOnlyWhenUnfocused=false
    emit("prompt-update", { session_id: "always-sound-1", type: "stop" });
    expect(soundAlerts.playSoundAlert).toHaveBeenCalledTimes(1);
    expect(soundAlerts.playSoundAlert).toHaveBeenLastCalledWith("finished", {
      preset: "subtle-pop",
      volume: 0.4,
    });
    unmount();

    // Master switch off suppresses all sound alerts
    vi.mocked(soundAlerts.playSoundAlert).mockClear();
    handlers.clear();
    localStorage.removeItem("helix_open_workspace_local");
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_SETTINGS,
        soundAlertsEnabled: false,
        soundAlertOnlyWhenUnfocused: false,
      }),
    );

    render(<App />);
    await user.click(await screen.findByText("Always Alert Chat"));
    emit("prompt-update", { session_id: "always-sound-1", type: "stop" });
    emit("prompt-update", { session_id: "always-sound-1", type: "error" });
    emit("acp-permission-request", {
      requestId: "req-muted",
      sessionId: "always-sound-1",
      toolTitle: "Read file",
      options: [],
    });
    expect(soundAlerts.playSoundAlert).not.toHaveBeenCalled();
  });

  it("jumps to next attention tab via Ctrl+Shift+A prioritizing permission -> error -> finished and passes props to CommandPalette", async () => {
    const user = userEvent.setup();
    const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
    vi.mocked(listen).mockImplementation(async (event, cb) => {
      const list = handlers.get(event) ?? [];
      list.push(cb as (e: { payload: unknown }) => void);
      handlers.set(event, list);
      return () => {};
    });

    const emit = (event: string, payload: unknown) => {
      act(() => {
        for (const cb of handlers.get(event) ?? []) {
          cb({ payload });
        }
      });
    };

    const sessions = [
      {
        id: "tab-a",
        project_id: null,
        title: "Tab A",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "tab-b",
        project_id: null,
        title: "Tab B",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:01Z",
        updated_at: "2026-01-01T00:00:01Z",
      },
      {
        id: "tab-c",
        project_id: null,
        title: "Tab C",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:02Z",
        updated_at: "2026-01-01T00:00:02Z",
      },
      {
        id: "tab-d",
        project_id: null,
        title: "Tab D",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "2026-01-01T00:00:03Z",
        updated_at: "2026-01-01T00:00:03Z",
      },
    ];
    vi.mocked(api.listStandaloneSessions).mockResolvedValue(sessions);

    render(<App />);
    for (const s of sessions) {
      await user.click(await screen.findByText(s.title));
    }
    // Switch back to Tab A as the focused idle tab
    const closeTabABtn = screen.getByRole("button", {
      name: "Close tab Tab A",
    });
    await user.click(
      within(closeTabABtn.parentElement!).getByRole("button", {
        name: "Tab A",
      }),
    );
    expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("tab-a");

    // Set Tab B -> finished, Tab C -> error, Tab D -> pending permission
    emit("prompt-update", { session_id: "tab-b", type: "stop" });
    emit("prompt-update", { session_id: "tab-c", type: "error" });
    emit("acp-permission-request", {
      requestId: "req-d",
      sessionId: "tab-d",
      toolTitle: "Edit file",
      options: [],
    });

    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tab-b"]?.completionState,
      ).toBe("finished");
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tab-c"]?.completionState,
      ).toBe("error");
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tab-d"]?.hasPendingPermission,
      ).toBe(true);
    });

    // Open CommandPalette and verify props passed
    await user.keyboard("{Control>}k{/Control}");
    expect(
      screen.getByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();
    expect(appTestState.latestCommandPaletteProps?.attentionTabCount).toBe(3);
    expect(appTestState.latestCommandPaletteProps?.attentionShortcutLabel).toBe(
      "Ctrl+Shift+A",
    );
    expect(typeof appTestState.latestCommandPaletteProps?.onJumpToNextAttentionTab).toBe(
      "function",
    );
    await user.keyboard("{Escape}");

    // 1st Ctrl+Shift+A -> jumps to Tab D (permission, highest priority)
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("tab-d");
    });

    // 2nd Ctrl+Shift+A -> jumps to Tab C (error, next priority) and clears its error state
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("tab-c");
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tab-c"]?.completionState,
      ).toBeNull();
    });

    // Simulate permission on Tab D resolved via syncActiveSessions so only Tab B (finished) remains
    vi.mocked(api.listActiveSessions).mockResolvedValue({
      promptSessionIds: [],
      teamworkSessionIds: [],
      pendingPermissionSessionIds: [],
    });
    emit("ws-reconnected", {});
    await waitFor(() => {
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tab-d"]?.hasPendingPermission,
      ).toBe(false);
    });

    // 3rd Ctrl+Shift+A -> jumps to Tab B (finished) and clears its finished state
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(appTestState.latestTabBarProps?.focusedSessionId).toBe("tab-b");
      expect(
        appTestState.latestTabBarProps?.sessionActivity?.["tab-b"]?.completionState,
      ).toBeNull();
    });
  });

  it("displays live Sidebar Inbox badge, opens UnifiedInboxView, and handles Ctrl+Shift+A fallback to Inbox", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 1,
      totalBadgeCount: 2,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "notif:n-1",
          kind: "agent_notification",
          projectId: null,
          projectName: null,
          projectAccentColor: null,
          sessionId: null,
          sessionTitle: null,
          title: "Review deployment",
          subtitle: null,
          createdAt: "2026-12-23T12:00:00Z",
          payload: {
            notificationId: "n-1",
            kind: "agent_notify",
            urgency: "action_needed",
            title: "Review deployment",
            body: "Ready for approval",
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    const badge = await screen.findByTestId("inbox-unread-badge");
    expect(badge).toHaveTextContent("2");

    // Ctrl+Shift+A jumps to UnifiedInboxView when action item has no session
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    expect(
      within(screen.getByTestId("inbox-action-list")).getByText(
        "Review deployment",
      ),
    ).toBeInTheDocument();

    // Clicking Mission Control switches back, then clicking Inbox opens it again
    const nav = screen.getByTestId("sidebar-workspace-nav");
    await user.click(
      within(nav).getByRole("button", { name: /Mission Control/i }),
    );
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
  });

  it("focuses the target session tab without switching to tiled view when clicking Jump in Mission Control", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Alpha",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Hermes",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    const sessionOne = {
      id: "s1",
      project_id: "p1",
      title: "First Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    const sessionTwo = {
      id: "s2",
      project_id: "p1",
      title: "Second Chat",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
    };
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      sessionOne,
      sessionTwo,
    ]);
    const jumpActionItem = {
      id: "notif:n-jump",
      kind: "agent_notification" as const,
      projectId: "p1",
      projectName: "Alpha",
      projectAccentColor: null,
      sessionId: "s2",
      sessionTitle: "Second Chat",
      title: "Ready for review",
      subtitle: null,
      createdAt: "2026-12-23T12:00:00Z",
      payload: {
        notificationId: "n-jump",
        kind: "agent_notify",
        urgency: "action_needed" as const,
        title: "Ready for review",
        body: "Please check this session",
      },
    };
    vi.mocked(api.listActionNeededItems).mockResolvedValue([jumpActionItem]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [jumpActionItem],
      snoozedSessions: [],
    });

    render(<App />);

    // Open First Chat so there is already 1 open tab in single layout mode
    await user.click(await screen.findByText("First Chat"));
    expect(
      await screen.findByRole("heading", { level: 2, name: "First Chat" }),
    ).toBeInTheDocument();

    // Switch to Mission Control and click Jump on the Needs You card for Second Chat
    await user.click(
      within(screen.getByTestId("sidebar-workspace-nav")).getByRole("button", {
        name: /Mission Control/i,
      }),
    );
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();
    await user.click(await screen.findByTestId("mc-needs-you-toggle"));
    await user.click(await screen.findByRole("button", { name: "Jump" }));

    // Should focus Second Chat in single view (not tiled alongside First Chat)
    expect(
      await screen.findByRole("heading", { level: 2, name: "Second Chat" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 2, name: "First Chat" }),
    ).not.toBeInTheDocument();
  });

  it("syncs session tab Running/Finished state from task-queue-updated events", async () => {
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

    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "helix-acp",
        description: "",
        instructions: "",
        working_dir: "",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([
      {
        id: "s-task-35",
        project_id: "p1",
        title: "[Task] #35",
        agent_connection_id: "a1",
        acp_session_id: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);

    render(<App />);

    await user.click(await screen.findByText("[Task] #35"));
    await waitFor(() => {
      expect((listeners.get("task-queue-updated")?.size ?? 0) > 0).toBe(true);
    });

    // Emit task-queue-updated running -> sidebar/tab should show Working/Running
    act(() => {
      for (const cb of listeners.get("task-queue-updated") ?? []) {
        cb({
          payload: {
            projectId: "p1",
            taskId: "t-35",
            status: "running",
            sessionId: "s-task-35",
          },
        });
      }
    });

    await waitFor(() => {
      expect(screen.getAllByText("Working").length).toBeGreaterThan(0);
    });

    // Emit task-queue-updated needs_review -> no longer Working
    act(() => {
      for (const cb of listeners.get("task-queue-updated") ?? []) {
        cb({
          payload: {
            projectId: "p1",
            taskId: "t-35",
            status: "needs_review",
            sessionId: "s-task-35",
          },
        });
      }
    });

    await waitFor(() => {
      expect(screen.queryAllByText("Working")).toHaveLength(0);
    });
  });

  it("syncs Inbox & Mission Control sidebar badges with dismissedActionIds and standalone Quick Chat items, and skips dismissed items on Ctrl+Shift+A", async () => {
    const {
      DISMISSED_ACTION_ITEMS_KEY,
      saveDismissedActionItemIds,
    } = await import("./components/ActionNeededCard");
    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "perm:req-standalone",
          kind: "pending_permission",
          projectId: null,
          projectName: null,
          projectAccentColor: null,
          sessionId: "s-quick",
          sessionTitle: "Quick Chat",
          title: "run_command",
          subtitle: "Tool permission requested",
          createdAt: "2026-01-03T12:00:00Z",
          payload: {
            requestId: "req-standalone",
            sessionId: "s-quick",
            toolName: "run_command",
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    // Both Mission Control and Inbox sidebar badges should reflect the standalone Quick Chat item (1)
    const nav = await screen.findByTestId("sidebar-workspace-nav");
    await waitFor(() => {
      const mcBtn = within(nav).getByRole("button", { name: /Mission Control/i });
      const inboxBtn = within(nav).getByRole("button", { name: /Inbox/i });
      expect(mcBtn).toHaveTextContent("1");
      expect(inboxBtn).toHaveTextContent("1");
    });

    // Open Command Palette via Ctrl+K to verify attentionTabCount === 1
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(appTestState.latestCommandPaletteProps?.attentionTabCount).toBe(1);
    });

    // Dismissing the action item should drop both badges and attentionTabCount to 0
    await act(async () => {
      saveDismissedActionItemIds(new Set(["perm:req-standalone"]));
    });

    await waitFor(() => {
      const mcBtn = within(nav).getByRole("button", { name: /Mission Control/i });
      const inboxBtn = within(nav).getByRole("button", { name: /Inbox/i });
      expect(mcBtn).not.toHaveTextContent("1");
      expect(inboxBtn).not.toHaveTextContent("1");
    });
    expect(appTestState.latestCommandPaletteProps?.attentionTabCount).toBe(0);

    // Close Command Palette and trigger Ctrl+Shift+A -> should not jump to dismissed session or open empty Inbox
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    expect(api.getSession).not.toHaveBeenCalled();
    expect(screen.queryByTestId("unified-inbox-view")).not.toBeInTheDocument();

    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);
  });

  it("syncs sidebar Inbox badges and local dismissed IDs in real time when inbox:updated reflects cross-device dismissal and restore", async () => {
    const {
      DISMISSED_ACTION_ITEMS_KEY,
      loadDismissedActionItemIds,
    } = await import("./components/ActionNeededCard");
    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);

    let inboxHandler: (() => void) | null = null;
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () =>
        cb({
          reason: "action_item_dismissed",
          projectId: null,
          sessionId: null,
        });
      return () => {};
    });

    const standaloneItem = {
      id: "perm:req-cross-device",
      kind: "pending_permission" as const,
      projectId: null,
      projectName: null,
      projectAccentColor: null,
      sessionId: "s-quick",
      sessionTitle: "Quick Chat",
      title: "run_command",
      subtitle: "Tool permission requested",
      createdAt: "2026-01-03T12:00:00Z",
      payload: {
        requestId: "req-cross-device",
        sessionId: "s-quick",
        toolName: "run_command",
      },
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [standaloneItem],
      snoozedSessions: [],
      dismissedActionItemIds: [],
    });

    render(<App />);

    const nav = await screen.findByTestId("sidebar-workspace-nav");
    await waitFor(() => {
      expect(
        within(nav).getByRole("button", { name: /Inbox/i }),
      ).toHaveTextContent("1");
    });

    // Another device dismisses the item -> backend emits inbox:updated with authoritative filtered summary
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 0,
      unreadNotificationsCount: 0,
      totalBadgeCount: 0,
      snoozedSessionsCount: 0,
      actionNeeded: [],
      snoozedSessions: [],
      dismissedActionItemIds: ["perm:req-cross-device"],
    });
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    await waitFor(() => {
      expect(
        within(nav).getByRole("button", { name: /Inbox/i }),
      ).not.toHaveTextContent("1");
      expect(
        within(nav).getByRole("button", { name: /Mission Control/i }),
      ).not.toHaveTextContent("1");
    });
    expect(Array.from(loadDismissedActionItemIds())).toEqual([
      "perm:req-cross-device",
    ]);

    // Restoring on another device -> inbox:updated brings the badge back and clears localStorage
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [standaloneItem],
      snoozedSessions: [],
      dismissedActionItemIds: [],
    });
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    await waitFor(() => {
      expect(
        within(nav).getByRole("button", { name: /Inbox/i }),
      ).toHaveTextContent("1");
    });
    expect(Array.from(loadDismissedActionItemIds())).toEqual([]);

    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);
  });

  it("falls back to getSession(sessionId) when jumping from Inbox to an unloaded worker session, and opens filtered Task Queue for sessionless task_needs_review", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "p1",
        name: "Payments",
        description: "",
        instructions: "",
        working_dir: "C:\\payments",
        default_agent_connection_id: "a1",
        default_config_options: "{}",
        permission_policy: "ask" as const,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "a1",
        name: "Antigravity",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);
    vi.mocked(api.getSession).mockResolvedValue({
      id: "s-worker-99",
      project_id: "p1",
      title: "Teamwork Worker T2",
      agent_connection_id: "a1",
      acp_session_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(api.listAllQueuedTasks).mockResolvedValue([
      {
        id: "qt-no-session",
        projectId: "p1",
        projectName: "Payments",
        projectLifecycleStatus: "active",
        projectAccentColor: null,
        title: "Sessionless Review Task",
        description: "",
        prompt: "Review",
        status: "needs_review",
        priority: 1,
        position: 0,
        executionMode: "prompt",
        configOptionsJson: "{}",
        useWorktree: false,
        sessionId: null,
        attemptCount: 1,
        maxRetries: 1,
        createdAt: "2026-01-03T10:00:00Z",
        updatedAt: "2026-01-03T11:30:00Z",
      },
    ]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 2,
      unreadNotificationsCount: 0,
      totalBadgeCount: 2,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "teamwork:t-w99",
          kind: "teamwork_blocked",
          projectId: "p1",
          projectName: "Payments",
          projectAccentColor: null,
          sessionId: "s-parent",
          sessionTitle: "Teamwork Run",
          title: "Worker blocked",
          subtitle: null,
          createdAt: "2026-01-03T12:00:00Z",
          payload: {
            runId: "run-99",
            taskId: "t-w99",
            taskKey: "T2",
            role: "backend",
            taskStatus: "blocked",
            runStatus: "paused",
            sessionId: "s-parent",
            workerSessionId: "s-worker-99",
            canRetry: true,
            canResume: true,
          },
        },
        {
          id: "task_review:qt-no-session",
          kind: "task_needs_review",
          projectId: "p1",
          projectName: "Payments",
          projectAccentColor: null,
          sessionId: null,
          sessionTitle: null,
          title: "Sessionless Review Task",
          subtitle: "Needs review",
          createdAt: "2026-01-03T11:50:00Z",
          payload: {
            taskId: "qt-no-session",
            title: "Sessionless Review Task",
            status: "needs_review",
            sessionId: null,
          },
        },
      ],
      snoozedSessions: [],
    });

    render(<App />);

    // Open Inbox
    const nav = await screen.findByTestId("sidebar-workspace-nav");
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    await screen.findByTestId("inbox-action-list");

    // 1. Jump on sessionless task_needs_review -> opens Mission Control Task Queue tab filtered to p1 + needs_review
    const reviewCard = screen.getByTestId(
      "action-needed-card-task_review:qt-no-session",
    );
    await user.click(within(reviewCard).getByRole("button", { name: /Jump/i }));
    expect(await screen.findByTestId("mc-task-queue-tab")).toBeInTheDocument();
    expect(screen.getByTestId("mc-task-item-qt-no-session")).toBeInTheDocument();

    // 2. Return to Inbox and Jump on worker session -> falls back to getSession("s-worker-99") and opens it
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    const twCard = await screen.findByTestId(
      "action-needed-card-teamwork:t-w99",
    );
    await user.click(within(twCard).getByRole("button", { name: /Jump/i }));
    await waitFor(() => {
      expect(api.getSession).toHaveBeenCalledWith("s-worker-99");
    });
    expect(
      await screen.findByRole("heading", { level: 2, name: "Teamwork Worker T2" }),
    ).toBeInTheDocument();
  });

  it("opens Mission Control and Inbox as tabs, switches between them and sessions, closes them with fallback, and persists across reloads", async () => {
    const user = userEvent.setup();
    const sessionA = {
      id: "sess-tab-mc-1",
      project_id: null,
      agent_connection_id: null,
      acp_session_id: null,
      title: "Chat Alpha",
      worktree_path: null,
      worktree_branch: null,
      worktree_base_branch: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([sessionA]);
    vi.mocked(api.listMessagesForSession).mockResolvedValue([]);
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      unreadNotificationsCount: 1,
      actionNeededCount: 1,
      totalBadgeCount: 2,
      snoozedSessionsCount: 0,
      actionNeeded: [
        {
          id: "notif:tab-test-1",
          kind: "agent_notification",
          projectId: null,
          projectName: null,
          projectAccentColor: null,
          sessionId: null,
          sessionTitle: null,
          title: "Needs attention",
          subtitle: "Quick check",
          createdAt: "2026-01-01T00:00:00Z",
          payload: {},
        },
      ],
      snoozedSessions: [],
    });

    const { unmount } = render(<App />);

    // Fresh launch automatically opens Mission Control tab
    expect(await screen.findByTestId("tab-mission-control")).toBeInTheDocument();
    expect(screen.queryByTestId("tab-inbox")).not.toBeInTheDocument();

    // Open a session from the sidebar -> Mission Control tab remains open alongside session tab
    await user.click(await screen.findByText("Chat Alpha"));
    expect(
      await screen.findByRole("heading", { level: 2, name: "Chat Alpha" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("tab-mission-control")).toBeInTheDocument();

    // Open Inbox from sidebar -> opens Inbox tab and focuses UnifiedInboxView
    const nav = screen.getByTestId("sidebar-workspace-nav");
    await user.click(within(nav).getByRole("button", { name: /Inbox/i }));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    expect(screen.getByTestId("tab-inbox")).toBeInTheDocument();
    expect(screen.getByTestId("tab-inbox-badge")).toHaveTextContent("2");

    // Click Mission Control tab directly in tab bar -> switches to Mission Control
    await user.click(
      within(screen.getByTestId("tab-mission-control")).getByRole("button", {
        name: "Mission Control",
      }),
    );
    expect(screen.queryByTestId("unified-inbox-view")).not.toBeInTheDocument();

    // Close Mission Control tab -> falls back to Inbox tab
    await user.click(
      screen.getByRole("button", { name: "Close tab Mission Control" }),
    );
    expect(screen.queryByTestId("tab-mission-control")).not.toBeInTheDocument();
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    // Verify persisted workspace saved openInboxTab + focusedWorkspaceTab: "inbox"
    await waitFor(() => {
      const raw = window.localStorage.getItem("helix_open_workspace_local");
      expect(raw).toBeTruthy();
      const parsed = JSON.parse(raw!);
      expect(parsed.openInboxTab).toBe(true);
      expect(parsed.openMissionControlTab).toBe(false);
      expect(parsed.focusedWorkspaceTab).toBe("inbox");
    });

    // Reload app -> restores Inbox tab focused and Chat Alpha open, without Mission Control tab
    unmount();
    render(<App />);
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    expect(screen.getByTestId("tab-inbox")).toBeInTheDocument();
    expect(screen.queryByTestId("tab-mission-control")).not.toBeInTheDocument();

    // Close Inbox tab -> falls back to Chat Alpha session
    await user.click(screen.getByRole("button", { name: "Close tab Inbox" }));
    expect(screen.queryByTestId("tab-inbox")).not.toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Chat Alpha" }),
    ).toBeInTheDocument();

    // Close last session tab -> auto-opens Mission Control tab
    await user.click(
      screen.getByRole("button", { name: "Close tab Chat Alpha" }),
    );
    expect(await screen.findByTestId("tab-mission-control")).toBeInTheDocument();
  });
});
