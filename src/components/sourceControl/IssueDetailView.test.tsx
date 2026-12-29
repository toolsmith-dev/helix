import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import IssueDetailView from "./IssueDetailView";
import * as api from "../../api";
import {
  clearAllSessionDrafts,
  getSessionDraft,
} from "../../utils/sessionDrafts";

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    ...actual,
    getIssue: vi.fn(),
    listSessionsForIssue: vi.fn(),
    updateIssueState: vi.fn(),
    commentIssue: vi.fn(),
    startSessionFromIssue: vi.fn(),
    createQueuedTaskFromIssue: vi.fn(),
    getProjectTaskQueueConfig: vi.fn().mockResolvedValue(null),
    listAgentConnections: vi.fn().mockResolvedValue([]),
    listTeamPresets: vi.fn().mockResolvedValue([]),
    listWorkerNodes: vi.fn().mockResolvedValue([]),
    listSourceControlRateLimits: vi.fn(),
  };
});

const SAMPLE_DETAIL = {
  summary: {
    provider: "github" as const,
    key: "42",
    displayKey: "#42",
    title: "Fix retry loop in webhook dispatcher",
    url: "https://github.com/acme/helix/issues/42",
    state: "open",
    stateCategory: "open",
    workItemType: null,
    author: { login: "alice", displayName: "Alice" },
    assignees: [{ login: "bob", displayName: "Bob" }],
    labels: [{ name: "bug", color: "d73a4a" }],
    commentCount: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    isAssignedToViewer: true,
    isAuthoredByViewer: false,
    linkedSessionCount: 1,
  },
  body: "Webhook retries do not respect backoff.",
  states: [
    { name: "open", category: "open" },
    { name: "closed", category: "closed" },
  ],
  comments: [
    {
      id: "c-1",
      author: { login: "carol", displayName: "Carol" },
      body: "Confirmed on staging.",
      createdAt: "2026-01-02T01:00:00Z",
      updatedAt: "2026-01-02T01:00:00Z",
    },
  ],
  linkedPullRequests: [
    {
      number: 99,
      title: "Add exponential backoff",
      url: "https://github.com/acme/helix/pull/99",
      state: "open",
    },
  ],
  capabilities: {
    create: true,
    comment: true,
    setState: true,
    labels: true,
    workItemTypes: false,
    linkedPullRequests: true,
  },
};

describe("IssueDetailView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAllSessionDrafts();
    vi.mocked(api.listSourceControlRateLimits).mockResolvedValue([]);
    vi.mocked(api.getIssue).mockResolvedValue(SAMPLE_DETAIL);
    vi.mocked(api.listSessionsForIssue).mockResolvedValue([
      {
        id: "sess-existing",
        project_id: "proj-1",
        title: "#42: Existing investigation",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "",
        updated_at: "",
      },
    ]);
    vi.mocked(api.startSessionFromIssue).mockResolvedValue({
      id: "sess-new",
      project_id: "proj-1",
      title: "#42: Fix retry loop in webhook dispatcher",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "",
      updated_at: "",
    });
    vi.mocked(api.createQueuedTaskFromIssue).mockResolvedValue({
      id: "task-1",
      projectId: "proj-1",
      title: "Fix retry loop in webhook dispatcher",
      description: "",
      prompt: "",
      status: "queued",
      priority: 0,
      position: 0,
      executionMode: "prompt",
      configOptionsJson: "{}",
      useWorktree: true,
      attemptCount: 0,
      maxRetries: 1,
      createdAt: "",
      updatedAt: "",
    });
    vi.mocked(api.commentIssue).mockResolvedValue({
      id: "c-2",
      author: { login: "me" },
      body: "On it!",
      createdAt: "2026-01-03T00:00:00Z",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    vi.mocked(api.updateIssueState).mockResolvedValue(undefined);
  });

  it("starts a chat with create_worktree=false and pre-fills composer draft without auto-sending", async () => {
    const onSessionCreated = vi.fn();
    render(
      <IssueDetailView
        projectId="proj-1"
        projectName="Helix"
        issueKey="42"
        onSessionCreated={onSessionCreated}
      />,
    );

    expect(
      await screen.findByText("Fix retry loop in webhook dispatcher"),
    ).toBeInTheDocument();
    expect(document.querySelectorAll("select")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /Start Chat/i }));

    await waitFor(() => {
      expect(api.startSessionFromIssue).toHaveBeenCalledWith(
        "proj-1",
        "42",
        false,
      );
      expect(onSessionCreated).toHaveBeenCalledWith("sess-new");
    });

    const draft = getSessionDraft("sess-new");
    expect(draft).toContain("#42: Fix retry loop in webhook dispatcher");
    expect(draft).toContain("Webhook retries do not respect backoff.");
  });

  it("supports Queue Task, Comment, Transition State, clickable Linked PRs, and Linked Sessions", async () => {
    const onTaskQueued = vi.fn();
    const onOpenLinkedPr = vi.fn();
    const onSessionCreated = vi.fn();

    render(
      <IssueDetailView
        projectId="proj-1"
        projectName="Helix"
        issueKey="42"
        onTaskQueued={onTaskQueued}
        onOpenLinkedPr={onOpenLinkedPr}
        onSessionCreated={onSessionCreated}
      />,
    );

    expect(
      await screen.findByText("Webhook retries do not respect backoff."),
    ).toBeInTheDocument();

    // Linked PR is clickable
    fireEvent.click(screen.getByText(/PR #99/i));
    expect(onOpenLinkedPr).toHaveBeenCalledWith(
      expect.objectContaining({ number: 99, title: "Add exponential backoff" }),
      SAMPLE_DETAIL.summary,
    );

    // Linked session is clickable
    fireEvent.click(screen.getByText("#42: Existing investigation"));
    expect(onSessionCreated).toHaveBeenCalledWith("sess-existing");

    // Queue Task opens Queue Issue as Task modal and submits selected options
    fireEvent.click(screen.getByRole("button", { name: /Queue Task/i }));
    const dialog = await screen.findByRole("dialog", {
      name: "Queue Issue as Task",
    });
    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Queue Task"),
    );
    expect(confirmBtn).toBeTruthy();
    fireEvent.click(confirmBtn!);
    await waitFor(() => {
      expect(api.createQueuedTaskFromIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "proj-1",
          issueKey: "42",
          executionMode: "prompt",
          useWorktree: true,
        }),
      );
      expect(onTaskQueued).toHaveBeenCalledWith("task-1");
    });

    // Comment
    fireEvent.change(screen.getByPlaceholderText(/Write a comment/i), {
      target: { value: "Looking into this now" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/i }));
    await waitFor(() => {
      expect(api.commentIssue).toHaveBeenCalledWith(
        "proj-1",
        "42",
        "Looking into this now",
      );
    });
  });

  it("applies h-full height constraint when fullHeight is true and omits it by default", async () => {
    const { rerender } = render(
      <IssueDetailView
        projectId="proj-1"
        projectName="Helix"
        issueKey="42"
      />,
    );

    expect(
      await screen.findByText("Fix retry loop in webhook dispatcher"),
    ).toBeInTheDocument();

    expect(screen.getByTestId("issue-detail-root").className).not.toContain(
      "h-full",
    );

    rerender(
      <IssueDetailView
        fullHeight
        projectId="proj-1"
        projectName="Helix"
        issueKey="42"
      />,
    );

    const root = screen.getByTestId("issue-detail-root");
    expect(root.className).toContain("h-full");
    expect(root.className).toContain("flex-col");
    expect(root.className).toContain("min-h-0");

    const content = screen.getByTestId("issue-detail-content");
    expect(content.className).toContain("flex-1");
    expect(content.className).toContain("min-h-0");
    expect(content.className).toContain("overflow-y-auto");
  });

  it("renders Send to Planner button in detail header and includes full issue body", async () => {
    const onSendToPlanner = vi.fn();
    render(
      <IssueDetailView
        projectId="proj-1"
        projectName="Helix"
        issueScope="acme/helix"
        issueKey="42"
        onSendToPlanner={onSendToPlanner}
      />,
    );

    const planBtn = await screen.findByTestId(
      "issue-detail-send-to-planner-btn",
    );
    expect(planBtn).toHaveAttribute("aria-label", "Send to Planner");
    fireEvent.click(planBtn);

    expect(onSendToPlanner).toHaveBeenCalledTimes(1);
    const payload = onSendToPlanner.mock.calls[0][0];
    expect(payload.projectId).toBe("proj-1");
    expect(payload.starterMode).toBe("spec");
    expect(payload.topic).toContain("#42: Fix retry loop in webhook dispatcher");
    expect(payload.topic).toContain("acme/helix");
    expect(payload.topic).toContain("Webhook retries do not respect backoff.");
  });

  it("renders a dedicated top metadata/state bar above a full-width title and author row", async () => {
    render(
      <IssueDetailView
        fullHeight
        projectId="proj-1"
        projectName="Helix"
        issueKey="42"
      />,
    );

    const title = await screen.findByTestId("issue-detail-title");
    const metaBar = screen.getByTestId("issue-detail-meta-bar");
    const stateControl = screen.getByTestId("issue-detail-state-control");
    const authorRow = screen.getByTestId("issue-detail-author-row");

    // Top metadata bar wraps cleanly and holds the state dropdown
    expect(metaBar.className).toContain("flex-wrap");
    expect(metaBar.className).toContain("justify-between");
    expect(metaBar.contains(stateControl)).toBe(true);

    // Title and author row are outside the horizontal state-control bar and span full width
    expect(metaBar.contains(title)).toBe(false);
    expect(metaBar.contains(authorRow)).toBe(false);
    expect(title.className).toContain("w-full");
    expect(title.className).toContain("min-w-0");
    expect(title.className).toContain("break-words");

    expect(authorRow.className).toContain("flex-wrap");
    expect(authorRow.className).toContain("gap-x-2");
    expect(authorRow.className).toContain("gap-y-1");
    expect(authorRow.textContent).toContain("Opened by");
    expect(authorRow.textContent).toContain("Alice");
  });
});
