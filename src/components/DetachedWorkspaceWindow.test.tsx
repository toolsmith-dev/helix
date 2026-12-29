import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import DetachedWorkspaceWindow, {
  buildWorkspaceWindowDescriptor,
  parseDetachedWorkspaceParams,
} from "./DetachedWorkspaceWindow";

const apiMocks = vi.hoisted(() => ({
  getCustomThemes: vi.fn().mockResolvedValue([]),
  listAgentConnections: vi.fn().mockResolvedValue([]),
  listProjects: vi.fn().mockResolvedValue([]),
  listStandaloneSessions: vi.fn().mockResolvedValue([]),
  listSessionsForProject: vi.fn().mockResolvedValue([]),
  openSessionWindow: vi.fn().mockResolvedValue(undefined),
  openWorkspaceWindow: vi.fn().mockResolvedValue(undefined),
  reattachWorkspaceWindow: vi.fn().mockResolvedValue(undefined),
}));

const mockWindowState = vi.hoisted(() => ({
  minimize: vi.fn(),
  toggleMaximize: vi.fn(),
  close: vi.fn(),
  destroy: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    minimize: mockWindowState.minimize,
    toggleMaximize: mockWindowState.toggleMaximize,
    close: mockWindowState.close,
    destroy: mockWindowState.destroy,
    isMaximized: vi.fn(() => Promise.resolve(false)),
    onResized: vi.fn(() => Promise.resolve(() => {})),
  }),
}));

vi.mock("../api", () => apiMocks);
vi.mock("../backend", () => ({
  isTauriEnv: vi.fn(() => true),
  backendListen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("./MissionControlView", () => ({
  default: () => <div data-testid="mock-mission-control">Mission Control</div>,
}));
vi.mock("./UnifiedInboxView", () => ({
  default: () => <div data-testid="mock-inbox">Inbox</div>,
}));
vi.mock("./sourceControl/AllPullRequestsView", () => ({
  default: () => <div data-testid="mock-prs">Pull Requests</div>,
}));
vi.mock("./sourceControl/AllIssuesView", () => ({
  default: () => <div data-testid="mock-issues">Issues</div>,
}));
vi.mock("./sourceControl/PullRequestDetailView", () => ({
  default: () => <div data-testid="mock-pr-detail">PR Detail</div>,
}));
vi.mock("./sourceControl/IssueDetailView", () => ({
  default: () => <div data-testid="mock-issue-detail">Issue Detail</div>,
}));

describe("DetachedWorkspaceWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWindowState.close.mockReset().mockResolvedValue(undefined);
    mockWindowState.destroy.mockReset().mockResolvedValue(undefined);
  });

  it("parses and builds workspace window descriptors for all workspace kinds", () => {
    const mc = buildWorkspaceWindowDescriptor({ kind: "mission-control" });
    expect(mc.windowKey).toBe("mission-control");
    expect(mc.title).toBe("Mission Control");
    expect(
      parseDetachedWorkspaceParams(
        `?${new URLSearchParams(mc.queryParams).toString()}`,
      ),
    ).toEqual({
      kind: "mission-control",
      title: undefined,
      projectId: undefined,
      projectName: undefined,
      repoPath: undefined,
      prNumber: undefined,
      issueScope: undefined,
      issueKey: undefined,
    });

    const prDetail = buildWorkspaceWindowDescriptor({
      kind: "pr-detail",
      title: "#42 Fix tab menu",
      projectId: "p1",
      projectName: "Helix",
      prNumber: 42,
    });
    expect(prDetail.windowKey).toBe("pr-p1-42");
    expect(
      parseDetachedWorkspaceParams(
        `?${new URLSearchParams(prDetail.queryParams).toString()}`,
      ),
    ).toMatchObject({
      kind: "pr-detail",
      title: "#42 Fix tab menu",
      projectId: "p1",
      projectName: "Helix",
      prNumber: 42,
    });

    expect(parseDetachedWorkspaceParams("?detachedWorkspace=unknown")).toBeNull();
  });

  it("renders Mission Control in a detached window and docks back to main window", async () => {
    const user = userEvent.setup();
    render(
      <DetachedWorkspaceWindow
        workspace={{ kind: "mission-control", title: "Mission Control" }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("mock-mission-control")).toBeInTheDocument();
    });

    await user.click(
      screen.getByRole("button", { name: "Dock to main window" }),
    );
    expect(apiMocks.reattachWorkspaceWindow).toHaveBeenCalledWith(
      "mission-control",
      {
        detachedWorkspace: "mission-control",
        title: "Mission Control",
      },
    );
  });

  it("renders Inbox, Pull Requests, and Issues views in detached windows", async () => {
    const { rerender } = render(
      <DetachedWorkspaceWindow workspace={{ kind: "inbox" }} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("mock-inbox")).toBeInTheDocument();
    });

    rerender(<DetachedWorkspaceWindow workspace={{ kind: "pull-requests" }} />);
    await waitFor(() => {
      expect(screen.getByTestId("mock-prs")).toBeInTheDocument();
    });

    rerender(<DetachedWorkspaceWindow workspace={{ kind: "issues" }} />);
    await waitFor(() => {
      expect(screen.getByTestId("mock-issues")).toBeInTheDocument();
    });
  });

  it("falls back to destroy() when closing fails and still closes when dock IPC rejects", async () => {
    const user = userEvent.setup();
    const consoleErrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      apiMocks.reattachWorkspaceWindow.mockRejectedValueOnce(
        new Error("IPC unavailable"),
      );
      mockWindowState.close.mockRejectedValueOnce(new Error("close blocked"));

      render(
        <DetachedWorkspaceWindow
          workspace={{ kind: "inbox", title: "Inbox" }}
        />,
      );

      await waitFor(() => {
        expect(screen.getByTestId("mock-inbox")).toBeInTheDocument();
      });

      await user.click(
        screen.getByRole("button", { name: "Dock to main window" }),
      );

      await waitFor(() => {
        expect(mockWindowState.close).toHaveBeenCalledTimes(1);
        expect(mockWindowState.destroy).toHaveBeenCalledTimes(1);
      });
    } finally {
      consoleErrSpy.mockRestore();
    }
  });
});
