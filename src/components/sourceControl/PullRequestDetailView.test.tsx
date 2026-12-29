import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import PullRequestDetailView from "./PullRequestDetailView";
import * as api from "../../api";
import type { PullRequestDetail } from "../../types";

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    ...actual,
    getPullRequest: vi.fn(),
    getPullRequestCheckFeedback: vi.fn(),
    getPullRequestDiff: vi.fn(),
    getPullRequestReviewThreads: vi.fn(),
    listSessionsForPullRequest: vi.fn(),
    resolvePullRequestThread: vi.fn(),
    setPullRequestDraft: vi.fn(),
    checkoutPullRequestSession: vi.fn(),
    commentPullRequest: vi.fn(),
    reviewPullRequest: vi.fn(),
    mergePullRequest: vi.fn(),
    updatePullRequestState: vi.fn(),
    listSourceControlRateLimits: vi.fn(),
  };
});

function makeDetail(overrides: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    summary: {
      provider: "github",
      number: 5,
      title: "Feat/voice live controller",
      url: "https://github.com/toolsmith-dev/helix/pull/5",
      state: "open",
      isDraft: true,
      headBranch: "feat/voice",
      baseBranch: "main",
      author: { login: "jodendaal" },
      labels: [],
      checksState: "failing",
      reviewDecision: "pending",
      mergeable: false,
      mergeStateStatus: "dirty",
      unresolvedThreadCount: 1,
      createdAt: "2026-12-19T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    },
    body: "Voice controller work",
    mergeable: false,
    mergeStateStatus: "dirty",
    unresolvedThreadCount: 1,
    headSha: "deadbeef",
    reviewers: [{ actor: { login: "reviewer1" }, status: "pending" }],
    checks: [
      { name: "Frontend", status: "passing" },
      { name: "Rust (ubuntu-24.04)", status: "failing" },
    ],
    comments: [
      {
        id: "c1",
        threadId: "t-open",
        threadNodeId: "PRRT_open_node",
        author: { login: "reviewer1" },
        body: "Please handle empty audio buffer",
        filePath: "src/voice.ts",
        line: 42,
        isResolved: false,
        createdAt: "2026-12-20T01:00:00Z",
        updatedAt: "2026-12-20T01:00:00Z",
      },
      {
        id: "c2",
        threadId: "t-done",
        threadNodeId: "PRRT_done_node",
        author: { login: "reviewer1" },
        body: "Nit: rename variable",
        filePath: "src/voice.ts",
        line: 10,
        isResolved: true,
        createdAt: "2026-12-19T23:00:00Z",
        updatedAt: "2026-12-19T23:00:00Z",
      },
    ],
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
    ...overrides,
  };
}

describe("PullRequestDetailView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listSourceControlRateLimits).mockResolvedValue([]);
    vi.mocked(api.listSessionsForPullRequest).mockResolvedValue([]);
    vi.mocked(api.resolvePullRequestThread).mockResolvedValue();
    vi.mocked(api.getPullRequestDiff).mockResolvedValue([
      {
        path: "src/voice.ts",
        status: "modified",
        added: 12,
        removed: 3,
        diff: "@@ -1,2 +1,3 @@\n-old\n+new",
      },
    ]);
  });

  it("renders Done vs To-Do readiness checklist, collapses resolved threads, filters unresolved, and resolves threads", async () => {
    vi.mocked(api.getPullRequest).mockResolvedValue(makeDetail());

    render(
      <PullRequestDetailView
        projectId="proj-1"
        projectName="Helix"
        repoPath="toolsmith-dev/helix"
        prNumber={5}
      />,
    );

    // Readiness banner shows 5 items to do (Draft + Review + CI + Threads + Conflicts)
    expect(await screen.findByText("5 items to do before merge")).toBeInTheDocument();
    expect(screen.getByText("0 / 5 done")).toBeInTheDocument();
    expect(screen.getByText(/1 unresolved review thread/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Resolve in Worktree Session/i })).toBeInTheDocument();

    // Open thread visible, resolved thread collapsed by default
    expect(screen.getByText("Please handle empty audio buffer")).toBeInTheDocument();
    expect(screen.queryByText("Nit: rename variable")).not.toBeInTheDocument();

    // Expanding resolved thread shows its comment
    fireEvent.click(screen.getByRole("button", { name: /Show \(1\)/i }));
    expect(screen.getByText("Nit: rename variable")).toBeInTheDocument();

    // Filtering to Unresolved hides the resolved thread
    fireEvent.click(screen.getByRole("button", { name: /Unresolved \(1\)/i }));
    expect(screen.getByText("Please handle empty audio buffer")).toBeInTheDocument();
    expect(screen.queryByText("Nit: rename variable")).not.toBeInTheDocument();

    // Clicking Resolve calls resolvePullRequestThread with GraphQL threadNodeId
    fireEvent.click(screen.getByRole("button", { name: /^Resolve$/i }));
    await waitFor(() => {
      expect(api.resolvePullRequestThread).toHaveBeenCalledWith(
        "proj-1",
        5,
        "PRRT_open_node",
        true,
      );
    });
  });

  it("highlights Ready to merge when all 5 readiness checks pass and prioritizes Open Linked Session", async () => {
    const onSessionCreated = vi.fn();
    vi.mocked(api.listSessionsForPullRequest).mockResolvedValue([
      {
        id: "sess-1",
        project_id: "proj-1",
        title: "PR #5 voice fix",
        agent_connection_id: null,
        acp_session_id: null,
        created_at: "",
        updated_at: "",
      },
    ]);
    vi.mocked(api.getPullRequest).mockResolvedValue(
      makeDetail({
        summary: {
          ...makeDetail().summary,
          isDraft: false,
          reviewDecision: "approved",
          checksState: "passing",
          mergeable: true,
          mergeStateStatus: "clean",
          unresolvedThreadCount: 0,
        },
        mergeable: true,
        mergeStateStatus: "clean",
        unresolvedThreadCount: 0,
        checks: [{ name: "CI", status: "passing" }],
        comments: [],
      }),
    );

    render(
      <PullRequestDetailView
        projectId="proj-1"
        prNumber={5}
        onSessionCreated={onSessionCreated}
      />,
    );

    expect(await screen.findByText("Ready to merge")).toBeInTheDocument();
    expect(screen.getByText("5 / 5 done")).toBeInTheDocument();

    // Primary button opens existing linked session; secondary creates a new worktree session
    const openLinkedBtn = screen.getByRole("button", { name: /Open Linked Session/i });
    expect(openLinkedBtn).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /New Worktree Session/i }),
    ).toBeInTheDocument();

    fireEvent.click(openLinkedBtn);
    expect(onSessionCreated).toHaveBeenCalledWith("sess-1");
  });

  it("wires DiffReviewPanel with per-file comment badges and Viewed tracking in Files Changed tab", async () => {
    vi.mocked(api.getPullRequest).mockResolvedValue(makeDetail());

    render(<PullRequestDetailView projectId="proj-1" prNumber={5} />);
    await screen.findByText("Feat/voice live controller");

    fireEvent.click(screen.getByRole("button", { name: /Files Changed/i }));
    expect(await screen.findByText("Viewed 0 / 1")).toBeInTheDocument();
    expect(screen.getByText("1 open")).toBeInTheDocument();
  });

  it("supports Azure DevOps PR lifecycle: checks, reviews without body, threaded replies/resolve, draft toggle, abandon/reactivate, and merge methods", async () => {
    vi.mocked(api.commentPullRequest).mockResolvedValue({
      id: "3",
      threadId: "188",
      threadNodeId: "188",
      author: { login: "justim.odendaal@gmail.com", displayName: "Justim Odendaal" },
      body: "Follow-up reply",
      isResolved: false,
      kind: "comment",
      createdAt: "2026-12-21T16:15:00Z",
      updatedAt: "2026-12-21T16:15:00Z",
    });
    vi.mocked(api.reviewPullRequest).mockResolvedValue();
    vi.mocked(api.setPullRequestDraft).mockResolvedValue({
      ...makeDetail().summary,
      provider: "azure_devops",
      number: 79,
      isDraft: true,
    });
    vi.mocked(api.updatePullRequestState).mockResolvedValue({
      ...makeDetail().summary,
      provider: "azure_devops",
      number: 79,
      state: "closed",
    });
    vi.mocked(api.mergePullRequest).mockResolvedValue();

    const adoDetail: PullRequestDetail = {
      summary: {
        provider: "azure_devops",
        number: 79,
        title: "E2E Full Lifecycle PR",
        url: "https://dev.azure.com/timmysoft/Test%20Helix%20Integrations/_git/Test%20Helix%20Integrations/pullrequest/79",
        state: "open",
        isDraft: false,
        headBranch: "feat/e2e-full-lifecycle",
        baseBranch: "main",
        author: { login: "justim.odendaal@gmail.com", displayName: "Justim Odendaal" },
        labels: [],
        checksState: "failing",
        checksPassingCount: 2,
        checksFailingCount: 1,
        checksPendingCount: 1,
        reviewDecision: "approved",
        isAuthoredByViewer: true,
        isReviewRequested: false,
        mergeable: false,
        mergeStateStatus: "blocked",
        unresolvedThreadCount: 1,
        createdAt: "2026-12-21T16:13:26Z",
        updatedAt: "2026-12-21T16:13:26Z",
      },
      body: "Tests diff, checks, comments, threads, reviews.",
      mergeable: false,
      mergeStateStatus: "blocked",
      unresolvedThreadCount: 1,
      headSha: "c0992d65b94f97e14aa1dc1ecb3ae3ddff50daa2",
      reviewers: [
        {
          actor: { login: "justim.odendaal@gmail.com", displayName: "Justim Odendaal" },
          status: "approved",
        },
      ],
      checks: [
        {
          name: "build",
          status: "passing",
          detail: "Build passed",
          url: "https://dev.azure.com/timmysoft/Test%20Helix%20Integrations/_build",
        },
        { name: "lint", status: "pending", detail: "Lint running" },
        { name: "unit-tests", status: "failing", detail: "Unit tests failed" },
        { name: "commit-security-scan", status: "passing", detail: "Commit security scan passed" },
      ],
      comments: [
        {
          id: "1",
          threadId: "188",
          threadNodeId: "188",
          author: { login: "justim.odendaal@gmail.com", displayName: "Justim Odendaal" },
          body: "Top-level E2E comment from Helix",
          filePath: null,
          line: null,
          isResolved: false,
          kind: "comment",
          createdAt: "2026-12-21T16:13:31Z",
          updatedAt: "2026-12-21T16:13:31Z",
        },
        {
          id: "2",
          threadId: "189",
          threadNodeId: "189",
          author: { login: "justim.odendaal@gmail.com", displayName: "Justim Odendaal" },
          body: "Statusless ADO comment thread",
          filePath: null,
          line: null,
          isResolved: null,
          kind: "comment",
          createdAt: "2026-12-21T16:13:33Z",
          updatedAt: "2026-12-21T16:13:33Z",
        },
      ],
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
    };
    vi.mocked(api.getPullRequest).mockResolvedValue(adoDetail);

    render(
      <PullRequestDetailView
        projectId="proj-ado"
        projectName="Test Helix ADO"
        repoPath="timmysoft/Test Helix Integrations/Test Helix Integrations"
        prNumber={79}
      />,
    );

    expect(await screen.findByText("E2E Full Lifecycle PR")).toBeInTheDocument();
    expect(screen.getByText("Azure DevOps")).toBeInTheDocument();

    // Policy-blocked ADO PR shows policy notice, NOT merge conflicts
    expect(
      screen.getByText(/Blocked by repository merge rules or required approvals/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Merge conflicts with/i)).not.toBeInTheDocument();

    // CI checks include PR statuses + commit status
    expect(screen.getByText("CI Checks (4)")).toBeInTheDocument();
    expect(screen.getByText("commit-security-scan")).toBeInTheDocument();
    expect(screen.getByText("Unit tests failed")).toBeInTheDocument();

    // Request Changes works on ADO without requiring a comment body
    fireEvent.click(screen.getByRole("button", { name: /Request Changes/i }));
    await waitFor(() => {
      expect(api.reviewPullRequest).toHaveBeenCalledWith("proj-ado", 79, "request_changes", null);
    });

    // Both thread 188 (open) and thread 189 (isResolved: null) expose Reply
    const replyButtons = screen.getAllByRole("button", { name: /^Reply$/i });
    expect(replyButtons).toHaveLength(2);
    fireEvent.click(replyButtons[0]);
    fireEvent.change(screen.getByLabelText("Reply to review thread"), {
      target: { value: "Follow-up reply" },
    });
    // Submit reply via thread 188's composer Reply button (index 1, right after thread 188's header Reply)
    const submitReplyButtons = screen.getAllByRole("button", { name: /^Reply$/i });
    expect(submitReplyButtons).toHaveLength(3);
    fireEvent.click(submitReplyButtons[1]);
    await waitFor(() => {
      expect(api.commentPullRequest).toHaveBeenCalledWith(
        "proj-ado",
        79,
        "Follow-up reply",
        "188",
      );
    });

    // Resolve thread 188
    fireEvent.click(screen.getByRole("button", { name: /^Resolve$/i }));
    await waitFor(() => {
      expect(api.resolvePullRequestThread).toHaveBeenCalledWith("proj-ado", 79, "188", true);
    });

    // Convert to draft
    fireEvent.click(screen.getByRole("button", { name: /Convert to Draft/i }));
    await waitFor(() => {
      expect(api.setPullRequestDraft).toHaveBeenCalledWith("proj-ado", 79, true);
    });

    // Abandon PR uses ADO-native label and transitions to closed
    fireEvent.click(screen.getByRole("button", { name: /Abandon PR/i }));
    await waitFor(() => {
      expect(api.updatePullRequestState).toHaveBeenCalledWith("proj-ado", 79, "closed");
    });

    // Merge confirmation supports custom title
    fireEvent.click(screen.getByRole("button", { name: /Merge PR/i }));
    const titleInput = screen.getByLabelText("Merge commit title");
    fireEvent.change(titleInput, { target: { value: "Custom ADO squash title" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm Merge/i }));
    await waitFor(() => {
      expect(api.mergePullRequest).toHaveBeenCalledWith(
        "proj-ado",
        79,
        "squash",
        "Custom ADO squash title",
      );
    });
  });

  it("shows Reactivate PR button for abandoned Azure DevOps PRs", async () => {
    vi.mocked(api.updatePullRequestState).mockResolvedValue({
      ...makeDetail().summary,
      provider: "azure_devops",
      number: 84,
      state: "open",
    });
    vi.mocked(api.getPullRequest).mockResolvedValue(
      makeDetail({
        summary: {
          ...makeDetail().summary,
          provider: "azure_devops",
          number: 84,
          title: "E2E Abandon Only PR",
          state: "closed",
          isDraft: false,
        },
      }),
    );

    render(<PullRequestDetailView projectId="proj-ado" prNumber={84} />);
    expect(await screen.findByText("Abandoned without merging")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Reactivate PR/i }));
    await waitFor(() => {
      expect(api.updatePullRequestState).toHaveBeenCalledWith("proj-ado", 84, "open");
    });
  });

  it("passes forceRefresh: true to getPullRequest and getPullRequestDiff on manual Refresh", async () => {
    vi.mocked(api.getPullRequest).mockResolvedValue(makeDetail());

    render(<PullRequestDetailView projectId="proj-1" prNumber={5} />);
    await screen.findByText("Feat/voice live controller");
    expect(api.getPullRequest).toHaveBeenCalledWith("proj-1", 5);

    // Switch to Files Changed tab (cached read)
    fireEvent.click(screen.getByRole("button", { name: /Files Changed/i }));
    await waitFor(() => {
      expect(api.getPullRequestDiff).toHaveBeenCalledWith("proj-1", 5);
    });

    // Click manual Refresh while on Files tab -> both detail and diff force-refresh
    fireEvent.click(screen.getByRole("button", { name: "Refresh pull request" }));
    await waitFor(() => {
      expect(api.getPullRequest).toHaveBeenLastCalledWith("proj-1", 5, true);
      expect(api.getPullRequestDiff).toHaveBeenLastCalledWith("proj-1", 5, true);
    });
  });

  it("wires Fix Failing Checks and Address PR Review Comments into the linked session composer", async () => {
    const onSessionCreated = vi.fn();
    vi.mocked(api.getPullRequest).mockResolvedValue(makeDetail());
    vi.mocked(api.listSessionsForPullRequest).mockResolvedValue([
      {
        id: "sess-linked",
        project_id: "proj-1",
        title: "PR #5 session",
        created_at: "",
        updated_at: "",
        archived: false,
      } as never,
    ]);
    vi.mocked(api.getPullRequestCheckFeedback).mockResolvedValue({
      prNumber: 5,
      prTitle: "Feat/voice live controller",
      prUrl: "https://github.com/toolsmith-dev/helix/pull/5",
      headBranch: "feat/voice",
      totalChecks: 2,
      failingCount: 1,
      failingChecks: [
        {
          name: "Rust (ubuntu-24.04)",
          status: "completed",
          conclusion: "failure",
          summary: "cargo test failed",
          logExcerpt: "test_voice FAILED",
        },
      ],
    });
    vi.mocked(api.getPullRequestReviewThreads).mockResolvedValue({
      prNumber: 5,
      prTitle: "Feat/voice live controller",
      prUrl: "https://github.com/toolsmith-dev/helix/pull/5",
      headBranch: "feat/voice",
      unresolvedCount: 1,
      threads: [
        {
          threadId: "t-open",
          filePath: "src/voice.ts",
          line: 42,
          author: { login: "reviewer1" },
          body: "Please handle empty audio buffer",
          isResolved: false,
          isOutdated: false,
          createdAt: "",
          updatedAt: "",
          replies: [],
        },
      ],
    });

    const prefillSpy = vi.fn();
    const handler = (e: Event) => prefillSpy((e as CustomEvent).detail);
    window.addEventListener("helix:session-prefill-prompt", handler);

    try {
      render(
        <PullRequestDetailView
          projectId="proj-1"
          prNumber={5}
          onSessionCreated={onSessionCreated}
        />,
      );

      await screen.findByText("Feat/voice live controller");

      fireEvent.click(
        screen.getByRole("button", { name: /Fix Failing Checks/i }),
      );
      await waitFor(() => {
        expect(api.getPullRequestCheckFeedback).toHaveBeenCalledWith({
          projectId: "proj-1",
          number: 5,
          branch: "feat/voice",
        });
        expect(onSessionCreated).toHaveBeenCalledWith("sess-linked");
      });
      expect(prefillSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-linked",
          prompt: expect.stringContaining("Rust (ubuntu-24.04)"),
        }),
      );

      fireEvent.click(
        screen.getByRole("button", { name: /Address PR Review Comments/i }),
      );
      await waitFor(() => {
        expect(api.getPullRequestReviewThreads).toHaveBeenCalledWith({
          projectId: "proj-1",
          number: 5,
          branch: "feat/voice",
        });
      });
      expect(prefillSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: "sess-linked",
          prompt: expect.stringContaining("Please handle empty audio buffer"),
        }),
      );
    } finally {
      window.removeEventListener("helix:session-prefill-prompt", handler);
    }
  });

  it("renders PR header with a top metadata bar above a full-width title and author row", async () => {
    vi.mocked(api.getPullRequest).mockResolvedValue(makeDetail());

    render(
      <PullRequestDetailView
        fullHeight
        projectId="proj-1"
        projectName="Helix"
        repoPath="toolsmith-dev/helix"
        prNumber={5}
      />,
    );

    const title = await screen.findByTestId("pr-detail-title");
    const metaBar = screen.getByTestId("pr-detail-meta-bar");
    const authorRow = screen.getByTestId("pr-detail-author-row");

    expect(metaBar.className).toContain("flex-wrap");
    expect(metaBar.className).toContain("justify-between");
    expect(metaBar.textContent).toContain("#5");
    expect(metaBar.textContent).toContain("GitHub");

    // Title and author row live outside the top metadata bar and span full card width
    expect(metaBar.contains(title)).toBe(false);
    expect(metaBar.contains(authorRow)).toBe(false);
    expect(title.className).toContain("w-full");
    expect(title.className).toContain("min-w-0");
    expect(title.className).toContain("break-words");

    expect(authorRow.className).toContain("flex-wrap");
    expect(authorRow.className).toContain("gap-x-2");
    expect(authorRow.className).toContain("gap-y-1");
    expect(authorRow.textContent).toContain("Opened by");
    expect(authorRow.textContent).toContain("jodendaal");
  });
});
