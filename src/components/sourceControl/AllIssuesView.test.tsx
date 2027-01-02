import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AllIssuesView from "./AllIssuesView";
import * as api from "../../api";
import type { CrossProjectIssuePage, Project } from "../../types";

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    ...actual,
    listAllIssues: vi.fn(),
    getIssue: vi.fn(),
    listSessionsForIssue: vi.fn(),
    getIssueViewState: vi.fn(),
    saveIssueViewState: vi.fn(),
    listIssueFilterPresets: vi.fn(),
    createIssueFilterPreset: vi.fn(),
    updateIssueFilterPreset: vi.fn(),
    deleteIssueFilterPreset: vi.fn(),
    startSessionFromIssue: vi.fn(),
    createQueuedTaskFromIssue: vi.fn(),
    listSourceControlRateLimits: vi.fn(),
  };
});

const PROJECTS: Project[] = [
  {
    id: "p-1",
    name: "Payments",
    description: "",
    instructions: "",
    working_dir: "C:\\payments",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "",
    updated_at: "",
  },
  {
    id: "p-2",
    name: "Docs",
    description: "",
    instructions: "",
    working_dir: "C:\\docs",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "",
    updated_at: "",
  },
];

const SAMPLE_PAGE: CrossProjectIssuePage = {
  items: [
    {
      projectId: "p-1",
      projectName: "Payments",
      repoPath: "acme/payments",
      issueScope: "acme/payments",
      host: "github.com",
      linkedSessionCount: 1,
      issue: {
        provider: "github",
        key: "101",
        displayKey: "#101",
        title: "Fix Stripe webhook retry",
        url: "https://github.com/acme/payments/issues/101",
        state: "open",
        stateCategory: "open",
        workItemType: null,
        author: { login: "alice", displayName: "Alice" },
        assignees: [{ login: "me", displayName: "Me" }],
        labels: [{ name: "bug", color: "d73a4a" }],
        commentCount: 3,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-05T00:00:00Z",
        isAssignedToViewer: true,
        isAuthoredByViewer: false,
        linkedSessionCount: 1,
      },
    },
    {
      projectId: "p-2",
      projectName: "Docs",
      repoPath: "org/Docs/repo",
      issueScope: "org/Docs",
      host: "dev.azure.com",
      linkedSessionCount: 0,
      issue: {
        provider: "azure_devops",
        key: "502",
        displayKey: "AB#502",
        title: "Update API onboarding guide",
        url: "https://dev.azure.com/org/Docs/_workitems/edit/502",
        state: "Active",
        stateCategory: "in_progress",
        workItemType: "Task",
        author: { login: "bob", displayName: "Bob" },
        assignees: [],
        labels: [{ name: "docs" }],
        commentCount: 0,
        createdAt: "2026-01-02T00:00:00Z",
        updatedAt: "2026-01-04T00:00:00Z",
        isAssignedToViewer: false,
        isAuthoredByViewer: false,
        linkedSessionCount: 0,
      },
    },
  ],
  errors: [],
  configuredProjectCount: 2,
  page: 1,
  hasMore: false,
  linkedProjects: [
    {
      projectId: "p-1",
      projectName: "Payments",
      provider: "github",
      host: "github.com",
      repoPath: "acme/payments",
      issueScope: "acme/payments",
      issueCount: 1,
      hasMore: false,
      capabilities: null,
    },
    {
      projectId: "p-2",
      projectName: "Docs",
      provider: "azure_devops",
      host: "dev.azure.com",
      repoPath: "org/Docs/repo",
      issueScope: "org/Docs",
      issueCount: 1,
      hasMore: false,
      capabilities: null,
    },
  ],
  unlinkedProjects: [],
};

describe("AllIssuesView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listSourceControlRateLimits).mockResolvedValue([]);
    vi.mocked(api.getIssueViewState).mockResolvedValue(null);
    vi.mocked(api.saveIssueViewState).mockResolvedValue({
      scopeKey: "inbox",
      filters: {} as never,
      activePresetId: null,
      updatedAt: "",
    });
    vi.mocked(api.listIssueFilterPresets).mockResolvedValue([]);
    vi.mocked(api.listAllIssues).mockResolvedValue(SAMPLE_PAGE);
    vi.mocked(api.listSessionsForIssue).mockResolvedValue([]);
    vi.mocked(api.getIssue).mockResolvedValue({
      summary: SAMPLE_PAGE.items[0].issue,
      body: "Stripe retry details",
      states: [{ name: "open", category: "open" }],
      comments: [],
      linkedPullRequests: [],
      capabilities: {
        create: true,
        comment: true,
        setState: true,
        labels: true,
        workItemTypes: false,
        linkedPullRequests: true,
      },
    });
  });

  it("renders cross-project issues, 5 Smart Triage Queues, and uses zero native selects", async () => {
    render(
      <AllIssuesView projects={PROJECTS} onOpenIssueTab={vi.fn()} />,
    );

    expect(
      await screen.findByText("Fix Stripe webhook retry"),
    ).toBeInTheDocument();
    expect(screen.getByText("Update API onboarding guide")).toBeInTheDocument();
    expect(document.querySelectorAll("select")).toHaveLength(0);

    // 5 Smart Triage Queue tabs
    expect(
      screen.getByRole("tab", { name: /Assigned to Me/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: /Unassigned/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: /In Progress/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /All Open/i })).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: /Closed \/ Done/i }),
    ).toBeInTheDocument();

    // Switch to Assigned to Me queue -> only #101 shown
    fireEvent.click(screen.getByRole("tab", { name: /Assigned to Me/i }));
    expect(screen.getByText("Fix Stripe webhook retry")).toBeInTheDocument();
    expect(
      screen.queryByText("Update API onboarding guide"),
    ).not.toBeInTheDocument();

    // Switch to Unassigned queue -> only AB#502 shown
    fireEvent.click(screen.getByRole("tab", { name: /Unassigned/i }));
    expect(screen.getByText("Update API onboarding guide")).toBeInTheDocument();
    expect(
      screen.queryByText("Fix Stripe webhook retry"),
    ).not.toBeInTheDocument();
  });

  it("honors initialProjectFilter from Mission Control Pick from Issues (project:<id> + All Open)", async () => {
    render(
      <AllIssuesView
        projects={PROJECTS}
        initialProjectFilter={{ projectId: "p-2", nonce: 1 }}
        onOpenIssueTab={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(api.listAllIssues).toHaveBeenCalledWith(
        expect.objectContaining({
          state: "open",
          projectIds: ["p-2"],
        }),
      );
    });

    expect(
      screen.getByRole("tab", { name: /All Open/i }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      await screen.findByText("Update API onboarding guide"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Fix Stripe webhook retry"),
    ).not.toBeInTheDocument();
  });

  it("supports keyboard shortcuts (j, Enter, r, /, Esc)", async () => {
    render(
      <AllIssuesView projects={PROJECTS} onOpenIssueTab={vi.fn()} />,
    );

    expect(
      await screen.findByText("Fix Stripe webhook retry"),
    ).toBeInTheDocument();
    // Flush the passive effect that installs the async-loaded rows' window
    // keydown listener before dispatching keyboard shortcuts.
    await act(async () => {});

    // Press 'j' to select first item, then 'Enter' to open preview
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "Enter" });

    expect(
      await screen.findByText("Stripe retry details"),
    ).toBeInTheDocument();

    // Press 'Esc' to close preview
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByText("Stripe retry details"),
      ).not.toBeInTheDocument();
    });

    // Press 'r' to force refresh
    fireEvent.keyDown(window, { key: "r" });
    await waitFor(() => {
      expect(api.listAllIssues).toHaveBeenCalledWith(
        expect.objectContaining({ state: "open" }),
        true,
      );
    });

    // Press '/' to focus search input
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(
      screen.getByPlaceholderText(/Search issues/i),
    );
  });

  it("constrains height and enables independent scrolling on both left list and right preview panes", async () => {
    render(
      <AllIssuesView projects={PROJECTS} onOpenIssueTab={vi.fn()} />,
    );

    const firstRow = await screen.findByTestId("issue-row-p-1-101");
    const listPane = screen.getByTestId("issues-list-pane");
    expect(listPane.className).toContain("min-h-0");
    expect(listPane.className).toContain("overflow-y-auto");

    // Open split-pane preview
    fireEvent.click(firstRow);
    expect(
      await screen.findByText("Stripe retry details"),
    ).toBeInTheDocument();

    const previewPane = screen.getByTestId("issues-preview-pane");
    expect(previewPane.className).toContain("min-h-0");
    expect(previewPane.className).toContain("overflow-hidden");

    const detailRoot = screen.getByTestId("issue-detail-root");
    expect(detailRoot.className).toContain("h-full");
    expect(detailRoot.className).toContain("min-h-0");

    const detailContent = screen.getByTestId("issue-detail-content");
    expect(detailContent.className).toContain("flex-1");
    expect(detailContent.className).toContain("min-h-0");
    expect(detailContent.className).toContain("overflow-y-auto");
  });

  it("compresses mobile (< md) header chrome with single-row scrollable queue tabs and collapsible filter controls", async () => {
    render(<AllIssuesView projects={PROJECTS} />);

    await screen.findByText("Fix Stripe webhook retry");

    const queueTablist = screen.getByRole("tablist", {
      name: "Issue triage queues",
    });
    expect(queueTablist.className).toContain("flex-nowrap");
    expect(queueTablist.className).toContain("overflow-x-auto");
    expect(queueTablist.className).toContain("md:flex-wrap");

    const toggleBtn = screen.getByTestId("issues-mobile-filters-toggle");
    const primaryFilterRow = screen.getByTestId("issues-primary-filter-row");
    expect(toggleBtn.className).toContain("md:hidden");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(primaryFilterRow.className).toContain("hidden");
    expect(primaryFilterRow.className).toContain("md:flex");

    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(primaryFilterRow.className).toContain("flex");
    expect(primaryFilterRow.className).not.toContain("hidden");
  });

  it("calls onSendToPlanner with structured prefill payload from issue row action", async () => {
    const onSendToPlanner = vi.fn();
    render(
      <AllIssuesView projects={PROJECTS} onSendToPlanner={onSendToPlanner} />,
    );

    const planBtn = await screen.findByTestId("issue-send-to-planner-p-1-101");
    expect(planBtn).toHaveAttribute("aria-label", "Send to Planner");
    fireEvent.click(planBtn);

    expect(onSendToPlanner).toHaveBeenCalledTimes(1);
    const payload = onSendToPlanner.mock.calls[0][0];
    expect(payload.projectId).toBe("p-1");
    expect(payload.starterMode).toBe("spec");
    expect(payload.requestId).toBeTruthy();
    expect(payload.topic).toContain("#101: Fix Stripe webhook retry");
    expect(payload.topic).toContain("acme/payments");
  });

  it("supports ArrowDown and ArrowUp navigation alongside j/k", async () => {
    render(<AllIssuesView projects={PROJECTS} onOpenIssueTab={vi.fn()} />);

    const firstRow = await screen.findByTestId("issue-row-p-1-101");
    const secondRow = screen.getByTestId("issue-row-p-2-502");
    // Flush the passive effect that installs the async-loaded rows' window
    // keydown listener before dispatching keyboard events.
    await act(async () => {});

    // ArrowDown selects first item, ArrowDown moves to second, ArrowUp returns to first
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(firstRow).toHaveClass("bg-primary/10");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(secondRow).toHaveClass("bg-primary/10");
    expect(firstRow).not.toHaveClass("bg-primary/10");
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(firstRow).toHaveClass("bg-primary/10");
    expect(secondRow).not.toHaveClass("bg-primary/10");
    fireEvent.keyDown(window, { key: "Enter" });

    expect(
      await screen.findByText("Stripe retry details"),
    ).toBeInTheDocument();
  });

  it.each([
    ["an array", []],
    ["null", null],
    ["an object without items", { configuredProjectCount: 2 }],
  ])(
    "renders an empty issues state without throwing when list_all_issues resolves to %s",
    async (_label, payload) => {
      vi.mocked(api.listAllIssues).mockResolvedValue(
        payload as unknown as CrossProjectIssuePage,
      );

      render(
        <AllIssuesView projects={PROJECTS} onOpenIssueTab={vi.fn()} />,
      );

      expect(
        await screen.findByText("No projects linked to Source Control"),
      ).toBeInTheDocument();
      expect(screen.getByTestId("issues-list-pane")).toBeInTheDocument();
    },
  );
});
