import { describe, expect, it } from "vitest";
import {
  buildIssuePlanPrefill,
  buildTaskPlanPrefill,
  formatIssueForPlanner,
  formatTaskForPlanner,
} from "./plannerHandoff";
import type { IssueDetail, IssueSummary, QueuedTask } from "../types";

const SAMPLE_ISSUE: IssueSummary = {
  provider: "github",
  key: "144",
  displayKey: "#144",
  title: "Add Send to Planner action",
  url: "https://github.com/toolsmith-dev/helix/issues/144",
  state: "open",
  stateCategory: "open",
  assignees: [],
  labels: [
    { name: "enhancement", color: "0e8a16" },
    { name: "ui", color: "1d76db" },
  ],
  commentCount: 2,
  createdAt: "2026-12-20T00:00:00Z",
  updatedAt: "2026-12-26T00:00:00Z",
};

const SAMPLE_TASK: QueuedTask = {
  id: "task-1",
  projectId: "proj-1",
  title: "Refactor auth middleware",
  description: "Move token validation into a dedicated module.",
  prompt: "Extract JWT verification and add unit tests for expired tokens.",
  status: "queued",
  priority: 1,
  position: 0,
  executionMode: "prompt",
  configOptionsJson: "{}",
  useWorktree: true,
  sourceIssueKey: "#99",
  attemptCount: 0,
  maxRetries: 1,
  createdAt: "2026-12-26T00:00:00Z",
  updatedAt: "2026-12-26T00:00:00Z",
};

describe("plannerHandoff", () => {
  it("formats IssueSummary and IssueDetail with key, title, repo/URL, labels, and trimmed body", () => {
    const summaryText = formatIssueForPlanner(SAMPLE_ISSUE, {
      repository: "toolsmith-dev/helix",
    });
    expect(summaryText).toContain("#144: Add Send to Planner action");
    expect(summaryText).toContain("Repository: toolsmith-dev/helix");
    expect(summaryText).toContain(
      "URL: https://github.com/toolsmith-dev/helix/issues/144",
    );
    expect(summaryText).toContain("Labels: enhancement, ui");

    const detail: IssueDetail = {
      summary: SAMPLE_ISSUE,
      body: "A".repeat(3000),
      states: [],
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
    };
    const detailText = formatIssueForPlanner(detail);
    expect(detailText).toContain("#144: Add Send to Planner action");
    expect(detailText).toContain("…");
    expect(detailText.length).toBeLessThan(2800);
  });

  it("formats QueuedTask with title, priority, status, source issue, description, and prompt", () => {
    const text = formatTaskForPlanner(SAMPLE_TASK, { projectName: "Helix" });
    expect(text).toContain("Refactor auth middleware");
    expect(text).toContain("Priority: High");
    expect(text).toContain("Status: queued");
    expect(text).toContain("Project: Helix");
    expect(text).toContain("Issue: #99");
    expect(text).toContain("Move token validation into a dedicated module.");
    expect(text).toContain(
      "Prompt:\nExtract JWT verification and add unit tests for expired tokens.",
    );
  });

  it("builds unique requestIds and defaults starterMode to spec", () => {
    const first = buildIssuePlanPrefill({
      projectId: "proj-1",
      issue: SAMPLE_ISSUE,
    });
    const second = buildTaskPlanPrefill({
      projectId: "proj-1",
      task: SAMPLE_TASK,
    });

    expect(first.requestId).not.toBe(second.requestId);
    expect(first.projectId).toBe("proj-1");
    expect(first.starterMode).toBe("spec");
    expect(second.projectId).toBe("proj-1");
    expect(second.starterMode).toBe("spec");
  });
});
