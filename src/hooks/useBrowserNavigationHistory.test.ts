import React, { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BrowserHistoryProvider,
  isHelixHistoryState,
  routeSnapshotKey,
  useBrowserNavigationHistory,
  useHistoryOverlay,
  type HelixHistoryState,
  type HelixRouteSnapshot,
} from "./useBrowserNavigationHistory";

/**
 * Deterministic browser history simulator installed onto `window.history` for
 * tests so `pushState`, `replaceState`, `back`, `forward`, and `go` behave
 * identically to a real browser (including `popstate` dispatch and exact stack
 * inspection).
 */
interface SimulatedHistory {
  entries: unknown[];
  index: number;
  pushCalls: Array<{ state: unknown; url?: string | URL | null }>;
  replaceCalls: Array<{ state: unknown; url?: string | URL | null }>;
  backCalls: number;
  goCalls: number[];
  /** Simulate user pressing browser Back button */
  userBack: () => void;
  /** Simulate user pressing browser Forward button */
  userForward: () => void;
  /** Flush any queued programmatic popstate events */
  flushProgrammaticPopStates: () => void;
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

const h = React.createElement;

function ChildOverlayConsumer({
  id,
  open,
  onClose,
  enabled = true,
}: {
  id: string;
  open: boolean;
  onClose: () => void;
  enabled?: boolean;
}) {
  useHistoryOverlay(id, open, onClose, { enabled });
  return open ? h("div", { "data-testid": `overlay-${id}` }, id) : null;
}

interface HarnessProps {
  initialEnabled?: boolean;
  initialRoute?: HelixRouteSnapshot;
  initialSimpleOverlayDepth?: number;
}

function NavigationHarness({
  initialEnabled = true,
  initialRoute = { uiMode: "simple", view: "chat", sessionId: "cap-1" },
  initialSimpleOverlayDepth = 0,
}: HarnessProps) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [route, setRoute] = useState<HelixRouteSnapshot>(initialRoute);
  const [simpleOverlayDepth, setSimpleOverlayDepth] = useState(
    initialSimpleOverlayDepth,
  );
  const [needsAttentionOpen, setNeedsAttentionOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidePanelOpen, setSidePanelOpen] = useState(false);

  const controller = useBrowserNavigationHistory({
    enabled,
    route,
    simpleOverlayDepth,
    onRestoreRoute: (nextRoute) => setRoute(nextRoute),
    onTrimSimpleOverlay: (targetDepth) => setSimpleOverlayDepth(targetDepth),
  });

  // App-level overlays registered via explicit controller prop (above Provider)
  useHistoryOverlay(
    "needs-attention",
    needsAttentionOpen,
    () => setNeedsAttentionOpen(false),
    { enabled, controller },
  );
  useHistoryOverlay("settings", settingsOpen, () => setSettingsOpen(false), {
    enabled,
    controller,
  });

  return h(
    BrowserHistoryProvider,
    { value: controller },
    h("div", { "data-testid": "route-key" }, routeSnapshotKey(route)),
    h("div", { "data-testid": "simple-depth" }, String(simpleOverlayDepth)),
    h(
      "div",
      { "data-testid": "needs-attention-open" },
      String(needsAttentionOpen),
    ),
    h("div", { "data-testid": "settings-open" }, String(settingsOpen)),
    h("div", { "data-testid": "drawer-open" }, String(drawerOpen)),
    h("div", { "data-testid": "side-panel-open" }, String(sidePanelOpen)),

    h(
      "button",
      { onClick: () => setEnabled(true) },
      "enable-history",
    ),
    h(
      "button",
      { onClick: () => setRoute({ uiMode: "simple", view: "inbox" }) },
      "go-inbox",
    ),
    h(
      "button",
      { onClick: () => setRoute({ uiMode: "simple", view: "mission_control" }) },
      "go-mc",
    ),
    h(
      "button",
      {
        onClick: () =>
          setRoute({ uiMode: "simple", view: "chat", sessionId: "cap-1" }),
      },
      "go-cap-1",
    ),
    h(
      "button",
      {
        onClick: () =>
          setRoute({ uiMode: "simple", view: "chat", sessionId: "cap-2" }),
      },
      "go-cap-2",
    ),
    h(
      "button",
      {
        onClick: () =>
          setRoute({ uiMode: "simple", view: "prs", tabId: "pr:inbox" }),
      },
      "go-prs",
    ),
    h(
      "button",
      {
        onClick: () =>
          setRoute({
            uiMode: "advanced",
            view: "project",
            projectId: "proj-1",
          }),
      },
      "go-adv-project",
    ),
    h(
      "button",
      {
        onClick: () =>
          setRoute({
            uiMode: "advanced",
            view: "session",
            sessionId: "sess-1",
          }),
      },
      "go-adv-session-1",
    ),

    h(
      "button",
      { onClick: () => setSimpleOverlayDepth((d) => d + 1) },
      "push-simple-overlay",
    ),
    h(
      "button",
      { onClick: () => setSimpleOverlayDepth(0) },
      "clear-simple-overlay",
    ),

    h(
      "button",
      { onClick: () => setNeedsAttentionOpen(true) },
      "open-needs-attention",
    ),
    h(
      "button",
      { onClick: () => setNeedsAttentionOpen(false) },
      "close-needs-attention",
    ),
    h(
      "button",
      {
        onClick: () => {
          setNeedsAttentionOpen(false);
          setRoute({ uiMode: "simple", view: "inbox" });
        },
      },
      "needs-attention-to-inbox",
    ),

    h("button", { onClick: () => setSettingsOpen(true) }, "open-settings"),
    h("button", { onClick: () => setSettingsOpen(false) }, "close-settings"),
    h(
      "button",
      {
        onClick: () => {
          setNeedsAttentionOpen(false);
          setSettingsOpen(true);
        },
      },
      "swap-needs-attention-to-settings",
    ),

    h("button", { onClick: () => setDrawerOpen(true) }, "open-drawer"),
    h("button", { onClick: () => setDrawerOpen(false) }, "close-drawer"),
    h(
      "button",
      {
        onClick: () => {
          setDrawerOpen(false);
          setSimpleOverlayDepth((d) => d + 1);
        },
      },
      "drawer-to-simple-overlay",
    ),

    h("button", { onClick: () => setSidePanelOpen(true) }, "open-side-panel"),
    h("button", { onClick: () => setSidePanelOpen(false) }, "close-side-panel"),

    h(ChildOverlayConsumer, {
      id: "workstreams-drawer",
      open: drawerOpen,
      onClose: () => setDrawerOpen(false),
      enabled,
    }),
    h(ChildOverlayConsumer, {
      id: "session-side-panel",
      open: sidePanelOpen,
      onClose: () => setSidePanelOpen(false),
      enabled,
    }),
  );
}

describe("useBrowserNavigationHistory", () => {
  let sim: SimulatedHistory;

  beforeEach(() => {
    sim = installSimulatedHistory(null);
  });

  afterEach(() => {
    sim.restore();
  });

  it("seeds initial baseline via replaceState without pushing and preserves URL query/pairing tokens", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    expect(sim.replaceCalls).toHaveLength(1);
    expect(sim.pushCalls).toHaveLength(0);
    expect(sim.replaceCalls[0].url).toBeUndefined();

    const seeded = sim.entries[0] as HelixHistoryState;
    expect(isHelixHistoryState(seeded)).toBe(true);
    expect(seeded.kind).toBe("route");
    expect(seeded.route).toEqual({
      uiMode: "simple",
      view: "chat",
      sessionId: "cap-1",
    });

    await act(async () => {
      fireEvent.click(screen.getByText("go-inbox"));
    });

    expect(sim.pushCalls).toHaveLength(1);
    expect(sim.pushCalls[0].url).toBeUndefined();
  });

  it("preserves real window.location pathname, query (?pair=), and hash across replaceState/pushState", async () => {
    // Temporarily restore real jsdom window.history to assert real URL preservation
    sim.restore();
    window.history.replaceState(null, "", "/?pair=TOKEN123&detachedSession=s1#top");

    try {
      render(h(NavigationHarness));
      await act(async () => {});

      expect(window.location.pathname).toBe("/");
      expect(window.location.search).toBe("?pair=TOKEN123&detachedSession=s1");
      expect(window.location.hash).toBe("#top");
      expect(isHelixHistoryState(window.history.state)).toBe(true);

      await act(async () => {
        fireEvent.click(screen.getByText("go-inbox"));
      });

      expect(window.location.pathname).toBe("/");
      expect(window.location.search).toBe("?pair=TOKEN123&detachedSession=s1");
      expect(window.location.hash).toBe("#top");
      expect((window.history.state as HelixHistoryState).route).toEqual({
        uiMode: "simple",
        view: "inbox",
      });
    } finally {
      window.history.replaceState(null, "", "/");
      sim = installSimulatedHistory(null);
    }
  });

  it("does not touch history while disabled (pairing gate) and seeds once enabled", async () => {
    render(h(NavigationHarness, { initialEnabled: false }));
    await act(async () => {});

    expect(sim.replaceCalls).toHaveLength(0);
    expect(sim.pushCalls).toHaveLength(0);

    await act(async () => {
      fireEvent.click(screen.getByText("enable-history"));
    });

    expect(sim.replaceCalls).toHaveLength(1);
    expect(sim.pushCalls).toHaveLength(0);
    expect((sim.entries[0] as HelixHistoryState).route).toEqual({
      uiMode: "simple",
      view: "chat",
      sessionId: "cap-1",
    });
  });

  it("suppresses consecutive duplicate route pushes and replaces initial null->id hydration", async () => {
    render(
      h(NavigationHarness, {
        initialRoute: { uiMode: "simple", view: "chat", sessionId: null },
      }),
    );
    await act(async () => {});

    expect(sim.replaceCalls).toHaveLength(1);
    expect(sim.pushCalls).toHaveLength(0);

    // Hydrate sessionId null -> cap-1: should replaceState, not pushState
    await act(async () => {
      fireEvent.click(screen.getByText("go-cap-1"));
    });
    expect(sim.replaceCalls).toHaveLength(2);
    expect(sim.pushCalls).toHaveLength(0);

    // Clicking go-cap-1 again is a duplicate: no push or replace
    await act(async () => {
      fireEvent.click(screen.getByText("go-cap-1"));
    });
    expect(sim.replaceCalls).toHaveLength(2);
    expect(sim.pushCalls).toHaveLength(0);

    // Switching to cap-2 (non-null -> different non-null) DOES pushState
    await act(async () => {
      fireEvent.click(screen.getByText("go-cap-2"));
    });
    expect(sim.pushCalls).toHaveLength(1);
    expect(sim.entries).toHaveLength(2);
  });

  it("handles Back and Forward across top-level routes with zero popstate loops", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByText("go-inbox"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("go-mc"));
    });

    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:mission_control",
    );
    expect(sim.pushCalls).toHaveLength(2);

    // Back -> Inbox
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("route-key").textContent).toBe("simple:inbox");
    expect(sim.pushCalls).toHaveLength(2);

    // Back -> Captain Chat
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:chat:cap-1",
    );
    expect(sim.pushCalls).toHaveLength(2);

    // Forward -> Inbox
    await act(async () => {
      sim.userForward();
    });
    expect(screen.getByTestId("route-key").textContent).toBe("simple:inbox");

    // Forward -> Mission Control
    await act(async () => {
      sim.userForward();
    });
    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:mission_control",
    );
    expect(sim.pushCalls).toHaveLength(2);
  });

  it("unwinds stacked overlays LIFO before navigating back to previous view", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    // Captain -> Inbox -> Open Drawer -> Open Settings Modal
    await act(async () => {
      fireEvent.click(screen.getByText("go-inbox"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("open-drawer"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("open-settings"));
    });

    expect(screen.getByTestId("route-key").textContent).toBe("simple:inbox");
    expect(screen.getByTestId("drawer-open").textContent).toBe("true");
    expect(screen.getByTestId("settings-open").textContent).toBe("true");
    expect(sim.entries).toHaveLength(4); // [cap-1, inbox, drawer, settings]

    // Back #1 closes Settings modal only
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("settings-open").textContent).toBe("false");
    expect(screen.getByTestId("drawer-open").textContent).toBe("true");
    expect(screen.getByTestId("route-key").textContent).toBe("simple:inbox");

    // Back #2 closes Drawer only
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("drawer-open").textContent).toBe("false");
    expect(screen.getByTestId("route-key").textContent).toBe("simple:inbox");

    // Back #3 returns to Captain Chat
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:chat:cap-1",
    );
  });

  it("unwinds transient overlay -> simpleOverlayStack -> top-level route hierarchically", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    // Captain -> SimpleOverlay depth 1 -> SimpleOverlay depth 2 -> Side Panel
    await act(async () => {
      fireEvent.click(screen.getByText("push-simple-overlay"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("push-simple-overlay"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("open-side-panel"));
    });

    expect(screen.getByTestId("simple-depth").textContent).toBe("2");
    expect(screen.getByTestId("side-panel-open").textContent).toBe("true");

    // Back #1 closes Side Panel
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("side-panel-open").textContent).toBe("false");
    expect(screen.getByTestId("simple-depth").textContent).toBe("2");

    // Back #2 trims SimpleOverlay 2 -> 1
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("simple-depth").textContent).toBe("1");

    // Back #3 trims SimpleOverlay 1 -> 0 (back to Captain)
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("simple-depth").textContent).toBe("0");
    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:chat:cap-1",
    );
  });

  it("reconciles programmatic X/backdrop overlay close via history.back() so user never needs double-Back", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    // Captain -> Inbox -> Open Needs Attention Drawer
    await act(async () => {
      fireEvent.click(screen.getByText("go-inbox"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("open-needs-attention"));
    });
    expect(sim.index).toBe(2);

    // User closes Needs Attention via X button (programmatic close)
    await act(async () => {
      fireEvent.click(screen.getByText("close-needs-attention"));
    });
    expect(sim.backCalls).toBe(1);
    expect(sim.index).toBe(1);

    // Flush the async popstate produced by programmatic history.back()
    await act(async () => {
      sim.flushProgrammaticPopStates();
    });
    expect(screen.getByTestId("route-key").textContent).toBe("simple:inbox");

    // Now a SINGLE user Back press returns straight to Captain Chat (no double-Back!)
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:chat:cap-1",
    );
  });

  it("reconciles closing an overlay + navigating to a new route in the same commit via replaceState", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    // Captain -> Open Needs Attention -> click "Open full Inbox" (closes drawer + navigates)
    await act(async () => {
      fireEvent.click(screen.getByText("open-needs-attention"));
    });
    expect(sim.entries).toHaveLength(2);
    expect(sim.backCalls).toBe(0);

    const replaceCountBefore = sim.replaceCalls.length;
    await act(async () => {
      fireEvent.click(screen.getByText("needs-attention-to-inbox"));
    });

    // Replaced the overlay entry with Inbox instead of back()+pushState()
    expect(sim.backCalls).toBe(0);
    expect(sim.replaceCalls.length).toBe(replaceCountBefore + 1);
    expect(sim.entries).toHaveLength(2);
    expect((sim.entries[1] as HelixHistoryState).route).toEqual({
      uiMode: "simple",
      view: "inbox",
    });

    // 1-tap Back goes straight back to Captain Chat
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:chat:cap-1",
    );
  });

  it("reconciles closing workstreams drawer + opening child-session overlay in same commit via replaceState", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByText("open-drawer"));
    });
    expect(sim.entries).toHaveLength(2);

    await act(async () => {
      fireEvent.click(screen.getByText("drawer-to-simple-overlay"));
    });
    expect(sim.backCalls).toBe(0);
    expect(sim.entries).toHaveLength(2);
    expect((sim.entries[1] as HelixHistoryState).kind).toBe("simple_overlay");
    expect((sim.entries[1] as HelixHistoryState).simpleOverlayDepth).toBe(1);

    // 1-tap Back returns straight to Captain
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("simple-depth").textContent).toBe("0");
  });

  it("unwinds multi-level simpleOverlayStack programmatically via history.go(-delta)", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByText("push-simple-overlay"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("push-simple-overlay"));
    });
    expect(sim.index).toBe(2);

    // Clicking backdrop / X clears depth 2 -> 0
    await act(async () => {
      fireEvent.click(screen.getByText("clear-simple-overlay"));
    });
    expect(sim.goCalls).toEqual([-2]);
    expect(sim.index).toBe(0);

    await act(async () => {
      sim.flushProgrammaticPopStates();
    });
    expect(screen.getByTestId("simple-depth").textContent).toBe("0");
    expect(screen.getByTestId("route-key").textContent).toBe(
      "simple:chat:cap-1",
    );
  });

  it("handles closing a lower overlay while upper overlay remains open via replaceState", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByText("open-needs-attention"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("open-settings"));
    });
    expect(sim.index).toBe(2);

    // Close lower overlay (needs-attention) while settings stays open
    await act(async () => {
      fireEvent.click(screen.getByText("close-needs-attention"));
    });

    // Should replaceState instead of popping settings
    expect(sim.backCalls).toBe(0);
    expect((sim.entries[sim.index] as HelixHistoryState).overlayIds).toEqual([
      "settings",
    ]);
  });

  it("handles swapping one overlay for another in the same commit via replaceState", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByText("open-needs-attention"));
    });
    expect(sim.entries).toHaveLength(2);

    await act(async () => {
      fireEvent.click(screen.getByText("swap-needs-attention-to-settings"));
    });
    expect(sim.backCalls).toBe(0);
    expect(sim.entries).toHaveLength(2);
    expect((sim.entries[1] as HelixHistoryState).overlayIds).toEqual([
      "settings",
    ]);
  });

  it("supports Advanced Mode project -> session -> side panel -> Back unwinding", async () => {
    render(
      h(NavigationHarness, {
        initialRoute: {
          uiMode: "advanced",
          view: "project",
          projectId: "proj-1",
        },
      }),
    );
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByText("go-adv-session-1"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("open-side-panel"));
    });

    // Back #1 closes side panel
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("side-panel-open").textContent).toBe("false");
    expect(screen.getByTestId("route-key").textContent).toBe(
      "advanced:session:sess-1",
    );

    // Back #2 returns to project detail
    await act(async () => {
      sim.userBack();
    });
    expect(screen.getByTestId("route-key").textContent).toBe(
      "advanced:project:proj-1",
    );
  });

  it("safely closes overlays when popstate lands on a non-Helix state", async () => {
    render(h(NavigationHarness));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByText("open-settings"));
    });
    expect(screen.getByTestId("settings-open").textContent).toBe("true");

    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    expect(screen.getByTestId("settings-open").textContent).toBe("false");
  });

  it("gracefully no-ops useHistoryOverlay when rendered outside BrowserHistoryProvider", () => {
    const onClose = vi.fn();
    render(
      h(ChildOverlayConsumer, {
        id: "standalone",
        open: true,
        onClose,
      }),
    );
    expect(screen.getByTestId("overlay-standalone")).toBeTruthy();
    expect(sim.pushCalls).toHaveLength(0);
  });

  it("does not throw if window.history.pushState/replaceState throws (e.g. restricted webview/Tauri)", async () => {
    window.history.pushState = () => {
      throw new DOMException("SecurityError");
    };
    window.history.replaceState = () => {
      throw new DOMException("SecurityError");
    };

    render(h(NavigationHarness));
    await act(async () => {
      fireEvent.click(screen.getByText("go-inbox"));
    });

    expect(screen.getByTestId("route-key").textContent).toBe("simple:inbox");
  });
});
