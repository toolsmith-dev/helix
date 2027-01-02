import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dismissNotification,
  markNotificationRead,
  replyToNotification,
} from "../api";
import type { ActionNeededItem, Notification } from "../types";
import { buildPendingActions } from "../hooks/usePendingActions";
import { loadActedCaptainCards } from "../utils/actedCaptainCards";
import NeedsAttentionDrawer from "./NeedsAttentionDrawer";
import SimpleModeBar from "./SimpleModeBar";
import TitleBar from "./TitleBar";

vi.mock("../api", () => ({
  answerSessionQuestion: vi.fn().mockResolvedValue(undefined),
  approveQueuedTask: vi.fn().mockResolvedValue(undefined),
  cancelQueuedTask: vi.fn().mockResolvedValue(undefined),
  dismissInboxActionItem: vi.fn().mockResolvedValue([]),
  dismissNotification: vi.fn().mockResolvedValue(undefined),
  markNotificationRead: vi.fn().mockResolvedValue(undefined),
  replyToNotification: vi.fn().mockResolvedValue(undefined),
  resolvePermissionAction: vi.fn().mockResolvedValue(undefined),
  respondPermission: vi.fn().mockResolvedValue(undefined),
  resumeTeamworkRun: vi.fn().mockResolvedValue(undefined),
  retryTeamworkTask: vi.fn().mockResolvedValue(undefined),
  snoozeSession: vi.fn().mockResolvedValue(undefined),
}));

function makeMilestone(
  id: string,
  sessionId: string,
  title: string,
  messageId: string,
  createdAt = "2026-12-29T02:00:00Z",
): ActionNeededItem {
  return {
    id: `notif:${id}`,
    kind: "agent_notification",
    projectId: "proj-1",
    projectName: "helix-acp",
    projectAccentColor: "#6366f1",
    sessionId,
    sessionTitle: sessionId === "cap-1" ? "Workspace Captain" : "Other Captain",
    title,
    subtitle: "Ready for review",
    createdAt,
    payload: {
      notificationId: id,
      kind: "captain_milestone",
      urgency: "action_needed",
      title,
      body: "Summary for " + title,
      actionPayloadJson: JSON.stringify({
        captainSessionId: sessionId,
        messageId,
        suggestedActions: [{ label: "Merge PR", prompt: `Merge ${title}` }],
      }),
    },
  };
}

describe("NeedsAttentionDrawer (Concept B)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("defaults to This Captain scope when current session has items and switches to All Projects", async () => {
    const user = userEvent.setup();
    const rawItems = [
      makeMilestone("n-1", "cap-1", "PR #101 Ready", "msg-1"),
      makeMilestone("n-2", "cap-2", "PR #202 Other Project", "msg-2"),
    ];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionTitle="Workspace Captain"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
        onOpenFullInbox={vi.fn()}
      />,
    );

    expect(screen.getByTestId("needs-attention-drawer")).toBeInTheDocument();
    expect(screen.getByTestId("needs-attention-scope-current")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("PR #101 Ready")).toBeInTheDocument();
    expect(screen.queryByText("PR #202 Other Project")).not.toBeInTheDocument();

    // Switch to All Projects
    await user.click(screen.getByTestId("needs-attention-scope-all"));
    expect(screen.getByTestId("needs-attention-scope-all")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("PR #101 Ready")).toBeInTheDocument();
    expect(screen.getByText("PR #202 Other Project")).toBeInTheDocument();
  });

  it("defaults to All Projects when current session has 0 items and other sessions have items", () => {
    const rawItems = [makeMilestone("n-2", "cap-2", "PR #202 Other", "msg-2")];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionIsCaptain={false}
        onOpenSession={vi.fn()}
      />,
    );

    expect(screen.getByTestId("needs-attention-scope-all")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("PR #202 Other")).toBeInTheDocument();
  });

  it("shows kind filter pills only when scoped count >= 5 and filters items", async () => {
    const user = userEvent.setup();
    const rawItems: ActionNeededItem[] = [
      {
        id: "perm:1",
        kind: "pending_permission",
        projectId: "p1",
        projectName: "P1",
        projectAccentColor: null,
        sessionId: "cap-1",
        sessionTitle: "Captain",
        title: "Allow Bash",
        subtitle: null,
        createdAt: "2026-12-29T01:00:00Z",
        payload: { requestId: "1", sessionId: "cap-1", toolName: "Bash" },
      },
      {
        id: "q:1",
        kind: "pending_question",
        projectId: "p1",
        projectName: "P1",
        projectAccentColor: null,
        sessionId: "cap-1",
        sessionTitle: "Captain",
        title: "Pick port",
        subtitle: null,
        createdAt: "2026-12-29T01:01:00Z",
        payload: { sessionId: "cap-1", messageId: "m-q", questions: ["Port?"] },
      },
      makeMilestone("n-1", "cap-1", "PR #1", "m1", "2026-12-29T01:02:00Z"),
      makeMilestone("n-2", "cap-1", "PR #2", "m2", "2026-12-29T01:03:00Z"),
      makeMilestone("n-3", "cap-1", "PR #3", "m3", "2026-12-29T01:04:00Z"),
    ];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
      />,
    );

    expect(screen.getByTestId("needs-attention-kind-filters")).toBeInTheDocument();

    await user.click(screen.getByTestId("needs-attention-filter-permissions"));
    expect(screen.getByText("Allow Bash")).toBeInTheDocument();
    expect(screen.queryByText("PR #1")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("needs-attention-filter-milestones"));
    expect(screen.getByText("PR #1")).toBeInTheDocument();
    expect(screen.queryByText("Allow Bash")).not.toBeInTheDocument();
  });

  it("stacks permission request metadata above a wrapping action row inside the drawer", () => {
    const rawItems: ActionNeededItem[] = [
      {
        id: "perm:1",
        kind: "pending_permission",
        projectId: "p1",
        projectName: "P1",
        projectAccentColor: null,
        sessionId: "cap-1",
        sessionTitle: "Captain",
        title: "Allow Bash",
        subtitle: null,
        createdAt: "2026-12-29T01:00:00Z",
        payload: { requestId: "1", sessionId: "cap-1", toolName: "Bash" },
      },
    ];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
      />,
    );

    const card = screen.getByTestId("needs-attention-card-perm:1");
    const header = within(card).getByTestId("action-needed-header-perm:1");
    expect(header.className).toContain("flex-col");
    expect(header.className).not.toContain("sm:flex-row");
    const actions = within(card).getByTestId("action-needed-actions-perm:1");
    expect(actions.className).toContain("flex-wrap");
    expect(actions.className).not.toContain("sm:shrink-0");
    expect(actions.contains(header)).toBe(false);
    expect(
      within(card).getByRole("button", { name: /Allow Once/i }),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("button", { name: /Allow Session/i }),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("button", { name: "Jump" }),
    ).toBeInTheDocument();
  });

  it("closes drawer and calls onOpenSession with messageId/notificationId when clicking Jump", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onOpenSession = vi.fn();
    const rawItems = [makeMilestone("n-1", "cap-1", "PR #101 Ready", "msg-1")];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={onClose}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionIsCaptain={true}
        onOpenSession={onOpenSession}
      />,
    );

    const jumpBtn = screen.getByRole("button", { name: /jump/i });
    await user.click(jumpBtn);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith("cap-1", "proj-1", {
      messageId: "msg-1",
      notificationId: "n-1",
    });
  });

  it("routes inline Captain milestone action through onCaptainCardAction", async () => {
    const user = userEvent.setup();
    const onCaptainCardAction = vi.fn();
    const rawItems = [makeMilestone("n-1", "cap-1", "PR #101 Ready", "msg-1")];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
        onCaptainCardAction={onCaptainCardAction}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Merge PR" }));
    expect(onCaptainCardAction).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "cap-1",
        messageId: "msg-1",
        notificationId: "n-1",
        label: "Merge PR",
        prompt: "Merge PR #101 Ready",
      }),
    );
  });

  it("uses standard backend replyToNotification for cards from another Captain session in All Projects scope while routing active Captain session cards through onCaptainCardAction", async () => {
    const user = userEvent.setup();
    const onCaptainCardAction = vi.fn();
    const rawItems = [
      makeMilestone("n-1", "cap-1", "PR #101 Active Captain", "msg-1"),
      makeMilestone("n-2", "cap-2", "PR #202 Other Captain", "msg-2"),
    ];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
        onCaptainCardAction={onCaptainCardAction}
      />,
    );

    // Switch to All Projects scope so both Captain A and Captain B cards are visible
    await user.click(screen.getByTestId("needs-attention-scope-all"));

    const otherCard = screen.getByTestId("needs-attention-card-notif:n-2");
    await user.click(within(otherCard).getByRole("button", { name: "Merge PR" }));

    expect(replyToNotification).toHaveBeenCalledWith(
      "n-2",
      "Merge PR #202 Other Captain",
    );
    expect(onCaptainCardAction).not.toHaveBeenCalled();

    // Inline reply on Captain B's card should also invoke replyToNotification directly
    const otherReplyInput = within(otherCard).getByRole("textbox");
    await user.type(otherReplyInput, "Ship it from drawer");
    await user.click(within(otherCard).getByRole("button", { name: "Reply" }));

    expect(replyToNotification).toHaveBeenCalledWith(
      "n-2",
      "Ship it from drawer",
    );
    expect(onCaptainCardAction).not.toHaveBeenCalled();

    // Acting on Captain A's card (currently active) still routes through onCaptainCardAction
    const activeCard = screen.getByTestId("needs-attention-card-notif:n-1");
    await user.click(within(activeCard).getByRole("button", { name: "Merge PR" }));

    expect(onCaptainCardAction).toHaveBeenCalledTimes(1);
    expect(onCaptainCardAction).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "cap-1",
        messageId: "msg-1",
        notificationId: "n-1",
        label: "Merge PR",
        prompt: "Merge PR #101 Active Captain",
      }),
    );
  });

  it("closes on Escape and backdrop click, and renders upbeat empty state + full Inbox link", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onOpenFullInbox = vi.fn();

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={onClose}
        allItems={[]}
        sessionItems={[]}
        activeSessionId="cap-1"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
        onOpenFullInbox={onOpenFullInbox}
      />,
    );

    expect(screen.getByTestId("needs-attention-drawer-empty")).toBeInTheDocument();
    expect(screen.getByText(/all caught up/i)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId("needs-attention-drawer-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(2);

    await user.click(screen.getByTestId("needs-attention-open-full-inbox"));
    expect(onOpenFullInbox).toHaveBeenCalledTimes(1);
  });

  it("opens NeedsAttentionDrawer trigger from both SimpleModeBar and Advanced Mode TitleBar", async () => {
    const user = userEvent.setup();
    const onToggleSimple = vi.fn();
    const onToggleAdvanced = vi.fn();

    const { unmount } = render(
      <SimpleModeBar
        captainSessions={[]}
        activeCaptainSessionId={null}
        projects={[]}
        inboxBadgeCount={3}
        showingInbox={false}
        needsAttentionDrawerOpen={false}
        onSelectCaptainSession={vi.fn()}
        onNewCaptainSession={vi.fn()}
        onToggleInbox={vi.fn()}
        onToggleNeedsAttentionDrawer={onToggleSimple}
      />,
    );

    await user.click(screen.getByTestId("simple-needs-attention-btn"));
    expect(onToggleSimple).toHaveBeenCalledTimes(1);
    unmount();

    render(
      <TitleBar
        showWorkspaceControls={true}
        uiMode="advanced"
        needsAttentionCount={4}
        needsAttentionDrawerOpen={false}
        onToggleNeedsAttentionDrawer={onToggleAdvanced}
      />,
    );

    expect(screen.getByTestId("titlebar-needs-attention-count")).toHaveTextContent(
      "4",
    );
    await user.click(screen.getByTestId("titlebar-needs-attention-btn"));
    expect(onToggleAdvanced).toHaveBeenCalledTimes(1);
  });

  it("displays unread FYI (urgency: info) notifications instead of All caught up and supports Mark as read and Dismiss", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    const unreadFyi: Notification = {
      id: "n-fyi-99",
      projectId: "proj-1",
      sessionId: "cap-1",
      kind: "captain_milestone",
      urgency: "info",
      title: "Nightly benchmark finished",
      body: "Latency improved by 12%.",
      actionPayloadJson: JSON.stringify({
        captainSessionId: "cap-1",
        messageId: "msg-fyi-99",
        suggestedActions: [],
      }),
      readAt: null,
      dismissedAt: null,
      createdAt: "2026-12-29T05:00:00Z",
    };

    const pending = buildPendingActions({
      actionNeededItems: [],
      unreadNotifications: [unreadFyi],
      projectMetaById: {
        "proj-1": { name: "helix-acp", accentColor: "#6366f1" },
      },
      sessionTitleById: {
        "cap-1": "Workspace Captain",
      },
      activeSessionId: "cap-1",
    });

    expect(pending.allItems).toHaveLength(1);
    expect(pending.sessionItems).toHaveLength(1);

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionTitle="Workspace Captain"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
        onResolved={onResolved}
      />,
    );

    expect(
      screen.queryByTestId("needs-attention-drawer-empty"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("needs-attention-drawer-count")).toHaveTextContent(
      "1",
    );
    expect(screen.getByText("Nightly benchmark finished")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", {
        name: /mark nightly benchmark finished as read/i,
      }),
    );
    expect(markNotificationRead).toHaveBeenCalledWith("n-fyi-99");
    expect(onResolved).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", {
        name: /dismiss nightly benchmark finished/i,
      }),
    );
    expect(dismissNotification).toHaveBeenCalledWith("n-fyi-99");
    expect(onResolved).toHaveBeenCalledTimes(2);
  });

  it("preserves urgency: info in fallback toActionNeededItem for FYI PendingActionItems without actionNeededItem", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    const pending = buildPendingActions({
      actionNeededItems: [],
      activeSessionId: "cap-1",
      captainCards: [
        {
          messageId: "msg-card-fyi",
          createdAt: "2026-12-29T05:10:00Z",
          kind: "milestone",
          title: "Background sync complete",
          content: "No action required.",
          notificationId: "n-card-fyi",
          notificationStatus: "active",
          suggestedActions: [],
        },
      ],
    });

    expect(pending.allItems).toHaveLength(1);
    expect(pending.allItems[0].kind).toBe("fyi");
    expect(pending.allItems[0].actionNeededItem).toBeUndefined();

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionTitle="Workspace Captain"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
        onResolved={onResolved}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: /mark background sync complete as read/i,
      }),
    );
    expect(markNotificationRead).toHaveBeenCalledWith("n-card-fyi");
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it("immediately marks Captain milestone card acted without blocking on an unresolved onCaptainCardAction promise", async () => {
    const user = userEvent.setup();
    const onCaptainCardAction = vi.fn(() => new Promise<void>(() => {}));
    const onResolved = vi.fn();
    const rawItems = [makeMilestone("n-fast", "cap-1", "PR #777 Ready", "msg-777")];
    const pending = buildPendingActions({
      actionNeededItems: rawItems,
      activeSessionId: "cap-1",
    });

    render(
      <NeedsAttentionDrawer
        open={true}
        onClose={vi.fn()}
        allItems={pending.allItems}
        sessionItems={pending.sessionItems}
        activeSessionId="cap-1"
        activeSessionIsCaptain={true}
        onOpenSession={vi.fn()}
        onResolved={onResolved}
        onCaptainCardAction={onCaptainCardAction}
      />,
    );

    const mergeBtn = screen.getByRole("button", { name: "Merge PR" });
    await user.click(mergeBtn);

    expect(onCaptainCardAction).toHaveBeenCalledTimes(1);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(loadActedCaptainCards("cap-1")["msg-777"]).toEqual(
      expect.objectContaining({ selectedLabel: "Merge PR" }),
    );
    // Card does not hang in a busy/disabled state while onCaptainCardAction is pending
    expect(mergeBtn).toBeEnabled();
  });
});
