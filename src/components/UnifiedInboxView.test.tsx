import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import UnifiedInboxView from "./UnifiedInboxView";
import AppTooltipLayer from "./AppTooltipLayer";
import {
  DISMISSED_ACTION_ITEMS_KEY,
  loadDismissedActionItemIds,
  saveDismissedActionItemIds,
} from "./ActionNeededCard";
import * as api from "../api";
import { backendListen } from "../backend";
import type {
  ActionNeededItem,
  InboxSummary,
  Notification,
  Project,
} from "../types";

vi.mock("../api", () => ({
  getInboxSummary: vi.fn(),
  listMessagesForSession: vi.fn().mockResolvedValue([]),
  listNotifications: vi.fn(),
  resolvePermissionAction: vi.fn(),
  resolveWorkflowGate: vi.fn(),
  respondPermission: vi.fn(),
  answerSessionQuestion: vi.fn(),
  replyToNotification: vi.fn(),
  retryTeamworkTask: vi.fn(),
  resumeTeamworkRun: vi.fn(),
  approveQueuedTask: vi.fn(),
  cancelQueuedTask: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  dismissInboxActionItem: vi.fn().mockResolvedValue([]),
  dismissNotification: vi.fn(),
  dismissAllNotifications: vi.fn(),
  snoozeSession: vi.fn(),
  unsnoozeSession: vi.fn(),
  onInboxUpdated: vi.fn().mockResolvedValue(() => {}),
  onNotificationCreated: vi.fn().mockResolvedValue(() => {}),
  onNotificationUpdated: vi.fn().mockResolvedValue(() => {}),
  onSessionSnoozeUpdated: vi.fn().mockResolvedValue(() => {}),
  onWorkflowGateAwaiting: vi.fn().mockResolvedValue(() => {}),
  onWorkflowGateResolved: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../backend", () => ({
  backendListen: vi.fn().mockResolvedValue(() => {}),
  isLocalBackend: vi.fn(() => false),
}));

const sampleProjects: Project[] = [
  {
    id: "p1",
    name: "Payments",
    description: "",
    instructions: "",
    working_dir: "C:\\payments",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const sampleActionItems: ActionNeededItem[] = [
  {
    id: "perm:req-1",
    kind: "pending_permission",
    projectId: "p1",
    projectName: "Payments",
    projectAccentColor: null,
    sessionId: "s-perm",
    sessionTitle: "Fix Stripe webhook",
    title: "run_command",
    subtitle: "Tool permission requested",
    createdAt: "2026-01-03T12:00:00Z",
    payload: {
      requestId: "req-1",
      sessionId: "s-perm",
      toolName: "run_command",
      eventPayload: { rawInput: { command: "npm test" } },
    },
  },
  {
    id: "question:s-q:m-1",
    kind: "pending_question",
    projectId: "p1",
    projectName: "Payments",
    projectAccentColor: null,
    sessionId: "s-q",
    sessionTitle: "Refactor checkout",
    title: "Agent asked a question",
    subtitle: null,
    createdAt: "2026-01-03T11:55:00Z",
    payload: {
      sessionId: "s-q",
      messageId: "m-1",
      questions: [
        {
          question: "Which currency format should we use?",
          options: [{ label: "Cents (integer)", value: "Use cents integer" }],
        },
      ],
    },
  },
  {
    id: "teamwork:tw-task-1",
    kind: "teamwork_blocked",
    projectId: "p1",
    projectName: "Payments",
    projectAccentColor: null,
    sessionId: "s-tw",
    sessionTitle: "Teamwork Run",
    title: "Implement webhook retries",
    subtitle: "Merge conflict",
    createdAt: "2026-01-03T11:50:00Z",
    payload: {
      runId: "run-1",
      taskId: "tw-task-1",
      taskKey: "T2",
      role: "backend_engineer",
      taskStatus: "failed",
      runStatus: "paused",
      sessionId: "s-tw",
      workerSessionId: "s-worker-2",
      worktreeMergeError: "Conflict in src/webhook.rs",
      canRetry: true,
      canResume: true,
    },
  },
  {
    id: "task_review:qt-1",
    kind: "task_needs_review",
    projectId: "p1",
    projectName: "Payments",
    projectAccentColor: null,
    sessionId: "s-rev",
    sessionTitle: "Add idempotency",
    title: "Add idempotency key",
    subtitle: "Needs review",
    createdAt: "2026-01-03T11:45:00Z",
    payload: {
      taskId: "qt-1",
      title: "Add idempotency key",
      status: "needs_review",
      sessionId: "s-rev",
      worktreeBranch: "task/idempotency",
    },
  },
  {
    id: "notif:n-act-1",
    kind: "agent_notification",
    projectId: "p1",
    projectName: "Payments",
    projectAccentColor: null,
    sessionId: "s-notif",
    sessionTitle: "Deploy check",
    title: "Need staging credentials",
    subtitle: null,
    createdAt: "2026-01-03T11:40:00Z",
    payload: {
      notificationId: "n-act-1",
      kind: "agent_notify",
      urgency: "action_needed",
      title: "Need staging credentials",
      body: "Please confirm the staging key before continuing.",
    },
  },
];

const sampleSummary: InboxSummary = {
  actionNeededCount: sampleActionItems.length,
  unreadNotificationsCount: 2,
  totalBadgeCount: 6,
  snoozedSessionsCount: 1,
  actionNeeded: sampleActionItems,
  snoozedSessions: [
    {
      sessionId: "s-snoozed",
      projectId: "p1",
      projectName: "Payments",
      title: "Later cleanup",
      snoozedUntil: "2026-12-24T09:00:00Z",
    },
  ],
};

const sampleNotifications: Notification[] = [
  {
    id: "n-act-1",
    projectId: "p1",
    sessionId: "s-notif",
    kind: "agent_notify",
    urgency: "action_needed",
    title: "Need staging credentials",
    body: "Please confirm the staging key before continuing.",
    actionPayloadJson: null,
    readAt: null,
    dismissedAt: null,
    createdAt: "2026-01-03T11:40:00Z",
  },
  {
    id: "n-info-1",
    projectId: "p1",
    sessionId: null,
    kind: "automation",
    urgency: "info",
    title: "Nightly build succeeded",
    body: "All 142 tests passed.",
    actionPayloadJson: null,
    readAt: null,
    dismissedAt: null,
    createdAt: "2026-01-03T10:00:00Z",
  },
];

describe("UnifiedInboxView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem(DISMISSED_ACTION_ITEMS_KEY);
    vi.mocked(api.getInboxSummary).mockResolvedValue(sampleSummary);
    vi.mocked(api.listNotifications).mockResolvedValue(sampleNotifications);
    vi.mocked(api.resolvePermissionAction).mockResolvedValue(undefined);
    vi.mocked(api.answerSessionQuestion).mockResolvedValue({
      sessionId: "s-q",
      messageId: "m-2",
      answered: true,
    });
    vi.mocked(api.retryTeamworkTask).mockResolvedValue({} as never);
    vi.mocked(api.resumeTeamworkRun).mockResolvedValue({} as never);
    vi.mocked(api.approveQueuedTask).mockResolvedValue({} as never);
    vi.mocked(api.replyToNotification).mockResolvedValue({
      notification: sampleNotifications[0],
      sessionId: "s-notif",
      messageId: "m-3",
    });
    vi.mocked(api.dismissNotification).mockResolvedValue(sampleNotifications[0]);
    vi.mocked(api.markNotificationRead).mockResolvedValue({
      ...sampleNotifications[1],
      readAt: "2026-01-03T12:05:00Z",
    });
    vi.mocked(api.markAllNotificationsRead).mockResolvedValue(2);
    vi.mocked(api.dismissAllNotifications).mockResolvedValue(2);
    vi.mocked(api.unsnoozeSession).mockResolvedValue({} as never);
  });

  it("renders all 5 Action Needed card kinds and resolves them inline", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={onOpenSession}
      />,
    );

    const list = await screen.findByTestId("inbox-action-list");
    expect(within(list).getByText("run_command")).toBeInTheDocument();
    expect(within(list).getByText("npm test")).toBeInTheDocument();
    expect(
      within(list).getByText("Which currency format should we use?"),
    ).toBeInTheDocument();
    expect(
      within(list).getByText("Conflict in src/webhook.rs"),
    ).toBeInTheDocument();
    expect(within(list).getByText("Add idempotency key")).toBeInTheDocument();
    expect(
      within(list).getByText("Need staging credentials"),
    ).toBeInTheDocument();

    // 1. Permission Allow Once
    const permCard = screen.getByTestId("action-needed-card-perm:req-1");
    await user.click(
      within(permCard).getByRole("button", { name: /Allow Once/i }),
    );
    expect(api.resolvePermissionAction).toHaveBeenCalledWith(
      "req-1",
      "allow_once",
    );

    // 2. Question inline option click
    const qCard = screen.getByTestId("action-needed-card-question:s-q:m-1");
    await user.click(
      within(qCard).getByRole("button", { name: "Cents (integer)" }),
    );
    expect(api.answerSessionQuestion).toHaveBeenCalledWith(
      "s-q",
      "Use cents integer",
    );

    // 3. Teamwork blocked retry & jump
    const twCard = screen.getByTestId("action-needed-card-teamwork:tw-task-1");
    await user.click(within(twCard).getByRole("button", { name: /Retry/i }));
    expect(api.retryTeamworkTask).toHaveBeenCalledWith("tw-task-1");
    await user.click(within(twCard).getByRole("button", { name: /Jump/i }));
    expect(onOpenSession).toHaveBeenCalledWith("s-worker-2", "p1");

    // 4. Task needs review approve & merge
    const revCard = screen.getByTestId("action-needed-card-task_review:qt-1");
    await user.click(
      within(revCard).getByRole("button", { name: /Approve & Merge/i }),
    );
    expect(api.approveQueuedTask).toHaveBeenCalledWith("qt-1", true);

    // 5. Agent notification inline reply
    const notifCard = screen.getByTestId("action-needed-card-notif:n-act-1");
    await user.type(
      within(notifCard).getByLabelText("Reply to Need staging credentials"),
      "Use staging-v2",
    );
    await user.click(within(notifCard).getByRole("button", { name: /Reply/i }));
    expect(api.replyToNotification).toHaveBeenCalledWith(
      "n-act-1",
      "Use staging-v2",
    );
  });

  it("supports keyboard navigation (ArrowDown, Enter, A quick approve)", async () => {
    const onOpenSession = vi.fn();

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={onOpenSession}
      />,
    );

    await screen.findByTestId("inbox-action-list");

    // First item selected by default: pressing 'a' quick-approves req-1
    fireEvent.keyDown(window, { key: "a" });
    expect(api.resolvePermissionAction).toHaveBeenCalledWith(
      "req-1",
      "allow_once",
    );

    // ArrowDown moves selection to second item (pending_question s-q), Enter jumps
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onOpenSession).toHaveBeenCalledWith("s-q", "p1", {
      messageId: "m-1",
    });
  });

  it("renders Notifications tab actions and Snoozed sessions drawer", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={onOpenSession}
      />,
    );

    await screen.findByTestId("inbox-action-list");

    // Expand Snoozed section & unsnooze
    const snoozedSection = screen.getByTestId("inbox-snoozed-section");
    await user.click(
      within(snoozedSection).getByRole("button", { name: /Snoozed Sessions/i }),
    );
    await user.click(
      within(snoozedSection).getByRole("button", { name: "Unsnooze" }),
    );
    expect(api.unsnoozeSession).toHaveBeenCalledWith("s-snoozed");

    // Switch to Notifications tab
    await user.click(screen.getByRole("tab", { name: /Notifications/i }));
    const notifList = await screen.findByTestId("inbox-notifications-list");
    expect(
      within(notifList).getByText("Nightly build succeeded"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Mark all read/i }));
    expect(api.markAllNotificationsRead).toHaveBeenCalledWith(null);

    await user.click(screen.getByRole("button", { name: /Dismiss all/i }));
    expect(api.dismissAllNotifications).toHaveBeenCalledWith(null);
  });

  it("refreshes in real time when inbox:updated event fires", async () => {
    let inboxHandler: ((e: { reason: string; projectId: string | null; sessionId: string | null }) => void) | null = null;
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = cb;
      return () => {};
    });

    const onInboxSummaryChange = vi.fn();
    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
        onInboxSummaryChange={onInboxSummaryChange}
      />,
    );

    await screen.findByTestId("inbox-action-list");
    expect(onInboxSummaryChange).toHaveBeenCalledWith(sampleSummary);

    vi.mocked(api.getInboxSummary).mockResolvedValueOnce({
      ...sampleSummary,
      actionNeededCount: 0,
      totalBadgeCount: 0,
      actionNeeded: [],
    });

    await act(async () => {
      inboxHandler?.({ reason: "permission_resolved", projectId: "p1", sessionId: "s-perm" });
    });

    expect(await screen.findByTestId("inbox-action-empty")).toBeInTheDocument();
  });

  it("shows loading state instead of 'All caught up' while fetching, and hydrates immediately from initialSummary", () => {
    vi.mocked(api.getInboxSummary).mockReturnValue(new Promise(() => {}));
    vi.mocked(api.listNotifications).mockReturnValue(new Promise(() => {}));

    const { unmount } = render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    expect(screen.getByTestId("inbox-action-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-action-empty")).not.toBeInTheDocument();
    unmount();

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        initialSummary={sampleSummary}
        onOpenSession={vi.fn()}
      />,
    );

    expect(screen.getByTestId("inbox-action-list")).toBeInTheDocument();
    expect(screen.getByTestId("inbox-tab-action-count")).toHaveTextContent("5");
  });

  it("offers a Notifications tab shortcut when Action Needed is empty but unread notifications remain", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      actionNeededCount: 0,
      unreadNotificationsCount: 2,
      totalBadgeCount: 2,
      snoozedSessionsCount: 0,
      actionNeeded: [],
      snoozedSessions: [],
    });

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    const empty = await screen.findByTestId("inbox-action-empty");
    const notifBtn = within(empty).getByRole("button", {
      name: /View 2 unread notifications/i,
    });
    await user.click(notifBtn);
    expect(await screen.findByTestId("inbox-notifications-list")).toBeInTheDocument();
  });

  it("shows filtered-empty state with Clear filters button instead of 'All caught up' when filters hide items", async () => {
    const user = userEvent.setup();

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    await screen.findByTestId("inbox-action-list");

    const searchInput = screen.getByLabelText("Filter inbox");
    await user.type(searchInput, "nonexistent-needle");

    const filteredEmpty = screen.getByTestId("inbox-action-filtered-empty");
    expect(within(filteredEmpty).getByText("No matching items")).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-action-empty")).not.toBeInTheDocument();

    await user.click(
      within(filteredEmpty).getByRole("button", { name: "Clear filters" }),
    );
    expect(screen.getByTestId("inbox-action-list")).toBeInTheDocument();
  });

  it("shows Notifications loading state while initial fetch is pending instead of flashing empty", async () => {
    vi.mocked(api.getInboxSummary).mockReturnValue(new Promise(() => {}));
    vi.mocked(api.listNotifications).mockReturnValue(new Promise(() => {}));

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        initialTab="notifications"
        onOpenSession={vi.fn()}
      />,
    );

    expect(screen.getByTestId("inbox-notifications-loading")).toBeInTheDocument();
    expect(
      screen.queryByTestId("inbox-notifications-empty"),
    ).not.toBeInTheDocument();
  });

  it("disables Refresh button while a subsequent manual refresh is in-flight", async () => {
    const user = userEvent.setup();
    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    await screen.findByTestId("inbox-action-list");

    let resolveNext!: (v: InboxSummary) => void;
    vi.mocked(api.getInboxSummary).mockReturnValueOnce(
      new Promise<InboxSummary>((r) => {
        resolveNext = r;
      }),
    );

    const refreshBtn = screen.getByRole("button", { name: "Refresh Inbox" });
    expect(refreshBtn).not.toBeDisabled();

    await user.click(refreshBtn);
    expect(refreshBtn).toBeDisabled();

    await act(async () => {
      resolveNext(sampleSummary);
    });
    await waitFor(() => {
      expect(refreshBtn).not.toBeDisabled();
    });
  });

  it("ignores out-of-order async loadInbox responses and coalesces back-to-back event bursts", async () => {
    let inboxHandler: (() => void) | null = null;
    let notifCreatedHandler: (() => void) | null = null;
    let notifUpdatedHandler: (() => void) | null = null;
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () =>
        cb({ reason: "test", projectId: null, sessionId: null });
      return () => {};
    });
    vi.mocked(api.onNotificationCreated).mockImplementation(async (cb) => {
      notifCreatedHandler = () => cb(sampleNotifications[0]);
      return () => {};
    });
    vi.mocked(api.onNotificationUpdated).mockImplementation(async (cb) => {
      notifUpdatedHandler = () => cb(sampleNotifications[0]);
      return () => {};
    });

    let resolveFirst!: (v: InboxSummary) => void;
    let resolveSecond!: (v: InboxSummary) => void;
    vi.mocked(api.getInboxSummary)
      .mockReturnValueOnce(
        new Promise<InboxSummary>((r) => {
          resolveFirst = r;
        }),
      )
      .mockReturnValueOnce(
        new Promise<InboxSummary>((r) => {
          resolveSecond = r;
        }),
      );

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    // Trigger a newer refresh before the first resolves (via coalesced burst)
    await act(async () => {
      inboxHandler?.();
      notifCreatedHandler?.();
      notifUpdatedHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    // Only 2 total calls (initial + 1 coalesced burst, NOT 4)
    expect(api.getInboxSummary).toHaveBeenCalledTimes(2);

    // Resolve newer (2nd) request with empty summary first
    await act(async () => {
      resolveSecond({
        ...sampleSummary,
        actionNeededCount: 0,
        totalBadgeCount: 0,
        actionNeeded: [],
      });
    });
    expect(await screen.findByTestId("inbox-action-empty")).toBeInTheDocument();

    // Now resolve stale (1st) request with 5 items -> must be ignored
    await act(async () => {
      resolveFirst(sampleSummary);
    });
    expect(screen.getByTestId("inbox-action-empty")).toBeInTheDocument();
  });

  it("handles keyboard shortcut edge cases: focused buttons, resume-only teamwork, modal suppression, and double-press guard", async () => {
    const onOpenSession = vi.fn();
    let resolvePerm!: () => void;
    vi.mocked(api.resolvePermissionAction).mockReturnValueOnce(
      new Promise<void>((r) => {
        resolvePerm = r;
      }),
    );

    const resumeOnlyItem: ActionNeededItem = {
      id: "teamwork:run:run-9",
      kind: "teamwork_blocked",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "s-tw-9",
      sessionTitle: "Run 9",
      title: "Planner failed",
      subtitle: null,
      createdAt: "2026-01-03T11:50:00Z",
      payload: {
        runId: "run-9",
        taskId: null,
        taskKey: null,
        role: null,
        taskStatus: "failed",
        runStatus: "failed",
        sessionId: "s-tw-9",
        canRetry: false,
        canResume: true,
      },
    };

    vi.mocked(api.getInboxSummary).mockResolvedValue({
      ...sampleSummary,
      actionNeededCount: 2,
      actionNeeded: [sampleActionItems[0], resumeOnlyItem],
    });

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={onOpenSession}
      />,
    );

    await screen.findByTestId("inbox-action-list");

    // Enter on a focused button must NOT hijack and call onOpenSession
    const refreshBtn = screen.getByRole("button", { name: "Refresh Inbox" });
    refreshBtn.focus();
    fireEvent.keyDown(refreshBtn, { key: "Enter" });
    expect(onOpenSession).not.toHaveBeenCalled();

    // Rapid double-press 'a' while permission RPC is in-flight only fires once
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.keyDown(window, { key: "a" });
    expect(api.resolvePermissionAction).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolvePerm();
    });

    // Move to resume-only teamwork item and press 'a' -> calls resumeTeamworkRun, not retryTeamworkTask
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await act(async () => {
      fireEvent.keyDown(window, { key: "a" });
    });
    expect(api.resumeTeamworkRun).toHaveBeenCalledWith("run-9");
    expect(api.retryTeamworkTask).not.toHaveBeenCalled();

    // When a modal dialog is open, shortcuts are suppressed
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    try {
      fireEvent.keyDown(window, { key: "Enter" });
      expect(onOpenSession).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }
  });

  it("refreshes summary on Refresh and syncs external dismissedActionIds", async () => {
    const user = userEvent.setup();
    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    await screen.findByTestId("inbox-action-list");
    expect(screen.queryByTestId("inbox-context-preview")).not.toBeInTheDocument();

    // Clicking Refresh re-fetches inbox summary
    const callsBefore = vi.mocked(api.getInboxSummary).mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Refresh Inbox" }));
    await waitFor(() => {
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        callsBefore,
      );
    });

    // External dismissal syncs immediately via subscribeDismissedActionItemIds
    await act(async () => {
      saveDismissedActionItemIds(new Set(["perm:req-1"]));
    });
    expect(
      screen.queryByTestId("action-needed-card-perm:req-1"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("inbox-tab-action-count")).toHaveTextContent("4");
  });

  it("disables Mark all read when all notifications are already read", async () => {
    vi.mocked(api.listNotifications).mockResolvedValue([
      { ...sampleNotifications[0], readAt: "2026-01-03T12:00:00Z" },
    ]);

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        initialTab="notifications"
        onOpenSession={vi.fn()}
      />,
    );

    await screen.findByTestId("inbox-notifications-list");
    expect(
      screen.getByRole("button", { name: /Mark all read/i }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Dismiss all/i }),
    ).not.toBeDisabled();
  });

  it("handles multi-question vs single-question payloads cleanly in the single-column Inbox", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    const multiQuestionItem: ActionNeededItem = {
      id: "question:s-quiz:m-10",
      kind: "pending_question",
      projectId: "p1",
      projectName: "Quick Chat",
      projectAccentColor: null,
      sessionId: "s-quiz",
      sessionTitle: "General Knowledge Quiz Questions",
      title: "1. Geography: What is the capital city of Australia?",
      subtitle: "Waiting for your answer",
      createdAt: "2026-01-03T12:00:00Z",
      payload: {
        sessionId: "s-quiz",
        messageId: "m-10",
        questions: {
          questions: [
            {
              question: "1. Geography: What is the capital city of Australia?",
              options: ["Sydney", "Melbourne", "Canberra", "Brisbane"],
            },
            {
              question: "2. Chemistry: What is the chemical symbol for gold?",
              options: ["Ag", "Au", "Gd", "Go"],
            },
            {
              question: "3. History: In what year did the Berlin Wall fall?",
              options: ["1985", "1987", "1989", "1991"],
            },
          ],
        },
      },
    };

    const singleQuestionItem: ActionNeededItem = {
      id: "question:s-single:m-11",
      kind: "pending_question",
      projectId: "p1",
      projectName: "Helix",
      projectAccentColor: null,
      sessionId: "s-single",
      sessionTitle: "Transport Decision",
      title: "Which transport endpoint should worker sessions use?",
      subtitle: "Waiting for your answer",
      createdAt: "2026-01-03T11:55:00Z",
      payload: {
        sessionId: "s-single",
        messageId: "m-11",
        questions: {
          questions: [
            {
              question: "Which transport endpoint should worker sessions use?",
              options: [
                {
                  label: "(Recommended) Dedicated /api/worker/sessions/*",
                  value: "dedicated",
                },
                {
                  label: "Reuse /api/sessions/* with worker flag",
                  value: "reuse",
                },
              ],
            },
          ],
        },
      },
    };

    vi.mocked(api.getInboxSummary).mockResolvedValue({
      ...sampleSummary,
      actionNeededCount: 2,
      actionNeeded: [multiQuestionItem, singleQuestionItem],
    });

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={onOpenSession}
      />,
    );

    await screen.findByTestId("inbox-action-list");
    expect(screen.queryByTestId("inbox-context-preview")).not.toBeInTheDocument();

    // Multi-question card: trims leading "1. " prefix, wraps title to 2 lines, shows quiet summary + Answer in chat, no mixed chips or inline input
    const multiCard = screen.getByTestId("action-needed-card-question:s-quiz:m-10");
    const multiTitle = within(multiCard).getByText(
      "Geography: What is the capital city of Australia?",
    );
    expect(multiTitle.className).toContain("line-clamp-2");
    expect(multiTitle.className).not.toContain("truncate");

    expect(
      within(multiCard).getByText("3 questions waiting for answers"),
    ).toBeInTheDocument();
    expect(
      within(multiCard).queryByTestId("question-option-chips-question:s-quiz:m-10"),
    ).not.toBeInTheDocument();
    expect(
      within(multiCard).queryByPlaceholderText("Type your answer..."),
    ).not.toBeInTheDocument();
    // Keyboard hint omits "Reply" when a multi-question card is selected
    const hints = screen.getByTestId("inbox-keyboard-hints");
    expect(within(hints).queryByText("Reply")).not.toBeInTheDocument();

    await user.click(
      within(multiCard).getByRole("button", { name: /Answer in chat/i }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("s-quiz", "p1", {
      messageId: "m-10",
    });

    // Single-question card: keeps inline option chips + text input
    const singleCard = screen.getByTestId(
      "action-needed-card-question:s-single:m-11",
    );
    expect(
      within(singleCard).getByPlaceholderText("Type your answer..."),
    ).toBeInTheDocument();
    const chips = within(singleCard).getByTestId(
      "question-option-chips-question:s-single:m-11",
    );
    await user.click(
      within(chips).getByRole("button", {
        name: /\(Recommended\) Dedicated/i,
      }),
    );
    expect(api.answerSessionQuestion).toHaveBeenCalledWith(
      "s-single",
      "dedicated",
    );
  });

  it("refreshes Inbox on task-queue-updated and ws-reconnected so merged tasks clear immediately", async () => {
    const handlers: Record<string, () => void> = {};
    vi.mocked(backendListen).mockImplementation(async (eventName, cb) => {
      handlers[eventName] = cb as () => void;
      return () => {};
    });

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    expect(
      await screen.findByTestId("action-needed-card-task_review:qt-1"),
    ).toBeInTheDocument();

    // External PR merge transitions qt-1 -> done and emits task-queue-updated
    vi.mocked(api.getInboxSummary).mockResolvedValue({
      ...sampleSummary,
      actionNeededCount: 4,
      actionNeeded: sampleActionItems.filter((i) => i.id !== "task_review:qt-1"),
    });

    await act(async () => {
      handlers["task-queue-updated"]?.();
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("action-needed-card-task_review:qt-1"),
      ).not.toBeInTheDocument();
    });

    const callsBeforeReconnect = vi.mocked(api.getInboxSummary).mock.calls.length;
    await act(async () => {
      handlers["ws-reconnected"]?.();
    });
    await waitFor(() => {
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        callsBeforeReconnect,
      );
    });
  });

  it("reloads Inbox when a project is archived or removed from projects prop", async () => {
    const { rerender } = render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    await screen.findByTestId("inbox-action-list");
    const callsBefore = vi.mocked(api.getInboxSummary).mock.calls.length;

    rerender(
      <UnifiedInboxView
        projects={[{ ...sampleProjects[0], lifecycle_status: "archived" }]}
        onOpenSession={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(vi.mocked(api.getInboxSummary).mock.calls.length).toBeGreaterThan(
        callsBefore,
      );
    });
  });

  it("renders Captain Milestone cards in Action Needed and Notifications tabs with Jump to Captain and suggestedActions", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    vi.mocked(api.replyToNotification).mockResolvedValue({} as never);

    const milestoneActionItem: ActionNeededItem = {
      id: "notif:cap-ms-1",
      kind: "agent_notification",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "s-captain-1",
      sessionTitle: "Workspace Captain",
      title: "Billing refactor complete",
      subtitle: null,
      createdAt: "2026-12-25T12:00:00Z",
      payload: {
        notificationId: "cap-ms-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "Billing refactor complete",
        body: "Workstream passed all tests. Should I open a PR?",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "s-captain-1",
          suggestedActions: [
            { label: "Open PR", prompt: "Yes, please open a PR." },
          ],
        }),
      },
    };

    vi.mocked(api.getInboxSummary).mockResolvedValue({
      ...sampleSummary,
      actionNeededCount: 1,
      totalBadgeCount: 2,
      unreadNotificationsCount: 1,
      actionNeeded: [milestoneActionItem],
    });
    vi.mocked(api.listNotifications).mockResolvedValue([
      {
        id: "cap-ms-info-1",
        projectId: "p1",
        sessionId: "s-captain-1",
        kind: "captain_milestone",
        urgency: "info",
        title: "Docs updated",
        body: "README updated with new config options.",
        actionPayloadJson: JSON.stringify({ captainSessionId: "s-captain-1" }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T11:30:00Z",
      },
    ]);

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={onOpenSession}
      />,
    );

    const card = await screen.findByTestId("action-needed-card-notif:cap-ms-1");
    expect(within(card).getByText("Milestone")).toBeInTheDocument();
    expect(within(card).queryByText("Agent Alert")).not.toBeInTheDocument();

    // Quick-reply action button works
    await user.click(within(card).getByRole("button", { name: "Open PR" }));
    expect(api.replyToNotification).toHaveBeenCalledWith(
      "cap-ms-1",
      "Yes, please open a PR.",
    );

    // Jump to Captain opens the Captain session (passing notificationId for fallback matching)
    await user.click(
      within(card).getByRole("button", { name: /Jump to Captain/i }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("s-captain-1", "p1", {
      notificationId: "cap-ms-1",
    });

    // Notifications tab also styles captain_milestone with Milestone badge and Jump to Captain
    await user.click(screen.getByRole("tab", { name: /Notifications/i }));
    const notifRow = await screen.findByTestId(
      "inbox-notification-cap-ms-info-1",
    );
    expect(within(notifRow).getByText("Milestone")).toBeInTheDocument();
    expect(
      within(notifRow).getByRole("button", { name: /Jump to Captain/i }),
    ).toBeInTheDocument();

    // Icon-only Notification actions expose crisp tooltips & accessible labels
    const markReadBtn = within(notifRow).getByRole("button", {
      name: /Mark .* as read/i,
    });
    const dismissNotifBtn = within(notifRow).getByRole("button", {
      name: /^Dismiss /i,
    });
    expect(markReadBtn).toHaveAttribute("title", "Mark as read");
    expect(dismissNotifBtn).toHaveAttribute("title", "Dismiss notification");

    // Action Needed icon buttons also expose crisp Snooze and Dismiss tooltips
    await user.click(screen.getByRole("tab", { name: /Action Needed/i }));
    const actionCard = await screen.findByTestId(
      "action-needed-card-notif:cap-ms-1",
    );
    expect(
      within(actionCard).getByRole("button", { name: /^Snooze /i }),
    ).toHaveAttribute("title", "Snooze session");
    expect(
      within(actionCard).getByRole("button", { name: /^Dismiss /i }),
    ).toHaveAttribute("title", "Dismiss");
  });

  it("uses mobile-safe wrapping header tabs and notification toolbar controls", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    const actionTab = await screen.findByRole("tab", { name: /Action Needed/i });
    const notifTab = screen.getByRole("tab", { name: /Notifications/i });
    expect(actionTab.className).toContain("whitespace-nowrap");
    expect(notifTab.className).toContain("whitespace-nowrap");

    const header = container.querySelector("header");
    expect(header?.className).toContain("px-3");
    expect(header?.className).toContain("flex-wrap");

    await user.click(notifTab);
    const unreadBtn = screen.getByRole("button", { name: "Unread only" });
    expect(unreadBtn.parentElement?.className).toContain("flex-wrap");
  });

  it("persists action-item dismissals to backend RPC and syncs cross-device dismissals/restores on inbox:updated", async () => {
    const user = userEvent.setup();
    let inboxHandler: (() => void) | null = null;
    vi.mocked(api.onInboxUpdated).mockImplementation(async (cb) => {
      inboxHandler = () =>
        cb({
          reason: "action_item_dismissed",
          projectId: null,
          sessionId: null,
        });
      return () => {};
    });
    vi.mocked(api.dismissInboxActionItem).mockResolvedValue(["perm:req-1"]);

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    const permCard = await screen.findByTestId("action-needed-card-perm:req-1");
    await user.click(
      within(permCard).getByRole("button", { name: /^Dismiss /i }),
    );

    // Optimistically hidden immediately AND persisted to SQLite via backend RPC
    expect(
      screen.queryByTestId("action-needed-card-perm:req-1"),
    ).not.toBeInTheDocument();
    expect(api.dismissInboxActionItem).toHaveBeenCalledWith("perm:req-1");

    // Cross-device dismissal arrives via inbox:updated with authoritative dismissedActionItemIds
    vi.mocked(api.getInboxSummary).mockResolvedValueOnce({
      ...sampleSummary,
      actionNeededCount: 3,
      totalBadgeCount: 4,
      actionNeeded: sampleActionItems.filter(
        (i) => i.id !== "perm:req-1" && i.id !== "q:s2",
      ),
      dismissedActionItemIds: ["perm:req-1", "q:s2"],
    });
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    await waitFor(() => {
      expect(
        screen.queryByTestId("action-needed-card-q:s2"),
      ).not.toBeInTheDocument();
    });
    expect(Array.from(loadDismissedActionItemIds()).sort()).toEqual([
      "perm:req-1",
      "q:s2",
    ]);

    // Cross-device restore arrives via inbox:updated -> item reappears and localStorage clears
    vi.mocked(api.getInboxSummary).mockResolvedValueOnce({
      ...sampleSummary,
      dismissedActionItemIds: [],
    });
    await act(async () => {
      inboxHandler?.();
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(
      await screen.findByTestId("action-needed-card-perm:req-1"),
    ).toBeInTheDocument();
    expect(Array.from(loadDismissedActionItemIds())).toEqual([]);
  });

  it("renders Markdown as real HTML in both Action Needed and Notifications cards with stripped plain-text tooltips", async () => {
    const user = userEvent.setup();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    try {
      vi.mocked(api.getInboxSummary).mockResolvedValue({
        actionNeededCount: 1,
        unreadNotificationsCount: 1,
        totalBadgeCount: 2,
        snoozedSessionsCount: 0,
        actionNeeded: [
          {
            id: "notif:md-action-1",
            kind: "agent_notification",
            projectId: "p1",
            projectName: "Payments",
            projectAccentColor: null,
            sessionId: "s-cap-md",
            sessionTitle: "Captain",
            title: "Ready: **Webhook Retry** (`retry.ts`)",
            subtitle: null,
            createdAt: "2026-12-26T09:00:00Z",
            payload: {
              notificationId: "md-action-1",
              kind: "captain_milestone",
              urgency: "action_needed",
              title: "Ready: **Webhook Retry** (`retry.ts`)",
              body: [
                "All **CI checks** passed on `retry.ts`:",
                "- Opened [PR #109](https://github.com/toolsmith-dev/helix/pull/109)",
                "- Added unit tests",
              ].join("\n"),
              actionPayloadJson: JSON.stringify({
                captainSessionId: "s-cap-md",
              }),
            },
          },
        ],
        snoozedSessions: [],
      });

      vi.mocked(api.listNotifications).mockResolvedValue([
        {
          id: "notif-md-1",
          projectId: "p1",
          sessionId: "s-cap-md",
          kind: "captain_milestone",
          urgency: "info",
          title:
            "Deployed **v0.1.109** (`helix-server`) — see [#111](https://github.com/toolsmith-dev/helix/issues/111)",
          body: [
            "Summary for **Release** `v0.1.109`:",
            "- Fixed [Issue #111](https://github.com/toolsmith-dev/helix/issues/111)",
            "- Zero regressions in `npm test`",
          ].join("\n"),
          actionPayloadJson: JSON.stringify({
            captainSessionId: "s-cap-md",
            suggestedActions: [
              {
                label: "Verify prod",
                prompt: "Check **prod** logs for `helix-server`",
              },
            ],
          }),
          readAt: null,
          dismissedAt: null,
          createdAt: "2026-12-26T09:05:00Z",
        },
      ]);

      render(
        <div>
          <AppTooltipLayer />
          <UnifiedInboxView
            projects={sampleProjects}
            onOpenSession={vi.fn()}
          />
        </div>,
      );

      // Action Needed card renders Markdown HTML + stripped tooltip
      const actionCard = await screen.findByTestId(
        "action-needed-card-notif:md-action-1",
      );
      expect(within(actionCard).getByText("Webhook Retry").tagName).toBe(
        "STRONG",
      );
      expect(within(actionCard).getByText("CI checks").tagName).toBe("STRONG");
      expect(within(actionCard).getAllByText("retry.ts")[0].tagName).toBe(
        "CODE",
      );
      const actionLink = within(actionCard).getByRole("link", {
        name: "PR #109",
      });
      expect(actionLink).toHaveAttribute(
        "href",
        "https://github.com/toolsmith-dev/helix/pull/109",
      );
      expect(actionLink).toHaveAttribute("target", "_blank");
      expect(actionLink).toHaveAttribute("rel", "noopener noreferrer");
      expect(actionCard.querySelectorAll("ul li")).toHaveLength(2);

      const actionTitleRoot = actionCard.querySelector(
        '[data-markdown-root="true"][title]',
      );
      expect(actionTitleRoot?.getAttribute("title")).toBe(
        "Ready: Webhook Retry (retry.ts)",
      );

      // Switch to Notifications tab
      await user.click(screen.getByRole("tab", { name: /Notifications/i }));
      const notifCard = await screen.findByTestId(
        "inbox-notification-notif-md-1",
      );

      // Notification title & body render Markdown HTML
      expect(
        within(notifCard)
          .getAllByText("v0.1.109")
          .map((el) => el.tagName),
      ).toEqual(["STRONG", "CODE"]);
      expect(within(notifCard).getByText("helix-server").tagName).toBe("CODE");
      expect(within(notifCard).getByText("Release").tagName).toBe("STRONG");
      expect(within(notifCard).getByText("npm test").tagName).toBe("CODE");
      expect(notifCard.querySelectorAll("ul li")).toHaveLength(2);

      const notifBodyLink = within(notifCard).getByRole("link", {
        name: "Issue #111",
      });
      expect(notifBodyLink).toHaveAttribute(
        "href",
        "https://github.com/toolsmith-dev/helix/issues/111",
      );
      expect(notifBodyLink).toHaveAttribute("target", "_blank");
      expect(notifBodyLink).toHaveAttribute("rel", "noopener noreferrer");

      // Clicking notification link opens URL cleanly
      await user.click(notifBodyLink);
      expect(openSpy).toHaveBeenCalledWith(
        "https://github.com/toolsmith-dev/helix/issues/111",
        "_blank",
        "noreferrer",
      );

      // Notification title tooltip and suggested action tooltip contain stripped plain text
      const notifTitleRoot = notifCard.querySelector(
        '[data-markdown-root="true"][title]',
      );
      expect(notifTitleRoot?.getAttribute("title")).toBe(
        "Deployed v0.1.109 (helix-server) — see #111",
      );
      expect(notifTitleRoot?.getAttribute("title")).not.toContain("**");
      expect(notifTitleRoot?.getAttribute("title")).not.toContain("](");

      const verifyBtn = within(notifCard).getByRole("button", {
        name: "Verify prod",
      });
      expect(verifyBtn.getAttribute("title")).toBe(
        "Check prod logs for helix-server",
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it("collapses the filter toolbar behind the mobile toggle on < md while keeping desktop md:block intact", async () => {
    const user = userEvent.setup();
    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    const toggleBtn = await screen.findByTestId("inbox-mobile-filter-toggle");
    const filterToolbar = screen.getByTestId("inbox-filter-toolbar");
    expect(toggleBtn.className).toContain("md:hidden");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(filterToolbar.className).toContain("hidden");
    expect(filterToolbar.className).toContain("md:block");

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    expect(filterToolbar.className).toContain("block");
    expect(filterToolbar.className).not.toContain("hidden");
  });

  it("supports j/k keyboard navigation alongside ArrowDown/ArrowUp and renders the keyboard legend bar", async () => {
    const onOpenSession = vi.fn();
    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={onOpenSession}
      />,
    );

    await screen.findByTestId("inbox-action-list");
    expect(screen.getByTestId("inbox-keyboard-legend")).toBeInTheDocument();

    // 'j' moves down to second item (pending_question s-q), Enter jumps to it
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onOpenSession).toHaveBeenCalledWith("s-q", "p1", {
      messageId: "m-1",
    });

    // 'k' moves back up to first item (pending_permission s-perm), Enter jumps to it
    fireEvent.keyDown(window, { key: "k" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onOpenSession).toHaveBeenCalledWith("s-perm", "p1");
  });

  it("passes messageId and notificationId when jumping from Notifications tab and uses Jump to message label", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    vi.mocked(api.getInboxSummary).mockResolvedValue({
      ...sampleSummary,
      actionNeededCount: 0,
      unreadNotificationsCount: 2,
      totalBadgeCount: 2,
      actionNeeded: [],
    });
    vi.mocked(api.listNotifications).mockResolvedValue([
      {
        id: "notif-linked-1",
        projectId: "p1",
        sessionId: "s-captain-1",
        kind: "captain_milestone",
        urgency: "action_needed",
        title: "Release v2 ready",
        body: "All checks green.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "s-captain-1",
          messageId: "cap-msg-42",
        }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T12:10:00Z",
      },
      {
        id: "notif-alert-2",
        projectId: "p1",
        sessionId: "s-captain-1",
        kind: "error",
        urgency: "action_needed",
        title: "CI failed on main",
        body: "Build broke on rustfmt.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "s-captain-1",
          messageId: "cap-msg-99",
        }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T12:05:00Z",
      },
      {
        id: "notif-legacy-3",
        projectId: "p1",
        sessionId: "s-captain-1",
        kind: "captain_milestone",
        urgency: "info",
        title: "Legacy milestone",
        body: "No messageId stored.",
        actionPayloadJson: JSON.stringify({
          captainSessionId: "s-captain-1",
        }),
        readAt: null,
        dismissedAt: null,
        createdAt: "2026-12-25T11:55:00Z",
      },
    ]);

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        initialTab="notifications"
        onOpenSession={onOpenSession}
      />,
    );

    const linkedRow = await screen.findByTestId(
      "inbox-notification-notif-linked-1",
    );
    await user.click(
      within(linkedRow).getByRole("button", { name: /Jump to message/i }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("s-captain-1", "p1", {
      messageId: "cap-msg-42",
      notificationId: "notif-linked-1",
    });

    const alertRow = screen.getByTestId("inbox-notification-notif-alert-2");
    await user.click(
      within(alertRow).getByRole("button", { name: /Jump to message/i }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("s-captain-1", "p1", {
      messageId: "cap-msg-99",
      notificationId: "notif-alert-2",
    });

    // Legacy notification without messageId keeps "Jump to Captain" and still passes notificationId
    const legacyRow = screen.getByTestId("inbox-notification-notif-legacy-3");
    await user.click(
      within(legacyRow).getByRole("button", { name: /Jump to Captain/i }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("s-captain-1", "p1", {
      notificationId: "notif-legacy-3",
    });
  });

  it("supports WorkflowApprovalGate keyboard triage (a approve, r focus note, d abort confirm), optimistic rollback, and live gate event refresh", async () => {
    const user = userEvent.setup();
    let gateResolvedListener: (() => void) | null = null;
    vi.mocked(api.onWorkflowGateResolved).mockImplementation(async (cb) => {
      gateResolvedListener = () => cb({} as never);
      return () => {};
    });

    const gateItem: ActionNeededItem = {
      id: "workflow_gate:gate-inbox-1",
      kind: "workflow_approval_gate",
      projectId: "p1",
      projectName: "Payments",
      projectAccentColor: null,
      sessionId: "s-gate",
      sessionTitle: "Feature Ship Run",
      title: "Ready to Merge PR #368?",
      subtitle: "All 5 stages passed",
      createdAt: "2026-12-29T12:00:00Z",
      payload: {
        runId: "run-368",
        taskId: "gate-inbox-1",
        taskKey: "merge_gate",
        sessionId: "s-gate",
        workflowName: "Feature Ship Pipeline",
        stageName: "Merge PR #368",
        title: "Ready to Merge PR #368?",
        prompt: "Approve merge after reviewing shell checks.",
        previewArtifacts: [],
        upstreamOutputs: {},
        summaryPills: [
          {
            stepId: "verify",
            kind: "check",
            label: "✓ tsc + 180 tests passed",
            tone: "passed",
            exitCode: 0,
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
        createdAt: "2026-12-29T12:00:00Z",
      },
    };

    const summaryWithGate: InboxSummary = {
      actionNeededCount: 1,
      unreadNotificationsCount: 0,
      totalBadgeCount: 1,
      snoozedSessionsCount: 0,
      actionNeeded: [gateItem],
      snoozedSessions: [],
    };
    const emptySummary: InboxSummary = {
      actionNeededCount: 0,
      unreadNotificationsCount: 0,
      totalBadgeCount: 0,
      snoozedSessionsCount: 0,
      actionNeeded: [],
      snoozedSessions: [],
    };

    vi.mocked(api.getInboxSummary).mockResolvedValue(summaryWithGate);
    vi.mocked(api.listNotifications).mockResolvedValue([]);

    render(
      <UnifiedInboxView
        projects={sampleProjects}
        onOpenSession={vi.fn()}
      />,
    );

    const card = await screen.findByTestId(
      "action-needed-card-workflow_gate:gate-inbox-1",
    );
    expect(card).toHaveAttribute("data-action-kind", "workflow_approval_gate");
    expect(card).toHaveAttribute("data-selected", "true");

    // Keyboard 'r' focuses the steering note input
    fireEvent.keyDown(window, { key: "r" });
    const noteInput = screen.getByTestId(
      "workflow-gate-note-workflow_gate:gate-inbox-1",
    );
    expect(document.activeElement).toBe(noteInput);
    (noteInput as HTMLInputElement).blur();

    // Keyboard 'd' opens Abort confirmation without calling resolveWorkflowGate immediately
    fireEvent.keyDown(window, { key: "d" });
    expect(
      screen.getByTestId(
        "workflow-gate-abort-confirm-bar-workflow_gate:gate-inbox-1",
      ),
    ).toBeInTheDocument();
    expect(api.resolveWorkflowGate).not.toHaveBeenCalled();

    // Cancel confirmation
    await user.click(
      screen.getByTestId(
        "workflow-gate-abort-cancel-workflow_gate:gate-inbox-1",
      ),
    );

    // Optimistic removal + rollback on error
    let rejectApprove!: (err: Error) => void;
    vi.mocked(api.resolveWorkflowGate).mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectApprove = reject;
      }) as never,
    );
    fireEvent.keyDown(window, { key: "a" });
    expect(api.resolveWorkflowGate).toHaveBeenCalledWith({
      runId: "run-368",
      taskId: "gate-inbox-1",
      decision: "approve",
      note: undefined,
      routeTo: undefined,
    });
    // Optimistically hidden immediately
    expect(
      screen.queryByTestId("action-needed-card-workflow_gate:gate-inbox-1"),
    ).not.toBeInTheDocument();

    // Rejecting rolls back the card and shows error banner
    await act(async () => {
      rejectApprove(new Error("Network error while resolving gate"));
      await Promise.resolve();
    });
    expect(
      await screen.findByTestId(
        "action-needed-card-workflow_gate:gate-inbox-1",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Network error while resolving gate",
    );

    // Live workflow-gate-resolved event refreshes inbox and clears card
    vi.mocked(api.getInboxSummary).mockResolvedValueOnce(emptySummary);
    act(() => {
      gateResolvedListener?.();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("action-needed-card-workflow_gate:gate-inbox-1"),
      ).not.toBeInTheDocument();
    });
  });
});
