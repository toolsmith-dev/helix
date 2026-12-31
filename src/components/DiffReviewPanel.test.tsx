import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DiffReviewPanel, parseChangesPayload } from "./DiffReviewPanel";
import {
  encodeDiffCommentsForMessage,
  formatDiffCommentsForAgent,
  parseDiffCommentsFromMessage,
  type DiffLineComment,
} from "../utils/diffComments";
import {
  DIFF_HIDE_WHITESPACE_STORAGE_KEY,
  DIFF_NAV_MODE_STORAGE_KEY,
  DIFF_SIDEBAR_OPEN_STORAGE_KEY,
  DIFF_SIDEBAR_WIDTH_STORAGE_KEY,
  DIFF_SPLIT_RATIO_STORAGE_KEY,
  DIFF_VIEW_MODE_STORAGE_KEY,
  DIFF_WORD_WRAP_STORAGE_KEY,
} from "../utils/diffView";

describe("DiffReviewPanel", () => {
  afterEach(() => {
    window.localStorage.removeItem(DIFF_VIEW_MODE_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_WORD_WRAP_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_SIDEBAR_OPEN_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_SPLIT_RATIO_STORAGE_KEY);
    window.localStorage.removeItem(DIFF_NAV_MODE_STORAGE_KEY);
  });
  it("renders empty state when there are no changes", () => {
    render(<DiffReviewPanel changes={[]} />);
    expect(
      screen.getByText(/No file changes captured yet/i),
    ).toBeInTheDocument();
  });

  it("renders summary counts, file rows, toggles diff sections, and commits changes", async () => {
    const user = userEvent.setup();
    const onCommit = vi.fn().mockResolvedValue("abc1234");
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/components/App.tsx",
            status: "modified",
            added: 2,
            removed: 1,
            diff: "@@ -1,2 +1,3 @@\n-old line\n+new line\n+extra line",
          },
          {
            path: "README.md",
            status: "added",
            added: 3,
            removed: 0,
            diff: "@@ -1,0 +1,3 @@\n+# Helix",
          },
        ]}
        focusedPath="src/components/App.tsx"
        onCommit={onCommit}
      />,
    );

    expect(screen.getByText("2 files changed")).toBeInTheDocument();
    expect(screen.getByText("+5")).toBeInTheDocument();
    expect(screen.getAllByText("-1")).toHaveLength(2);

    const scrollBody = screen.getByTestId("diff-scroll-body");
    expect(within(scrollBody).getByText("App.tsx")).toBeInTheDocument();
    expect(within(scrollBody).getByText("src/components")).toBeInTheDocument();
    expect(within(scrollBody).getByText("-old line")).toBeInTheDocument();
    expect(within(scrollBody).getByText("+new line")).toBeInTheDocument();

    await user.click(
      within(scrollBody).getByRole("button", { name: /App\.tsx/i }),
    );
    expect(within(scrollBody).queryByText("-old line")).not.toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText("Commit message..."),
      "Update App",
    );
    await user.click(screen.getByRole("button", { name: "Commit" }));

    await waitFor(() => {
      expect(onCommit).toHaveBeenCalledWith("Update App");
      expect(screen.getByText("Committed abc1234")).toBeInTheDocument();
    });
  });

  it("scrolls the focused file into view and re-expands/scrolls on repeated focusRequestId", async () => {
    const user = userEvent.setup();
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    const changes = [
      {
        path: "src/components/App.tsx",
        status: "modified" as const,
        added: 2,
        removed: 1,
        diff: "@@ -1,2 +1,3 @@\n-old line\n+new line",
      },
      {
        path: "README.md",
        status: "added" as const,
        added: 3,
        removed: 0,
        diff: "@@ -1,0 +1,3 @@\n+# Helix",
      },
    ];

    try {
      const { rerender } = render(
        <DiffReviewPanel
          changes={changes}
          focusedPath="README.md"
          focusRequestId={1}
        />,
      );

      const scrollBody = screen.getByTestId("diff-scroll-body");
      const appCard = within(scrollBody)
        .getByRole("button", { name: /App\.tsx/i })
        .closest("div")!;
      const readmeCard = within(scrollBody)
        .getByRole("button", { name: /README\.md/i })
        .closest("div")!;

      const appScrollSpy = vi.fn();
      const readmeScrollSpy = vi.fn();
      appCard.scrollIntoView = appScrollSpy;
      readmeCard.scrollIntoView = readmeScrollSpy;

      // Collapse README.md, then re-trigger with incremented focusRequestId
      await user.click(
        within(scrollBody).getByRole("button", { name: /README\.md/i }),
      );
      expect(screen.queryByText("+# Helix")).not.toBeInTheDocument();

      rerender(
        <DiffReviewPanel
          changes={changes}
          focusedPath="README.md"
          focusRequestId={2}
        />,
      );

      expect(screen.getByText("+# Helix")).toBeInTheDocument();
      expect(readmeScrollSpy).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "start",
      });
      expect(appScrollSpy).not.toHaveBeenCalled();
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });

  it("uses touch-friendly accordion rows and stacks file name and directory on narrow screens", () => {
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/components/nested/VeryLongFileName.tsx",
            status: "modified",
            added: 4,
            removed: 2,
            diff: "@@ -1 +1 @@\n-old\n+new",
          },
        ]}
        onCommit={vi.fn()}
      />,
    );

    const scrollBody = screen.getByTestId("diff-scroll-body");
    const fileBtn = within(scrollBody).getByRole("button", {
      name: /VeryLongFileName\.tsx/i,
    });
    expect(fileBtn.className).toContain("py-2.5");
    const nameEl = within(scrollBody).getByText("VeryLongFileName.tsx");
    expect(nameEl.parentElement?.className).toContain("flex-col");
    expect(nameEl.parentElement?.className).toContain("sm:flex-row");

    const commitInput = screen.getByPlaceholderText("Commit message...");
    expect(commitInput.className).toContain("h-9");
  });

  it("renders pruned diff snapshots with preserved paths, +/- counts, and informative notices", () => {
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/service.rs",
            status: "modified",
            added: 42,
            removed: 15,
            diff: "",
            pruned: true,
            diffOmittedReason: "pruned",
          },
          {
            path: "Cargo.lock",
            status: "modified",
            added: 120,
            removed: 80,
            diff: "",
            pruned: true,
            diffOmittedReason: "lockfile",
          },
        ]}
      />,
    );

    expect(screen.getByText("2 files changed")).toBeInTheDocument();
    expect(screen.getByText("+162")).toBeInTheDocument();
    expect(screen.getByText("-95")).toBeInTheDocument();

    // Snapshot-level pruned banner
    expect(
      screen.getByText(/Raw diff text for this snapshot was pruned/i),
    ).toBeInTheDocument();

    // Preserved file paths and individual badges/notices
    const scrollBody = screen.getByTestId("diff-scroll-body");
    expect(within(scrollBody).getByText("service.rs")).toBeInTheDocument();
    expect(within(scrollBody).getByText("Cargo.lock")).toBeInTheDocument();
    expect(screen.getByText("Pruned")).toBeInTheDocument();
    expect(screen.getByText("Lockfile")).toBeInTheDocument();
    expect(
      screen.getByText(/Diff pruned to save storage space/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Diff skipped for lockfile or generated file/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/No diff preview available/i),
    ).not.toBeInTheDocument();
  });

  it("renders lockfile-skipped and truncated diffs (partial and fully omitted) cleanly", () => {
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "package-lock.json",
            status: "modified",
            added: 500,
            removed: 200,
            diff: "",
            diffOmittedReason: "lockfile",
          },
          {
            path: "src/large.ts",
            status: "modified",
            added: 90,
            removed: 10,
            diff: "@@ -1,2 +1,3 @@\n-old\n+new\n... [diff truncated]",
            diffOmittedReason: "truncated",
          },
          {
            path: "src/huge-omitted.ts",
            status: "added",
            added: 300,
            removed: 0,
            diff: "",
            diffOmittedReason: "truncated",
          },
        ]}
      />,
    );

    const scrollBody = screen.getByTestId("diff-scroll-body");
    expect(within(scrollBody).getByText("package-lock.json")).toBeInTheDocument();
    expect(screen.getByText("Lockfile")).toBeInTheDocument();
    expect(
      screen.getByText(/Diff skipped for lockfile or generated file/i),
    ).toBeInTheDocument();

    // Partial truncated diff strips raw marker and shows styled notice
    expect(screen.getByText("-old")).toBeInTheDocument();
    expect(screen.getByText("+new")).toBeInTheDocument();
    expect(screen.queryByText("... [diff truncated]")).not.toBeInTheDocument();
    expect(screen.getAllByText("Truncated")).toHaveLength(2);
    expect(
      screen.getByText(/Diff truncated to stay within storage size limits/i),
    ).toBeInTheDocument();

    // Fully omitted due to snapshot cap
    expect(screen.getByText("huge-omitted.ts")).toBeInTheDocument();
    expect(
      screen.getByText(/Diff omitted because this snapshot exceeded the storage size limit/i),
    ).toBeInTheDocument();
  });

  it("parses both array and object-wrapped pruned changes payloads", () => {
    const wrapped = JSON.stringify({
      pruned: true,
      files: [
        { path: "src/app.ts", status: "modified", additions: 12, deletions: 4, diff: "" },
        { path: "Cargo.lock", status: "modified", added: 30, removed: 2, diff: "", diffOmittedReason: "lockfile" },
      ],
    });
    const parsed = parseChangesPayload(wrapped);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      path: "src/app.ts",
      added: 12,
      removed: 4,
      pruned: true,
      diffOmittedReason: "pruned",
    });
    expect(parsed[1]).toMatchObject({
      path: "Cargo.lock",
      added: 30,
      removed: 2,
      pruned: true,
      diffOmittedReason: "lockfile",
    });
  });

  it("supports custom emptyMessage, per-file Viewed progress persisted in localStorage, and per-file comment badges", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();

    const { rerender } = render(
      <DiffReviewPanel
        changes={[]}
        emptyMessage="No file changes found in this pull request."
      />,
    );
    expect(
      screen.getByText("No file changes found in this pull request."),
    ).toBeInTheDocument();

    const prChanges = [
      {
        path: "src/app.ts",
        status: "modified",
        added: 5,
        removed: 2,
        diff: "@@ -1 +1 @@\n-old\n+new",
      },
      {
        path: "src/utils.ts",
        status: "added",
        added: 10,
        removed: 0,
        diff: "@@ -0,0 +1 @@\n+export const x = 1;",
      },
    ];

    rerender(
      <DiffReviewPanel
        changes={prChanges}
        reviewScopeKey="proj-1:5:sha123"
        commentsByFile={{
          "src/app.ts": { total: 2, unresolved: 1 },
        }}
      />,
    );

    expect(screen.getByText("Viewed 0 / 2")).toBeInTheDocument();
    expect(screen.getByText("1 open")).toBeInTheDocument();

    // Mark src/app.ts as viewed -> updates progress bar and auto-collapses diff
    await user.click(screen.getByRole("checkbox", { name: "Mark src/app.ts as viewed" }));
    expect(screen.getByText("Viewed 1 / 2")).toBeInTheDocument();
    expect(screen.queryByText("+new")).not.toBeInTheDocument();
    expect(window.localStorage.getItem("helix:pr-viewed:proj-1:5:sha123")).toContain(
      "src/app.ts",
    );
  });

  it("auto-collapses lockfiles and large diffs on >8-file PRs and offers Jump to file index", async () => {
    const user = userEvent.setup();
    const hugeDiff = Array.from({ length: 320 }, (_, i) => `+line ${i}`).join("\n");
    const manyFiles = [
      { path: "Cargo.lock", status: "modified", added: 50, removed: 20, diff: "+lock-line" },
      { path: "src/huge.ts", status: "modified", added: 320, removed: 0, diff: hugeDiff },
      ...Array.from({ length: 7 }, (_, i) => ({
        path: `src/file${i}.ts`,
        status: "modified",
        added: 2,
        removed: 1,
        diff: `+small-change-${i}`,
      })),
    ];

    render(<DiffReviewPanel changes={manyFiles} />);

    // Lockfile and >300-line diff are auto-collapsed, normal files stay expanded
    expect(screen.queryByText("+lock-line")).not.toBeInTheDocument();
    expect(screen.queryByText("+line 0")).not.toBeInTheDocument();
    expect(screen.getByText("+small-change-0")).toBeInTheDocument();

    // Sticky File Switcher opens filterable index dropdown and jumps to Cargo.lock (which expands it)
    await user.click(screen.getByTestId("diff-file-switcher-trigger"));
    const index = screen.getByLabelText("Changed files index");
    expect(index).toBeInTheDocument();
    await user.click(within(index).getByTestId("diff-switcher-item-Cargo.lock"));
    expect(screen.getByText("+lock-line")).toBeInTheDocument();
  });

  it("renders ADO binary, too-large, and renamed file entries without mislabeling them as storage-pruned", () => {
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "assets/logo.png",
            status: "added",
            added: 0,
            removed: 0,
            diff: "",
            pruned: true,
            diffOmittedReason: "Binary file",
          },
          {
            path: "data/dump.json",
            status: "modified",
            added: 0,
            removed: 0,
            diff: "",
            pruned: true,
            diffOmittedReason: "File too large",
          },
          {
            path: "docs/sub dir/renamed guide.md",
            status: "renamed",
            added: 1,
            removed: 1,
            diff: "@@ -1 +1 @@\n-old\n+new",
          },
        ]}
      />,
    );

    expect(screen.getByText("Binary")).toBeInTheDocument();
    expect(screen.getByText("Too large")).toBeInTheDocument();
    expect(screen.getByText("Renamed")).toBeInTheDocument();
    expect(
      screen.getByText(/Binary file — text diff preview is not available/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/File too large — diff preview skipped/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("Pruned")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Raw diff text for this snapshot was pruned/i),
    ).not.toBeInTheDocument();
  });

  it("generates a commit message via AI when clicking Generate Commit Message", async () => {
    const user = userEvent.setup();
    const onCommit = vi.fn().mockResolvedValue("def5678");
    const onGenerateCommitMessage = vi
      .fn()
      .mockResolvedValue("feat(diff): add AI commit message generator");

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/DiffReviewPanel.tsx",
            status: "modified",
            added: 10,
            removed: 2,
            diff: "@@ -1 +1 @@\n-old\n+new",
          },
        ]}
        onCommit={onCommit}
        onGenerateCommitMessage={onGenerateCommitMessage}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Generate Commit Message/i }));
    expect(onGenerateCommitMessage).toHaveBeenCalledTimes(1);

    const input = screen.getByPlaceholderText("Commit message...") as HTMLInputElement;
    expect(input.value).toBe("feat(diff): add AI commit message generator");

    await user.click(screen.getByRole("button", { name: /^Commit$/i }));
    expect(onCommit).toHaveBeenCalledWith("feat(diff): add AI commit message generator");
  });

  it("supports inline line/range commenting, edit/delete, and sticky batch send to agent", async () => {
    const user = userEvent.setup();
    const onSendDiffComments = vi.fn().mockResolvedValue(undefined);

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/components/App.tsx",
            status: "modified",
            added: 2,
            removed: 1,
            diff: "@@ -10,2 +10,3 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n return a;",
          },
        ]}
        onSendDiffComments={onSendDiffComments}
      />,
    );

    // Click + trigger on line 10 (new) and shift-click line 11 (new) for range L10-L11
    const line10Btn = screen.getByRole("button", {
      name: "Add note on src/components/App.tsx new line 10",
    });
    await user.click(line10Btn);
    expect(screen.getByTestId("diff-note-editor")).toBeInTheDocument();

    const line11Btn = screen.getByRole("button", {
      name: "Add note on src/components/App.tsx new line 11",
    });
    await user.keyboard("{Shift>}");
    await user.click(line11Btn);
    await user.keyboard("{/Shift}");

    expect(screen.getByText("src/components/App.tsx:L10-L11")).toBeInTheDocument();

    await user.type(
      screen.getByLabelText("Diff review note"),
      "Validate both constants",
    );
    await user.click(screen.getByRole("button", { name: "Add Note" }));

    // Anchored note & sticky batch feedback bar appear
    expect(screen.getByTestId("diff-anchored-note")).toBeInTheDocument();
    expect(screen.getByText("Validate both constants")).toBeInTheDocument();
    expect(screen.getByTestId("diff-batch-feedback-bar")).toBeInTheDocument();
    expect(screen.getByText("1 review note")).toBeInTheDocument();

    // Edit anchored note
    await user.click(
      screen.getByRole("button", {
        name: "Edit note on src/components/App.tsx L10-L11",
      }),
    );
    const editor = screen.getByLabelText("Diff review note") as HTMLTextAreaElement;
    await user.clear(editor);
    await user.type(editor, "Use descriptive names for a and b");
    await user.click(screen.getByRole("button", { name: "Update Note" }));
    expect(screen.getByText("Use descriptive names for a and b")).toBeInTheDocument();

    // Send Notes to Agent
    await user.click(screen.getByRole("button", { name: /Send Notes to Agent/i }));
    await waitFor(() => {
      expect(onSendDiffComments).toHaveBeenCalledTimes(1);
    });
    expect(onSendDiffComments.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        filePath: "src/components/App.tsx",
        side: "new",
        startLine: 10,
        endLine: 11,
        comment: "Use descriptive names for a and b",
      }),
    ]);
  });

  it("supports file/hunk revert controls and CI/PR quick action buttons", async () => {
    const user = userEvent.setup();
    const onRevertFile = vi.fn().mockResolvedValue(undefined);
    const onRevertHunk = vi.fn().mockResolvedValue(undefined);
    const onFixFailingChecks = vi.fn().mockResolvedValue("Loaded 1 failing check");
    const onAddressPrReviewComments = vi
      .fn()
      .mockResolvedValue("Loaded 2 review threads");

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/utils/demo.ts",
            status: "modified",
            added: 1,
            removed: 1,
            diff: "@@ -1,2 +1,2 @@\n-const x = 1;\n+const x = 2;\n export { x };",
          },
        ]}
        onRevertFile={onRevertFile}
        onRevertHunk={onRevertHunk}
        onFixFailingChecks={onFixFailingChecks}
        onAddressPrReviewComments={onAddressPrReviewComments}
      />,
    );

    // File-level revert remains available while whitespace is ignored.
    await user.click(
      screen.getByRole("button", { name: "Revert file src/utils/demo.ts" }),
    );
    await user.click(screen.getByRole("button", { name: /^Confirm$/i }));
    await waitFor(() => {
      expect(onRevertFile).toHaveBeenCalledWith("src/utils/demo.ts");
    });

    // Per-hunk revert is disabled while whitespace is ignored because the filtered
    // patch is view-only and cannot be safely reverse-applied by `git apply`.
    const disabledHunkRevert = screen.getByRole("button", {
      name: "Revert hunk 1 in src/utils/demo.ts",
    });
    expect(disabledHunkRevert).toBeDisabled();
    await user.click(disabledHunkRevert);
    expect(onRevertHunk).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: /^Confirm$/i }),
    ).not.toBeInTheDocument();

    // Turning off Hide whitespace re-enables per-hunk revert.
    await user.click(screen.getByTestId("diff-hide-whitespace"));
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    const enabledHunkRevert = screen.getByRole("button", {
      name: "Revert hunk 1 in src/utils/demo.ts",
    });
    expect(enabledHunkRevert).toBeEnabled();
    await user.click(enabledHunkRevert);
    await user.click(screen.getByRole("button", { name: /^Confirm$/i }));
    await waitFor(() => {
      expect(onRevertHunk).toHaveBeenCalledWith(
        "src/utils/demo.ts",
        expect.stringContaining("@@ -1,2 +1,2 @@"),
      );
    });

    // CI / PR quick actions
    await user.click(screen.getByRole("button", { name: /Fix Failing Checks/i }));
    expect(onFixFailingChecks).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Loaded 1 failing check")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Address PR Review Comments/i }),
    );
    expect(onAddressPrReviewComments).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Loaded 2 review threads")).toBeInTheDocument();
  });

  it("exposes worktree checkpoints toggle and Restore Checkpoint action", async () => {
    const user = userEvent.setup();
    const onRequestRestoreCheckpoint = vi.fn();
    const cp = {
      id: "cp-1",
      sessionId: "sess-1",
      turnId: "turn-1",
      messageId: "msg-1",
      worktreePath: "/repos/helix/.helix-worktrees/feat",
      repoRoot: "/repos/helix",
      gitRef: "refs/helix/checkpoints/sess-1/turn-1",
      commitSha: "abcdef1234567890",
      headSha: "1111111111111111",
      treeSha: "2222222222222222",
      promptPreview: "Before refactor",
      changedFilesCount: 2,
      createdAt: "2026-12-23T12:00:00Z",
    };

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/app.ts",
            status: "modified",
            added: 2,
            removed: 1,
            diff: "@@ -1,2 +1,2 @@\n-old\n+new\n",
          },
        ]}
        checkpoints={[cp]}
        onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
      />,
    );

    await user.click(screen.getByTestId("diff-checkpoints-toggle"));
    expect(screen.getByText("Before refactor")).toBeInTheDocument();
    await user.click(screen.getByTestId("diff-restore-checkpoint-btn"));
    expect(onRequestRestoreCheckpoint).toHaveBeenCalledWith(cp);
  });

  it("renders branch/base context, scope toggle, loading, error retry, and branch-aware empty states", async () => {
    const user = userEvent.setup();
    const onChangeDiffScope = vi.fn();
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const changes = [
      {
        path: "src/feature.ts",
        status: "added",
        added: 2,
        removed: 0,
        diff: "@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;",
      },
    ];
    const branchProps = {
      changes,
      branch: "feat/diff-view",
      baseBranch: "main",
      mergeBase: "abcdef1234567890",
      diffScope: "branch",
      onChangeDiffScope,
      onRefresh,
    };
    const { rerender } = render(<DiffReviewPanel {...branchProps} />);

    expect(screen.getByTestId("diff-branch-context")).toBeInTheDocument();
    expect(screen.getByTestId("diff-branch-name")).toHaveTextContent(
      "feat/diff-view",
    );
    expect(screen.getByTestId("diff-base-branch")).toHaveTextContent("main");
    expect(screen.getByTestId("diff-merge-base")).toHaveTextContent(
      "@ abcdef12",
    );
    expect(screen.getByTestId("diff-scope-branch")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.click(screen.getByTestId("diff-scope-working-tree"));
    expect(onChangeDiffScope).toHaveBeenCalledWith("workingTree");

    rerender(<DiffReviewPanel {...branchProps} diffScope="workingTree" />);
    expect(screen.getByTestId("diff-branch-name")).toHaveTextContent(
      "feat/diff-view",
    );
    expect(screen.queryByTestId("diff-base-branch")).not.toBeInTheDocument();
    expect(screen.getByTestId("diff-scope-working-tree")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    rerender(
      <DiffReviewPanel {...branchProps} changes={[]} isRefreshing={true} />,
    );
    expect(screen.getByTestId("diff-loading")).toBeInTheDocument();
    expect(
      screen.queryByText(/No changes compared to main yet/i),
    ).not.toBeInTheDocument();

    rerender(
      <DiffReviewPanel
        {...branchProps}
        changes={[]}
        diffError="git exploded"
        isRefreshing={false}
      />,
    );
    expect(screen.getByTestId("diff-error-banner")).toHaveTextContent(
      "git exploded",
    );
    await user.click(screen.getByRole("button", { name: /Refresh diff/i }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    rerender(
      <DiffReviewPanel
        {...branchProps}
        changes={[]}
        diffError={null}
        isRefreshing={false}
      />,
    );
    expect(
      screen.getByText("No changes compared to main yet."),
    ).toBeInTheDocument();

    rerender(
      <DiffReviewPanel
        {...branchProps}
        changes={[]}
        diffScope="workingTree"
        diffError={null}
        isRefreshing={false}
      />,
    );
    expect(screen.getByText("No working-tree changes.")).toBeInTheDocument();
  });

  it("lists active task worktree scopes with status and file counts and switches selection", async () => {
    const user = userEvent.setup();
    const onSelectWorktree = vi.fn();
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/integration.ts",
            status: "modified",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+integrated",
          },
        ]}
        branch="helix/tw-9b10afb3"
        baseBranch="main"
        mergeBase="550ac72a"
        diffScope="branch"
        worktrees={[
          {
            taskId: "task-fix-1",
            taskKey: "ux_review_loop",
            title: "UX Review Loop",
            status: "in_progress",
            branch: "helix/tw-9b10afb3-ux-review-loop-fix-1",
            workerSessionId: "ws-opt-1",
            inProgress: true,
            changedFiles: 3,
          },
        ]}
        selectedWorktreeTaskId="task-fix-1"
        onSelectWorktree={onSelectWorktree}
      />,
    );

    const scopes = screen.getByTestId("diff-worktree-scopes");
    expect(
      within(scopes).getByTestId("diff-worktree-scope-integration"),
    ).toHaveAttribute("aria-pressed", "false");
    const taskChip = within(scopes).getByTestId(
      "diff-worktree-scope-task-fix-1",
    );
    expect(taskChip).toHaveAttribute("aria-pressed", "true");
    expect(taskChip).toHaveTextContent(
      "helix/tw-9b10afb3-ux-review-loop-fix-1",
    );
    expect(taskChip).toHaveTextContent("in progress");
    expect(taskChip).toHaveTextContent("3 changed files");

    await user.click(taskChip);
    expect(onSelectWorktree).toHaveBeenCalledWith("task-fix-1");

    await user.click(
      within(scopes).getByTestId("diff-worktree-scope-integration"),
    );
    expect(onSelectWorktree).toHaveBeenLastCalledWith(null);
  });

  it("shows an honest empty state naming an active task worktree with a one-click diff action", async () => {
    const user = userEvent.setup();
    const onSelectWorktree = vi.fn();
    render(
      <DiffReviewPanel
        changes={[]}
        branch="helix/tw-9b10afb3"
        baseBranch="main"
        mergeBase="550ac72a"
        diffScope="branch"
        worktrees={[
          {
            taskId: "task-fix-1",
            taskKey: "ux_review_loop",
            title: "UX Review Loop",
            status: "in_progress",
            branch: "helix/tw-9b10afb3-ux-review-loop-fix-1",
            workerSessionId: "ws-opt-1",
            inProgress: true,
            changedFiles: 4,
          },
        ]}
        selectedWorktreeTaskId={null}
        onSelectWorktree={onSelectWorktree}
      />,
    );

    expect(
      screen.queryByText("No changes compared to main yet."),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("diff-active-worktree-empty")).toHaveTextContent(
      "No changes on the integration branch yet — active task worktree helix/tw-9b10afb3-ux-review-loop-fix-1 has 4 changed files.",
    );
    await user.click(screen.getByTestId("diff-view-worktree-task-fix-1"));
    expect(onSelectWorktree).toHaveBeenCalledWith("task-fix-1");
  });

  it("renders content-identical renames, empty files, and mode-only entries with per-file state", () => {
    const onCommit = vi.fn().mockResolvedValue("abc1234");
    const onCreatePr = vi.fn().mockResolvedValue("PR opened");
    const onRevertFile = vi.fn().mockResolvedValue(undefined);
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "new name.txt",
            status: "renamed",
            added: 0,
            removed: 0,
            diff: "",
          },
          {
            path: "empty-untracked.txt",
            status: "added",
            added: 0,
            removed: 0,
            diff: "",
          },
          {
            path: "empty-deleted.txt",
            status: "deleted",
            added: 0,
            removed: 0,
            diff: "",
          },
          {
            path: "mode.sh",
            status: "modified",
            added: 0,
            removed: 0,
            diff: "",
          },
        ]}
        fileMeta={{
          "new name.txt": {
            oldPath: "old name.txt",
            committed: true,
            uncommitted: false,
          },
          "empty-untracked.txt": {
            committed: false,
            uncommitted: true,
          },
          "empty-deleted.txt": {
            committed: true,
            uncommitted: false,
          },
          "mode.sh": {
            committed: true,
            uncommitted: true,
          },
        }}
        branch="feat/meta"
        baseBranch="main"
        mergeBase="abcdef1234567890"
        diffScope="branch"
        onCommit={onCommit}
        onCreatePr={onCreatePr}
        onRevertFile={onRevertFile}
      />,
    );

    expect(screen.getByTestId("diff-renamed-from")).toHaveTextContent(
      "from old name.txt",
    );
    expect(
      screen.getByText("Renamed from old name.txt — no content changes."),
    ).toBeInTheDocument();
    expect(screen.getByText("Empty file added.")).toBeInTheDocument();
    expect(screen.getByText("Empty file deleted.")).toBeInTheDocument();
    expect(screen.getByText("No content changes.")).toBeInTheDocument();

    expect(
      screen.getByTestId("diff-file-state-new name.txt"),
    ).toHaveTextContent("Committed");
    expect(
      screen.getByTestId("diff-file-state-empty-untracked.txt"),
    ).toHaveTextContent("Uncommitted");
    expect(screen.getByTestId("diff-file-state-mode.sh")).toHaveTextContent(
      "Committed + uncommitted",
    );

    // Commit form stays available because at least one entry has uncommitted changes.
    expect(
      screen.getByPlaceholderText("Commit message..."),
    ).toBeInTheDocument();
    // Revert is only exposed for purely uncommitted entries; committed and mixed
    // entries would otherwise silently discard work or no-op against HEAD.
    expect(
      screen.queryByRole("button", { name: "Revert file new name.txt" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Revert file mode.sh" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Revert file empty-untracked.txt" }),
    ).toBeInTheDocument();
  });

  it("hides the commit form and revert controls for committed-only branch diffs but keeps Push & PR", () => {
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "feature.txt",
            status: "added",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+feature",
          },
        ]}
        fileMeta={{
          "feature.txt": { committed: true, uncommitted: false },
        }}
        branch="feat/committed"
        baseBranch="main"
        mergeBase="abcdef1234567890"
        diffScope="branch"
        onCommit={vi.fn().mockResolvedValue("abc1234")}
        onCreatePr={vi.fn().mockResolvedValue("PR opened")}
        onRevertFile={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByTestId("diff-commit-unavailable")).toHaveTextContent(
      "All changes on this branch are already committed.",
    );
    expect(
      screen.queryByPlaceholderText("Commit message..."),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Revert file feature.txt" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Push & PR/i })).toBeInTheDocument();
  });

  it("shows a refresh indicator and manual refresh affordance when changes already exist", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const changes = [
      {
        path: "src/app.ts",
        status: "modified",
        added: 1,
        removed: 0,
        diff: "@@ -0,0 +1 @@\n+const app = 1;",
      },
    ];
    const { rerender } = render(
      <DiffReviewPanel
        changes={changes}
        branch="feat/refresh"
        baseBranch="main"
        mergeBase="abcdef1234567890"
        diffScope="branch"
        onRefresh={onRefresh}
        isRefreshing={true}
      />,
    );

    expect(screen.getByTestId("diff-refreshing")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Refresh git diff" }),
    ).toBeDisabled();

    rerender(
      <DiffReviewPanel
        changes={changes}
        branch="feat/refresh"
        baseBranch="main"
        mergeBase="abcdef1234567890"
        diffScope="branch"
        onRefresh={onRefresh}
        isRefreshing={false}
      />,
    );
    expect(screen.queryByTestId("diff-refreshing")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Refresh git diff" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("defaults to unified view, toggles to split side-by-side rows, and back", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/app.ts",
            status: "modified",
            added: 2,
            removed: 1,
            diff: "@@ -10,2 +10,3 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n return a;",
          },
        ]}
      />,
    );

    const unifiedBtn = screen.getByTestId("diff-view-mode-unified");
    const splitBtn = screen.getByTestId("diff-view-mode-split");
    expect(unifiedBtn).toHaveAttribute("aria-pressed", "true");
    expect(splitBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("diff-split-view")).not.toBeInTheDocument();
    expect(screen.queryByTestId("diff-split-row")).not.toBeInTheDocument();
    expect(screen.getByText("-const a = 1;")).toBeInTheDocument();

    await user.click(splitBtn);

    expect(unifiedBtn).toHaveAttribute("aria-pressed", "false");
    expect(splitBtn).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem(DIFF_VIEW_MODE_STORAGE_KEY)).toBe(
      "split",
    );
    expect(screen.getByTestId("diff-split-view")).toBeInTheDocument();
    expect(screen.queryByText("-const a = 1;")).not.toBeInTheDocument();
    expect(screen.getByTestId("diff-hunk-header")).toHaveTextContent(
      "@@ -10,2 +10,3 @@",
    );

    const rows = screen.getAllByTestId("diff-split-row");
    expect(rows).toHaveLength(3);
    const cells = rows.map((row) => ({
      old: within(row).getByTestId("diff-split-old-cell"),
      next: within(row).getByTestId("diff-split-new-cell"),
    }));

    expect(cells[0].old).toHaveTextContent("const a = 1;");
    expect(cells[0].old).toHaveAttribute("data-line-number", "10");
    expect(cells[0].next).toHaveTextContent("const a = 2;");
    expect(cells[0].next).toHaveAttribute("data-line-number", "10");

    expect(cells[1].old).toHaveAttribute("data-empty", "true");
    expect(cells[1].old).toBeEmptyDOMElement();
    expect(cells[1].next).toHaveTextContent("const b = 3;");
    expect(cells[1].next).toHaveAttribute("data-line-number", "11");

    expect(cells[2].old).toHaveTextContent("return a;");
    expect(cells[2].old).toHaveAttribute("data-line-number", "11");
    expect(cells[2].next).toHaveTextContent("return a;");
    expect(cells[2].next).toHaveAttribute("data-line-number", "12");

    await user.click(unifiedBtn);
    expect(unifiedBtn).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem(DIFF_VIEW_MODE_STORAGE_KEY)).toBe(
      "unified",
    );
    expect(screen.queryByTestId("diff-split-row")).not.toBeInTheDocument();
    expect(screen.getByText("-const a = 1;")).toBeInTheDocument();
  });

  it("persists split mode in localStorage across remounts and falls back to unified for invalid values", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    const changes = [
      {
        path: "src/app.ts",
        status: "modified" as const,
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-old line\n+new line",
      },
    ];

    const first = render(<DiffReviewPanel changes={changes} />);
    await user.click(screen.getByTestId("diff-view-mode-split"));
    expect(window.localStorage.getItem(DIFF_VIEW_MODE_STORAGE_KEY)).toBe(
      "split",
    );
    first.unmount();

    const second = render(<DiffReviewPanel changes={changes} />);
    expect(screen.getByTestId("diff-view-mode-split")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("diff-split-view")).toBeInTheDocument();
    expect(screen.getAllByTestId("diff-split-row")).toHaveLength(1);
    expect(screen.getByText("new line")).toBeInTheDocument();
    second.unmount();

    window.localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, "sideways");
    render(<DiffReviewPanel changes={changes} />);
    expect(screen.getByTestId("diff-view-mode-unified")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByTestId("diff-split-view")).not.toBeInTheDocument();
    expect(screen.getByText("+new line")).toBeInTheDocument();
  });

  it("keeps file controls, hunk revert, and truncated footer working in split view", async () => {
    const user = userEvent.setup();
    const onRevertHunk = vi.fn().mockResolvedValue(undefined);
    window.localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, "split");

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/app.ts",
            status: "modified",
            added: 1,
            removed: 1,
            diff: "@@ -1,2 +1,2 @@\n-old\n+new\n keep\n... [diff truncated]",
          },
          {
            path: "src/rename.ts",
            status: "renamed",
            added: 0,
            removed: 0,
            diff: "",
          },
          {
            path: "assets/logo.png",
            status: "added",
            added: 0,
            removed: 0,
            diff: "",
            pruned: true,
            diffOmittedReason: "Binary file",
          },
          {
            path: "src/other.ts",
            status: "modified",
            added: 1,
            removed: 0,
            diff: "@@ -0,0 +1 @@\n+other",
          },
        ]}
        fileMeta={{
          "src/rename.ts": {
            oldPath: "src/old-name.ts",
            committed: true,
            uncommitted: false,
          },
        }}
        reviewScopeKey="split-scope"
        branch="feat/split"
        baseBranch="main"
        mergeBase="abcdef1234567890"
        diffScope="branch"
        onRevertHunk={onRevertHunk}
        onRevertFile={vi.fn().mockResolvedValue(undefined)}
        onCommit={vi.fn().mockResolvedValue("abc1234")}
        onCreatePr={vi.fn().mockResolvedValue("PR opened")}
      />,
    );

    expect(screen.getByText("4 files changed")).toBeInTheDocument();
    expect(screen.getAllByTestId("diff-split-view").length).toBeGreaterThanOrEqual(
      1,
    );
    expect(screen.getByText("@@ -1,2 +1,2 @@")).toBeInTheDocument();
    expect(
      screen.getByText(/Diff truncated to stay within storage size limits/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Renamed from src/old-name.ts — no content changes."),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("diff-file-state-src/rename.ts"),
    ).toHaveTextContent("Committed");
    expect(
      screen.queryByRole("button", { name: "Revert file src/rename.ts" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Binary file — text diff preview is not available."),
    ).toBeInTheDocument();

    // File switcher dropdown filters changed files and clears cleanly in split view
    await user.click(screen.getByTestId("diff-file-switcher-trigger"));
    const switcherDropdown = screen.getByTestId("diff-file-switcher-dropdown");
    await user.type(
      within(switcherDropdown).getByLabelText("Filter changed files"),
      "logo",
    );
    expect(
      within(switcherDropdown).queryByTestId("diff-switcher-item-src/app.ts"),
    ).not.toBeInTheDocument();
    expect(
      within(switcherDropdown).getByTestId("diff-switcher-item-assets/logo.png"),
    ).toBeInTheDocument();
    await user.click(
      within(switcherDropdown).getByRole("button", { name: "Clear file filter" }),
    );
    expect(
      within(switcherDropdown).getByTestId("diff-switcher-item-src/app.ts"),
    ).toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Hunk revert is disabled while Hide whitespace is on; turn it off first.
    expect(
      screen.getByRole("button", { name: "Revert hunk 1 in src/app.ts" }),
    ).toBeDisabled();
    await user.click(screen.getByTestId("diff-hide-whitespace"));
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await user.click(
      screen.getByRole("button", { name: "Revert hunk 1 in src/app.ts" }),
    );
    await user.click(screen.getByRole("button", { name: /^Confirm$/i }));
    await waitFor(() => {
      expect(onRevertHunk).toHaveBeenCalledWith(
        "src/app.ts",
        expect.stringContaining("@@ -1,2 +1,2 @@"),
      );
    });
    expect(
      await screen.findByText("Reverted hunk in src/app.ts"),
    ).toBeInTheDocument();

    // Collapse/expand and Viewed checkbox keep working in split mode
    await user.click(screen.getByRole("button", { name: /^app\.ts/i }));
    expect(screen.queryAllByText("keep")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: /^app\.ts/i }));
    expect(screen.getAllByText("keep")).toHaveLength(2);

    await user.click(
      screen.getByRole("checkbox", { name: "Mark src/app.ts as viewed" }),
    );
    expect(
      screen.getByRole("checkbox", { name: "Mark src/app.ts as viewed" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Viewed 1 / 4")).toBeInTheDocument();
    expect(screen.queryAllByText("keep")).toHaveLength(0);
    expect(screen.getByPlaceholderText("Commit message...")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Push & PR/i })).toBeInTheDocument();
  });

  it("adds, edits, and sends inline comments on both old and new sides in split view", async () => {
    const user = userEvent.setup();
    const onSendDiffComments = vi.fn().mockResolvedValue(undefined);
    window.localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, "split");

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/components/App.tsx",
            status: "modified",
            added: 2,
            removed: 1,
            diff: "@@ -5,3 +5,4 @@\n const ctx = 1;\n-const old = 1;\n+const cur = 1;\n+const extra = 2;\n return ctx;",
          },
        ]}
        onSendDiffComments={onSendDiffComments}
      />,
    );

    expect(screen.getByTestId("diff-split-view")).toBeInTheDocument();

    // Old-side context line 5 (old/new numbers are both 5)
    await user.click(
      screen.getByRole("button", {
        name: "Add note on src/components/App.tsx old line 5",
      }),
    );
    expect(
      screen.getByText("src/components/App.tsx:L5 (old)"),
    ).toBeInTheDocument();
    await user.type(
      screen.getByLabelText("Diff review note"),
      "Check old context",
    );
    await user.click(screen.getByRole("button", { name: "Add Note" }));
    expect(screen.getAllByTestId("diff-anchored-note")).toHaveLength(1);
    expect(screen.getByText("L5 (old)")).toBeInTheDocument();

    // New-side context line 5 selects the new side, not the old side
    await user.click(
      screen.getByRole("button", {
        name: "Add note on src/components/App.tsx new line 5",
      }),
    );
    expect(screen.getByText("src/components/App.tsx:L5")).toBeInTheDocument();
    await user.type(
      screen.getByLabelText("Diff review note"),
      "Check new context",
    );
    await user.click(screen.getByRole("button", { name: "Add Note" }));
    expect(screen.getAllByTestId("diff-anchored-note")).toHaveLength(2);
    expect(screen.getByText("L5")).toBeInTheDocument();

    // New-side range on added lines 6-7
    await user.click(
      screen.getByRole("button", {
        name: "Add note on src/components/App.tsx new line 6",
      }),
    );
    await user.keyboard("{Shift>}");
    await user.click(
      screen.getByRole("button", {
        name: "Add note on src/components/App.tsx new line 7",
      }),
    );
    await user.keyboard("{/Shift}");
    expect(
      screen.getByText("src/components/App.tsx:L6-L7"),
    ).toBeInTheDocument();
    await user.type(
      screen.getByLabelText("Diff review note"),
      "Handle new lines",
    );
    await user.click(screen.getByRole("button", { name: "Add Note" }));
    expect(screen.getAllByTestId("diff-anchored-note")).toHaveLength(3);

    // Old-side range from the deleted line through the context line
    await user.click(
      screen.getByRole("button", {
        name: "Add note on src/components/App.tsx old line 6",
      }),
    );
    await user.keyboard("{Shift>}");
    await user.click(
      screen.getByRole("button", {
        name: "Add note on src/components/App.tsx old line 7",
      }),
    );
    await user.keyboard("{/Shift}");
    expect(
      screen.getByText("src/components/App.tsx:L6-L7 (old)"),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText("Diff review note"), "Keep old guard");
    await user.click(screen.getByRole("button", { name: "Add Note" }));
    expect(screen.getAllByTestId("diff-anchored-note")).toHaveLength(4);

    // Edit the saved old-side note
    await user.click(
      screen.getByRole("button", {
        name: "Edit note on src/components/App.tsx L6-L7 (old)",
      }),
    );
    const editor = screen.getByLabelText(
      "Diff review note",
    ) as HTMLTextAreaElement;
    expect(editor.value).toBe("Keep old guard");
    await user.clear(editor);
    await user.type(editor, "Keep old guard updated");
    await user.click(screen.getByRole("button", { name: "Update Note" }));
    expect(screen.getByText("Keep old guard updated")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Send Notes to Agent/i }),
    );
    await waitFor(() => {
      expect(onSendDiffComments).toHaveBeenCalledTimes(1);
    });
    const sent = onSendDiffComments.mock.calls[0][0] as DiffLineComment[];
    expect(sent).toHaveLength(4);
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: "src/components/App.tsx",
          side: "old",
          startLine: 5,
          endLine: 5,
          codeSnippet: " const ctx = 1;",
          comment: "Check old context",
        }),
        expect.objectContaining({
          filePath: "src/components/App.tsx",
          side: "new",
          startLine: 5,
          endLine: 5,
          codeSnippet: " const ctx = 1;",
          comment: "Check new context",
        }),
        expect.objectContaining({
          side: "new",
          startLine: 6,
          endLine: 7,
          codeSnippet: "+const cur = 1;\n+const extra = 2;",
          comment: "Handle new lines",
        }),
        expect.objectContaining({
          side: "old",
          startLine: 6,
          endLine: 7,
          codeSnippet: "-const old = 1;\n return ctx;",
          comment: "Keep old guard updated",
        }),
      ]),
    );

    const encoded = encodeDiffCommentsForMessage(
      sent,
      "Please review these lines",
    );
    const parsed = parseDiffCommentsFromMessage(encoded);
    expect(parsed.comments).toEqual(sent);
    expect(parsed.cleanContent).toBe("Please review these lines");
    const agentPrompt = formatDiffCommentsForAgent(parsed.comments);
    expect(agentPrompt).toContain("src/components/App.tsx:L5 (old)");
    expect(agentPrompt).toContain("src/components/App.tsx:L5`");
    expect(agentPrompt).toContain("src/components/App.tsx:L6-L7`");
    expect(agentPrompt).toContain("src/components/App.tsx:L6-L7 (old)");
    expect(agentPrompt).toContain("Keep old guard updated");
  });

  it("enables Hide whitespace by default and hides whitespace-only files in unified and split views", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    const onHideWhitespaceChange = vi.fn();
    const changes = [
      {
        path: "src/ws.ts",
        status: "modified",
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const legacy = 1;\n+const legacy  = 1;",
      },
      {
        path: "src/real.ts",
        status: "modified",
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const value = 1;\n+const value = 2;",
      },
    ];

    render(
      <DiffReviewPanel
        changes={changes}
        onHideWhitespaceChange={onHideWhitespaceChange}
      />,
    );

    const scrollBody = screen.getByTestId("diff-scroll-body");
    const hideBtn = screen.getByTestId("diff-hide-whitespace");
    expect(hideBtn).toHaveAttribute("aria-pressed", "true");
    expect(hideBtn).toHaveAttribute("title", expect.stringMatching(/whitespace/i));
    expect(screen.getByText("1 file changed")).toBeInTheDocument();
    expect(within(scrollBody).queryByText("ws.ts")).not.toBeInTheDocument();
    expect(within(scrollBody).getByText("real.ts")).toBeInTheDocument();
    expect(screen.getByText("-const value = 1;")).toBeInTheDocument();

    // Unified: toggle off shows the whitespace-only file and persists the preference.
    await user.click(hideBtn);
    expect(hideBtn).toHaveAttribute("aria-pressed", "false");
    expect(onHideWhitespaceChange).toHaveBeenLastCalledWith(false);
    expect(window.localStorage.getItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY)).toBe(
      "false",
    );
    expect(screen.getByText("2 files changed")).toBeInTheDocument();
    expect(within(scrollBody).getByText("ws.ts")).toBeInTheDocument();
    expect(screen.getByText("+const legacy = 1;")).toBeInTheDocument();

    // Split: still visible when disabled, hidden when re-enabled.
    await user.click(screen.getByTestId("diff-view-mode-split"));
    expect(screen.getAllByTestId("diff-split-view")).toHaveLength(2);
    expect(screen.getAllByText("const legacy = 1;")).toHaveLength(2);
    await user.click(hideBtn);
    expect(hideBtn).toHaveAttribute("aria-pressed", "true");
    expect(onHideWhitespaceChange).toHaveBeenLastCalledWith(true);
    expect(window.localStorage.getItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY)).toBe(
      "true",
    );
    expect(within(scrollBody).queryByText("ws.ts")).not.toBeInTheDocument();
    expect(screen.queryAllByText("const legacy = 1;")).toHaveLength(0);
    expect(screen.getByText("1 file changed")).toBeInTheDocument();
    expect(within(scrollBody).getByText("real.ts")).toBeInTheDocument();
    expect(screen.getByTestId("diff-split-view")).toBeInTheDocument();
  });

  it("persists Hide whitespace across remounts and treats only 0/false as disabled", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    const changes = [
      {
        path: "src/ws.ts",
        status: "modified",
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const a = 1;\n+const a  = 1;",
      },
    ];

    const first = render(<DiffReviewPanel changes={changes} />);
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByText("ws.ts")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("diff-hide-whitespace"));
    expect(window.localStorage.getItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY)).toBe(
      "false",
    );
    expect(
      within(screen.getByTestId("diff-scroll-body")).getByText("ws.ts"),
    ).toBeInTheDocument();
    first.unmount();

    const second = render(<DiffReviewPanel changes={changes} />);
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      within(screen.getByTestId("diff-scroll-body")).getByText("ws.ts"),
    ).toBeInTheDocument();
    second.unmount();

    window.localStorage.setItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY, "0");
    const third = render(<DiffReviewPanel changes={changes} />);
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(
      within(screen.getByTestId("diff-scroll-body")).getByText("ws.ts"),
    ).toBeInTheDocument();
    third.unmount();

    window.localStorage.setItem(DIFF_HIDE_WHITESPACE_STORAGE_KEY, "true");
    render(<DiffReviewPanel changes={changes} />);
    expect(screen.getByTestId("diff-hide-whitespace")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByText("ws.ts")).not.toBeInTheDocument();
  });

  it("shows the existing empty-diff message with a whitespace-hidden hint when all changes are filtered", () => {
    window.localStorage.clear();
    render(
      <DiffReviewPanel
        branch="feat/whitespace"
        changes={[
          {
            path: "src/ws.ts",
            status: "modified",
            added: 1,
            removed: 1,
            diff: "@@ -1 +1 @@\n-const a = 1;\n+const a  = 1;",
          },
        ]}
      />,
    );
    expect(screen.queryByText("ws.ts")).not.toBeInTheDocument();
    expect(screen.getByText("No working-tree changes.")).toBeInTheDocument();
    expect(
      screen.getByText("Whitespace-only changes are hidden."),
    ).toBeInTheDocument();
  });

  it("shows only real hunks with accurate split line numbers in mixed whitespace diffs", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    render(
      <DiffReviewPanel
        changes={[
          {
            path: "src/mixed.ts",
            status: "modified",
            added: 4,
            removed: 4,
            diff: [
              "@@ -1,5 +1,5 @@",
              " keep1",
              "-old ws",
              "+old  ws",
              " keep2",
              "-real old",
              "+real new",
              " keep3",
            ].join("\n"),
          },
        ]}
      />,
    );

    expect(screen.getByText("-real old")).toBeInTheDocument();
    expect(screen.getByText("+real new")).toBeInTheDocument();
    expect(screen.queryByText("-old ws")).not.toBeInTheDocument();
    expect(screen.queryByText("+old  ws")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("diff-view-mode-split"));
    const rows = screen.getAllByTestId("diff-split-row");
    expect(rows).toHaveLength(3);
    const changeRow = rows[1];
    const oldCell = within(changeRow).getByTestId("diff-split-old-cell");
    const newCell = within(changeRow).getByTestId("diff-split-new-cell");
    expect(oldCell).toHaveTextContent("real old");
    expect(oldCell).toHaveAttribute("data-line-number", "4");
    expect(newCell).toHaveTextContent("real new");
    expect(newCell).toHaveAttribute("data-line-number", "4");
    expect(screen.queryByText("old ws")).not.toBeInTheDocument();
    expect(screen.queryByText("old  ws")).not.toBeInTheDocument();
  });

  it("pins toolbar above independently scrollable diff body, supports file switcher, single-file mode, and [ / ] keyboard shortcuts", async () => {
    const user = userEvent.setup();
    const changes = [
      {
        path: "src/alpha.ts",
        status: "modified" as const,
        added: 1,
        removed: 0,
        diff: "@@ -1 +1,2 @@\n const a = 1;\n+const a2 = 2;",
      },
      {
        path: "src/beta.ts",
        status: "added" as const,
        added: 1,
        removed: 0,
        diff: "@@ -0,0 +1 @@\n+export const beta = true;",
      },
      {
        path: "src/gamma.ts",
        status: "deleted" as const,
        added: 0,
        removed: 1,
        diff: "@@ -1 +0,0 @@\n-export const gamma = false;",
      },
    ];

    render(
      <DiffReviewPanel
        changes={changes}
        branch="feat/diff-ux"
        baseBranch="main"
        mergeBase="abcdef1234567890"
        diffScope="branch"
        onChangeDiffScope={vi.fn()}
        onCommit={vi.fn()}
      />,
    );

    const root = screen.getByTestId("diff-review-root");
    expect(root.className).toContain("flex-col");
    expect(root.className).toContain("overflow-hidden");
    const toolbar = screen.getByTestId("diff-pinned-toolbar");
    expect(toolbar.className).toContain("shrink-0");
    const scrollBody = screen.getByTestId("diff-scroll-body");
    expect(scrollBody.className).toContain("overflow-y-auto");
    expect(scrollBody.className).toContain("flex-1");
    expect(scrollBody.className).toContain("min-h-0");

    // Sticky File Switcher shows 1/3 initially and Prev is disabled
    const trigger = screen.getByTestId("diff-file-switcher-trigger");
    expect(trigger).toHaveTextContent("alpha.ts");
    expect(trigger).toHaveTextContent("(1/3)");
    expect(screen.getByTestId("diff-file-prev")).toBeDisabled();
    expect(screen.getByTestId("diff-file-next")).not.toBeDisabled();

    // Next button advances to beta.ts (2/3)
    await user.click(screen.getByTestId("diff-file-next"));
    expect(trigger).toHaveTextContent("beta.ts");
    expect(trigger).toHaveTextContent("(2/3)");

    // Keyboard `]` advances to gamma.ts (3/3), `[` goes back to beta.ts (2/3)
    await user.keyboard("]");
    expect(trigger).toHaveTextContent("gamma.ts");
    expect(trigger).toHaveTextContent("(3/3)");
    expect(screen.getByTestId("diff-file-next")).toBeDisabled();

    await user.keyboard("[[");
    expect(trigger).toHaveTextContent("beta.ts");
    expect(trigger).toHaveTextContent("(2/3)");

    // Keyboard `[` / `]` are ignored while typing inside an <input>
    const commitInput = screen.getByPlaceholderText("Commit message...");
    await user.click(commitInput);
    await user.keyboard("]");
    expect(trigger).toHaveTextContent("beta.ts");
    expect(commitInput).toHaveValue("]");

    // Single-file mode renders only the active file card plus bottom prev/next footer
    await user.click(screen.getByTestId("diff-nav-mode-single"));
    expect(window.localStorage.getItem(DIFF_NAV_MODE_STORAGE_KEY)).toBe("single");
    const singleCards = scrollBody.querySelectorAll("[data-diff-file-path]");
    expect(singleCards).toHaveLength(1);
    expect(singleCards[0]).toHaveAttribute("data-diff-file-path", "src/beta.ts");
    expect(screen.getByTestId("diff-single-file-footer")).toBeInTheDocument();
    expect(screen.getByTestId("diff-single-footer-prev")).toHaveTextContent(
      "alpha.ts",
    );
    expect(screen.getByTestId("diff-single-footer-next")).toHaveTextContent(
      "gamma.ts",
    );

    await user.click(screen.getByTestId("diff-single-footer-next"));
    expect(trigger).toHaveTextContent("gamma.ts");
    const nextCards = scrollBody.querySelectorAll("[data-diff-file-path]");
    expect(nextCards).toHaveLength(1);
    expect(nextCards[0]).toHaveAttribute("data-diff-file-path", "src/gamma.ts");
  });

  it("auto-hides left file sidebar in narrow panes (<720px) and toggles it in wide panes (>=720px)", async () => {
    const user = userEvent.setup();
    const originalResizeObserver = window.ResizeObserver;
    let observerCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    window.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      render(
        <DiffReviewPanel
          changes={[
            {
              path: "src/one.ts",
              status: "modified",
              added: 1,
              removed: 0,
              diff: "@@ -1 +1,2 @@\n a\n+b",
            },
            {
              path: "src/two.ts",
              status: "added",
              added: 2,
              removed: 0,
              diff: "@@ -0,0 +1,2 @@\n+x\n+y",
            },
          ]}
        />,
      );

      // Narrow by default (width 0 < 720): sidebar hidden & toggle disabled
      expect(screen.queryByTestId("diff-file-sidebar")).not.toBeInTheDocument();
      expect(screen.getByTestId("diff-sidebar-toggle")).toBeDisabled();

      // Simulate widening pane to 900px
      const root = screen.getByTestId("diff-review-root");
      const { act } = await import("@testing-library/react");
      act(() => {
        observerCallback?.(
          [
            {
              target: root,
              contentRect: { width: 900 } as DOMRectReadOnly,
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });

      expect(screen.getByTestId("diff-sidebar-toggle")).not.toBeDisabled();
      expect(screen.getByTestId("diff-file-sidebar")).toBeInTheDocument();

      // Toggle sidebar off and verify persistence
      await user.click(screen.getByTestId("diff-sidebar-toggle"));
      expect(screen.queryByTestId("diff-file-sidebar")).not.toBeInTheDocument();
      expect(window.localStorage.getItem(DIFF_SIDEBAR_OPEN_STORAGE_KEY)).toBe(
        "false",
      );

      // Toggle back on, then narrow pane below 720px to confirm auto-hide
      await user.click(screen.getByTestId("diff-sidebar-toggle"));
      expect(screen.getByTestId("diff-file-sidebar")).toBeInTheDocument();
      act(() => {
        observerCallback?.(
          [
            {
              target: root,
              contentRect: { width: 520 } as DOMRectReadOnly,
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });
      expect(screen.queryByTestId("diff-file-sidebar")).not.toBeInTheDocument();
    } finally {
      window.ResizeObserver = originalResizeObserver;
    }
  });

  it("defaults Word wrap to ON, persists explicit toggles, and keeps Split view bounded with per-pane horizontal scrollbars when Word wrap is OFF", async () => {
    const user = userEvent.setup();
    const changes = [
      {
        path: "src/long.ts",
        status: "modified" as const,
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const a = 'old line with a lot of content that could overflow left pane';\n+const a = 'a very long line that should wrap when word wrap is enabled and stay bounded when disabled';",
      },
    ];

    const first = render(<DiffReviewPanel changes={changes} />);

    // Defaults to Word wrap ON without eagerly writing to localStorage on initial mount.
    const wrapBtn = screen.getByTestId("diff-word-wrap");
    expect(wrapBtn).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem(DIFF_WORD_WRAP_STORAGE_KEY)).toBeNull();

    await user.click(screen.getByTestId("diff-view-mode-split"));
    const splitContainer = screen.getByTestId("diff-split-container");
    expect(splitContainer.className).toContain("w-full");
    expect(splitContainer.className).not.toContain("w-max");

    const splitRow = screen.getByTestId("diff-split-row");
    expect(splitRow.style.gridTemplateColumns).toBe(
      "minmax(0, 50%) minmax(0, 50%)",
    );

    const oldCell = screen.getByTestId("diff-split-old-cell");
    const newCell = screen.getByTestId("diff-split-new-cell");
    expect(oldCell.querySelector(".whitespace-pre-wrap")).not.toBeNull();
    expect(newCell.querySelector(".whitespace-pre-wrap")).not.toBeNull();
    expect(screen.queryByTestId("diff-split-scrollbars")).not.toBeInTheDocument();

    // Turn Word wrap OFF: persists "false", keeps both split panes bounded (no w-max, no per-row overflow-x-auto),
    // and exposes pane-level synchronized horizontal scrollbars.
    await user.click(wrapBtn);
    expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
    expect(window.localStorage.getItem(DIFF_WORD_WRAP_STORAGE_KEY)).toBe("false");
    expect(splitContainer.className).toContain("w-full");
    expect(splitContainer.className).not.toContain("w-max");
    expect(splitRow.style.gridTemplateColumns).toBe(
      "minmax(0, 50%) minmax(0, 50%)",
    );
    expect(newCell.querySelector(".overflow-x-auto")).toBeNull();
    expect(newCell.querySelector(".whitespace-pre")).not.toBeNull();
    expect(newCell.querySelector(".overflow-hidden")).not.toBeNull();

    const oldScrollbar = screen.getByTestId("diff-split-old-scrollbar");
    const newScrollbar = screen.getByTestId("diff-split-new-scrollbar");
    oldScrollbar.scrollLeft = 48;
    fireEvent.scroll(oldScrollbar);
    expect(
      splitContainer.style.getPropertyValue("--diff-split-old-scroll-x"),
    ).toBe("48px");

    newScrollbar.scrollLeft = 96;
    fireEvent.scroll(newScrollbar);
    expect(
      splitContainer.style.getPropertyValue("--diff-split-new-scroll-x"),
    ).toBe("96px");

    // Remount preserves the explicit OFF preference; toggling back ON persists "true".
    first.unmount();
    render(<DiffReviewPanel changes={changes} />);
    const wrapBtnAfterRemount = screen.getByTestId("diff-word-wrap");
    expect(wrapBtnAfterRemount).toHaveAttribute("aria-pressed", "false");

    await user.click(wrapBtnAfterRemount);
    expect(wrapBtnAfterRemount).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem(DIFF_WORD_WRAP_STORAGE_KEY)).toBe("true");
  });

  it("supports dragging, keyboard-adjusting, clamping, persisting, and double-click resetting the Split center divider across All/Single file modes", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(DIFF_VIEW_MODE_STORAGE_KEY, "split");

    const changes = [
      {
        path: "src/first.ts",
        status: "modified" as const,
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const firstOld = 1;\n+const firstNew = 2;",
      },
      {
        path: "src/second.ts",
        status: "modified" as const,
        added: 1,
        removed: 1,
        diff: "@@ -1 +1 @@\n-const secondOld = 1;\n+const secondNew = 2;",
      },
    ];

    render(<DiffReviewPanel changes={changes} />);

    const containers = screen.getAllByTestId("diff-split-container");
    expect(containers).toHaveLength(2);
    const dividers = screen.getAllByTestId("diff-split-divider");
    expect(dividers).toHaveLength(2);
    const firstDivider = dividers[0];

    expect(firstDivider).toHaveAttribute("role", "separator");
    expect(firstDivider).toHaveAttribute("aria-orientation", "vertical");
    expect(firstDivider).toHaveAttribute("aria-valuemin", "20");
    expect(firstDivider).toHaveAttribute("aria-valuemax", "80");
    expect(firstDivider).toHaveAttribute("aria-valuenow", "50");

    // Mock container bounds (left=100, width=800) so clientX maps cleanly to ratio%.
    vi.spyOn(containers[0], "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 0,
      right: 900,
      bottom: 200,
      width: 800,
      height: 200,
      x: 100,
      y: 0,
      toJSON: () => {},
    });

    // Pointer drag to 30% (left + 0.30 * 800 = 340) updates BOTH file cards in All files mode
    fireEvent.pointerDown(firstDivider, {
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      clientX: 500,
    });
    expect(document.body.style.userSelect).toBe("none");

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 340 });
    expect(firstDivider).toHaveAttribute("aria-valuenow", "30");
    // Ignore unrelated multi-touch pointer events
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 700 });
    expect(firstDivider).toHaveAttribute("aria-valuenow", "30");
    const rowsAfterDrag = screen.getAllByTestId("diff-split-row");
    expect(rowsAfterDrag).toHaveLength(2);
    for (const row of rowsAfterDrag) {
      expect(row.style.gridTemplateColumns).toBe(
        "minmax(0, 30%) minmax(0, 70%)",
      );
    }

    // Drag past upper bound -> clamped to 80%
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 1200 });
    expect(firstDivider).toHaveAttribute("aria-valuenow", "80");

    // Drag past lower bound -> clamped to 20%
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 0 });
    expect(firstDivider).toHaveAttribute("aria-valuenow", "20");

    // Release at 65% (100 + 0.65 * 800 = 620)
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 620 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    expect(document.body.style.userSelect).toBe("none");
    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(document.body.style.userSelect).toBe("");
    expect(window.localStorage.getItem(DIFF_SPLIT_RATIO_STORAGE_KEY)).toBe("65");

    // Keyboard ArrowLeft / ArrowRight / Home on separator
    firstDivider.focus();
    fireEvent.keyDown(firstDivider, { key: "ArrowLeft" });
    expect(firstDivider).toHaveAttribute("aria-valuenow", "60");
    expect(window.localStorage.getItem(DIFF_SPLIT_RATIO_STORAGE_KEY)).toBe("60");

    fireEvent.keyDown(firstDivider, { key: "ArrowRight", shiftKey: true });
    expect(firstDivider).toHaveAttribute("aria-valuenow", "70");
    expect(window.localStorage.getItem(DIFF_SPLIT_RATIO_STORAGE_KEY)).toBe("70");

    // Verify ratio holds in Single-file mode AND with Word wrap OFF
    await user.click(screen.getByTestId("diff-nav-mode-single"));
    await user.click(screen.getByTestId("diff-word-wrap"));
    const singleRow = screen.getByTestId("diff-split-row");
    expect(singleRow.style.gridTemplateColumns).toBe(
      "minmax(0, 70%) minmax(0, 30%)",
    );
    expect(screen.getByTestId("diff-split-scrollbars").style.gridTemplateColumns).toBe(
      "minmax(0, 70%) minmax(0, 30%)",
    );

    // Home resets to 50%
    const singleDivider = screen.getByTestId("diff-split-divider");
    fireEvent.keyDown(singleDivider, { key: "Home" });
    expect(singleDivider).toHaveAttribute("aria-valuenow", "50");
    expect(window.localStorage.getItem(DIFF_SPLIT_RATIO_STORAGE_KEY)).toBe("50");

    // Double-click also resets to 50%
    fireEvent.keyDown(singleDivider, { key: "ArrowRight", shiftKey: true });
    expect(singleDivider).toHaveAttribute("aria-valuenow", "60");
    fireEvent.doubleClick(singleDivider);
    expect(singleDivider).toHaveAttribute("aria-valuenow", "50");
    expect(window.localStorage.getItem(DIFF_SPLIT_RATIO_STORAGE_KEY)).toBe("50");
  });

  it("supports dragging, keyboard-adjusting, clamping, persisting, and double-click resetting the Changed Files sidebar divider", async () => {
    const originalResizeObserver = window.ResizeObserver;
    let observerCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    window.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      render(
        <DiffReviewPanel
          changes={[
            {
              path: "src/one.ts",
              status: "modified",
              added: 1,
              removed: 0,
              diff: "@@ -1 +1,2 @@\n a\n+b",
            },
            {
              path: "src/two.ts",
              status: "added",
              added: 2,
              removed: 0,
              diff: "@@ -0,0 +1,2 @@\n+x\n+y",
            },
          ]}
        />,
      );

      const root = screen.getByTestId("diff-review-root");
      const { act } = await import("@testing-library/react");
      act(() => {
        observerCallback?.(
          [
            {
              target: root,
              contentRect: { width: 1000 } as DOMRectReadOnly,
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });

      const sidebar = screen.getByTestId("diff-file-sidebar");
      const divider = screen.getByTestId("diff-sidebar-divider");
      expect(sidebar.style.width).toBe("220px");
      expect(divider).toHaveAttribute("role", "separator");
      expect(divider).toHaveAttribute("aria-orientation", "vertical");
      expect(divider).toHaveAttribute("aria-valuenow", "220");

      // Drag right by +80px -> 300px
      fireEvent.pointerDown(divider, {
        button: 0,
        pointerId: 1,
        pointerType: "mouse",
        clientX: 220,
      });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 });
      expect(sidebar.style.width).toBe("300px");
      expect(divider).toHaveAttribute("aria-valuenow", "300");

      // Ignore unrelated multi-touch pointer events
      fireEvent.pointerMove(window, { pointerId: 2, clientX: 400 });
      expect(sidebar.style.width).toBe("300px");

      // Clamp to minimum 160px
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 0 });
      expect(sidebar.style.width).toBe("160px");

      // Clamp to max 440px (for 1000px container, 45% = 450 capped at 440)
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 900 });
      expect(sidebar.style.width).toBe("440px");

      // End at 280px
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 280 });
      fireEvent.pointerUp(window, { pointerId: 1 });
      expect(sidebar.style.width).toBe("280px");
      expect(window.localStorage.getItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY)).toBe(
        "280",
      );

      // Keyboard ArrowLeft / ArrowRight / Home
      fireEvent.keyDown(divider, { key: "ArrowLeft" });
      expect(sidebar.style.width).toBe("260px");
      fireEvent.keyDown(divider, { key: "ArrowRight", shiftKey: true });
      expect(sidebar.style.width).toBe("300px");
      fireEvent.keyDown(divider, { key: "Home" });
      expect(sidebar.style.width).toBe("220px");
      expect(window.localStorage.getItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY)).toBe(
        "220",
      );

      // Double-click resets to 220px
      fireEvent.keyDown(divider, { key: "ArrowRight", shiftKey: true });
      expect(sidebar.style.width).toBe("260px");
      fireEvent.doubleClick(divider);
      expect(sidebar.style.width).toBe("220px");
      expect(window.localStorage.getItem(DIFF_SIDEBAR_WIDTH_STORAGE_KEY)).toBe(
        "220",
      );
    } finally {
      window.ResizeObserver = originalResizeObserver;
    }
  });

  it("renders Load diff anyway button for large skipped files and invokes onLoadLargeFileDiff", async () => {
    const user = userEvent.setup();
    const onLoadLargeFileDiff = vi.fn().mockResolvedValue({
      path: "data/huge.json",
      status: "modified",
      added: 1,
      removed: 0,
      diff: "@@ -1 +1,2 @@\n {}\n+{\"loaded\":true}",
    });

    render(
      <DiffReviewPanel
        changes={[
          {
            path: "data/huge.json",
            status: "modified",
            added: 0,
            removed: 0,
            diff: "",
            diffOmittedReason: "File too large",
          },
        ]}
        onLoadLargeFileDiff={onLoadLargeFileDiff}
      />,
    );

    expect(
      screen.getByText("File too large — diff preview skipped."),
    ).toBeInTheDocument();
    const loadBtn = screen.getByTestId("diff-load-anyway-btn");
    expect(loadBtn).toHaveTextContent("Load diff anyway");

    await user.click(loadBtn);
    expect(onLoadLargeFileDiff).toHaveBeenCalledWith("data/huge.json");
  });
});
