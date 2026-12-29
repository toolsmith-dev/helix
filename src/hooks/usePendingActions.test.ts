import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ActionNeededItem,
  AgentNotificationActionPayload,
  Notification,
  PermissionRequestEvent,
} from "../types";
import {
  buildPendingActions,
  filterPendingActionsByKind,
  sortPendingActions,
  usePendingActions,
  type CaptainThreadCardInput,
} from "./usePendingActions";
import {
  applyActedCaptainCardRecord,
  CAPTAIN_ACTED_CARDS_STORAGE_PREFIX,
  loadActedCaptainCards,
  markActedCaptainCard,
  mergeActedCaptainCardsBySession,
} from "../utils/actedCaptainCards";
import {
  DISMISSED_ACTION_ITEMS_KEY,
  saveDismissedActionItemIds,
} from "../components/ActionNeededCard";

function makeMilestoneActionItem(opts: {
  id: string;
  notificationId: string;
  sessionId: string;
  messageId?: string | null;
  title: string;
  createdAt: string;
  kind?: string;
  suggestedActions?: Array<{ label: string; prompt: string }>;
}): ActionNeededItem {
  return {
    id: opts.id,
    kind: "agent_notification",
    projectId: "proj-1",
    projectName: "helix-acp",
    projectAccentColor: "#6366f1",
    sessionId: opts.sessionId,
    sessionTitle: "Workspace Captain",
    title: opts.title,
    subtitle: "Milestone body",
    createdAt: opts.createdAt,
    payload: {
      notificationId: opts.notificationId,
      kind: opts.kind ?? "captain_milestone",
      urgency: "action_needed",
      title: opts.title,
      body: "Milestone body",
      actionPayloadJson: JSON.stringify({
        captainSessionId: opts.sessionId,
        messageId: opts.messageId ?? null,
        suggestedActions: opts.suggestedActions ?? [],
      }),
    },
  };
}

describe("usePendingActions", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("sorts deterministically across Tiers 0-4 with FIFO for Tiers 0-1 and LIFO for Tiers 2-4", () => {
    const permOld: ActionNeededItem = {
      id: "perm:req-1",
      kind: "pending_permission",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: null,
      sessionId: "cap-1",
      sessionTitle: "Captain",
      title: "Run cargo publish",
      subtitle: "Tool permission",
      createdAt: "2026-12-29T01:00:00Z",
      payload: {
        requestId: "req-1",
        sessionId: "cap-1",
        toolName: "Bash",
      },
    };
    const permNew: ActionNeededItem = {
      ...permOld,
      id: "perm:req-2",
      title: "Write file",
      createdAt: "2026-12-29T01:05:00Z",
      payload: {
        requestId: "req-2",
        sessionId: "cap-1",
        toolName: "Edit",
      },
    };
    const questionOld: ActionNeededItem = {
      id: "question:cap-1:m-q1",
      kind: "pending_question",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: null,
      sessionId: "cap-1",
      sessionTitle: "Captain",
      title: "Rotate refresh key?",
      subtitle: "Needs answer",
      createdAt: "2026-12-29T01:01:00Z",
      payload: {
        sessionId: "cap-1",
        messageId: "m-q1",
        questions: ["Rotate refresh key?"],
      },
    };
    const teamworkNew: ActionNeededItem = {
      id: "teamwork:tw-1",
      kind: "teamwork_blocked",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: null,
      sessionId: "cap-1",
      sessionTitle: "Captain",
      title: "Worker blocked on rebase",
      subtitle: "Conflict",
      createdAt: "2026-12-29T01:10:00Z",
      payload: {
        runId: "run-1",
        taskId: "tw-1",
        canRetry: true,
        canResume: false,
      },
    };
    const prOld = makeMilestoneActionItem({
      id: "notif:n-pr-old",
      notificationId: "n-pr-old",
      sessionId: "cap-1",
      title: "PR #101 ready",
      createdAt: "2026-12-29T01:02:00Z",
      suggestedActions: [{ label: "Merge PR", prompt: "Merge PR #101" }],
    });
    const prNew = makeMilestoneActionItem({
      id: "notif:n-pr-new",
      notificationId: "n-pr-new",
      sessionId: "cap-1",
      title: "PR #102 ready",
      createdAt: "2026-12-29T01:20:00Z",
      suggestedActions: [
        { label: "Merge PR", prompt: "Merge PR #102" },
        { label: "Request changes", prompt: "Request changes on #102" },
      ],
    });
    const decision = makeMilestoneActionItem({
      id: "notif:n-decision",
      notificationId: "n-decision",
      sessionId: "cap-1",
      title: "Pick caching architecture",
      createdAt: "2026-12-29T01:30:00Z",
      suggestedActions: [
        { label: "Option A", prompt: "A" },
        { label: "Option B", prompt: "B" },
        { label: "Option C", prompt: "C" },
      ],
    });
    const fyi = makeMilestoneActionItem({
      id: "notif:n-fyi",
      notificationId: "n-fyi",
      sessionId: "cap-1",
      title: "Nightly benchmark finished",
      createdAt: "2026-12-29T01:40:00Z",
      suggestedActions: [],
    });

    const result = buildPendingActions({
      actionNeededItems: [
        fyi,
        decision,
        prOld,
        teamworkNew,
        permNew,
        prNew,
        questionOld,
        permOld,
      ],
      activeSessionId: "cap-1",
    });

    expect(result.allItems.map((i) => i.id)).toEqual([
      "perm:req-1", // Tier 0 FIFO oldest
      "perm:req-2", // Tier 0 FIFO newer
      "question:cap-1:m-q1", // Tier 1 FIFO oldest
      "teamwork:tw-1", // Tier 1 FIFO newer
      "notif:n-pr-new", // Tier 2 LIFO newest
      "notif:n-pr-old", // Tier 2 LIFO older
      "notif:n-decision", // Tier 3
      "notif:n-fyi", // Tier 4
    ]);
    // Verify sortPendingActions is idempotent
    expect(sortPendingActions(result.allItems).map((i) => i.id)).toEqual(
      result.allItems.map((i) => i.id),
    );
  });

  it("deduplicates between in-thread Captain cards and inboxSummary notifications by notificationId and messageId", () => {
    const inboxMilestone = makeMilestoneActionItem({
      id: "notif:n-1",
      notificationId: "n-1",
      sessionId: "cap-1",
      messageId: "msg-1",
      title: "PR #412 ready",
      createdAt: "2026-12-29T02:00:00Z",
      suggestedActions: [{ label: "Merge", prompt: "Merge PR #412" }],
    });

    const captainCards: CaptainThreadCardInput[] = [
      // Duplicate by both notificationId and messageId
      {
        messageId: "msg-1",
        createdAt: "2026-12-29T02:00:00Z",
        kind: "milestone",
        title: "PR #412 ready",
        content: "Ready to merge",
        notificationId: "n-1",
        notificationStatus: "active",
        suggestedActions: [{ label: "Merge", prompt: "Merge PR #412" }],
      },
      // In-thread-only card (not yet in inboxSummary)
      {
        messageId: "msg-2",
        createdAt: "2026-12-29T02:05:00Z",
        kind: "question",
        title: "Which DB migration strategy?",
        content: "Choose online or offline migration.",
        suggestedActions: [
          { label: "Online", prompt: "Use online migration" },
          { label: "Offline", prompt: "Use offline migration" },
        ],
      },
      // Already acted card should be excluded
      {
        messageId: "msg-3",
        createdAt: "2026-12-29T02:06:00Z",
        kind: "milestone",
        title: "Already acted",
        content: "Done",
        isActed: true,
        suggestedActions: [{ label: "OK", prompt: "OK" }],
      },
    ];

    const livePerm: PermissionRequestEvent = {
      requestId: "req-1",
      sessionId: "cap-1",
      title: "Allow git push",
      toolName: "Bash",
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    };

    const inboxPerm: ActionNeededItem = {
      id: "perm:req-1",
      kind: "pending_permission",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: null,
      sessionId: "cap-1",
      sessionTitle: "Captain",
      title: "Allow git push",
      subtitle: null,
      createdAt: "2026-12-29T01:59:00Z",
      payload: {
        requestId: "req-1",
        sessionId: "cap-1",
        toolName: "Bash",
      },
    };

    const result = buildPendingActions({
      actionNeededItems: [inboxMilestone, inboxPerm],
      activeSessionId: "cap-1",
      pendingPermissions: [livePerm],
      captainCards,
    });

    expect(result.sessionItems).toHaveLength(3);
    expect(result.sessionItems.map((i) => i.id)).toEqual([
      "perm:req-1",
      "captain-card:msg-2",
      "notif:n-1",
    ]);
    // Live permissionEvent should have enriched the inbox permission item
    expect(result.sessionItems[0].permissionEvent?.requestId).toBe("req-1");
  });

  it("synchronizes immediately in usePendingActions when a Captain card is acted or an action item is dismissed", () => {
    const itemA = makeMilestoneActionItem({
      id: "notif:n-a",
      notificationId: "n-a",
      sessionId: "cap-1",
      messageId: "msg-a",
      title: "PR #501 ready",
      createdAt: "2026-12-29T02:00:00Z",
      suggestedActions: [{ label: "Approve", prompt: "Approve PR #501" }],
    });
    const itemB = makeMilestoneActionItem({
      id: "notif:n-b",
      notificationId: "n-b",
      sessionId: "cap-2",
      messageId: "msg-b",
      title: "Other Captain PR #502",
      createdAt: "2026-12-29T02:05:00Z",
      suggestedActions: [{ label: "Merge", prompt: "Merge PR #502" }],
    });

    const { result } = renderHook(() =>
      usePendingActions({
        actionNeededItems: [itemA, itemB],
        activeSessionId: "cap-1",
      }),
    );

    expect(result.current.allItems).toHaveLength(2);
    expect(result.current.sessionItems).toHaveLength(1);
    expect(result.current.otherItems).toHaveLength(1);

    // Acting on msg-a via shared store immediately removes it from both sessionItems & allItems
    act(() => {
      markActedCaptainCard("cap-1", "msg-a", "Approve");
    });

    expect(result.current.sessionItems).toHaveLength(0);
    expect(result.current.allItems).toHaveLength(1);
    expect(result.current.allItems[0].id).toBe("notif:n-b");
    expect(
      window.localStorage.getItem(`${CAPTAIN_ACTED_CARDS_STORAGE_PREFIX}cap-1`),
    ).toContain("Approve");

    // Dismissing itemB via shared dismissed store immediately clears allItems
    act(() => {
      saveDismissedActionItemIds(new Set(["notif:n-b"]));
    });

    expect(result.current.allItems).toHaveLength(0);
    expect(window.localStorage.getItem(DISMISSED_ACTION_ITEMS_KEY)).toContain(
      "notif:n-b",
    );
  });

  it("filters pending actions cleanly by kind bucket", () => {
    const items = buildPendingActions({
      actionNeededItems: [
        {
          id: "perm:1",
          kind: "pending_permission",
          projectId: "p1",
          projectName: "P1",
          projectAccentColor: null,
          sessionId: "s1",
          sessionTitle: "S1",
          title: "Run bash",
          subtitle: null,
          createdAt: "2026-12-29T01:00:00Z",
          payload: { requestId: "1", sessionId: "s1", toolName: "Bash" },
        },
        {
          id: "q:1",
          kind: "pending_question",
          projectId: "p1",
          projectName: "P1",
          projectAccentColor: null,
          sessionId: "s1",
          sessionTitle: "S1",
          title: "Which port?",
          subtitle: null,
          createdAt: "2026-12-29T01:01:00Z",
          payload: { sessionId: "s1", messageId: "m1", questions: ["Port?"] },
        },
        makeMilestoneActionItem({
          id: "notif:m1",
          notificationId: "m1",
          sessionId: "s1",
          title: "PR ready",
          createdAt: "2026-12-29T01:02:00Z",
          suggestedActions: [{ label: "Merge", prompt: "Merge" }],
        }),
      ],
    }).allItems;

    expect(filterPendingActionsByKind(items, "all")).toHaveLength(3);
    expect(filterPendingActionsByKind(items, "permissions")).toHaveLength(1);
    expect(filterPendingActionsByKind(items, "questions")).toHaveLength(1);
    expect(filterPendingActionsByKind(items, "milestones")).toHaveLength(1);
  });

  it("ingests unread FYI (urgency: info) notifications into Tier 4 allItems and sessionItems, dedupes against actionNeededItems/captainCards, and excludes read/dismissed/acted items", () => {
    const unreadFyiMilestone: Notification = {
      id: "n-fyi-1",
      projectId: "proj-1",
      sessionId: "worker-1",
      kind: "captain_milestone",
      urgency: "info",
      title: "CI build completed",
      body: "All checks passed on main.",
      actionPayloadJson: JSON.stringify({
        captainSessionId: "cap-1",
        messageId: "msg-fyi-1",
        suggestedActions: [],
      }),
      readAt: null,
      dismissedAt: null,
      createdAt: "2026-12-29T03:00:00Z",
    };

    const duplicateById: Notification = {
      ...unreadFyiMilestone,
      id: "n-dup-id",
      title: "Duplicate by notificationId",
      actionPayloadJson: JSON.stringify({
        captainSessionId: "cap-1",
        messageId: "msg-other",
        suggestedActions: [],
      }),
    };

    const duplicateByMessageKey: Notification = {
      ...unreadFyiMilestone,
      id: "n-dup-msg",
      title: "Duplicate by sessionId:messageId",
      actionPayloadJson: JSON.stringify({
        captainSessionId: "cap-1",
        messageId: "msg-action-1",
        suggestedActions: [],
      }),
    };

    const alreadyRead: Notification = {
      ...unreadFyiMilestone,
      id: "n-read",
      readAt: "2026-12-29T03:01:00Z",
      actionPayloadJson: null,
    };

    const alreadyDismissed: Notification = {
      ...unreadFyiMilestone,
      id: "n-dismissed",
      dismissedAt: "2026-12-29T03:02:00Z",
      actionPayloadJson: null,
    };

    const locallyDismissed: Notification = {
      ...unreadFyiMilestone,
      id: "n-local-dismissed",
      actionPayloadJson: null,
    };

    const existingActionItem = makeMilestoneActionItem({
      id: "notif:n-dup-id",
      notificationId: "n-dup-id",
      sessionId: "cap-1",
      messageId: "msg-action-1",
      title: "PR #555 ready",
      createdAt: "2026-12-29T03:05:00Z",
      suggestedActions: [{ label: "Merge", prompt: "Merge #555" }],
    });

    const matchingCaptainCard: CaptainThreadCardInput = {
      messageId: "msg-fyi-1",
      createdAt: "2026-12-29T03:00:00Z",
      kind: "milestone",
      title: "CI build completed",
      content: "All checks passed on main.",
      notificationId: "n-fyi-1",
      notificationStatus: "active",
      suggestedActions: [],
    };

    const result = buildPendingActions({
      actionNeededItems: [existingActionItem],
      unreadNotifications: [
        unreadFyiMilestone,
        duplicateById,
        duplicateByMessageKey,
        alreadyRead,
        alreadyDismissed,
        locallyDismissed,
      ],
      projectMetaById: {
        "proj-1": { name: "helix-acp", accentColor: "#6366f1" },
      },
      sessionTitleById: {
        "cap-1": "Workspace Captain",
      },
      dismissedActionItemIds: new Set(["notif:n-local-dismissed"]),
      activeSessionId: "cap-1",
      captainCards: [matchingCaptainCard],
    });

    expect(result.allItems.map((i) => i.id)).toEqual([
      "notif:n-dup-id",
      "notif:n-fyi-1",
    ]);
    expect(result.sessionItems.map((i) => i.id)).toEqual([
      "notif:n-dup-id",
      "notif:n-fyi-1",
    ]);

    const fyiItem = result.allItems[1];
    expect(fyiItem.tier).toBe(4);
    expect(fyiItem.kind).toBe("fyi");
    expect(fyiItem.filterBucket).toBe("milestones");
    expect(fyiItem.sessionId).toBe("cap-1");
    expect(fyiItem.sessionTitle).toBe("Workspace Captain");
    expect(fyiItem.projectName).toBe("helix-acp");
    expect(fyiItem.projectAccentColor).toBe("#6366f1");
    expect(fyiItem.actionNeededItem?.kind).toBe("agent_notification");
    expect(
      (fyiItem.actionNeededItem?.payload as AgentNotificationActionPayload)
        .urgency,
    ).toBe("info");
  });

  it("reactively removes unread FYI notifications in usePendingActions when acted locally or dismissed", () => {
    const unreadFyi: Notification = {
      id: "n-fyi-reactive",
      projectId: "proj-1",
      sessionId: "cap-1",
      kind: "captain_milestone",
      urgency: "info",
      title: "Release notes drafted",
      body: "Ready to review.",
      actionPayloadJson: JSON.stringify({
        captainSessionId: "cap-1",
        messageId: "msg-fyi-reactive",
        suggestedActions: [],
      }),
      readAt: null,
      dismissedAt: null,
      createdAt: "2026-12-29T04:00:00Z",
    };

    const { result } = renderHook(() =>
      usePendingActions({
        actionNeededItems: [],
        unreadNotifications: [unreadFyi],
        activeSessionId: "cap-1",
      }),
    );

    expect(result.current.allItems).toHaveLength(1);
    expect(result.current.sessionItems).toHaveLength(1);

    act(() => {
      markActedCaptainCard("cap-1", "msg-fyi-reactive", "Mark as read");
    });

    expect(result.current.allItems).toHaveLength(0);
    expect(result.current.sessionItems).toHaveLength(0);
  });

  it("does not flash Captain cards as actionable while notifications are loading or when notificationStatus is unresolved (null)", () => {
    const cards: CaptainThreadCardInput[] = [
      {
        messageId: "msg-linked-pending",
        createdAt: "2026-12-28T01:00:00Z",
        kind: "milestone",
        title: "Old PR #200",
        content: "Already dismissed on desktop",
        notificationId: "notif-old-200",
        notificationStatus: null,
        suggestedActions: [{ label: "Merge #200", prompt: "Merge #200" }],
      },
      {
        messageId: "msg-local-only",
        createdAt: "2026-12-28T02:00:00Z",
        kind: "milestone",
        title: "Local milestone",
        content: "No linked notification",
        notificationId: null,
        notificationStatus: null,
        suggestedActions: [{ label: "Ship", prompt: "Ship" }],
      },
    ];

    // While captainNotificationsLoaded === false, no Captain thread cards are surfaced
    const whileLoading = buildPendingActions({
      actionNeededItems: [],
      activeSessionId: "cap-1",
      captainCards: cards,
      captainNotificationsLoaded: false,
    });
    expect(whileLoading.sessionItems).toHaveLength(0);
    expect(whileLoading.allItems).toHaveLength(0);

    // Once loaded, a card with notificationId + notificationStatus === null stays suppressed,
    // while a genuine notification-less card with suggestedActions is surfaced
    const afterLoaded = buildPendingActions({
      actionNeededItems: [],
      activeSessionId: "cap-1",
      captainCards: cards,
      captainNotificationsLoaded: true,
    });
    expect(afterLoaded.sessionItems.map((i) => i.id)).toEqual([
      "captain-card:msg-local-only",
    ]);
  });

  it("suppresses Captain cards dismissed via captain-card:<msgId> and hydrates cross-device acted records into fresh localStorage", () => {
    const itemA = makeMilestoneActionItem({
      id: "notif:n-sync-a",
      notificationId: "n-sync-a",
      sessionId: "cap-1",
      messageId: "msg-sync-a",
      title: "PR #601 ready",
      createdAt: "2026-12-29T05:00:00Z",
      suggestedActions: [{ label: "Merge #601", prompt: "Merge #601" }],
    });
    const itemB = makeMilestoneActionItem({
      id: "notif:n-sync-b",
      notificationId: "n-sync-b",
      sessionId: "cap-2",
      messageId: "msg-sync-b",
      title: "PR #602 ready",
      createdAt: "2026-12-29T05:05:00Z",
      suggestedActions: [{ label: "Merge #602", prompt: "Merge #602" }],
    });

    // captain-card:<msgId> in dismissedActionItemIds filters out matching actionNeeded items & cards
    const dismissedByCardId = buildPendingActions({
      actionNeededItems: [itemA, itemB],
      dismissedActionItemIds: new Set(["captain-card:msg-sync-a"]),
      activeSessionId: "cap-1",
      captainCards: [
        {
          messageId: "msg-sync-a",
          createdAt: "2026-12-29T05:00:00Z",
          kind: "milestone",
          title: "PR #601 ready",
          content: "Body",
          suggestedActions: [{ label: "Merge #601", prompt: "Merge #601" }],
        },
      ],
    });
    expect(dismissedByCardId.allItems.map((i) => i.id)).toEqual([
      "notif:n-sync-b",
    ]);

    // Fresh localStorage (mobile): hydrating backend SQLite records reactively removes acted cards
    window.localStorage.clear();
    const { result } = renderHook(() =>
      usePendingActions({
        actionNeededItems: [itemA, itemB],
        activeSessionId: "cap-1",
      }),
    );
    expect(result.current.allItems).toHaveLength(2);

    act(() => {
      mergeActedCaptainCardsBySession([
        {
          sessionId: "cap-1",
          messageId: "msg-sync-a",
          actedAt: 1735450000000,
          selectedLabel: "Merge #601",
        },
      ]);
    });
    expect(result.current.sessionItems).toHaveLength(0);
    expect(result.current.allItems.map((i) => i.id)).toEqual(["notif:n-sync-b"]);
    expect(loadActedCaptainCards("cap-1")["msg-sync-a"]).toEqual({
      actedAt: 1735450000000,
      selectedLabel: "Merge #601",
    });

    // Real-time event from another device suppresses itemB immediately
    act(() => {
      applyActedCaptainCardRecord({
        sessionId: "cap-2",
        messageId: "msg-sync-b",
        actedAt: 1735450005000,
        selectedLabel: null,
      });
    });
    expect(result.current.allItems).toHaveLength(0);
  });

  it("strips Markdown from converted action items and enriches missing titles from in-thread Captain cards", () => {
    const emptyTitleNotif = makeMilestoneActionItem({
      id: "notif:n-empty-title",
      notificationId: "n-empty-title",
      sessionId: "cap-1",
      messageId: "msg-enriched",
      title: "",
      createdAt: "2026-12-29T06:00:00Z",
      suggestedActions: [{ label: "Approve", prompt: "Approve" }],
    });
    const mdReviewItem: ActionNeededItem = {
      id: "task_review:t-md",
      kind: "task_needs_review",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: null,
      sessionId: "cap-1",
      sessionTitle: "Captain",
      title: "**Fix** `FocusTriageDeck` mobile title",
      subtitle: "- Ready on `fix/triage-title`",
      createdAt: "2026-12-29T05:00:00Z",
      payload: {
        taskId: "t-md",
        title: "**Fix** `FocusTriageDeck` mobile title",
        status: "needs_review",
        sessionId: "cap-1",
      },
    };
    const untitledCard: CaptainThreadCardInput = {
      messageId: "msg-untitled",
      createdAt: "2026-12-29T04:00:00Z",
      kind: "milestone",
      title: null,
      content:
        "PR #345 passed independent code review with zero blockers and is cleanly rebased onto main for immediate merge approval.",
      suggestedActions: [{ label: "Approve", prompt: "Approve" }],
    };

    const result = buildPendingActions({
      actionNeededItems: [emptyTitleNotif, mdReviewItem],
      activeSessionId: "cap-1",
      captainCards: [
        {
          messageId: "msg-enriched",
          createdAt: "2026-12-29T06:00:00Z",
          kind: "milestone",
          title: "PR #345 ready to merge — Lean Captain MCP params",
          content: "Body text",
          notificationId: "n-empty-title",
          notificationStatus: "active",
          suggestedActions: [{ label: "Approve", prompt: "Approve" }],
        },
        untitledCard,
      ],
    });

    const enriched = result.sessionItems.find(
      (i) => i.id === "notif:n-empty-title",
    );
    expect(enriched?.title).toBe(
      "PR #345 ready to merge — Lean Captain MCP params",
    );

    const review = result.sessionItems.find((i) => i.id === "task_review:t-md");
    expect(review?.title).toBe("Fix FocusTriageDeck mobile title");
    expect(review?.summary).toBe("Ready on fix/triage-title");

    // Untitled fallback title cuts cleanly at a word boundary (<= 80 chars, no broken word)
    const untitled = result.sessionItems.find(
      (i) => i.id === "captain-card:msg-untitled",
    );
    expect(untitled?.title.length).toBeLessThanOrEqual(80);
    expect(untitled?.summary.startsWith(`${untitled?.title} `)).toBe(true);
  });

  it("maps workflow_approval_gate to Tier 0 workflow_gate with typed payload and permissions bucket", () => {
    const gateItem: ActionNeededItem = {
      id: "workflow_gate:gate-task-1",
      kind: "workflow_approval_gate",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: "#6366f1",
      sessionId: "cap-1",
      sessionTitle: "Workspace Captain",
      title: "Ready to Merge PR #368?",
      subtitle: "Feature Ship Pipeline · Merge PR",
      createdAt: "2026-12-29T01:00:00Z",
      payload: {
        runId: "run-368",
        taskId: "gate-task-1",
        taskKey: "merge_gate",
        sessionId: "cap-1",
        workflowName: "Feature Ship Pipeline",
        stageName: "Merge PR",
        title: "Ready to Merge PR #368?",
        prompt: "Review checks and approve merge.",
        summary: "+412 / -38 across 6 files",
        previewArtifacts: [],
        upstreamOutputs: { pr_number: 368 },
        summaryPills: [
          {
            stepId: "verify",
            kind: "check",
            label: "tsc + 180 tests passed",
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
        createdAt: "2026-12-29T01:00:00Z",
      },
    };
    const questionItem: ActionNeededItem = {
      id: "question:cap-1:m-q2",
      kind: "pending_question",
      projectId: "proj-1",
      projectName: "helix-acp",
      projectAccentColor: null,
      sessionId: "cap-1",
      sessionTitle: "Workspace Captain",
      title: "Which branch?",
      subtitle: null,
      createdAt: "2026-12-29T00:50:00Z",
      payload: {
        sessionId: "cap-1",
        messageId: "m-q2",
        questions: ["Which branch?"],
      },
    };

    const result = buildPendingActions({
      actionNeededItems: [questionItem, gateItem],
      activeSessionId: "cap-1",
    });

    // Workflow gate sorts at Tier 0 ahead of Tier 1 questions even when newer
    expect(result.sessionItems.map((i) => i.id)).toEqual([
      "workflow_gate:gate-task-1",
      "question:cap-1:m-q2",
    ]);
    const mappedGate = result.sessionItems[0];
    expect(mappedGate.tier).toBe(0);
    expect(mappedGate.kind).toBe("workflow_gate");
    expect(mappedGate.filterBucket).toBe("permissions");
    expect(mappedGate.actionNeededItem).toBe(gateItem);
    expect(mappedGate.workflowGatePayload?.runId).toBe("run-368");
    expect(mappedGate.workflowGatePayload?.taskId).toBe("gate-task-1");

    expect(
      filterPendingActionsByKind(result.allItems, "permissions").map(
        (i) => i.id,
      ),
    ).toEqual(["workflow_gate:gate-task-1"]);
  });
});
