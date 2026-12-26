import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import IssuesPanel from "./IssuesPanel";
import * as api from "../../api";

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    ...actual,
    listIssues: vi.fn(),
    getIssue: vi.fn(),
    listSessionsForIssue: vi.fn(),
    getIssueViewState: vi.fn(),
    saveIssueViewState: vi.fn(),
    listIssueFilterPresets: vi.fn(),
    updateIssueState: vi.fn(),
    commentIssue: vi.fn(),
    startSessionFromIssue: vi.fn(),
    listSourceControlRateLimits: vi.fn(),
  };
});

const ADO_CAPS = {
  create: true,
  comment: true,
  setState: true,
  labels: true,
  workItemTypes: true,
  linkedPullRequests: true,
};

describe("IssuesPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listSourceControlRateLimits).mockResolvedValue([]);
    vi.mocked(api.getIssueViewState).mockResolvedValue(null);
    vi.mocked(api.saveIssueViewState).mockResolvedValue({
      scopeKey: "project:proj-1",
      filters: {} as never,
      activePresetId: null,
      updatedAt: "",
    });
    vi.mocked(api.listIssueFilterPresets).mockResolvedValue([]);
    vi.mocked(api.listSessionsForIssue).mockResolvedValue([]);
    vi.mocked(api.listIssues).mockResolvedValue({
      items: [
        {
          provider: "azure_devops",
          key: "1001",
          displayKey: "AB#1001",
          title: "Fix billing timeout",
          url: "https://dev.azure.com/myorg/MyProj/_workitems/edit/1001",
          state: "Active",
          stateCategory: "in_progress",
          workItemType: "Bug",
          author: { login: "jane@corp.com", displayName: "Jane Doe" },
          assignees: [],
          labels: [{ name: "backend" }],
          commentCount: 1,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
      ],
      hasMore: false,
      capabilities: ADO_CAPS,
    });
    vi.mocked(api.getIssue).mockResolvedValue({
      summary: {
        provider: "azure_devops",
        key: "1001",
        displayKey: "AB#1001",
        title: "Fix billing timeout",
        url: "https://dev.azure.com/myorg/MyProj/_workitems/edit/1001",
        state: "Active",
        stateCategory: "in_progress",
        workItemType: "Bug",
        author: { login: "jane@corp.com", displayName: "Jane Doe" },
        assignees: [],
        labels: [{ name: "backend" }],
        commentCount: 0,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
      body: "Repro steps for timeout",
      states: [
        { name: "New", category: "open" },
        { name: "Active", category: "in_progress" },
        { name: "Resolved", category: "closed" },
      ],
      comments: [],
      linkedPullRequests: [],
      capabilities: ADO_CAPS,
    });
    vi.mocked(api.startSessionFromIssue).mockResolvedValue({
      id: "sess-99",
      project_id: "proj-1",
      title: "AB#1001: Fix billing timeout",
      agent_connection_id: null,
      acp_session_id: null,
      created_at: "",
      updated_at: "",
    });
  });

  it("renders ADO work items, opens detail, and starts a session", async () => {
    const onSessionCreated = vi.fn();
    render(
      <IssuesPanel
        projectId="proj-1"
        binding={{
          projectId: "proj-1",
          provider: "azure_devops",
          host: "dev.azure.com",
          repoPath: "myorg/MyProj/my-repo",
          issueScope: "myorg/MyProj",
          defaultBranch: "main",
          autoDetected: true,
          enabled: true,
          updatedAt: "",
        }}
        onSessionCreated={onSessionCreated}
      />,
    );

    expect(await screen.findByText("Fix billing timeout")).toBeInTheDocument();
    expect(screen.getByText("AB#1001")).toBeInTheDocument();
    expect(screen.getByText("Bug")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Fix billing timeout"));
    expect(await screen.findByText("Repro steps for timeout")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Start Chat/i }));
    await waitFor(() => {
      expect(api.startSessionFromIssue).toHaveBeenCalledWith("proj-1", "1001", false);
      expect(onSessionCreated).toHaveBeenCalledWith("sess-99");
    });
  });

  it("renders markdown headings and comments in issue detail", async () => {
    vi.mocked(api.getIssue).mockResolvedValueOnce({
      summary: {
        provider: "github",
        key: "12",
        displayKey: "#12",
        title: "Render markdown",
        url: "https://github.com/acme/app/issues/12",
        state: "open",
        stateCategory: "open",
        author: { login: "octocat" },
        assignees: [],
        labels: [],
        commentCount: 1,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
      body: "<!-- hidden -->\n\n## Repro Steps\n\n- [x] Verified",
      states: [{ name: "open", category: "open" }],
      comments: [
        {
          id: "ic-1",
          author: { login: "alice" },
          body: "### Followup\n\nFixed in PR",
          createdAt: "2026-01-02T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
      ],
      linkedPullRequests: [],
      capabilities: ADO_CAPS,
    });

    render(<IssuesPanel projectId="proj-1" binding={null} />);
    fireEvent.click(await screen.findByText("Fix billing timeout"));

    expect(await screen.findByRole("heading", { level: 2, name: "Repro Steps" })).toBeInTheDocument();
    expect(screen.queryByText(/hidden/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Followup" })).toBeInTheDocument();
  });

  it("passes forceRefresh: true on manual Refresh in list and detail views and displays rate-limit status", async () => {
    vi.mocked(api.listSourceControlRateLimits).mockResolvedValue([
      {
        provider: "azure_devops",
        host: "dev.azure.com",
        resource: "rest",
        limit: 1000,
        remaining: 50,
        resetAt: null,
        isRateLimited: false,
        retryAfterSecs: null,
        updatedAt: new Date().toISOString(),
      },
    ]);

    render(
      <IssuesPanel
        projectId="proj-1"
        binding={{
          projectId: "proj-1",
          provider: "azure_devops",
          host: "dev.azure.com",
          repoPath: "myorg/MyProj/my-repo",
          issueScope: "myorg/MyProj",
          defaultBranch: "main",
          autoDetected: true,
          enabled: true,
          updatedAt: "",
        }}
      />,
    );

    expect(await screen.findByText("Fix billing timeout")).toBeInTheDocument();
    expect(api.listIssues).toHaveBeenCalledWith(
      "proj-1",
      expect.objectContaining({ state: "open" }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(/50\/1,000 remaining/i);

    fireEvent.click(screen.getByRole("button", { name: "Refresh issues" }));
    await waitFor(() => {
      expect(api.listIssues).toHaveBeenLastCalledWith(
        "proj-1",
        expect.objectContaining({ state: "open" }),
        true,
      );
    });

    fireEvent.click(screen.getByText("Fix billing timeout"));
    expect(await screen.findByText("Repro steps for timeout")).toBeInTheDocument();
    expect(api.getIssue).toHaveBeenCalledWith("proj-1", "1001");

    fireEvent.click(screen.getByRole("button", { name: "Refresh issue" }));
    await waitFor(() => {
      expect(api.getIssue).toHaveBeenLastCalledWith("proj-1", "1001", true);
    });
  });

  it("renders Send to Planner action on project issue rows and emits structured prefill", async () => {
    const onSendToPlanner = vi.fn();
    render(
      <IssuesPanel
        projectId="proj-1"
        projectName="Billing"
        binding={{
          projectId: "proj-1",
          provider: "azure_devops",
          host: "dev.azure.com",
          repoPath: "org/Billing/repo",
          issueScope: "org/Billing",
          defaultBranch: "main",
          autoDetected: true,
          enabled: true,
          updatedAt: "2026-01-01T00:00:00Z",
        }}
        onSendToPlanner={onSendToPlanner}
      />,
    );

    const planBtn = await screen.findByTestId(
      "project-issue-send-to-planner-1001",
    );
    expect(planBtn).toHaveAttribute("aria-label", "Send to Planner");
    fireEvent.click(planBtn);

    expect(onSendToPlanner).toHaveBeenCalledTimes(1);
    const payload = onSendToPlanner.mock.calls[0][0];
    expect(payload.projectId).toBe("proj-1");
    expect(payload.starterMode).toBe("spec");
    expect(payload.topic).toContain("AB#1001: Fix billing timeout");
  });
});
