import { describe, expect, it } from "vitest";
import type { CaptainWorkstreamSummary } from "../types";
import {
  type CaptainWorkstreamRef,
  filterWorkstreamsForPicker,
  findActiveWorkstreamToken,
  formatWorkstreamClipboardRef,
  formatWorkstreamPromptContext,
  prependWorkstreamPromptContext,
  resolveWorkstreamPickerState,
  stripActiveWorkstreamToken,
  toSentWorkstreamBadge,
  toWorkstreamRef,
} from "./captainWorkstreamRefs";

function makeWorkstream(
  overrides: Partial<CaptainWorkstreamSummary> & {
    sessionId: string;
    title: string;
  },
): CaptainWorkstreamSummary {
  return {
    projectId: "proj-1",
    projectName: "Helix",
    agentConnectionId: "agent-1",
    worktreePath: "/tmp/wt",
    worktreeBranch: "feat/default",
    isRunning: false,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    lastMessagePreview: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("captainWorkstreamRefs", () => {
  describe("toWorkstreamRef & toSentWorkstreamBadge", () => {
    it("snapshots workstream summary fields including queued state and workerNodeName", () => {
      const ws = makeWorkstream({
        sessionId: "ws-queued",
        title: "Refactor Auth",
        projectId: "p-auth",
        projectName: "Auth Service",
        worktreeBranch: "feat/auth-refactor",
        isQueued: true,
        isProjectCaptain: true,
        workerNodeId: "node-linux",
        dismissedAt: null,
      });

      const ref = toWorkstreamRef(ws, { workerNodeName: "Linux Builder" });
      expect(ref).toEqual({
        sessionId: "ws-queued",
        title: "Refactor Auth",
        state: "queued",
        projectId: "p-auth",
        projectName: "Auth Service",
        worktreeBranch: "feat/auth-refactor",
        isProjectCaptain: true,
        workerNodeId: "node-linux",
        workerNodeName: "Linux Builder",
        dismissedAt: null,
      });

      expect(toSentWorkstreamBadge(ref)).toEqual({
        sessionId: "ws-queued",
        title: "Refactor Auth",
        projectName: "Auth Service",
        worktreeBranch: "feat/auth-refactor",
        isProjectCaptain: true,
      });
    });

    it("omits optional fields from SentWorkstreamBadge when absent", () => {
      const badge = toSentWorkstreamBadge({
        sessionId: "ws-min",
        title: "  ",
        projectName: "  ",
        worktreeBranch: null,
        isProjectCaptain: false,
      });
      expect(badge).toEqual({
        sessionId: "ws-min",
        title: "ws-min",
      });
    });
  });

  describe("formatWorkstreamClipboardRef", () => {
    it("formats as Workstream \"<title>\" (session_id: <sessionId>)", () => {
      expect(
        formatWorkstreamClipboardRef({
          sessionId: "ws-abc-123",
          title: "Fix OAuth callback",
        }),
      ).toBe('Workstream "Fix OAuth callback" (session_id: ws-abc-123)');
    });

    it("falls back to sessionId when title is blank", () => {
      expect(
        formatWorkstreamClipboardRef({
          sessionId: "ws-abc-123",
          title: "   ",
        }),
      ).toBe('Workstream "ws-abc-123" (session_id: ws-abc-123)');
    });
  });

  describe("formatWorkstreamPromptContext & prependWorkstreamPromptContext", () => {
    it("returns empty string and leaves prompt unchanged when refs are empty", () => {
      expect(formatWorkstreamPromptContext([])).toBe("");
      expect(prependWorkstreamPromptContext("Check status", [])).toBe(
        "Check status",
      );
    });

    it("enriches refs with live state/metadata and resolves worker_node_name", () => {
      const chipSnapshot: CaptainWorkstreamRef = {
        sessionId: "ws-1",
        title: "Old Title",
        state: "running",
        projectName: "Helix",
        worktreeBranch: "feat/old",
      };

      const live = makeWorkstream({
        sessionId: "ws-1",
        title: 'Updated "Auth" & <OAuth>',
        state: "needs_you",
        projectName: "Helix Core",
        worktreeBranch: "feat/oauth-fix",
        isProjectCaptain: true,
        workerNodeId: "node-gpu",
      });

      const xml = formatWorkstreamPromptContext([chipSnapshot], [live], {
        workerNodeNames: { "node-gpu": "GPU Worker 1" },
      });

      expect(xml).toContain("<referenced_workstreams>");
      expect(xml).toContain("</referenced_workstreams>");
      expect(xml).toContain(
        '<workstream session_id="ws-1" title="Updated &quot;Auth&quot; &amp; &lt;OAuth&gt;" state="needs_you" project_name="Helix Core" worktree_branch="feat/oauth-fix" is_project_captain="true" worker_node_name="GPU Worker 1" />',
      );
    });

    it("falls back to chip snapshot when workstream is removed/missing from liveWorkstreams", () => {
      const removedRef: CaptainWorkstreamRef = {
        sessionId: "ws-gone",
        title: "Archived Migration",
        state: "merged",
        projectName: "Backend",
        worktreeBranch: "feat/db-migrate",
        workerNodeName: "Build Box",
      };

      const xml = formatWorkstreamPromptContext([removedRef], []);
      expect(xml).toContain(
        '<workstream session_id="ws-gone" title="Archived Migration" state="merged" project_name="Backend" worktree_branch="feat/db-migrate" worker_node_name="Build Box" />',
      );
    });

    it("deduplicates refs by sessionId and supports Map for workerNodeNames", () => {
      const refA: CaptainWorkstreamRef = {
        sessionId: "ws-1",
        title: "First",
        state: "ready",
        workerNodeId: "n1",
      };
      const refDup: CaptainWorkstreamRef = {
        sessionId: "ws-1",
        title: "Duplicate",
        state: "idle",
      };

      const prompt = prependWorkstreamPromptContext(
        "What is the latest test result?",
        [refA, refDup],
        [],
        { workerNodeNames: new Map([["n1", "Remote Mac"]]) },
      );

      expect(prompt.match(/session_id="ws-1"/g)).toHaveLength(1);
      expect(prompt).toContain('worker_node_name="Remote Mac"');
      expect(prompt.endsWith("\n\nWhat is the latest test result?")).toBe(true);
    });
  });

  describe("findActiveWorkstreamToken & stripActiveWorkstreamToken", () => {
    it("triggers at start-of-input and after whitespace", () => {
      expect(findActiveWorkstreamToken("#", 1)).toEqual({
        start: 0,
        end: 1,
        query: "",
      });
      expect(findActiveWorkstreamToken("#auth", 5)).toEqual({
        start: 0,
        end: 5,
        query: "auth",
      });
      expect(findActiveWorkstreamToken("Check #feat/login-2", 19)).toEqual({
        start: 6,
        end: 19,
        query: "feat/login-2",
      });
      expect(findActiveWorkstreamToken("Line 1\n#ws_1", 12)).toEqual({
        start: 7,
        end: 12,
        query: "ws_1",
      });
      expect(findActiveWorkstreamToken("Check #auth now", 11)).toEqual({
        start: 6,
        end: 11,
        query: "auth",
      });
    });

    it("never triggers mid-word, on URL fragments, Markdown headings, or other sigils", () => {
      expect(findActiveWorkstreamToken("PR#123", 6)).toBeNull();
      expect(findActiveWorkstreamToken("Fix issue#42", 12)).toBeNull();
      expect(
        findActiveWorkstreamToken("https://example.com/docs#section", 32),
      ).toBeNull();
      expect(findActiveWorkstreamToken("## Heading", 2)).toBeNull();
      expect(findActiveWorkstreamToken("### Subheading", 3)).toBeNull();
      expect(findActiveWorkstreamToken("Check @src/App.tsx", 18)).toBeNull();
      expect(findActiveWorkstreamToken("Run !brief", 10)).toBeNull();
      expect(findActiveWorkstreamToken("Use $review", 11)).toBeNull();
      expect(findActiveWorkstreamToken("#foo@bar", 8)).toBeNull();
      expect(findActiveWorkstreamToken("#foo!bar", 8)).toBeNull();
      expect(findActiveWorkstreamToken("#foo$bar", 8)).toBeNull();
      expect(findActiveWorkstreamToken("Check #auth now", 15)).toBeNull();
      expect(findActiveWorkstreamToken("#auth", 0)).toBeNull();
      expect(findActiveWorkstreamToken("#auth", 99)).toBeNull();
    });

    it("strips active token cleanly while collapsing surrounding whitespace", () => {
      const startInput = "#auth please check";
      const startTok = findActiveWorkstreamToken(startInput, 5)!;
      expect(stripActiveWorkstreamToken(startInput, startTok)).toEqual({
        nextInput: "please check",
        nextCursor: 0,
      });

      const midInput = "Please check #auth right now";
      const midTok = findActiveWorkstreamToken(midInput, 18)!;
      expect(stripActiveWorkstreamToken(midInput, midTok)).toEqual({
        nextInput: "Please check right now",
        nextCursor: 13,
      });

      const endInput = "Check #auth";
      const endTok = findActiveWorkstreamToken(endInput, 11)!;
      expect(stripActiveWorkstreamToken(endInput, endTok)).toEqual({
        nextInput: "Check ",
        nextCursor: 6,
      });
    });
  });

  describe("filterWorkstreamsForPicker", () => {
    const workstreams: CaptainWorkstreamSummary[] = [
      makeWorkstream({
        sessionId: "ws-merged",
        title: "Merged Feature",
        state: "merged",
        updatedAt: "2026-01-10T10:00:00Z",
      }),
      makeWorkstream({
        sessionId: "ws-idle",
        title: "Idle Investigation",
        state: "idle",
        updatedAt: "2026-01-10T12:00:00Z",
      }),
      makeWorkstream({
        sessionId: "ws-ready",
        title: "Ready PR",
        state: "ready",
        updatedAt: "2026-01-10T09:00:00Z",
      }),
      makeWorkstream({
        sessionId: "ws-queued",
        title: "Queued Build",
        isQueued: true,
        updatedAt: "2026-01-10T11:00:00Z",
      }),
      makeWorkstream({
        sessionId: "ws-running-old",
        title: "Running Older",
        state: "running",
        isRunning: true,
        updatedAt: "2026-01-10T08:00:00Z",
      }),
      makeWorkstream({
        sessionId: "ws-running-new",
        title: "Running Newer",
        state: "running",
        isRunning: true,
        updatedAt: "2026-01-10T15:00:00Z",
      }),
      makeWorkstream({
        sessionId: "ws-failed",
        title: "Failed Tests",
        state: "failed",
        updatedAt: "2026-01-10T07:00:00Z",
      }),
      makeWorkstream({
        sessionId: "ws-needs",
        title: "Needs Approval",
        hasPendingPermission: true,
        updatedAt: "2026-01-10T06:00:00Z",
      }),
      makeWorkstream({
        sessionId: "abc999-dismissed",
        title: "Archived Auth Cleanup",
        projectName: "Payments",
        worktreeBranch: "chore/legacy-auth",
        state: "ready",
        dismissedAt: "2026-01-09T00:00:00Z",
        updatedAt: "2026-01-09T00:00:00Z",
      }),
    ];

    it("returns active non-dismissed workstreams sorted by drawer priority then recency on empty query", () => {
      const result = filterWorkstreamsForPicker(workstreams, "");
      expect(result.map((w) => w.sessionId)).toEqual([
        "ws-needs",
        "ws-failed",
        "ws-running-new",
        "ws-running-old",
        "ws-queued",
        "ws-ready",
        "ws-idle",
        "ws-merged",
      ]);
      expect(resolveWorkstreamPickerState(workstreams[3])).toBe("queued");
    });

    it("includes dismissed/archived workstreams only when query is non-empty and matches title, projectName, worktreeBranch, or sessionId prefix", () => {
      // Matches archived by title
      expect(
        filterWorkstreamsForPicker(workstreams, "auth").map((w) => w.sessionId),
      ).toEqual(["abc999-dismissed"]);

      // Matches archived by projectName
      expect(
        filterWorkstreamsForPicker(workstreams, "payments").map(
          (w) => w.sessionId,
        ),
      ).toEqual(["abc999-dismissed"]);

      // Matches archived by worktreeBranch
      expect(
        filterWorkstreamsForPicker(workstreams, "legacy-auth").map(
          (w) => w.sessionId,
        ),
      ).toEqual(["abc999-dismissed"]);

      // Matches archived by sessionId prefix
      expect(
        filterWorkstreamsForPicker(workstreams, "abc999").map(
          (w) => w.sessionId,
        ),
      ).toEqual(["abc999-dismissed"]);

      // Does NOT match sessionId mid-string (must be prefix)
      expect(
        filterWorkstreamsForPicker(workstreams, "999-dismissed").map(
          (w) => w.sessionId,
        ),
      ).toEqual([]);
    });

    it("orders active matches before dismissed matches and respects excludeSessionIds", () => {
      const withActiveAuth = [
        ...workstreams,
        makeWorkstream({
          sessionId: "ws-active-auth",
          title: "Active Auth Fix",
          state: "idle",
        }),
      ];

      expect(
        filterWorkstreamsForPicker(withActiveAuth, "auth").map(
          (w) => w.sessionId,
        ),
      ).toEqual(["ws-active-auth", "abc999-dismissed"]);

      expect(
        filterWorkstreamsForPicker(withActiveAuth, "auth", {
          excludeSessionIds: ["ws-active-auth"],
        }).map((w) => w.sessionId),
      ).toEqual(["abc999-dismissed"]);
    });
  });
});
