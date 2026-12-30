import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import InterruptedSessionsBanner from "./InterruptedSessionsBanner";
import type { InterruptedSessionInfo } from "../types";

const sampleSessions: InterruptedSessionInfo[] = [
  {
    sessionId: "sess-1",
    title: "Refactor auth middleware",
    projectId: "proj-1",
    projectName: "helix-acp",
    parentSessionId: "cap-1",
    sessionKind: "standard",
    worktreeBranch: "feat/auth-middleware",
    completionError: "Interrupted by app restart or crash",
    interruptedTurnCount: 1,
    lastInterruptedAt: "2026-12-30T10:00:00Z",
    updatedAt: "2026-12-30T10:00:00Z",
    crashLoopBlocked: false,
  },
  {
    sessionId: "sess-2",
    title: "Fix SQLite busy timeout",
    projectId: "proj-2",
    projectName: "cloud-workers",
    parentSessionId: "cap-1",
    sessionKind: "standard",
    worktreeBranch: "fix/sqlite-busy",
    completionError: "Interrupted by app restart or crash",
    interruptedTurnCount: 3,
    lastInterruptedAt: "2026-12-30T10:01:00Z",
    updatedAt: "2026-12-30T10:01:00Z",
    crashLoopBlocked: true,
  },
];

describe("InterruptedSessionsBanner", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders nothing when there are no interrupted sessions", () => {
    const { container } = render(
      <InterruptedSessionsBanner
        sessions={[]}
        onResume={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("resumes all interrupted sessions in one click", async () => {
    const onResume = vi.fn().mockResolvedValue({
      resumedCount: 2,
      queuedCount: 0,
      skippedCount: 0,
      items: [],
    });
    const onDismiss = vi.fn().mockResolvedValue(2);

    render(
      <InterruptedSessionsBanner
        sessions={sampleSessions}
        onResume={onResume}
        onDismiss={onDismiss}
      />,
    );

    expect(
      screen.getByText("2 sessions were interrupted by a restart"),
    ).toBeTruthy();
    expect(screen.getByTestId("interrupted-crash-loop-summary")).toBeTruthy();

    fireEvent.click(screen.getByTestId("interrupted-resume-button"));
    await waitFor(() => {
      expect(onResume).toHaveBeenCalledTimes(1);
    });
    // Undefined signals "resume all interrupted sessions"
    expect(onResume).toHaveBeenCalledWith(undefined);
  });

  it("supports selective resume, per-row actions, and opening a session", async () => {
    const onResume = vi.fn().mockResolvedValue({
      resumedCount: 1,
      queuedCount: 0,
      skippedCount: 0,
      items: [],
    });
    const onDismiss = vi.fn().mockResolvedValue(1);
    const onOpenSession = vi.fn();

    render(
      <InterruptedSessionsBanner
        sessions={sampleSessions}
        onResume={onResume}
        onDismiss={onDismiss}
        onOpenSession={onOpenSession}
      />,
    );

    // Expand session picker
    fireEvent.click(screen.getByTestId("interrupted-toggle-details"));
    expect(screen.getByTestId("interrupted-sessions-list")).toBeTruthy();
    expect(screen.getByTestId("interrupted-crash-loop-badge-sess-2")).toBeTruthy();

    // Uncheck sess-2 so only sess-1 is selected
    fireEvent.click(screen.getByTestId("interrupted-select-sess-2"));
    expect(screen.getByTestId("interrupted-resume-button").textContent).toContain(
      "Resume selected (1)",
    );

    fireEvent.click(screen.getByTestId("interrupted-resume-button"));
    await waitFor(() => {
      expect(onResume).toHaveBeenCalledWith(["sess-1"]);
    });

    // Per-row dismiss button targets only sess-2
    fireEvent.click(screen.getByTestId("interrupted-dismiss-one-sess-2"));
    await waitFor(() => {
      expect(onDismiss).toHaveBeenCalledWith(["sess-2"]);
    });

    // Clicking session title opens that session
    fireEvent.click(screen.getByText("Refactor auth middleware"));
    expect(onOpenSession).toHaveBeenCalledWith("sess-1", "proj-1");
  });

  it("dismisses all sessions and surfaces inline errors on failure", async () => {
    const onResume = vi.fn().mockRejectedValue(new Error("Agent offline"));
    const onDismiss = vi.fn().mockResolvedValue(1);

    render(
      <InterruptedSessionsBanner
        sessions={[sampleSessions[0]]}
        onResume={onResume}
        onDismiss={onDismiss}
      />,
    );

    expect(
      screen.getByText("1 session was interrupted by a restart"),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId("interrupted-resume-button"));
    await waitFor(() => {
      expect(screen.getByTestId("interrupted-banner-error").textContent).toContain(
        "Agent offline",
      );
    });

    fireEvent.click(screen.getByTestId("interrupted-dismiss-button"));
    await waitFor(() => {
      expect(onDismiss).toHaveBeenCalledWith(undefined);
    });
  });
});
