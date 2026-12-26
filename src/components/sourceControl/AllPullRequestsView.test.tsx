import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import AllPullRequestsView from "./AllPullRequestsView";
import * as api from "../../api";
import type { PrFilterPreset, PrViewState, Project } from "../../types";

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    ...actual,
    listAllPullRequests: vi.fn(),
    listPullRequests: vi.fn(),
    getPullRequest: vi.fn(),
    getPullRequestDiff: vi.fn(),
    listSessionsForPullRequest: vi.fn(),
    getProjectGitBranches: vi.fn(),
    createPullRequest: vi.fn(),
    detectProjectSourceControl: vi.fn(),
    updateProjectSourceControl: vi.fn(),
    getPrViewState: vi.fn(),
    savePrViewState: vi.fn(),
    listPrFilterPresets: vi.fn(),
    createPrFilterPreset: vi.fn(),
    updatePrFilterPreset: vi.fn(),
    deletePrFilterPreset: vi.fn(),
    listSourceControlRateLimits: vi.fn(),
  };
});

const PROJECTS: Project[] = [
  {
    id: "p-gh",
    name: "Alpha GH",
    description: "",
    instructions: "",
    working_dir: "C:/dev/alpha",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "",
    updated_at: "",
  },
  {
    id: "p-ado",
    name: "Beta ADO",
    description: "",
    instructions: "",
    working_dir: "C:/dev/beta",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "",
    updated_at: "",
  },
  {
    id: "p-unlinked",
    name: "Gamma Local",
    description: "",
    instructions: "",
    working_dir: "C:/dev/gamma",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "",
    updated_at: "",
  },
];

describe("AllPullRequestsView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listSourceControlRateLimits).mockResolvedValue([]);
    vi.mocked(api.getPrViewState).mockResolvedValue(null);
    vi.mocked(api.listPrFilterPresets).mockResolvedValue([]);
    vi.mocked(api.savePrViewState).mockImplementation(
      async (scopeKey, filters, activePresetId = null): Promise<PrViewState> => ({
        scopeKey,
        filters,
        activePresetId,
        updatedAt: "2026-12-20T12:00:00Z",
      }),
    );
    vi.mocked(api.listSessionsForPullRequest).mockResolvedValue([]);
    vi.mocked(api.getProjectGitBranches).mockResolvedValue({
      currentBranch: "feat/new-pr",
      defaultBranch: "main",
      branches: ["feat/new-pr", "main"],
    });
    vi.mocked(api.listAllPullRequests).mockResolvedValue({
      configuredProjectCount: 2,
      linkedProjects: [
        {
          projectId: "p-gh",
          projectName: "Alpha GH",
          provider: "github",
          host: "github.com",
          repoPath: "acme/alpha",
          defaultBranch: "main",
          prCount: 2,
          hasMore: true,
          nextCursor: "cursor-page-2",
          totalCount: 5,
        },
        {
          projectId: "p-ado",
          projectName: "Beta ADO",
          provider: "azure_devops",
          host: "dev.azure.com",
          repoPath: "myorg/myproj/beta",
          defaultBranch: "main",
          prCount: 1,
          hasMore: false,
        },
      ],
      unlinkedProjects: [
        {
          projectId: "p-unlinked",
          projectName: "Gamma Local",
          workingDir: "C:/dev/gamma",
        },
      ],
      items: [
        {
          projectId: "p-gh",
          projectName: "Alpha GH",
          repoPath: "acme/alpha",
          host: "github.com",
          linkedSessionCount: 2,
          pr: {
            provider: "github",
            number: 12,
            title: "GitHub Feature",
            url: "https://github.com/acme/alpha/pull/12",
            state: "open",
            isDraft: false,
            headBranch: "feat/gh",
            baseBranch: "main",
            author: { login: "octocat" },
            labels: [{ name: "frontend", color: "#3b82f6" }],
            checksState: "passing",
            checksPassingCount: 4,
            checksFailingCount: 0,
            checksPendingCount: 0,
            reviewDecision: "approved",
            mergeable: true,
            mergeStateStatus: "clean",
            unresolvedThreadCount: 0,
            isAuthoredByViewer: true,
            isReviewRequested: false,
            additions: 120,
            deletions: 15,
            changedFiles: 4,
            createdAt: "2026-12-19T10:00:00Z",
            updatedAt: "2026-12-20T10:00:00Z",
          },
        },
        {
          projectId: "p-gh",
          projectName: "Alpha GH",
          repoPath: "acme/alpha",
          host: "github.com",
          pr: {
            provider: "github",
            number: 15,
            title: "Urgent Review Needed",
            url: "https://github.com/acme/alpha/pull/15",
            state: "open",
            isDraft: false,
            headBranch: "fix/urgent",
            baseBranch: "main",
            author: { login: "bob" },
            labels: [{ name: "bug", color: "#ef4444" }],
            checksState: "failing",
            checksPassingCount: 2,
            checksFailingCount: 1,
            checksPendingCount: 0,
            reviewDecision: "pending",
            mergeable: false,
            mergeStateStatus: "dirty",
            unresolvedThreadCount: 2,
            isAuthoredByViewer: false,
            isReviewRequested: true,
            createdAt: "2026-12-19T11:00:00Z",
            updatedAt: "2026-12-20T11:00:00Z",
          },
        },
        {
          projectId: "p-ado",
          projectName: "Beta ADO",
          repoPath: "myorg/myproj/beta",
          host: "dev.azure.com",
          pr: {
            provider: "azure_devops",
            number: 44,
            title: "ADO Hotfix",
            url: "https://dev.azure.com/myorg/myproj/_git/beta/pullrequest/44",
            state: "open",
            isDraft: true,
            headBranch: "fix/ado",
            baseBranch: "main",
            author: { login: "dev@corp.com", displayName: "Dev User" },
            labels: [],
            createdAt: "2026-12-20T10:00:00Z",
            updatedAt: "2026-12-20T12:00:00Z",
          },
        },
      ],
      errors: [
        {
          projectId: "p-err",
          projectName: "Broken Repo",
          provider: "github",
          repoPath: "acme/broken",
          message: "Bad credentials",
        },
      ],
    });

    vi.mocked(api.getPullRequest).mockResolvedValue({
      summary: {
        provider: "github",
        number: 12,
        title: "GitHub Feature",
        url: "https://github.com/acme/alpha/pull/12",
        state: "open",
        isDraft: false,
        headBranch: "feat/gh",
        baseBranch: "main",
        author: { login: "octocat" },
        labels: [],
        createdAt: "2026-12-19T10:00:00Z",
        updatedAt: "2026-12-20T10:00:00Z",
      },
      body: "## Summary\n\nCombined view preview",
      reviewers: [],
      checks: [],
      comments: [],
      capabilities: {
        create: true,
        comment: true,
        review: true,
        merge: true,
        diff: true,
        checks: true,
        draft: true,
        resolveThreads: true,
      },
    });
  });

  it("renders combined GitHub and ADO PRs, triage groups, multi-signal badges, partial error banner, previews inline, and opens in tab", async () => {
    const onOpenPullRequestTab = vi.fn();
    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={onOpenPullRequestTab}
      />,
    );

    expect(await screen.findByText("GitHub Feature")).toBeInTheDocument();
    expect(screen.getByText("Urgent Review Needed")).toBeInTheDocument();
    expect(screen.getByText("ADO Hotfix")).toBeInTheDocument();
    expect(screen.getByText("2 sessions")).toBeInTheDocument();
    expect(screen.getByText("Conflicts")).toBeInTheDocument();
    // CI status is shown once via the concise right-aligned checks indicator (no duplicate CI pill)
    expect(screen.queryByText("CI failing (1/3)")).not.toBeInTheDocument();
    expect(
      screen.getAllByTitle("1 of 3 checks failing (2 passing)").length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("2 unresolved")).toBeInTheDocument();
    expect(screen.getByText(/Some projects could not load pull requests/i)).toBeInTheDocument();
    expect(screen.getByText(/Broken Repo/)).toBeInTheDocument();

    // Clicking a row opens the split preview pane
    fireEvent.click(screen.getByText("GitHub Feature"));
    expect(
      await screen.findByRole("heading", { level: 2, name: "Summary" }),
    ).toBeInTheDocument();

    // Clicking "Open in Tab" inside preview delegates to workspace tab bar
    fireEvent.click(screen.getByRole("button", { name: /^Open in Tab$/i }));
    expect(onOpenPullRequestTab).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p-gh",
        projectName: "Alpha GH",
        pr: expect.objectContaining({ number: 12 }),
      }),
    );
  });

  it("filters PRs via smart triage queue tabs, search, and multi-facet filters", async () => {
    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    await screen.findByText("GitHub Feature");

    // Ready to Merge queue shows only approved clean PR #12
    fireEvent.click(screen.getByRole("tab", { name: /Ready to Merge/i }));
    expect(screen.getByText("GitHub Feature")).toBeInTheDocument();
    expect(screen.queryByText("Urgent Review Needed")).not.toBeInTheDocument();
    expect(screen.queryByText("ADO Hotfix")).not.toBeInTheDocument();

    // Needs Action queue shows PR #15 (review requested)
    fireEvent.click(screen.getByRole("tab", { name: /Needs Action/i }));
    expect(screen.getByText("Urgent Review Needed")).toBeInTheDocument();
    expect(screen.queryByText("GitHub Feature")).not.toBeInTheDocument();

    // Clear filters restores all items
    fireEvent.click(screen.getByRole("button", { name: /Clear filters/i }));
    expect(screen.getByText("GitHub Feature")).toBeInTheDocument();
    expect(screen.getByText("ADO Hotfix")).toBeInTheDocument();

    // Search filters by label or branch and can be cleared
    const searchInput = screen.getByLabelText("Search pull requests");
    fireEvent.change(searchInput, { target: { value: "frontend" } });
    expect(screen.getByText("GitHub Feature")).toBeInTheDocument();
    expect(screen.queryByText("ADO Hotfix")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("ADO Hotfix")).toBeInTheDocument();
  });

  it("links unlinked projects via LinkRepositoryModal and loads more paginated PRs", async () => {
    vi.mocked(api.updateProjectSourceControl).mockResolvedValue({
      projectId: "p-unlinked",
      provider: "github",
      host: "github.com",
      repoPath: "acme/gamma",
      issueScope: "acme/gamma",
      defaultBranch: "main",
      autoDetected: false,
      enabled: true,
      updatedAt: "",
    });
    vi.mocked(api.listPullRequests).mockResolvedValue({
      items: [
        {
          provider: "github",
          number: 99,
          title: "Paginated Page 2 PR",
          url: "https://github.com/acme/alpha/pull/99",
          state: "open",
          isDraft: false,
          headBranch: "feat/p2",
          baseBranch: "main",
          author: { login: "alice" },
          labels: [],
          createdAt: "2026-12-18T10:00:00Z",
          updatedAt: "2026-12-18T12:00:00Z",
        },
      ],
      hasMore: false,
      nextCursor: null,
      capabilities: {
        create: true,
        comment: true,
        review: true,
        merge: true,
        diff: true,
        checks: true,
        draft: true,
      },
    });

    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    await screen.findByText("GitHub Feature");

    // Load more uses cursor pagination
    fireEvent.click(screen.getByRole("button", { name: /Load more/i }));
    await waitFor(() => {
      expect(api.listPullRequests).toHaveBeenCalledWith(
        "p-gh",
        expect.objectContaining({
          cursor: "cursor-page-2",
          page: 2,
        }),
      );
    });
    expect(await screen.findByText("Paginated Page 2 PR")).toBeInTheDocument();

    // Unlinked projects are collapsed into the single Link Repo dropdown instead of inline filter badges
    expect(
      screen.queryByRole("button", { name: /Link Gamma Local/i }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Link repository" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Gamma Local/i }));
    expect(
      screen.getByRole("dialog", { name: /Link repository for Gamma Local/i }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Repository path"), {
      target: { value: "acme/gamma" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Repository/i }));
    await waitFor(() => {
      expect(api.updateProjectSourceControl).toHaveBeenCalledWith(
        "p-unlinked",
        "github",
        "github.com",
        "acme/gamma",
        "acme/gamma",
        "main",
        true,
      );
    });
  });

  it("supports keyboard navigation (j, o, /, Escape) while ignoring input focus", async () => {
    const onOpenPullRequestTab = vi.fn();
    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={onOpenPullRequestTab}
      />,
    );

    await screen.findByText("Urgent Review Needed");

    // Pressing j selects the first triage item (PR #15 in Action Required) and opens preview
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => {
      expect(api.getPullRequest).toHaveBeenCalledWith("p-gh", 15);
    });

    // Pressing o opens the selected PR in a tab
    fireEvent.keyDown(window, { key: "o" });
    expect(onOpenPullRequestTab).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p-gh",
        pr: expect.objectContaining({ number: 15 }),
      }),
    );

    // Pressing / focuses search input
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(screen.getByLabelText("Search pull requests"));

    // Pressing Escape while unfocused closes preview
    (document.activeElement as HTMLElement)?.blur();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("button", { name: /Close Preview/i })).not.toBeInTheDocument();
  });

  it("derives org/project issueScope when linking an Azure DevOps repo with spaces in LinkRepositoryModal", async () => {
    vi.mocked(api.updateProjectSourceControl).mockResolvedValue({
      projectId: "p-unlinked",
      provider: "azure_devops",
      host: "dev.azure.com",
      repoPath: "timmysoft/Test Helix Integrations/Test Helix Integrations",
      issueScope: "timmysoft/Test Helix Integrations",
      defaultBranch: "main",
      autoDetected: false,
      enabled: true,
      updatedAt: "",
    });

    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );
    await screen.findByText("ADO Hotfix");

    fireEvent.click(screen.getByRole("button", { name: "Link repository" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Gamma Local/i }));
    expect(
      screen.getByRole("dialog", { name: /Link repository for Gamma Local/i }),
    ).toBeInTheDocument();

    // Switch provider to Azure DevOps via SearchableConfigSelect
    fireEvent.click(screen.getByLabelText("Repository provider"));
    fireEvent.click(await screen.findByRole("option", { name: /Azure DevOps/i }));

    const hostInput = screen.getByLabelText("Repository host") as HTMLInputElement;
    expect(hostInput.value).toBe("dev.azure.com");

    fireEvent.change(screen.getByLabelText("Repository path"), {
      target: { value: "timmysoft/Test Helix Integrations/Test Helix Integrations" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Repository/i }));

    await waitFor(() => {
      expect(api.updateProjectSourceControl).toHaveBeenCalledWith(
        "p-unlinked",
        "azure_devops",
        "dev.azure.com",
        "timmysoft/Test Helix Integrations/Test Helix Integrations",
        "timmysoft/Test Helix Integrations",
        "main",
        true,
      );
    });
  });

  it("hydrates saved view state before initial PR fetch, falls back deleted projectFilter, preserves restored author/label choices, and shows filter badge", async () => {
    let resolveViewState!: (value: PrViewState | null) => void;
    const viewStatePromise = new Promise<PrViewState | null>((resolve) => {
      resolveViewState = resolve;
    });
    vi.mocked(api.getPrViewState).mockReturnValueOnce(viewStatePromise);

    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    // Must not fetch PRs before preferences finish hydrating
    expect(api.getPrViewState).toHaveBeenCalledWith("inbox");
    expect(api.listPrFilterPresets).toHaveBeenCalledTimes(1);
    expect(api.listAllPullRequests).not.toHaveBeenCalled();

    resolveViewState({
      scopeKey: "inbox",
      activePresetId: null,
      updatedAt: "2026-12-20T12:00:00Z",
      filters: {
        queue: "all",
        stateFilter: "closed",
        projectFilter: "p-deleted-project",
        providerFilter: "github",
        ciFilter: "all",
        reviewFilter: "all",
        authorFilter: "ghost-author",
        labelFilter: "ghost-label",
        search: "",
        sortMode: "newest",
        groupMode: "flat",
        density: "compact",
      },
    });

    // Initial fetch uses hydrated stateFilter & providerFilter, with deleted projectFilter fallen back to "all" (undefined)
    await waitFor(() => {
      expect(api.listAllPullRequests).toHaveBeenCalledTimes(1);
      expect(api.listAllPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          state: "closed",
          provider: "github",
          projectIds: undefined,
        }),
      );
    });

    // Filters badge reflects restored secondary facets: stateFilter (closed) + provider (github) + author + label = 4
    const filtersBtn = screen.getByRole("button", { name: /^Filters/i });
    expect(filtersBtn).toHaveTextContent("4");

    // Expand filters and confirm restored author & label appear in SearchableConfigSelect even though absent from loaded PRs
    fireEvent.click(filtersBtn);
    expect(screen.getByLabelText("Author filter")).toHaveTextContent("ghost-author");
    expect(screen.getByLabelText("Label filter")).toHaveTextContent("ghost-label");
    expect(screen.getByLabelText("Combined PR project filter")).toHaveTextContent("All projects");
  });

  it("debounces auto-save on filter changes and flushes pending saves on unmount", async () => {
    const { unmount } = render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    await screen.findByText("GitHub Feature");
    // No redundant save on initial hydration
    expect(api.savePrViewState).not.toHaveBeenCalled();

    // Change search filter -> triggers debounced save
    const searchInput = screen.getByLabelText("Search pull requests");
    fireEvent.change(searchInput, { target: { value: "urgent" } });
    expect(api.savePrViewState).not.toHaveBeenCalled();

    await waitFor(
      () => {
        expect(api.savePrViewState).toHaveBeenCalledWith(
          "inbox",
          expect.objectContaining({ search: "urgent" }),
          null,
        );
      },
      { timeout: 1500 },
    );

    vi.mocked(api.savePrViewState).mockClear();

    // Change search again and immediately unmount before 300ms -> pending save flushes on unmount
    fireEvent.change(searchInput, { target: { value: "flushed-on-unmount" } });
    expect(api.savePrViewState).not.toHaveBeenCalled();
    unmount();

    expect(api.savePrViewState).toHaveBeenCalledWith(
      "inbox",
      expect.objectContaining({ search: "flushed-on-unmount" }),
      null,
    );
  });

  it("Clear filters resets filters, queue, state, search, and active preset while preserving sort, group, and density", async () => {
    const preset: PrFilterPreset = {
      id: "preset-1",
      name: "My Compact Triage",
      filters: {
        queue: "needs_action",
        stateFilter: "all",
        projectFilter: "p-gh",
        providerFilter: "github",
        ciFilter: "failing",
        reviewFilter: "pending",
        authorFilter: "bob",
        labelFilter: "bug",
        search: "urgent",
        sortMode: "newest",
        groupMode: "project",
        density: "compact",
      },
      createdAt: "2026-12-20T10:00:00Z",
      updatedAt: "2026-12-20T10:00:00Z",
    };

    vi.mocked(api.listPrFilterPresets).mockResolvedValue([preset]);
    vi.mocked(api.getPrViewState).mockResolvedValue({
      scopeKey: "inbox",
      filters: preset.filters,
      activePresetId: preset.id,
      updatedAt: "2026-12-20T10:00:00Z",
    });

    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(api.listAllPullRequests).toHaveBeenCalled();
    });

    const clearBtn = screen.getByRole("button", { name: /Clear filters/i });
    expect(clearBtn).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /Preset My Compact Triage/i })).toBeInTheDocument();

    fireEvent.click(clearBtn);

    // Search & active preset cleared, Clear filters now disabled
    expect((screen.getByLabelText("Search pull requests") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: /^Presets$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Clear filters/i })).toBeDisabled();

    // Sort, Group by, and Density preserved
    expect(screen.getByLabelText("Sort pull requests")).toHaveTextContent("Newest created");
    expect(screen.getByLabelText("Combined PR group by")).toHaveTextContent("By project");
    expect(screen.getByRole("button", { name: "Switch to comfortable density" })).toBeInTheDocument();
  });

  it("integrates PrFilterPresetsMenu to save, apply, and delete presets", async () => {
    const existingPreset: PrFilterPreset = {
      id: "preset-existing",
      name: "Failing CI",
      filters: {
        queue: "all",
        stateFilter: "open",
        projectFilter: "all",
        providerFilter: "all",
        ciFilter: "failing",
        reviewFilter: "all",
        authorFilter: "all",
        labelFilter: "all",
        search: "",
        sortMode: "updated",
        groupMode: "flat",
        density: "comfortable",
      },
      createdAt: "2026-12-20T10:00:00Z",
      updatedAt: "2026-12-20T10:00:00Z",
    };

    vi.mocked(api.listPrFilterPresets).mockResolvedValue([existingPreset]);
    vi.mocked(api.createPrFilterPreset).mockImplementation(async (name, filters) => ({
      id: "preset-new",
      name,
      filters,
      createdAt: "2026-12-20T12:00:00Z",
      updatedAt: "2026-12-20T12:00:00Z",
    }));
    vi.mocked(api.deletePrFilterPreset).mockResolvedValue();

    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    await screen.findByText("GitHub Feature");

    // Apply existing preset
    fireEvent.click(screen.getByRole("button", { name: /^Presets$/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Failing CI/i }));

    // Only failing CI PR (#15) remains visible
    expect(screen.getByText("Urgent Review Needed")).toBeInTheDocument();
    expect(screen.queryByText("GitHub Feature")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Preset Failing CI/i })).toBeInTheDocument();

    // Save current view as a new preset
    fireEvent.change(screen.getByLabelText("Search pull requests"), {
      target: { value: "urgent" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Preset Failing CI \(modified\)/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Save current view/i }));

    const nameInput = screen.getByLabelText("Preset name");
    fireEvent.change(nameInput, { target: { value: "Urgent Failing" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Preset/i }));

    await waitFor(() => {
      expect(api.createPrFilterPreset).toHaveBeenCalledWith(
        "Urgent Failing",
        expect.objectContaining({
          ciFilter: "failing",
          search: "urgent",
          sortMode: "updated",
          groupMode: "flat",
        }),
      );
    });
    expect(await screen.findByRole("button", { name: /Preset Urgent Failing/i })).toBeInTheDocument();

    // Delete the active preset
    fireEvent.click(screen.getByRole("button", { name: /Preset Urgent Failing/i }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Urgent Failing" }));
    fireEvent.click(screen.getByRole("button", { name: /^Delete$/i }));

    await waitFor(() => {
      expect(api.deletePrFilterPreset).toHaveBeenCalledWith("preset-new");
    });
    expect(screen.getByRole("button", { name: /^Presets$/i })).toBeInTheDocument();
  });

  it("passes forceRefresh: true on manual Refresh click and r shortcut and shows rate-limit indicator", async () => {
    vi.mocked(api.listSourceControlRateLimits).mockResolvedValue([
      {
        provider: "github",
        host: "github.com",
        resource: "core",
        limit: 5000,
        remaining: 0,
        resetAt: null,
        isRateLimited: true,
        retryAfterSecs: 60,
        updatedAt: new Date().toISOString(),
      },
    ]);

    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    await screen.findByText("GitHub Feature");
    expect(api.listAllPullRequests).toHaveBeenCalledWith(
      expect.objectContaining({ state: "open" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/GitHub \(core\) rate limited/i);

    fireEvent.click(screen.getByRole("button", { name: "Refresh all pull requests" }));
    await waitFor(() => {
      expect(api.listAllPullRequests).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: "open" }),
        true,
      );
    });

    vi.mocked(api.listAllPullRequests).mockClear();
    fireEvent.keyDown(window, { key: "r" });
    await waitFor(() => {
      expect(api.listAllPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({ state: "open" }),
        true,
      );
    });
  });

  it("compresses mobile (< md) header chrome with horizontally scrollable queue tabs and collapsible filter toolbar", async () => {
    render(
      <AllPullRequestsView
        projects={PROJECTS}
        onOpenPullRequestTab={vi.fn()}
      />,
    );

    await screen.findByText("GitHub Feature");

    const queueTablist = screen.getByRole("tablist", {
      name: "Pull request triage queues",
    });
    expect(queueTablist.className).toContain("flex-nowrap");
    expect(queueTablist.className).toContain("overflow-x-auto");
    expect(queueTablist.className).toContain("md:flex-wrap");

    const toggleBtn = screen.getByTestId("pr-mobile-filters-toggle");
    const primaryFilterRow = screen.getByTestId("pr-primary-filter-row");
    expect(toggleBtn.className).toContain("md:hidden");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(primaryFilterRow.className).toContain("hidden");
    expect(primaryFilterRow.className).toContain("md:flex");

    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(primaryFilterRow.className).toContain("flex");
    expect(primaryFilterRow.className).not.toContain("hidden");
  });
});
