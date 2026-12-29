import { useLayoutEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import * as api from "../api";
import {
  clearAllCachedSessionMessages,
  clearCachedSessionMessages,
  setCachedSessionMessages,
} from "../utils/sessionMessagesCache";
import type { Message, Session } from "../types";
import { baseSession, resetSessionViewMocks } from "./sessionViewTestHelpers";

const activeBackendMock = { id: "local" };
type EventHandler = (event: { payload: unknown }) => void;
const eventListeners = new Map<string, Set<EventHandler>>();

function emitBackendEvent(eventName: string, payload: unknown) {
  const handlers = eventListeners.get(eventName);
  if (!handlers) return;
  for (const fn of Array.from(handlers)) {
    fn({ payload });
  }
}

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: () => activeBackendMock.id,
    getActiveRemoteBackend: () => null,
    backendListen: vi.fn(async (eventName: string, handler: EventHandler) => {
      let set = eventListeners.get(eventName);
      if (!set) {
        set = new Set();
        eventListeners.set(eventName, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    }),
  };
});

vi.mock("../api", async () => {
  const { createSessionViewApiMock } = await import("./sessionViewTestHelpers");
  return createSessionViewApiMock();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const workspaceCaptainSession: Session = {
  ...baseSession,
  id: "cap-workspace-1",
  project_id: null,
  title: "Workspace Captain",
  session_kind: "captain",
};

const projectCaptainSession: Session = {
  ...baseSession,
  id: "cap-project-1",
  project_id: "p1",
  title: "Captain · Helix",
  session_kind: "captain",
};

const childSession: Session = {
  ...baseSession,
  id: "child-1",
  parent_session_id: "cap-workspace-1",
  title: "Worker · Auth",
};

describe("SessionView loading gate & stale-while-revalidate message cache", () => {
  beforeEach(() => {
    activeBackendMock.id = "local";
    eventListeners.clear();
    resetSessionViewMocks(api, listen);
    vi.mocked(api.listMessagesForSession).mockReset().mockResolvedValue([]);
    vi.mocked(api.getSessionLiveState).mockReset().mockResolvedValue(null);
    clearAllCachedSessionMessages();
  });

  it("shows loading skeleton instead of Captain starter screen on cold load of an existing Captain session", async () => {
    const pendingFetch = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      pendingFetch.promise,
    );

    render(<SessionView session={workspaceCaptainSession} onBack={vi.fn()} />);

    // While initial fetch is pending, loading skeleton is shown and empty starter is NEVER shown
    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(screen.getByText("Loading conversation...")).toBeInTheDocument();
    expect(screen.queryByTestId("captain-empty-state")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Your workspace coordinator/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Run parallel bugfixes" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("composer-column").closest("[data-centered]"),
    ).toHaveAttribute("data-centered", "false");

    await act(async () => {
      pendingFetch.resolve([
        {
          id: "cap-m1",
          session_id: workspaceCaptainSession.id,
          role: "user",
          content: "Ship the mobile chat fix",
          created_at: "2026-12-29T00:00:01Z",
        },
        {
          id: "cap-m2",
          session_id: workspaceCaptainSession.id,
          role: "assistant",
          content: "Dispatched workstream on mobile layout.",
          created_at: "2026-12-29T00:00:02Z",
        },
      ]);
      await pendingFetch.promise;
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("messages-loading-state"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByText("Ship the mobile chat fix")).toBeInTheDocument();
    expect(
      screen.getByText("Dispatched workstream on mobile layout."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("captain-empty-state")).not.toBeInTheDocument();
  });

  it("shows loading skeleton instead of normal or read-only empty placeholders while cold loading", async () => {
    const pendingNormal = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      pendingNormal.promise,
    );

    const { unmount } = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(
      screen.queryByText("What would you like to work on?"),
    ).not.toBeInTheDocument();

    await act(async () => {
      pendingNormal.resolve([
        {
          id: "norm-m1",
          session_id: baseSession.id,
          role: "assistant",
          content: "Existing normal session reply",
          created_at: "2026-12-29T00:00:01Z",
        },
      ]);
      await pendingNormal.promise;
    });

    await waitFor(() => {
      expect(
        screen.getByText("Existing normal session reply"),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("messages-loading-state"),
    ).not.toBeInTheDocument();
    unmount();

    // Read-only child session also gates its empty placeholder behind load completion
    const pendingChild = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      pendingChild.promise,
    );

    render(<SessionView session={childSession} onBack={vi.fn()} />);

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(
      screen.queryByTestId("readonly-child-empty-state"),
    ).not.toBeInTheDocument();

    await act(async () => {
      pendingChild.resolve([]);
      await pendingChild.promise;
    });

    await waitFor(() => {
      expect(
        screen.getByTestId("readonly-child-empty-state"),
      ).toBeInTheDocument();
    });
  });

  it("shows loading state first, then cleanly reveals starter prompts for genuinely empty sessions", async () => {
    const pendingCaptain = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      pendingCaptain.promise,
    );

    const { unmount } = render(
      <SessionView
        session={projectCaptainSession}
        projectName="Helix"
        onBack={vi.fn()}
      />,
    );

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(screen.queryByTestId("captain-empty-state")).not.toBeInTheDocument();

    await act(async () => {
      pendingCaptain.resolve([]);
      await pendingCaptain.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("captain-empty-state")).toBeInTheDocument();
    });
    expect(
      within(screen.getByTestId("captain-empty-state")).getByText("Helix"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("composer-column").closest("[data-centered]"),
    ).toHaveAttribute("data-centered", "true");
    unmount();

    // Normal brand-new empty session
    const pendingNormal = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      pendingNormal.promise,
    );

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(
      screen.queryByText("What would you like to work on?"),
    ).not.toBeInTheDocument();

    await act(async () => {
      pendingNormal.resolve([]);
      await pendingNormal.promise;
    });

    await waitFor(() => {
      expect(
        screen.getByText("What would you like to work on?"),
      ).toBeInTheDocument();
    });
  });

  it("shows error state with Retry button on failed initial load instead of empty starter, and recovers on Retry", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockRejectedValueOnce(
      new Error("Network timeout on 4G"),
    );

    render(<SessionView session={workspaceCaptainSession} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByTestId("messages-load-error-state"),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Couldn't load conversation")).toBeInTheDocument();
    expect(screen.getByText("Network timeout on 4G")).toBeInTheDocument();
    expect(screen.queryByTestId("captain-empty-state")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Your workspace coordinator/i),
    ).not.toBeInTheDocument();

    const retryFetch = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      retryFetch.promise,
    );

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(
      screen.queryByTestId("messages-load-error-state"),
    ).not.toBeInTheDocument();

    await act(async () => {
      retryFetch.resolve([
        {
          id: "cap-recovered-1",
          session_id: workspaceCaptainSession.id,
          role: "assistant",
          content: "Recovered Captain history after retry.",
          created_at: "2026-12-29T00:05:00Z",
        },
      ]);
      await retryFetch.promise;
    });

    await waitFor(() => {
      expect(
        screen.getByText("Recovered Captain history after retry."),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("messages-loading-state"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("messages-load-error-state"),
    ).not.toBeInTheDocument();
  });

  it("renders cached messages immediately on tab-switch remount while revalidating in background, and isolates cache per backendId", async () => {
    const initialMessages: Message[] = [
      {
        id: "m1",
        session_id: workspaceCaptainSession.id,
        role: "user",
        content: "Check status of all open PRs",
        created_at: "2026-12-29T00:00:01Z",
      },
      {
        id: "m2",
        session_id: workspaceCaptainSession.id,
        role: "assistant",
        content: "3 PRs are ready for review.",
        created_at: "2026-12-29T00:00:02Z",
      },
    ];
    vi.mocked(api.listMessagesForSession).mockResolvedValueOnce(
      initialMessages,
    );

    const firstRender = render(
      <SessionView session={workspaceCaptainSession} onBack={vi.fn()} />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("3 PRs are ready for review."),
      ).toBeInTheDocument();
    });

    // Simulate switching away to Board / Inbox / PRs
    firstRender.unmount();

    // Switch back to Chat while background refresh is still in flight
    const backgroundRefresh = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      backgroundRefresh.promise,
    );

    const secondRender = render(
      <SessionView session={workspaceCaptainSession} onBack={vi.fn()} />,
    );

    // 0ms instant render from cache: zero empty flash, zero loading skeleton flash!
    expect(
      screen.getByText("Check status of all open PRs"),
    ).toBeInTheDocument();
    expect(screen.getByText("3 PRs are ready for review.")).toBeInTheDocument();
    expect(
      screen.queryByTestId("messages-loading-state"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("captain-empty-state")).not.toBeInTheDocument();

    // Background revalidation completes with a new message
    await act(async () => {
      backgroundRefresh.resolve([
        ...initialMessages,
        {
          id: "m3",
          session_id: workspaceCaptainSession.id,
          role: "assistant",
          content: "PR #340 just passed CI!",
          created_at: "2026-12-29T00:01:00Z",
        },
      ]);
      await backgroundRefresh.promise;
    });

    await waitFor(() => {
      expect(screen.getByText("PR #340 just passed CI!")).toBeInTheDocument();
    });
    secondRender.unmount();

    // Background revalidation failure preserves cached messages instead of showing error screen
    vi.mocked(api.listMessagesForSession).mockRejectedValueOnce(
      new Error("Temporary offline"),
    );
    const thirdRender = render(
      <SessionView session={workspaceCaptainSession} onBack={vi.fn()} />,
    );

    expect(screen.getByText("PR #340 just passed CI!")).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("PR #340 just passed CI!")).toBeInTheDocument();
    expect(
      screen.queryByTestId("messages-load-error-state"),
    ).not.toBeInTheDocument();
    thirdRender.unmount();

    // Switching backendId must NEVER reuse another backend's cache
    activeBackendMock.id = "remote-server-2";
    const remotePending = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      remotePending.promise,
    );

    const fourthRender = render(
      <SessionView session={workspaceCaptainSession} onBack={vi.fn()} />,
    );

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(
      screen.queryByText("PR #340 just passed CI!"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("captain-empty-state")).not.toBeInTheDocument();

    await act(async () => {
      remotePending.resolve([
        {
          id: "remote-m1",
          session_id: workspaceCaptainSession.id,
          role: "assistant",
          content: "Message from remote-server-2",
          created_at: "2026-12-29T00:02:00Z",
        },
      ]);
      await remotePending.promise;
    });

    await waitFor(() => {
      expect(
        screen.getByText("Message from remote-server-2"),
      ).toBeInTheDocument();
    });
    fourthRender.unmount();

    // Clearing cache for a deleted session forces a cold load
    clearCachedSessionMessages(workspaceCaptainSession.id);
    const afterDeletePending = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(
      afterDeletePending.promise,
    );

    render(<SessionView session={workspaceCaptainSession} onBack={vi.fn()} />);

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(
      screen.queryByText("Message from remote-server-2"),
    ).not.toBeInTheDocument();
  });

  it("handles switching session prop without unmounting cleanly with cache and loading gate", async () => {
    const sessionA: Session = {
      ...baseSession,
      id: "sess-a",
      title: "Session A",
    };
    const sessionB: Session = {
      ...baseSession,
      id: "sess-b",
      title: "Session B",
    };

    vi.mocked(api.listMessagesForSession).mockResolvedValueOnce([
      {
        id: "ma1",
        session_id: sessionA.id,
        role: "assistant",
        content: "History from Session A",
        created_at: "2026-12-29T00:00:01Z",
      },
    ]);

    const { rerender } = render(
      <SessionView session={sessionA} onBack={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByText("History from Session A")).toBeInTheDocument();
    });

    // Switch to uncached Session B while its fetch is pending
    const pendingB = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(pendingB.promise);

    rerender(<SessionView session={sessionB} onBack={vi.fn()} />);

    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();
    expect(
      screen.queryByText("What would you like to work on?"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("History from Session A"),
    ).not.toBeInTheDocument();

    // Switch back to cached Session A while refresh is pending: instant render!
    const refreshA = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(refreshA.promise);

    rerender(<SessionView session={sessionA} onBack={vi.fn()} />);

    expect(screen.getByText("History from Session A")).toBeInTheDocument();
    expect(
      screen.queryByTestId("messages-loading-state"),
    ).not.toBeInTheDocument();
  });

  it("never paints Session A messages under Session B header on the immediate commit frame before effects run", async () => {
    const sessionA: Session = {
      ...baseSession,
      id: "sess-frame-a",
      title: "Session Frame A",
    };
    const sessionB: Session = {
      ...baseSession,
      id: "sess-frame-b",
      title: "Session Frame B",
    };

    vi.mocked(api.listMessagesForSession).mockResolvedValueOnce([
      {
        id: "m-frame-a",
        session_id: sessionA.id,
        role: "assistant",
        content: "SECRET_FROM_SESSION_A",
        created_at: "2026-12-29T00:00:01Z",
      },
    ]);

    const observedFrames: Array<{
      sessionId: string;
      sawSessionAMessage: boolean;
      sawLoadingState: boolean;
    }> = [];

    function FrameObserver({ session }: { session: Session }) {
      // Runs synchronously on the DOM commit of the render BEFORE passive useEffect runs
      useLayoutEffect(() => {
        const text = document.body.textContent ?? "";
        observedFrames.push({
          sessionId: session.id,
          sawSessionAMessage: text.includes("SECRET_FROM_SESSION_A"),
          sawLoadingState: Boolean(
            document.querySelector('[data-testid="messages-loading-state"]'),
          ),
        });
      });
      return <SessionView session={session} onBack={vi.fn()} />;
    }

    const { rerender } = render(<FrameObserver session={sessionA} />);

    await waitFor(() => {
      expect(screen.getByText("SECRET_FROM_SESSION_A")).toBeInTheDocument();
    });

    observedFrames.length = 0;
    const pendingB = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(pendingB.promise);

    rerender(<FrameObserver session={sessionB} />);

    // Even on the VERY FIRST DOM commit frame for Session B (before useEffect resets state),
    // Session A's message must NEVER appear in the DOM and the loading state must render immediately.
    const sessionBFrames = observedFrames.filter(
      (f) => f.sessionId === sessionB.id,
    );
    expect(sessionBFrames.length).toBeGreaterThan(0);
    expect(sessionBFrames.every((f) => !f.sawSessionAMessage)).toBe(true);
    expect(sessionBFrames[0].sawLoadingState).toBe(true);
  });

  it("preserves active streaming-* output during background revalidation and coordinates syncRemoteTurnStart sequencing", async () => {
    const initialPersisted: Message[] = [
      {
        id: "m-persisted-1",
        session_id: baseSession.id,
        role: "user",
        content: "Run the deploy checks",
        created_at: "2026-12-29T00:00:01Z",
      },
    ];
    setCachedSessionMessages("local", baseSession.id, initialPersisted);

    const bgRevalidation = createDeferred<Message[]>();
    const remoteTurnFetch = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession)
      .mockReturnValueOnce(bgRevalidation.promise)
      .mockReturnValueOnce(remoteTurnFetch.promise);

    render(<SessionView session={baseSession} onBack={vi.fn()} />);

    // Wait for event listeners to attach
    await waitFor(() => {
      expect(eventListeners.has("prompt-update")).toBe(true);
    });

    // Cached message renders immediately while background revalidation is still pending
    expect(screen.getByText("Run the deploy checks")).toBeInTheDocument();

    // A live streaming delta arrives on the active session (triggers syncRemoteTurnStart + streaming-* tail)
    await act(async () => {
      emitBackendEvent("prompt-update", {
        session_id: baseSession.id,
        type: "delta",
        delta: "Streaming live deployment status...",
      });
    });

    await waitFor(() => {
      expect(
        screen.getByText("Streaming live deployment status..."),
      ).toBeInTheDocument();
    });

    // Now the newer syncRemoteTurnStart fetch resolves first with updated persisted history
    await act(async () => {
      remoteTurnFetch.resolve([
        ...initialPersisted,
        {
          id: "m-persisted-2",
          session_id: baseSession.id,
          role: "user",
          content: "Follow-up from remote device",
          created_at: "2026-12-29T00:00:10Z",
        },
      ]);
      await remoteTurnFetch.promise;
    });

    await waitFor(() => {
      expect(
        screen.getByText("Follow-up from remote device"),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByText("Streaming live deployment status..."),
    ).toBeInTheDocument();

    // Now the stale earlier background revalidation resolves with OLDER data —
    // must be ignored (must NOT overwrite newer syncRemoteTurnStart or wipe the streaming-* tail!)
    await act(async () => {
      bgRevalidation.resolve(initialPersisted);
      await bgRevalidation.promise;
    });

    expect(
      screen.getByText("Follow-up from remote device"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Streaming live deployment status..."),
    ).toBeInTheDocument();

    // Also verify ws-connected -> syncSessionState -> loadMessages({ preserveStreaming: true })
    // preserves the active streaming-* tail when it resolves directly!
    const wsSyncFetch = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession).mockReturnValueOnce(wsSyncFetch.promise);
    vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
      sessionId: baseSession.id,
      isRunning: true,
      startedAtMs: Date.now(),
      streamingText: "Streaming live deployment status...",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      pendingPermissions: [],
      subagents: [],
      compactions: [],
      consoleEntries: [],
      acpLogs: [],
    });

    await act(async () => {
      emitBackendEvent("ws-connected", {});
    });

    await act(async () => {
      wsSyncFetch.resolve([
        ...initialPersisted,
        {
          id: "m-persisted-2",
          session_id: baseSession.id,
          role: "user",
          content: "Follow-up from remote device",
          created_at: "2026-12-29T00:00:10Z",
        },
      ]);
      await wsSyncFetch.promise;
    });

    expect(
      screen.getByText("Follow-up from remote device"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Streaming live deployment status..."),
    ).toBeInTheDocument();
  });

  it("re-hydrates live state on successful Retry and ignores late retry error if ws-connected already recovered", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listMessagesForSession).mockRejectedValueOnce(
      new Error("Offline"),
    );

    const first = render(
      <SessionView session={baseSession} onBack={vi.fn()} />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("messages-load-error-state"),
      ).toBeInTheDocument();
    });

    // Retry succeeds and re-hydrates an active live streaming turn
    vi.mocked(api.listMessagesForSession).mockResolvedValueOnce([
      {
        id: "m-retry-1",
        session_id: baseSession.id,
        role: "user",
        content: "Keep working",
        created_at: "2026-12-29T00:00:01Z",
      },
    ]);
    vi.mocked(api.getSessionLiveState).mockResolvedValueOnce({
      sessionId: baseSession.id,
      isRunning: true,
      startedAtMs: Date.now(),
      streamingText: "Hydrated live output after retry",
      streamingThought: "",
      toolCalls: [],
      plan: [],
      pendingPermissions: [],
      subagents: [],
      compactions: [],
      consoleEntries: [],
      acpLogs: [],
    });

    await user.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.getByText("Keep working")).toBeInTheDocument();
      expect(
        screen.getByText("Hydrated live output after retry"),
      ).toBeInTheDocument();
    });
    first.unmount();

    // Concurrent ws-connected recovery before a slow Retry rejects must NOT revert status to error
    clearAllCachedSessionMessages();
    const sessionRace: Session = {
      ...baseSession,
      id: "sess-retry-race",
    };
    vi.mocked(api.listMessagesForSession).mockRejectedValueOnce(
      new Error("Initial failure"),
    );
    render(<SessionView session={sessionRace} onBack={vi.fn()} />);

    await waitFor(() => {
      expect(
        screen.getByTestId("messages-load-error-state"),
      ).toBeInTheDocument();
    });

    const slowRetry = createDeferred<Message[]>();
    const wsRecovery = createDeferred<Message[]>();
    vi.mocked(api.listMessagesForSession)
      .mockReturnValueOnce(slowRetry.promise)
      .mockReturnValueOnce(wsRecovery.promise);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByTestId("messages-loading-state")).toBeInTheDocument();

    // ws-connected syncs and resolves while slowRetry is still in flight
    await act(async () => {
      emitBackendEvent("ws-connected", {});
    });
    await act(async () => {
      wsRecovery.resolve([
        {
          id: "m-ws-recovered",
          session_id: sessionRace.id,
          role: "assistant",
          content: "Recovered via ws-connected",
          created_at: "2026-12-29T00:00:05Z",
        },
      ]);
      await wsRecovery.promise;
    });

    await waitFor(() => {
      expect(
        screen.getByText("Recovered via ws-connected"),
      ).toBeInTheDocument();
    });

    // Now the earlier slowRetry rejects — must NOT overwrite ready state with error UI!
    await act(async () => {
      slowRetry.reject(new Error("Stale retry timeout"));
      await slowRetry.promise.catch(() => {});
    });

    expect(
      screen.getByText("Recovered via ws-connected"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("messages-load-error-state"),
    ).not.toBeInTheDocument();
  });
});
