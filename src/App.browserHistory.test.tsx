import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import App from "./App";
import * as api from "./api";
import * as backend from "./backend";
import * as updater from "./updater";
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from "./settings";
import { resetAppMocks } from "./appTestHelpers";
import {
  isHelixHistoryState,
  type HelixHistoryState,
} from "./hooks/useBrowserNavigationHistory";
import type { Project, Session } from "./types";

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
    isTauriEnv: vi.fn(() => false),
    getActiveBackendId: vi.fn(() => "remote-1"),
    getActiveRemoteBackend: vi.fn(() => ({
      id: "remote-1",
      name: "Remote",
      url: "http://127.0.0.1:4177",
      token: "tok",
    })),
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
  return {
    ...createAppApiMock(),
    getPrViewState: vi.fn().mockResolvedValue(null),
    savePrViewState: vi.fn().mockResolvedValue(undefined),
    listPrFilterPresets: vi.fn().mockResolvedValue([]),
    createPrFilterPreset: vi.fn(),
    updatePrFilterPreset: vi.fn(),
    deletePrFilterPreset: vi.fn(),
    getIssueViewState: vi.fn().mockResolvedValue(null),
    saveIssueViewState: vi.fn().mockResolvedValue(undefined),
    listAllIssues: vi.fn().mockResolvedValue({
      items: [],
      errors: [],
      configuredCount: 0,
      linkedProjects: [],
      unlinkedProjects: [],
    }),
    listIssueFilterPresets: vi.fn().mockResolvedValue([]),
    createIssueFilterPreset: vi.fn(),
    updateIssueFilterPreset: vi.fn(),
    deleteIssueFilterPreset: vi.fn(),
    startSessionFromIssue: vi.fn(),
  };
});

interface SimulatedHistory {
  entries: unknown[];
  index: number;
  pushCalls: Array<{ state: unknown; url?: string | URL | null }>;
  replaceCalls: Array<{ state: unknown; url?: string | URL | null }>;
  backCalls: number;
  goCalls: number[];
  userBack: () => void;
  userForward: () => void;
  flushProgrammaticPopStates: () => void;
  currentState: () => HelixHistoryState | null;
  restore: () => void;
}

function installSimulatedHistory(initialState: unknown = null): SimulatedHistory {
  const originalPush = window.history.pushState.bind(window.history);
  const originalReplace = window.history.replaceState.bind(window.history);
  const originalBack = window.history.back.bind(window.history);
  const originalForward = window.history.forward.bind(window.history);
  const originalGo = window.history.go.bind(window.history);
  const originalStateDescriptor = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(window.history),
    "state",
  );

  const queuedPopStates: unknown[] = [];

  const sim: SimulatedHistory = {
    entries: [initialState],
    index: 0,
    pushCalls: [],
    replaceCalls: [],
    backCalls: 0,
    goCalls: [],
    userBack: () => {
      if (sim.index <= 0) return;
      sim.index -= 1;
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: sim.entries[sim.index] }),
      );
    },
    userForward: () => {
      if (sim.index >= sim.entries.length - 1) return;
      sim.index += 1;
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: sim.entries[sim.index] }),
      );
    },
    flushProgrammaticPopStates: () => {
      while (queuedPopStates.length > 0) {
        const state = queuedPopStates.shift();
        window.dispatchEvent(new PopStateEvent("popstate", { state }));
      }
    },
    currentState: () => {
      const current = sim.entries[sim.index];
      return isHelixHistoryState(current) ? current : null;
    },
    restore: () => {
      window.history.pushState = originalPush;
      window.history.replaceState = originalReplace;
      window.history.back = originalBack;
      window.history.forward = originalForward;
      window.history.go = originalGo;
      if (originalStateDescriptor) {
        Object.defineProperty(window.history, "state", originalStateDescriptor);
      }
    },
  };

  Object.defineProperty(window.history, "state", {
    configurable: true,
    get: () => sim.entries[sim.index],
  });

  window.history.pushState = (
    state: unknown,
    _unused: string,
    url?: string | URL | null,
  ) => {
    sim.pushCalls.push({ state, url });
    sim.entries = sim.entries.slice(0, sim.index + 1);
    sim.entries.push(state);
    sim.index = sim.entries.length - 1;
  };

  window.history.replaceState = (
    state: unknown,
    _unused: string,
    url?: string | URL | null,
  ) => {
    sim.replaceCalls.push({ state, url });
    sim.entries[sim.index] = state;
  };

  window.history.back = () => {
    sim.backCalls += 1;
    if (sim.index > 0) {
      sim.index -= 1;
      queuedPopStates.push(sim.entries[sim.index]);
    }
  };

  window.history.forward = () => {
    if (sim.index < sim.entries.length - 1) {
      sim.index += 1;
      queuedPopStates.push(sim.entries[sim.index]);
    }
  };

  window.history.go = (delta = 0) => {
    sim.goCalls.push(delta);
    const nextIdx = sim.index + delta;
    if (nextIdx >= 0 && nextIdx < sim.entries.length) {
      sim.index = nextIdx;
      queuedPopStates.push(sim.entries[sim.index]);
    }
  };

  return sim;
}

const CAPTAIN_SESSION: Session = {
  id: "cap-hist-1",
  project_id: null,
  title: "Workspace Captain",
  agent_connection_id: null,
  acp_session_id: null,
  session_kind: "captain",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:05:00Z",
};

const ALPHA_PROJECT: Project = {
  id: "proj-alpha",
  name: "Alpha",
  description: "Alpha project description",
  instructions: "",
  working_dir: "C:\\alpha",
  default_agent_connection_id: null,
  default_config_options: "{}",
  permission_policy: "ask",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const ALPHA_SESSION: Session = {
  id: "sess-alpha-1",
  project_id: "proj-alpha",
  title: "Alpha Feature Chat",
  agent_connection_id: null,
  acp_session_id: null,
  created_at: "2026-01-01T00:01:00Z",
  updated_at: "2026-01-01T00:02:00Z",
};

function configureSimpleModeSettings() {
  localStorage.setItem(
    SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      uiMode: "simple",
      onboardingCompleted: true,
      showSidebarMissionControl: true,
      showSidebarWorkflows: true,
      showSidebarInbox: true,
      showSidebarPullRequests: true,
      showSidebarIssues: true,
    }),
  );
}

function configureAdvancedModeSettings() {
  localStorage.setItem(
    SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      uiMode: "advanced",
      onboardingCompleted: true,
    }),
  );
}

describe("App browser history & overlay unwinding integration", () => {
  let sim: SimulatedHistory;

  beforeEach(() => {
    resetAppMocks({ api, backend, updater, listen });
    // Simulate paired Web/PWA browser mode by default
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(backend.getActiveBackendId).mockReturnValue("remote-1");
    vi.mocked(backend.getActiveRemoteBackend).mockReturnValue({
      id: "remote-1",
      name: "Remote",
      url: "http://127.0.0.1:4177",
      token: "tok",
    });
    sim = installSimulatedHistory(null);
  });

  afterEach(() => {
    sim.restore();
  });

  it("navigates Captain -> Inbox -> Back -> Captain and Forward -> Inbox in Simple Mode", async () => {
    const user = userEvent.setup();
    configureSimpleModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([CAPTAIN_SESSION]);

    render(<App />);

    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "simple",
        view: "chat",
        sessionId: CAPTAIN_SESSION.id,
      });
    });

    // Captain -> Inbox
    await user.click(screen.getByTestId("simple-view-inbox"));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "simple",
        view: "inbox",
      });
    });

    const pushCountAfterInbox = sim.pushCalls.length;

    // Browser Back -> Captain
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("unified-inbox-view"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );
    expect(sim.pushCalls.length).toBe(pushCountAfterInbox);

    // Browser Forward -> Inbox
    await act(async () => {
      sim.userForward();
    });
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    expect(sim.pushCalls.length).toBe(pushCountAfterInbox);
  });

  it("navigates Captain -> Mission Control -> PRs -> Issues and unwinds Back/Forward cleanly", async () => {
    const user = userEvent.setup();
    configureSimpleModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([ALPHA_PROJECT]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([CAPTAIN_SESSION]);

    render(<App />);

    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "simple",
        view: "chat",
        sessionId: CAPTAIN_SESSION.id,
      });
    });

    // Captain -> Mission Control
    await user.click(screen.getByTestId("simple-view-mission-control"));
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();

    // Mission Control -> PRs
    await user.click(screen.getByTestId("simple-view-prs"));
    expect(
      await screen.findByTestId("pr-primary-filter-row"),
    ).toBeInTheDocument();

    // PRs -> Issues
    await user.click(screen.getByTestId("simple-view-issues"));
    expect(
      await screen.findByTestId("issues-primary-filter-row"),
    ).toBeInTheDocument();

    // Back #1: Issues -> PRs
    await act(async () => {
      sim.userBack();
    });
    expect(
      await screen.findByTestId("pr-primary-filter-row"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("issues-primary-filter-row"),
    ).not.toBeInTheDocument();

    // Back #2: PRs -> Mission Control
    await act(async () => {
      sim.userBack();
    });
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();

    // Back #3: Mission Control -> Captain Chat
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("mission-control-view"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );

    // Forward -> Mission Control -> PRs
    await act(async () => {
      sim.userForward();
    });
    expect(
      await screen.findByTestId("mission-control-view"),
    ).toBeInTheDocument();

    await act(async () => {
      sim.userForward();
    });
    expect(
      await screen.findByTestId("pr-primary-filter-row"),
    ).toBeInTheDocument();
  });

  it("closes Workstreams Drawer, Plan Drawer, and Needs Attention Drawer on Back without leaving Captain", async () => {
    const user = userEvent.setup();
    configureSimpleModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([CAPTAIN_SESSION]);

    render(<App />);

    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "simple",
        view: "chat",
        sessionId: CAPTAIN_SESSION.id,
      });
    });

    // 1. Workstreams Drawer
    await user.click(await screen.findByTestId("captain-workstreams-toggle"));
    expect(
      await screen.findByTestId("captain-workstreams-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.overlayId).toBe(
        `session:${CAPTAIN_SESSION.id}:captain-workstreams`,
      );
    });

    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("captain-workstreams-drawer"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );

    // 2. Plan Drawer
    await user.click(screen.getByTestId("captain-plan-toggle"));
    expect(
      await screen.findByTestId("captain-plan-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.overlayId).toBe(
        `session:${CAPTAIN_SESSION.id}:captain-plan-drawer`,
      );
    });

    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("captain-plan-drawer"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );

    // 3. Needs Attention Drawer
    await user.click(screen.getByTestId("simple-needs-attention-btn"));
    expect(
      await screen.findByTestId("needs-attention-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.overlayId).toBe("app:needs-attention-drawer");
    });

    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("needs-attention-drawer"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );
  });

  it("unwinds stacked overlays LIFO (Captain -> Inbox -> Needs Attention -> Command Palette -> Back x3 -> Captain)", async () => {
    const user = userEvent.setup();
    configureSimpleModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([CAPTAIN_SESSION]);

    render(<App />);

    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "simple",
        view: "chat",
        sessionId: CAPTAIN_SESSION.id,
      });
    });

    // Captain -> Inbox
    await user.click(screen.getByTestId("simple-view-inbox"));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    // Open Needs Attention Drawer on top of Inbox
    await user.click(screen.getByTestId("simple-needs-attention-btn"));
    expect(
      await screen.findByTestId("needs-attention-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.overlayIds).toEqual([
        "app:needs-attention-drawer",
      ]);
    });

    // Open Command Palette (Ctrl+K) on top of Needs Attention Drawer
    await user.keyboard("{Control>}k{/Control}");
    expect(
      await screen.findByRole("dialog", { name: "Command palette" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.overlayIds).toEqual([
        "app:needs-attention-drawer",
        "app:command-palette",
      ]);
    });

    // Back #1 closes Command Palette only; Needs Attention & Inbox stay open
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Command palette" }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("needs-attention-drawer")).toBeInTheDocument();
    expect(screen.getByTestId("unified-inbox-view")).toBeInTheDocument();

    // Back #2 closes Needs Attention Drawer; Inbox stays open
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("needs-attention-drawer"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("unified-inbox-view")).toBeInTheDocument();

    // Back #3 returns to Captain Chat
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("unified-inbox-view"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );
  });

  it("reconciles programmatic X button and backdrop closes so user never has to press Back twice", async () => {
    const user = userEvent.setup();
    configureSimpleModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([CAPTAIN_SESSION]);

    render(<App />);

    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "simple",
        view: "chat",
        sessionId: CAPTAIN_SESSION.id,
      });
    });

    // Captain -> Inbox
    const indexAtCaptain = sim.index;
    await user.click(screen.getByTestId("simple-view-inbox"));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.index).toBe(indexAtCaptain + 1);
    });

    // Open Needs Attention Drawer -> pushes overlay entry
    await user.click(screen.getByTestId("simple-needs-attention-btn"));
    expect(
      await screen.findByTestId("needs-attention-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.index).toBe(indexAtCaptain + 2);
    });

    // Close via X button -> calls history.back() to unwind stale entry
    await user.click(screen.getByTestId("needs-attention-drawer-close"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("needs-attention-drawer"),
      ).not.toBeInTheDocument();
      expect(sim.backCalls).toBe(1);
      expect(sim.index).toBe(indexAtCaptain + 1);
    });
    await act(async () => {
      sim.flushProgrammaticPopStates();
    });
    expect(screen.getByTestId("unified-inbox-view")).toBeInTheDocument();

    // Re-open Needs Attention Drawer and close via backdrop click
    await user.click(screen.getByTestId("simple-needs-attention-btn"));
    expect(
      await screen.findByTestId("needs-attention-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.index).toBe(indexAtCaptain + 2);
    });

    await user.click(screen.getByTestId("needs-attention-drawer-backdrop"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("needs-attention-drawer"),
      ).not.toBeInTheDocument();
      expect(sim.backCalls).toBe(2);
      expect(sim.index).toBe(indexAtCaptain + 1);
    });
    await act(async () => {
      sim.flushProgrammaticPopStates();
    });
    expect(screen.getByTestId("unified-inbox-view")).toBeInTheDocument();

    // A SINGLE user Back press now returns straight to Captain Chat (no double-Back!)
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("unified-inbox-view"),
      ).not.toBeInTheDocument();
    });
    expect(sim.index).toBe(indexAtCaptain);
    expect(screen.getByTestId("simple-captain-switcher")).toHaveTextContent(
      "Workspace Captain",
    );

    // Also verify Captain Plan Drawer X-button close unwinds its overlay entry
    await user.click(screen.getByTestId("captain-plan-toggle"));
    expect(
      await screen.findByTestId("captain-plan-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.index).toBe(indexAtCaptain + 1);
    });
    await user.click(screen.getByTestId("captain-plan-close-btn"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("captain-plan-drawer"),
      ).not.toBeInTheDocument();
      expect(sim.backCalls).toBe(3);
      expect(sim.index).toBe(indexAtCaptain);
    });
    await act(async () => {
      sim.flushProgrammaticPopStates();
    });
    expect(sim.currentState()?.route).toEqual({
      uiMode: "simple",
      view: "chat",
      sessionId: CAPTAIN_SESSION.id,
    });
  });

  it("unwinds Advanced Mode Project -> Session -> Side Panel cleanly on Back and restores on Forward", async () => {
    const user = userEvent.setup();
    configureAdvancedModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([ALPHA_PROJECT]);
    vi.mocked(api.getProject).mockResolvedValue(ALPHA_PROJECT);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([ALPHA_SESSION]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);

    render(<App />);

    // Open Project Detail ("Alpha") from the sidebar
    await user.click(await screen.findByText("Alpha"));
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "advanced",
        view: "project",
        projectId: ALPHA_PROJECT.id,
      });
    });

    // Open Session ("Alpha Feature Chat")
    await user.click(await screen.findByText("Alpha Feature Chat"));
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "advanced",
        view: "session",
        sessionId: ALPHA_SESSION.id,
      });
    });

    // Open Session Side Panel
    await user.click(
      screen.getByRole("button", { name: /Toggle side panel/i }),
    );
    expect(
      await screen.findByRole("complementary", { name: "Side panel" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.overlayId).toBe(
        `session:${ALPHA_SESSION.id}:side-panel`,
      );
    });

    // Back #1 closes Side Panel while staying on the session
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByPlaceholderText("Type a message...")).toBeInTheDocument();

    // Back #2 returns from Session to Project Detail
    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByPlaceholderText("Type a message..."),
      ).not.toBeInTheDocument();
    });
    expect(sim.currentState()?.route).toEqual({
      uiMode: "advanced",
      view: "project",
      projectId: ALPHA_PROJECT.id,
    });

    // Forward restores the Session view
    await act(async () => {
      sim.userForward();
    });
    expect(
      await screen.findByPlaceholderText("Type a message..."),
    ).toBeInTheDocument();
  });

  it("closes mobile sidebar drawer on Back without leaving the workspace on 390x844 mobile viewport", async () => {
    const user = userEvent.setup();
    configureAdvancedModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([ALPHA_PROJECT]);
    vi.mocked(api.listSessionsForProject).mockResolvedValue([ALPHA_SESSION]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([]);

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
      render(<App />);
      await waitFor(() => {
        expect(api.listProjects).toHaveBeenCalled();
      });

      // Open mobile sidebar drawer
      await user.click(screen.getByRole("button", { name: "Toggle sidebar" }));
      expect(
        await screen.findByRole("button", { name: "Close sidebar backdrop" }),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(sim.currentState()?.overlayId).toBe("app:mobile-sidebar");
      });

      // Hardware Back closes the mobile sidebar drawer
      await act(async () => {
        sim.userBack();
      });
      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Close sidebar backdrop" }),
        ).not.toBeInTheDocument();
      });
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("gates history until web pairing completes and enables Back/Forward after pairing with zero hook-order crash", async () => {
    const user = userEvent.setup();
    configureSimpleModeSettings();
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listStandaloneSessions).mockResolvedValue([CAPTAIN_SESSION]);

    const remote = {
      id: "remote-paired",
      name: "Paired Server",
      url: "http://127.0.0.1:4177",
      token: "tok-paired",
    };
    let paired = false;
    vi.mocked(backend.getActiveBackendId).mockImplementation(() =>
      paired ? remote.id : "",
    );
    vi.mocked(backend.getActiveRemoteBackend).mockImplementation(() =>
      paired ? remote : null,
    );
    vi.mocked(backend.pairRemoteBackend).mockImplementation(async () => {
      paired = true;
      return remote;
    });

    // Replace real URL search with ?pair=CODE briefly? Instead simulate manual pairing or auto-pairing
    // Use real window.location? Since sim wraps history, let's test the auto-pair path via location.search
    // or manual pairing form submission! Manual pairing form works without mutating jsdom location.
    render(<App />);

    // Pairing screen is rendered; history hook is disabled so zero Helix states pushed
    const codeInput = await screen.findByPlaceholderText(/XXXX-XXXX|pairing code/i);
    expect(sim.pushCalls).toHaveLength(0);
    expect(sim.currentState()).toBeNull();

    await user.type(codeInput, "PAIR-1234");
    await user.click(screen.getByRole("button", { name: /Connect|Pair/i }));

    // Transitioned cleanly to paired Simple Mode workspace without React hook-order error #310
    expect(await screen.findByTestId("simple-mode-bar")).toBeInTheDocument();
    await waitFor(() => {
      expect(sim.currentState()?.route).toEqual({
        uiMode: "simple",
        view: "chat",
        sessionId: CAPTAIN_SESSION.id,
      });
    });

    // Navigation + Back now works post-pairing
    await user.click(screen.getByTestId("simple-view-inbox"));
    expect(await screen.findByTestId("unified-inbox-view")).toBeInTheDocument();

    await act(async () => {
      sim.userBack();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("unified-inbox-view"),
      ).not.toBeInTheDocument();
    });
  });
});
