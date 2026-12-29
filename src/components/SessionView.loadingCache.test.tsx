import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import * as api from "../api";
import {
  clearAllCachedSessionMessages,
  clearCachedSessionMessages,
} from "../utils/sessionMessagesCache";
import type { Message, Session } from "../types";
import { baseSession, resetSessionViewMocks } from "./sessionViewTestHelpers";

const activeBackendMock = { id: "local" };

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
    resetSessionViewMocks(api, listen);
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
});
