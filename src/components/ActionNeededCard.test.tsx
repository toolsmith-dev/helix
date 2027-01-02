import { useLayoutEffect, useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AppTooltipLayer from "./AppTooltipLayer";
import ActionNeededCard, {
  DISMISSED_ACTION_ITEMS_KEY,
  buildActionNeededFallbackFromActivity,
  canQuickApproveActionNeededItem,
  deriveProjectHealthState,
  dismissActionItemAndSync,
  loadDismissedActionItemIds,
  pruneDismissedActionItemIds,
  quickApproveActionNeededItem,
  reconcileProjectActivitySummary,
  saveDismissedActionItemIds,
  subscribeDismissedActionItemIds,
  syncDismissedActionItemIds,
  syncDismissedActionItemIdsFromSummary,
} from "./ActionNeededCard";
import * as api from "../api";
import type {
  ActionNeededItem,
  Project,
  ProjectActivitySummary,
} from "../types";

vi.mock("../api", () => ({
  resolvePermissionAction: vi.fn(),
  resolveWorkflowGate: vi.fn(),
  respondPermission: vi.fn(),
  answerSessionQuestion: vi.fn(),
  replyToNotification: vi.fn(),
  dismissInboxActionItem: vi.fn(),
  dismissNotification: vi.fn(),
  approveQueuedTask: vi.fn(),
  cancelQueuedTask: vi.fn(),
  retryTeamworkTask: vi.fn(),
  resumeTeamworkRun: vi.fn(),
  snoozeSession: vi.fn(),
}));

describe("ActionNeededCard helpers & component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);
    vi.mocked(api.resolvePermissionAction).mockResolvedValue(undefined);
    vi.mocked(api.resolveWorkflowGate).mockResolvedValue({
      runId: "run-368",
      taskId: "gate-task-1",
      taskKey: "merge_gate",
      decision: "approve",
      resetTaskKeys: [],
      alreadyResolved: false,
      taskStatus: "completed",
      runStatus: "running",
    } as never);
    vi.mocked(api.approveQueuedTask).mockResolvedValue({} as never);
    vi.mocked(api.cancelQueuedTask).mockResolvedValue({} as never);
    vi.mocked(api.retryTeamworkTask).mockResolvedValue({} as never);
    vi.mocked(api.resumeTeamworkRun).mockResolvedValue({} as never);
    vi.mocked(api.snoozeSession).mockResolvedValue({} as never);
  });

  it("caps saved dismissedActionIds to 200 entries, notifies subscribers, and prunes resolved IDs", () => {
    const onChange = vi.fn();
    const unsub = subscribeDismissedActionItemIds(onChange);

    const many = new Set<string>();
    for (let i = 0; i < 210; i++) {
      many.add(`item-${i}`);
    }
    saveDismissedActionItemIds(many);

    const loaded = loadDismissedActionItemIds();
    expect(loaded.size).toBe(200);
    expect(loaded.has("item-0")).toBe(false);
    expect(loaded.has("item-209")).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Cross-tab StorageEvent also triggers subscriber
    window.dispatchEvent(
      new StorageEvent("storage", { key: DISMISSED_ACTION_ITEMS_KEY }),
    );
    expect(onChange).toHaveBeenCalledTimes(2);

    // Pruning removes IDs no longer in the active backend list
    const pruned = pruneDismissedActionItemIds(["item-209"]);
    expect(Array.from(pruned)).toEqual(["item-209"]);
    expect(Array.from(loadDismissedActionItemIds())).toEqual(["item-209"]);
    expect(onChange).toHaveBeenCalledTimes(3);

    // Pruning again with no removals does not emit redundant events
    pruneDismissedActionItemIds(["item-209", "item-new"]);
    expect(onChange).toHaveBeenCalledTimes(3);

    unsub();
  });

  it("optimistically dismisses via dismissActionItemAndSync, persists to backend, preserves in-flight IDs, and hydrates from InboxSummary", async () => {
    let resolveRpc!: (ids: string[]) => void;
    vi.mocked(api.dismissInboxActionItem).mockReturnValueOnce(
      new Promise<string[]>((resolve) => {
        resolveRpc = resolve;
      }),
    );

    const onChange = vi.fn();
    const unsub = subscribeDismissedActionItemIds(onChange);

    // Optimistically updates localStorage & subscribers immediately while calling backend RPC
    const optimistic = dismissActionItemAndSync("perm:req-1");
    expect(optimistic.has("perm:req-1")).toBe(true);
    expect(loadDismissedActionItemIds().has("perm:req-1")).toBe(true);
    expect(api.dismissInboxActionItem).toHaveBeenCalledWith("perm:req-1");
    expect(onChange).toHaveBeenCalledTimes(1);

    // A stale backend sync arriving while the RPC is still in-flight preserves the pending ID
    syncDismissedActionItemIds(["teamwork:old"]);
    expect(Array.from(loadDismissedActionItemIds()).sort()).toEqual([
      "perm:req-1",
      "teamwork:old",
    ]);

    // Resolving the RPC reconciles with the authoritative backend list
    await act(async () => {
      resolveRpc(["perm:req-1"]);
      await Promise.resolve();
    });
    expect(Array.from(loadDismissedActionItemIds())).toEqual(["perm:req-1"]);

    // Hydrating from InboxSummary with authoritative dismissedActionItemIds replaces local state (e.g. restore on another device)
    syncDismissedActionItemIdsFromSummary({
      actionNeeded: [],
      dismissedActionItemIds: [],
    });
    expect(Array.from(loadDismissedActionItemIds())).toEqual([]);

    // Offline / rejected RPC keeps optimistic localStorage dismissal intact
    vi.mocked(api.dismissInboxActionItem).mockRejectedValueOnce(
      new Error("offline"),
    );
    dismissActionItemAndSync("q:s-offline");
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadDismissedActionItemIds().has("q:s-offline")).toBe(true);

    unsub();
  });

  it("respects canRetry and canResume in canQuickApproveActionNeededItem and quickApproveActionNeededItem", async () => {
    const retryableTeamwork: ActionNeededItem = {
      id: "teamwork:t1",
      kind: "teamwork_blocked",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "s-tw",
      sessionTitle: "Run 1",
      title: "Worker failed",
      subtitle: null,
      createdAt: "2026-01-03T12:00:00Z",
      payload: {
        runId: "run-1",
        taskId: "t1",
        taskKey: "T1",
        role: "backend",
        taskStatus: "failed",
        runStatus: "paused",
        sessionId: "s-tw",
        canRetry: true,
        canResume: true,
      },
    };

    const resumeOnlyTeamwork: ActionNeededItem = {
      ...retryableTeamwork,
      id: "teamwork:run:run-2",
      payload: {
        runId: "run-2",
        taskId: null,
        taskKey: null,
        role: null,
        taskStatus: "failed",
        runStatus: "failed",
        sessionId: "s-tw-2",
        canRetry: false,
        canResume: true,
      },
    };

    const nonActionableTeamwork: ActionNeededItem = {
      ...retryableTeamwork,
      id: "teamwork:t3",
      payload: {
        runId: "run-3",
        taskId: "t3",
        taskKey: "T3",
        role: "qa",
        taskStatus: "blocked",
        runStatus: "running",
        sessionId: "s-tw-3",
        canRetry: false,
        canResume: false,
      },
    };

    expect(canQuickApproveActionNeededItem(retryableTeamwork)).toBe(true);
    expect(canQuickApproveActionNeededItem(resumeOnlyTeamwork)).toBe(true);
    expect(canQuickApproveActionNeededItem(nonActionableTeamwork)).toBe(false);

    expect(await quickApproveActionNeededItem(retryableTeamwork)).toBe(true);
    expect(api.retryTeamworkTask).toHaveBeenCalledWith("t1");
    expect(api.resumeTeamworkRun).not.toHaveBeenCalled();

    expect(await quickApproveActionNeededItem(resumeOnlyTeamwork)).toBe(true);
    expect(api.resumeTeamworkRun).toHaveBeenCalledWith("run-2");

    expect(await quickApproveActionNeededItem(nonActionableTeamwork)).toBe(false);
  });

  it("renders Resume (not Retry) for failed teamwork runs with taskId=null and canRetry=false", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();

    const item: ActionNeededItem = {
      id: "teamwork:run:run-deadlock",
      kind: "teamwork_blocked",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "s-tw",
      sessionTitle: "Teamwork Run",
      title: "Planner failed",
      subtitle: "Dependency deadlock",
      createdAt: "2026-01-03T12:00:00Z",
      payload: {
        runId: "run-deadlock",
        taskId: null,
        taskKey: null,
        role: null,
        taskStatus: "failed",
        runStatus: "failed",
        sessionId: "s-tw",
        runError: "Circular task dependency detected",
        canRetry: false,
        canResume: true,
      },
    };

    render(
      <ActionNeededCard
        item={item}
        onOpenSession={vi.fn()}
        onResolved={onResolved}
      />,
    );

    expect(
      screen.queryByRole("button", { name: /Retry/i }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Resume/i }));
    expect(api.resumeTeamworkRun).toHaveBeenCalledWith("run-deadlock");
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it("rejects past custom snooze timestamps, accepts future ones, and closes portaled menu on Escape", async () => {
    const user = userEvent.setup();
    const item: ActionNeededItem = {
      id: "perm:req-snooze",
      kind: "pending_permission",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "s-1",
      sessionTitle: "Fix checkout",
      title: "run_command",
      subtitle: "Tool permission requested",
      createdAt: "2026-01-03T12:00:00Z",
      payload: {
        requestId: "req-snooze",
        sessionId: "s-1",
        toolName: "run_command",
      },
    };

    render(<ActionNeededCard item={item} onOpenSession={vi.fn()} />);

    // Open snooze menu (portaled to document.body)
    await user.click(
      screen.getByRole("button", { name: "Snooze run_command" }),
    );
    const menu = screen.getByRole("menu", { name: "Snooze presets" });
    expect(menu.parentElement).toBe(document.body);

    // Enter a past timestamp -> should show inline validation error and not call API
    const input = screen.getByLabelText("Custom snooze time");
    fireEvent.change(input, { target: { value: "2020-01-01T10:00" } });
    await user.click(
      screen.getByRole("button", { name: "Set Custom Snooze" }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Choose a future time");
    expect(api.snoozeSession).not.toHaveBeenCalled();

    // Press Escape -> closes menu
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("menu", { name: "Snooze presets" }),
    ).not.toBeInTheDocument();

    // Re-open and enter a future timestamp -> calls snoozeSession
    await user.click(
      screen.getByRole("button", { name: "Snooze run_command" }),
    );
    const futureInput = screen.getByLabelText("Custom snooze time");
    const futureDate = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const localIso = `${futureDate.getFullYear()}-${pad(futureDate.getMonth() + 1)}-${pad(futureDate.getDate())}T${pad(futureDate.getHours())}:${pad(futureDate.getMinutes())}`;
    fireEvent.change(futureInput, { target: { value: localIso } });
    await user.click(
      screen.getByRole("button", { name: "Set Custom Snooze" }),
    );
    expect(api.snoozeSession).toHaveBeenCalledWith(
      "s-1",
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    );
  });

  it("buildActionNeededFallbackFromActivity builds pending_permission and task_needs_review items", () => {
    const projects: Project[] = [
      {
        id: "p1",
        name: "Payments",
        description: "",
        instructions: "",
        working_dir: "C:\\payments",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#f59e0b",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const activityById: Record<string, ProjectActivitySummary> = {
      p1: {
        projectId: "p1",
        lifecycleStatus: "active",
        pinned: false,
        groupName: null,
        sortOrder: 0,
        accentColor: "#f59e0b",
        runningSessionsCount: 1,
        runningTasksCount: 0,
        queuedTasksCount: 0,
        needsReviewTasksCount: 1,
        pendingPermissionsCount: 1,
        needsAttentionCount: 2,
        lastActivityAt: "2026-01-03T12:00:00Z",
        autoStart: true,
        maxConcurrency: 1,
        healthState: "needs_you",
        activeSessions: [
          {
            sessionId: "s-1",
            title: "Stripe fix",
            isTeamwork: false,
            hasPendingPermission: true,
          },
        ],
        runningTasks: [],
        needsReviewTasks: [
          {
            taskId: "t-1",
            title: "Review PR",
            status: "needs_review",
            sessionId: "s-2",
            worktreeBranch: "task/review",
            prUrl: null,
          },
        ],
        pendingPermissions: [
          {
            requestId: "r-1",
            sessionId: "s-1",
            projectId: "p1",
            toolName: "write_file",
            eventPayload: {},
          },
        ],
      },
    };

    const items = buildActionNeededFallbackFromActivity(projects, activityById);
    expect(items).toHaveLength(2);
    expect(items[0].id).toBe("perm:r-1");
    expect(items[0].sessionTitle).toBe("Stripe fix");
    expect(items[1].id).toBe("task_review:t-1");
    expect(items[1].subtitle).toBe("task/review · Needs review");
  });

  it("reconciles project activity summary when action items are dismissed", () => {
    const summary: ProjectActivitySummary = {
      projectId: "p1",
      lifecycleStatus: "active",
      pinned: false,
      groupName: null,
      sortOrder: 0,
      accentColor: null,
      runningSessionsCount: 0,
      runningTasksCount: 0,
      queuedTasksCount: 0,
      needsReviewTasksCount: 0,
      pendingPermissionsCount: 0,
      pendingQuestionsCount: 1,
      blockedTeamworkCount: 1,
      actionNotificationsCount: 0,
      needsAttentionCount: 2,
      lastActivityAt: "2026-01-03T12:00:00Z",
      autoStart: false,
      maxConcurrency: 1,
      healthState: "needs_you",
      activeSessions: [],
      runningTasks: [],
      needsReviewTasks: [],
      pendingPermissions: [],
    };
    const rawItems: ActionNeededItem[] = [
      {
        id: "question:s1:m1",
        kind: "pending_question",
        projectId: "p1",
        projectName: "Helix",
        projectAccentColor: null,
        sessionId: "s1",
        sessionTitle: "Grill Me",
        title: "Which transport?",
        subtitle: "Waiting for your answer",
        createdAt: "2026-01-03T11:00:00Z",
        payload: { sessionId: "s1", messageId: "m1", questions: {} },
      },
      {
        id: "teamwork:run:r1",
        kind: "teamwork_blocked",
        projectId: "p1",
        projectName: "Helix",
        projectAccentColor: null,
        sessionId: "s2",
        sessionTitle: "Teamwork Planning",
        title: "Teamwork failed",
        subtitle: "Planner produced no tasks",
        createdAt: "2026-01-02T10:00:00Z",
        payload: { runId: "r1", sessionId: "s2", runStatus: "failed" },
      },
    ];

    // Partial dismissal keeps healthState as needs_you with count 1
    const partial = reconcileProjectActivitySummary(
      summary,
      rawItems,
      new Set(["question:s1:m1"]),
    );
    expect(partial.needsAttentionCount).toBe(1);
    expect(partial.pendingQuestionsCount).toBe(0);
    expect(partial.blockedTeamworkCount).toBe(1);
    expect(partial.healthState).toBe("needs_you");

    // Dismissing all items clears needs_you -> idle
    const cleared = reconcileProjectActivitySummary(
      summary,
      rawItems,
      new Set(["question:s1:m1", "teamwork:run:r1"]),
    );
    expect(cleared.needsAttentionCount).toBe(0);
    expect(cleared.pendingQuestionsCount).toBe(0);
    expect(cleared.blockedTeamworkCount).toBe(0);
    expect(cleared.healthState).toBe("idle");

    // If project has running sessions, clearing all attention items transitions to busy
    const busyReconciled = reconcileProjectActivitySummary(
      { ...summary, runningSessionsCount: 1 },
      rawItems,
      new Set(["question:s1:m1", "teamwork:run:r1"]),
    );
    expect(busyReconciled.healthState).toBe("busy");
  });

  it("deriveProjectHealthState prioritizes paused and archived over stale attention or running counts", () => {
    expect(deriveProjectHealthState("paused", 3, 2, 1, 4, true, false)).toBe(
      "paused",
    );
    expect(deriveProjectHealthState("archived", 3, 2, 1, 4, true, false)).toBe(
      "archived",
    );
    expect(deriveProjectHealthState("active", 1, 1, 0, 0, true, false)).toBe(
      "needs_you",
    );
    expect(deriveProjectHealthState("active", 0, 1, 0, 0, true, false)).toBe(
      "busy",
    );
  });

  it("dismissing a task_needs_review card calls cancelQueuedTask on the backend instead of localStorage-only dismissal", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    const onDismissItem = vi.fn();

    const reviewItem: ActionNeededItem = {
      id: "task_review:t-rev-1",
      kind: "task_needs_review",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "s-rev-1",
      sessionTitle: "Fix invoice totals",
      title: "Fix invoice totals",
      subtitle: "task/invoice-fix · Needs review",
      createdAt: "2026-01-03T12:00:00Z",
      payload: {
        taskId: "t-rev-1",
        title: "Fix invoice totals",
        sessionId: "s-rev-1",
        worktreeBranch: "task/invoice-fix",
        prUrl: null,
      },
    };

    render(
      <ActionNeededCard
        item={reviewItem}
        onOpenSession={vi.fn()}
        onDismissItem={onDismissItem}
        onResolved={onResolved}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Dismiss Fix invoice totals" }),
    );

    expect(api.cancelQueuedTask).toHaveBeenCalledWith("t-rev-1");
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onDismissItem).not.toHaveBeenCalled();
  });

  it("renders only the single unified AppTooltipLayer tooltip on Snooze and Dismiss buttons without duplicate inline tooltips", () => {
    vi.useFakeTimers();
    try {
      const item: ActionNeededItem = {
        id: "perm:req-tooltip",
        kind: "pending_permission",
        projectId: "p1",
        projectName: "Payments",
        projectAccentColor: null,
        sessionId: "s-1",
        sessionTitle: "Fix checkout",
        title: "run_command",
        subtitle: "Tool permission requested",
        createdAt: "2026-01-03T12:00:00Z",
        payload: {
          requestId: "req-tooltip",
          sessionId: "s-1",
          toolName: "run_command",
        },
      };

      const { container } = render(
        <div>
          <AppTooltipLayer />
          <ActionNeededCard
            item={item}
            onOpenSession={vi.fn()}
            onDismissItem={vi.fn()}
          />
        </div>,
      );

      // No duplicate inline CSS hover tooltip spans inside the card
      expect(
        container.querySelector('span[aria-hidden="true"]'),
      ).not.toBeInTheDocument();

      const snoozeBtn = screen.getByRole("button", {
        name: "Snooze run_command",
      });
      const dismissBtn = screen.getByRole("button", {
        name: "Dismiss run_command",
      });

      expect(snoozeBtn).toHaveAttribute("title", "Snooze session");
      expect(dismissBtn).toHaveAttribute("title", "Archive / Dismiss");

      // Hover Snooze -> single unified tooltip from AppTooltipLayer
      fireEvent.mouseOver(snoozeBtn);
      act(() => {
        vi.advanceTimersByTime(160);
      });
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("Snooze session");
      fireEvent.mouseOut(snoozeBtn);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      // Hover Dismiss -> single unified tooltip from AppTooltipLayer
      fireEvent.mouseOver(dismissBtn);
      act(() => {
        vi.advanceTimersByTime(160);
      });
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
      expect(screen.getByRole("tooltip")).toHaveTextContent("Archive / Dismiss");
      fireEvent.mouseOut(dismissBtn);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      // Opening the Snooze menu suppresses the title tooltip while open
      fireEvent.click(snoozeBtn);
      expect(snoozeBtn).not.toHaveAttribute("title");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Markdown in pending_question header, body, and option chips and prevents link clicks from selecting or submitting", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onResolved = vi.fn();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    vi.mocked(api.answerSessionQuestion).mockResolvedValue(undefined as never);

    try {
      const questionBody = [
        "Pick a **migration** *plan* for `schema.sql`:",
        "See [RFC](https://example.com/rfc) for context.",
        "",
        "- Keep zero downtime",
        "- Preserve audit logs",
        "",
        "1. Run dry-run",
        "2. Apply migration",
      ].join("\n");

      const item: ActionNeededItem = {
        id: "question:s-md:m-md",
        kind: "pending_question",
        projectId: "p1",
        projectName: "Helix",
        projectAccentColor: null,
        sessionId: "s-md",
        sessionTitle: "DB Migration",
        title: "Choose **migration** `mode` ([guide](https://example.com/header-guide))",
        subtitle: "Waiting for your answer",
        createdAt: "2026-01-03T12:00:00Z",
        payload: {
          sessionId: "s-md",
          messageId: "m-md",
          questions: {
            questions: [
              {
                question: questionBody,
                is_multi_select: false,
                options: [
                  "(Recommended) **Online** `v2` ([spec](https://example.com/opt-spec))",
                  "*Offline* window",
                ],
              },
            ],
          },
        },
      };

      const { container } = render(
        <ActionNeededCard
          item={item}
          onOpenSession={vi.fn()}
          onSelect={onSelect}
          onResolved={onResolved}
        />,
      );

      // Header inline Markdown + stripped tooltip
      const headerRoot = container.querySelector(
        '[data-markdown-root="true"][title]',
      );
      expect(headerRoot?.getAttribute("title")).toBe(
        "Choose migration mode (guide)",
      );
      expect(screen.getByText("mode").tagName).toBe("CODE");

      // Body compact Markdown (bold, italics, inline code, links, lists, paragraphs)
      expect(screen.getByText("plan").tagName).toBe("EM");
      expect(screen.getByText("schema.sql").tagName).toBe("CODE");
      expect(screen.getByRole("link", { name: "RFC" })).toHaveAttribute(
        "href",
        "https://example.com/rfc",
      );
      expect(container.querySelectorAll("ul li")).toHaveLength(2);
      expect(container.querySelectorAll("ol li")).toHaveLength(2);

      // Option chip inline Markdown + stripped tooltip
      const chipsWrap = screen.getByTestId(
        "question-option-chips-question:s-md:m-md",
      );
      expect(screen.getByText("Online").tagName).toBe("STRONG");
      expect(screen.getByText("v2").tagName).toBe("CODE");
      expect(screen.getByText("Offline").tagName).toBe("EM");
      const firstChip = chipsWrap.querySelector('[role="button"]');
      expect(firstChip?.getAttribute("title")).not.toContain("**");
      expect(firstChip?.getAttribute("title")).not.toContain("`");

      // Clicking a link in the header opens URL without selecting the card
      await user.click(screen.getByRole("link", { name: "guide" }));
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/header-guide",
        "_blank",
        "noreferrer",
      );
      expect(onSelect).not.toHaveBeenCalled();

      // Clicking a link in the body opens URL without selecting the card
      await user.click(screen.getByRole("link", { name: "RFC" }));
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/rfc",
        "_blank",
        "noreferrer",
      );
      expect(onSelect).not.toHaveBeenCalled();

      // Clicking a link inside an option chip opens URL without submitting the option
      await user.click(screen.getByRole("link", { name: "spec" }));
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/opt-spec",
        "_blank",
        "noreferrer",
      );
      expect(api.answerSessionQuestion).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();

      // Clicking the option chip itself submits the answer
      await user.click(screen.getByText("Offline"));
      expect(api.answerSessionQuestion).toHaveBeenCalledWith(
        "s-md",
        "*Offline* window",
      );
      expect(onResolved).toHaveBeenCalledTimes(1);
    } finally {
      openSpy.mockRestore();
    }
  });
  it("renders captain_milestone with green Milestone badge, Jump to Captain, suggestedActions quick replies, inline reply, snooze, and dismiss", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const onResolved = vi.fn();
    vi.mocked(api.replyToNotification).mockResolvedValue({} as never);
    vi.mocked(api.dismissNotification).mockResolvedValue({} as never);

    const milestoneItem: ActionNeededItem = {
      id: "notif:cap-m1",
      kind: "agent_notification",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "cap-sess-1",
      sessionTitle: "Workspace Captain",
      title: "PR #42 ready for merge",
      subtitle: null,
      createdAt: "2026-12-25T12:00:00Z",
      payload: {
        notificationId: "cap-m1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "PR #42 ready for merge",
        body: "All checks passed on workstream feat/auth-refresh. Ready to merge?",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-sess-1",
          messageId: "msg-1",
          suggestedActions: [
            { label: "Merge PR", prompt: "Please merge PR #42 now." },
            { label: "Hold off", prompt: "Hold off on merging until QA signs off." },
          ],
          workstreamStatus: "ready",
          needsAttention: true,
        }),
      },
    };

    render(
      <ActionNeededCard
        item={milestoneItem}
        hoverJumpButton
        onOpenSession={onOpenSession}
        onResolved={onResolved}
      />,
    );

    // Distinct green Milestone badge instead of generic Agent Alert
    expect(screen.getByText("Milestone")).toBeInTheDocument();
    expect(screen.queryByText("Agent Alert")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "All checks passed on workstream feat/auth-refresh. Ready to merge?",
      ),
    ).toBeInTheDocument();

    // Jump to message button opens the Captain session targeting the linked messageId + notificationId
    const jumpBtn = screen.getByRole("button", { name: /Jump to message/i });
    await user.click(jumpBtn);
    expect(onOpenSession).toHaveBeenCalledWith("cap-sess-1", "p1", {
      messageId: "msg-1",
      notificationId: "cap-m1",
    });

    // Suggested quick-reply actions send prompt via replyToNotification
    const actionsWrap = screen.getByTestId(
      "milestone-suggested-actions-notif:cap-m1",
    );
    expect(actionsWrap).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Merge PR" }));
    expect(api.replyToNotification).toHaveBeenCalledWith(
      "cap-m1",
      "Please merge PR #42 now.",
    );
    expect(onResolved).toHaveBeenCalledTimes(1);

    // Inline reply box also sends via replyToNotification
    const replyInput = screen.getByPlaceholderText("Reply to Captain...");
    await user.type(replyInput, "Looks good, ship it");
    await user.click(screen.getByRole("button", { name: "Reply" }));
    expect(api.replyToNotification).toHaveBeenCalledWith(
      "cap-m1",
      "Looks good, ship it",
    );

    // Snooze button is present
    expect(
      screen.getByRole("button", { name: "Snooze PR #42 ready for merge" }),
    ).toBeInTheDocument();

    // Dismiss button calls dismissNotification
    await user.click(
      screen.getByRole("button", { name: "Dismiss PR #42 ready for merge" }),
    );
    expect(api.dismissNotification).toHaveBeenCalledWith("cap-m1");
  });

  it("keeps permission card headers stacked with wrapping action buttons below so narrow drawer and mobile viewports never squish titles", () => {
    const permItem: ActionNeededItem = {
      id: "perm:mobile-layout-1",
      kind: "pending_permission",
      projectId: "p1",
      projectName: "cloud-workers",
      projectAccentColor: null,
      sessionId: "s-perm",
      sessionTitle: "Migration runner",
      title: "Run shell command",
      subtitle: "Tool permission requested",
      createdAt: "2026-12-25T12:00:00Z",
      payload: {
        requestId: "mobile-layout-1",
        sessionId: "s-perm",
        toolName: "run_command",
        command: "cargo test --workspace",
      },
    };

    render(
      <ActionNeededCard
        item={permItem}
        onOpenSession={vi.fn()}
        onDismissItem={vi.fn()}
      />,
    );

    const header = screen.getByTestId(
      "action-needed-header-perm:mobile-layout-1",
    );
    expect(header.className).toContain("flex-col");
    expect(header.className).toContain("min-w-0");
    expect(header.className).not.toContain("sm:flex-row");
    expect(header.className).not.toContain("sm:justify-between");

    const actions = screen.getByTestId(
      "action-needed-actions-perm:mobile-layout-1",
    );
    expect(actions.className).toContain("flex-wrap");
    expect(actions.className).not.toContain("sm:shrink-0");
    expect(actions.className).not.toContain("sm:justify-end");
    expect(actions.className).not.toMatch(/(?:^|\s)shrink-0(?:\s|$)/);

    expect(screen.getByText("Run shell command")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Jump/i })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Allow Once/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Allow Session/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Deny run_command" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Dismiss Run shell command" }),
    ).toBeInTheDocument();
  });

  it("renders Markdown cleanly in Captain milestone & notification ActionNeededCard title/body with stripped plain-text tooltips and link stopPropagation", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    try {
      const milestoneItem: ActionNeededItem = {
        id: "notif:cap-md-111",
        kind: "agent_notification",
        projectId: "p1",
        projectName: "Helix",
        projectAccentColor: null,
        sessionId: "cap-sess-111",
        sessionTitle: "Captain",
        title:
          "Shipped **Inbox Markdown** in `ActionNeededCard.tsx` ([PR #109](https://github.com/toolsmith-dev/helix/pull/109))",
        subtitle: null,
        createdAt: "2026-12-26T10:00:00Z",
        payload: {
          notificationId: "cap-md-111",
          kind: "captain_milestone",
          urgency: "action_needed",
          title:
            "Shipped **Inbox Markdown** in `ActionNeededCard.tsx` ([PR #109](https://github.com/toolsmith-dev/helix/pull/109))",
          body: [
            "Completed **milestone** updates for `UnifiedInboxView.tsx`:",
            "- Verified [#109](https://github.com/toolsmith-dev/helix/pull/109) checks",
            "- Stripped raw Markdown from hover tooltips",
          ].join("\n"),
          actionPayloadJson: JSON.stringify({
            captainSessionId: "cap-sess-111",
            suggestedActions: [
              {
                label: "Merge PR",
                prompt: "Merge **[PR #109](https://github.com/toolsmith-dev/helix/pull/109)** now",
              },
            ],
          }),
        },
      };

      const { container } = render(
        <div>
          <AppTooltipLayer />
          <ActionNeededCard
            item={milestoneItem}
            onSelect={onSelect}
            onOpenSession={vi.fn()}
          />
        </div>,
      );

      // Header renders inline Markdown as real HTML
      expect(screen.getByText("Inbox Markdown").tagName).toBe("STRONG");
      expect(screen.getByText("ActionNeededCard.tsx").tagName).toBe("CODE");
      const headerLink = screen.getByRole("link", { name: "PR #109" });
      expect(headerLink).toHaveAttribute(
        "href",
        "https://github.com/toolsmith-dev/helix/pull/109",
      );
      expect(headerLink).toHaveAttribute("target", "_blank");
      expect(headerLink).toHaveAttribute("rel", "noopener noreferrer");

      // Header tooltip has stripped plain text (no raw **, `, or [label](url))
      const headerRoot = container.querySelector(
        '[data-markdown-root="true"][title]',
      );
      expect(headerRoot?.getAttribute("title")).toBe(
        "Shipped Inbox Markdown in ActionNeededCard.tsx (PR #109)",
      );
      expect(headerRoot?.getAttribute("title")).not.toContain("**");
      expect(headerRoot?.getAttribute("title")).not.toContain("`");
      expect(headerRoot?.getAttribute("title")).not.toContain("](");

      // Body renders bold, inline code, links, and bullet list as real HTML
      expect(screen.getByText("milestone").tagName).toBe("STRONG");
      expect(screen.getByText("UnifiedInboxView.tsx").tagName).toBe("CODE");
      const bodyLink = screen.getByRole("link", { name: "#109" });
      expect(bodyLink).toHaveAttribute(
        "href",
        "https://github.com/toolsmith-dev/helix/pull/109",
      );
      expect(bodyLink).toHaveAttribute("target", "_blank");
      expect(bodyLink).toHaveAttribute("rel", "noopener noreferrer");
      expect(container.querySelectorAll("ul li")).toHaveLength(2);

      // Suggested action tooltip also strips Markdown
      const suggestedBtn = screen.getByRole("button", { name: "Merge PR" });
      expect(suggestedBtn.getAttribute("title")).toBe("Merge PR #109 now");

      // Clicking a link inside the card opens URL and does NOT trigger card selection
      await user.click(bodyLink);
      expect(openSpy).toHaveBeenCalledWith(
        "https://github.com/toolsmith-dev/helix/pull/109",
        "_blank",
        "noreferrer",
      );
      expect(onSelect).not.toHaveBeenCalled();

      // Hovering a link inside the titled header suppresses ancestor native title
      // so AppTooltipLayer never produces doubled tooltips
      vi.useFakeTimers();
      try {
        fireEvent.mouseOver(headerLink);
        act(() => {
          vi.advanceTimersByTime(160);
        });
        expect(screen.getAllByRole("tooltip")).toHaveLength(1);
        expect(screen.getByRole("tooltip")).toHaveTextContent(
          "https://github.com/toolsmith-dev/helix/pull/109",
        );
        expect(headerRoot).not.toHaveAttribute("title");
        fireEvent.mouseOut(headerLink);
        expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
        expect(headerRoot).toHaveAttribute(
          "title",
          "Shipped Inbox Markdown in ActionNeededCard.tsx (PR #109)",
        );
      } finally {
        vi.useRealTimers();
      }
    } finally {
      openSpy.mockRestore();
    }
  });

  it("falls back to notification payload title when item.title is empty and omits identical body", () => {
    const item: ActionNeededItem = {
      id: "notif:n-fallback",
      kind: "agent_notification",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      sessionId: "cap-1",
      sessionTitle: "Workspace Captain",
      title: "   ",
      subtitle: null,
      createdAt: "2026-12-29T10:00:00Z",
      payload: {
        notificationId: "n-fallback",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "PR #345 ready to merge — Lean Captain MCP params",
        body: "**PR #345 ready to merge — Lean Captain MCP params**",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "cap-1",
          messageId: "m-345",
          suggestedActions: [{ label: "Approve", prompt: "Approve PR #345" }],
        }),
      },
    };

    render(
      <ActionNeededCard
        item={item}
        onOpenSession={vi.fn()}
      />,
    );

    const matches = screen.getAllByText(
      "PR #345 ready to merge — Lean Captain MCP params",
    );
    expect(matches).toHaveLength(1);
  });

  it("renders amber WorkflowApprovalGate card with summary pills, expandable artifact/output previews, steering note, Approve/Request Changes/Abort confirmation, and double-click guard", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    const gateItem: ActionNeededItem = {
      id: "workflow_gate:gate-task-1",
      kind: "workflow_approval_gate",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      sessionId: "cap-1",
      sessionTitle: "Workspace Captain",
      title: "Ready to Merge PR #368?",
      subtitle: "Feature Ship Pipeline · Merge PR #368",
      createdAt: "2026-12-29T10:00:00Z",
      payload: {
        runId: "run-368",
        taskId: "gate-task-1",
        taskKey: "merge_gate",
        sessionId: "cap-1",
        workflowName: "Feature Ship Pipeline",
        stageName: "Merge PR #368",
        title: "Ready to Merge PR #368?",
        summary: "feat(workflows): add durable gate sync · +412 / -38",
        prompt: "Review checks and previews before merging.",
        previewArtifacts: [
          {
            path: "previews/dark-ui.png",
            name: "dark-ui.png",
            kind: "image",
            sizeBytes: 12000,
            exists: true,
          },
          {
            path: "artifacts/diff.md",
            name: "diff.md",
            kind: "markdown",
            sizeBytes: 2048,
            snippet: "### Diff Summary\n- Added durable gate UI",
            truncated: false,
            exists: true,
          },
        ],
        upstreamOutputs: {
          verify: { tests_passed: 180 },
          review: { verdict: "APPROVE" },
        },
        summaryPills: [
          {
            stepId: "verify",
            kind: "check",
            label: "✓ tsc + 180 tests passed",
            tone: "passed",
            detail: "tsc ✓ · vitest 142 ✓",
            exitCode: 0,
          },
          {
            stepId: "review",
            kind: "review",
            label: "✓ APPROVE",
            tone: "passed",
            detail: "0 blocking issues",
            verdict: "APPROVE",
            iteration: 2,
            maxIterations: 3,
          },
        ],
        availableActions: {
          approve: { enabled: true, label: "Approve & Merge" },
          requestChanges: {
            enabled: true,
            label: "Request Changes",
            routeTo: "implement",
          },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-29T10:00:00Z",
      },
    };

    expect(canQuickApproveActionNeededItem(gateItem)).toBe(true);

    render(
      <ActionNeededCard
        item={gateItem}
        onOpenSession={vi.fn()}
        onResolved={onResolved}
      />,
    );

    // Semantic warning badge, info stage pill, semantic summary pills
    const gateBadge = screen.getByTestId(
      "workflow-gate-badge-workflow_gate:gate-task-1",
    );
    expect(gateBadge).toHaveTextContent("Human Approval Gate");
    expect(gateBadge.className).toContain("bg-warning/15");
    expect(gateBadge.className).toContain("text-warning");
    expect(
      screen.getByTestId("action-needed-card-workflow_gate:gate-task-1")
        .className,
    ).toContain("bg-card");
    expect(
      screen.getByTestId("workflow-gate-stage-workflow_gate:gate-task-1")
        .className,
    ).toContain("text-info");
    expect(screen.getByTestId("workflow-gate-pill-verify").className).toContain(
      "bg-success",
    );
    expect(screen.getByTestId("workflow-gate-pill-review").className).toContain(
      "bg-loop",
    );
    expect(
      screen.getByTestId("workflow-gate-approve-workflow_gate:gate-task-1")
        .className,
    ).toContain("bg-success");
    expect(
      screen.getByTestId("workflow-gate-approve-workflow_gate:gate-task-1")
        .className,
    ).toContain("text-success-foreground");
    // Mobile uses an intentional two-row grid: Approve & Merge full-width on
    // row 1, Request Changes + Abort side-by-side on row 2; desktop stays inline.
    const gateActions = screen.getByTestId(
      "workflow-gate-approve-workflow_gate:gate-task-1",
    ).parentElement;
    expect(gateActions?.className).toContain("grid-cols-2");
    expect(gateActions?.className).toContain("sm:flex");
    expect(
      screen.getByTestId("workflow-gate-approve-workflow_gate:gate-task-1")
        .className,
    ).toContain("col-span-2 sm:col-span-1");
    expect(
      screen.getByTestId("workflow-gate-rework-workflow_gate:gate-task-1")
        .className,
    ).toContain("col-span-1");
    expect(
      screen.getByTestId("workflow-gate-abort-workflow_gate:gate-task-1")
        .className,
    ).toContain("col-span-1");
    expect(
      screen.getByTestId("workflow-gate-stage-workflow_gate:gate-task-1"),
    ).toHaveTextContent("Feature Ship Pipeline · Merge PR #368");
    expect(screen.getByTestId("workflow-gate-pill-verify")).toHaveTextContent(
      "EXIT 0",
    );
    expect(screen.getByTestId("workflow-gate-pill-review")).toHaveTextContent(
      "PASS 2/3",
    );

    // Expand inline artifact preview and outputs
    await user.click(screen.getByTestId("workflow-gate-artifact-chip-diff.md"));
    expect(
      screen.getByTestId(
        "workflow-gate-artifact-preview-workflow_gate:gate-task-1",
      ),
    ).toHaveTextContent("Added durable gate UI");

    await user.click(
      screen.getByTestId(
        "workflow-gate-outputs-toggle-workflow_gate:gate-task-1",
      ),
    );
    expect(
      screen.getByTestId("workflow-gate-outputs-workflow_gate:gate-task-1"),
    ).toHaveTextContent("verify.tests_passed");

    // Enter steering note and submit Request Changes
    await user.type(
      screen.getByTestId("workflow-gate-note-workflow_gate:gate-task-1"),
      "Please tighten light theme border contrast",
    );
    await user.click(
      screen.getByTestId("workflow-gate-rework-workflow_gate:gate-task-1"),
    );
    expect(api.resolveWorkflowGate).toHaveBeenCalledWith({
      runId: "run-368",
      taskId: "gate-task-1",
      decision: "request_changes",
      note: "Please tighten light theme border contrast",
      routeTo: "implement",
    });

    // Abort requires 2-step confirmation (cancel does not call RPC)
    vi.mocked(api.resolveWorkflowGate).mockClear();
    await user.click(
      screen.getByTestId("workflow-gate-abort-workflow_gate:gate-task-1"),
    );
    expect(api.resolveWorkflowGate).not.toHaveBeenCalled();
    expect(
      screen.getByTestId(
        "workflow-gate-abort-confirm-bar-workflow_gate:gate-task-1",
      ),
    ).toBeInTheDocument();
    await user.click(
      screen.getByTestId(
        "workflow-gate-abort-cancel-workflow_gate:gate-task-1",
      ),
    );
    expect(
      screen.queryByTestId(
        "workflow-gate-abort-confirm-bar-workflow_gate:gate-task-1",
      ),
    ).not.toBeInTheDocument();

    // Confirming Abort resolves with decision "abort"
    await user.click(
      screen.getByTestId("workflow-gate-abort-workflow_gate:gate-task-1"),
    );
    await user.click(
      screen.getByTestId(
        "workflow-gate-abort-confirm-workflow_gate:gate-task-1",
      ),
    );
    expect(api.resolveWorkflowGate).toHaveBeenCalledWith({
      runId: "run-368",
      taskId: "gate-task-1",
      decision: "abort",
      note: undefined,
      routeTo: undefined,
    });

    // Double-click guard prevents duplicate in-flight Approve calls
    vi.mocked(api.resolveWorkflowGate).mockClear();
    let resolvePending!: (val: unknown) => void;
    vi.mocked(api.resolveWorkflowGate).mockReturnValueOnce(
      new Promise((res) => {
        resolvePending = res;
      }) as never,
    );
    const approveBtn = screen.getByTestId(
      "workflow-gate-approve-workflow_gate:gate-task-1",
    );
    await user.click(approveBtn);
    await user.click(approveBtn);
    expect(api.resolveWorkflowGate).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolvePending({ alreadyResolved: false });
      await Promise.resolve();
    });

    // quickApproveActionNeededItem resolves workflow_approval_gate
    vi.mocked(api.resolveWorkflowGate).mockClear();
    const handled = await quickApproveActionNeededItem(gateItem);
    expect(handled).toBe(true);
    expect(api.resolveWorkflowGate).toHaveBeenCalledWith({
      runId: "run-368",
      taskId: "gate-task-1",
      decision: "approve",
    });

    // reconcileProjectActivitySummary accounts for workflowGatesCount
    const summary: ProjectActivitySummary = {
      projectId: "proj-1",
      lifecycleStatus: "active",
      pinned: false,
      groupName: null,
      sortOrder: 0,
      accentColor: null,
      runningSessionsCount: 0,
      runningTasksCount: 0,
      queuedTasksCount: 0,
      needsReviewTasksCount: 0,
      pendingPermissionsCount: 0,
      workflowGatesCount: 1,
      needsAttentionCount: 1,
      lastActivityAt: "2026-12-29T10:00:00Z",
      autoStart: true,
      maxConcurrency: 2,
      healthState: "needs_you",
      activeSessions: [],
      runningTasks: [],
      needsReviewTasks: [],
      pendingPermissions: [],
    };
    const reconciled = reconcileProjectActivitySummary(
      summary,
      [gateItem],
      new Set([gateItem.id]),
    );
    expect(reconciled.workflowGatesCount).toBe(0);
    expect(reconciled.needsAttentionCount).toBe(0);
    expect(reconciled.healthState).toBe("idle");
  });

  it("keeps compact workflow gate action controls shrinkable and wrapping so Abort is not clipped inside narrow cards", async () => {
    const user = userEvent.setup();
    const gateItem: ActionNeededItem = {
      id: "workflow_gate:gate-task-pr-368",
      kind: "workflow_approval_gate",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      sessionId: "cap-1",
      sessionTitle: "Workspace Captain",
      title: "Ready to Merge PR #368?",
      subtitle: "Feature Ship Pipeline · Merge PR #368",
      createdAt: "2026-12-29T10:00:00Z",
      payload: {
        runId: "run-368",
        taskId: "gate-task-pr-368",
        taskKey: "merge_gate",
        sessionId: "cap-1",
        workflowName: "Feature Ship Pipeline",
        stageName: "Merge PR #368",
        title: "Ready to Merge PR #368?",
        availableActions: {
          approve: { enabled: true, label: "Approve & Merge" },
          requestChanges: {
            enabled: true,
            label: "Request Changes",
            routeTo: "implement",
          },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-29T10:00:00Z",
      },
    };

    render(
      <ActionNeededCard
        item={gateItem}
        compact
        testId="mc-needs-you-item-workflow_gate:gate-task-pr-368"
        onOpenSession={vi.fn()}
      />,
    );

    const card = screen.getByTestId(
      "mc-needs-you-item-workflow_gate:gate-task-pr-368",
    );
    expect(card.className).toContain("overflow-hidden");
    expect(card.className).toContain("min-w-0");
    expect(card.className).toContain("max-w-full");

    const approveBtn = screen.getByTestId(
      "workflow-gate-approve-workflow_gate:gate-task-pr-368",
    );
    const reworkBtn = screen.getByTestId(
      "workflow-gate-rework-workflow_gate:gate-task-pr-368",
    );
    const abortBtn = screen.getByTestId(
      "workflow-gate-abort-workflow_gate:gate-task-pr-368",
    );
    expect(approveBtn).toHaveTextContent("Approve & Merge");
    expect(reworkBtn).toHaveTextContent("Request Changes");
    expect(abortBtn).toHaveTextContent("Abort");

    // Controls group must be a shrinkable wrapping container (not flex-none),
    // otherwise its max-content width overflows the overflow-hidden card.
    const controlsRow = approveBtn.parentElement;
    expect(controlsRow).not.toBeNull();
    expect(controlsRow!.className).toContain("flex-wrap");
    expect(controlsRow!.className).toContain("min-w-0");
    expect(controlsRow!.className).toContain("sm:flex-initial");
    expect(controlsRow!.className).not.toMatch(/(?:^|\s)sm:flex-none(?:\s|$)/);
    expect(controlsRow!.className).not.toMatch(/(?:^|\s)flex-none(?:\s|$)/);
    expect(reworkBtn.parentElement).toBe(controlsRow);
    expect(abortBtn.parentElement).toBe(controlsRow);

    // Confirmation bar also wraps within the card width
    await user.click(abortBtn);
    const confirmBar = screen.getByTestId(
      "workflow-gate-abort-confirm-bar-workflow_gate:gate-task-pr-368",
    );
    expect(confirmBar.className).toContain("flex-wrap");
    expect(confirmBar.className).toContain("min-w-0");
    expect(confirmBar.className).toContain("max-w-full");
    expect(
      screen.getByTestId(
        "workflow-gate-abort-confirm-workflow_gate:gate-task-pr-368",
      ),
    ).toHaveTextContent("Confirm Abort");
    expect(
      screen.getByTestId(
        "workflow-gate-abort-cancel-workflow_gate:gate-task-pr-368",
      ),
    ).toHaveTextContent("Cancel");
  });

  it("keeps Abort confirmation open when the trigger is clicked before the card's mount effects flush", () => {
    const gateItem: ActionNeededItem = {
      id: "workflow_gate:gate-mount-race",
      kind: "workflow_approval_gate",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: null,
      sessionId: "cap-1",
      sessionTitle: "Workspace Captain",
      title: "Ready to Merge?",
      subtitle: null,
      createdAt: "2026-12-29T10:00:00Z",
      payload: {
        runId: "run-mount-race",
        taskId: "gate-mount-race",
        taskKey: "merge_gate",
        sessionId: "cap-1",
        title: "Ready to Merge?",
        previewArtifacts: [],
        upstreamOutputs: {},
        summaryPills: [],
        availableActions: { abort: { enabled: true, label: "Abort" } },
        createdAt: "2026-12-29T10:00:00Z",
      },
    };

    // Click Abort during the card's mount commit — before its passive mount
    // effects flush — mirroring an event landing between commit and effect flush.
    function ClickAbortOnMount() {
      const hostRef = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        hostRef.current
          ?.querySelector<HTMLButtonElement>(
            '[data-workflow-gate-abort-trigger="true"]',
          )
          ?.click();
      }, []);
      return (
        <div ref={hostRef}>
          <ActionNeededCard item={gateItem} onOpenSession={vi.fn()} />
        </div>
      );
    }

    render(<ClickAbortOnMount />);

    expect(
      screen.getByTestId(
        "workflow-gate-abort-confirm-bar-workflow_gate:gate-mount-race",
      ),
    ).toBeInTheDocument();
  });
});
