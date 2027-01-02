import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingActionItem } from "../../hooks/usePendingActions";
import CaptainFocusTriageDeck, {
  formatTriageCardText,
  resetFocusTriageDeckSessionState,
} from "./CaptainFocusTriageDeck";

function makeItem(overrides: Partial<PendingActionItem> = {}): PendingActionItem {
  return {
    id: overrides.id ?? "item-1",
    tier: overrides.tier ?? 2,
    kind: overrides.kind ?? "milestone",
    filterBucket: overrides.filterBucket ?? "milestones",
    title: overrides.title ?? "PR #412 ready to merge",
    summary: overrides.summary ?? "All CI checks passed on feat/ws-reconnect.",
    createdAt: overrides.createdAt ?? "2026-12-29T02:00:00Z",
    sessionId: overrides.sessionId ?? "cap-1",
    sessionTitle: "Workspace Captain",
    projectId: "proj-1",
    projectName: "helix-acp",
    projectAccentColor: "#6366f1",
    messageId: overrides.messageId ?? "msg-1",
    notificationId: overrides.notificationId ?? "notif-1",
    suggestedActions: overrides.suggestedActions ?? [
      { label: "Merge PR", prompt: "Merge PR #412" },
      { label: "Review diff", prompt: "Show diff for PR #412" },
    ],
    captainMessageKind: overrides.captainMessageKind ?? "milestone",
    ...overrides,
  };
}

describe("CaptainFocusTriageDeck (Concept D)", () => {
  beforeEach(() => {
    resetFocusTriageDeckSessionState();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetFocusTriageDeckSessionState();
  });

  it("renders stepper 1 of N, steps with buttons and Alt+[ / Alt+], and hides arrows when 1 item", async () => {
    const user = userEvent.setup();
    const items = [
      makeItem({ id: "item-1", title: "First Card", messageId: "m-1" }),
      makeItem({ id: "item-2", title: "Second Card", messageId: "m-2" }),
      makeItem({ id: "item-3", title: "Third Card", messageId: "m-3" }),
    ];

    const { rerender } = render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={items}
        totalPendingCount={5}
        onOpenAllDrawer={vi.fn()}
        onJumpToMessage={vi.fn()}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId("focus-deck-stepper")).toHaveTextContent("1 of 3");
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent("First Card");

    // Step forward via button
    await user.click(screen.getByTestId("focus-deck-next"));
    expect(screen.getByTestId("focus-deck-stepper")).toHaveTextContent("2 of 3");
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent("Second Card");

    // Step forward via Alt+]
    fireEvent.keyDown(window, { key: "]", altKey: true });
    expect(screen.getByTestId("focus-deck-stepper")).toHaveTextContent("3 of 3");
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent("Third Card");

    // Step backward via Alt+[
    fireEvent.keyDown(window, { key: "[", altKey: true });
    expect(screen.getByTestId("focus-deck-stepper")).toHaveTextContent("2 of 3");

    // Single item hides stepper arrows
    rerender(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[items[0]]}
        totalPendingCount={1}
        onOpenAllDrawer={vi.fn()}
        onJumpToMessage={vi.fn()}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("focus-deck-prev")).not.toBeInTheDocument();
    expect(screen.queryByTestId("focus-deck-next")).not.toBeInTheDocument();
  });

  it("triggers actions via click and keys 1-4, jumps via J, opens All drawer, and submits quick reply", async () => {
    const user = userEvent.setup();
    const onTrigger = vi.fn();
    const onJump = vi.fn();
    const onOpenAll = vi.fn();
    const onReply = vi.fn();
    const item1 = makeItem({ id: "item-1", messageId: "msg-1", notificationId: "notif-1" });
    const item2 = makeItem({
      id: "item-2",
      title: "Second PR ready",
      messageId: "msg-2",
      notificationId: "notif-2",
    });

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[item1, item2]}
        totalPendingCount={4}
        onOpenAllDrawer={onOpenAll}
        onJumpToMessage={onJump}
        onTriggerSuggestedAction={onTrigger}
        onReplyToItem={onReply}
      />,
    );

    // Key "j" jumps to message
    fireEvent.keyDown(window, { key: "j" });
    expect(onJump).toHaveBeenCalledWith("msg-1", "notif-1");

    // All (4) opens NeedsAttentionDrawer
    await user.click(screen.getByTestId("focus-deck-open-all"));
    expect(onOpenAll).toHaveBeenCalledTimes(1);

    // Key "2" triggers second suggested action on item 1 and immediately advances to item 2
    fireEvent.keyDown(window, { key: "2" });
    expect(onTrigger).toHaveBeenCalledWith(
      item1,
      "Show diff for PR #412",
      "Review diff",
    );
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent("Second PR ready");

    // Inline quick reply on item 2
    await user.click(screen.getByTestId("focus-deck-reply-toggle"));
    await user.type(
      screen.getByTestId("focus-deck-reply-input"),
      "Looks good, ship it!",
    );
    await user.click(screen.getByTestId("focus-deck-reply-send"));
    expect(onReply).toHaveBeenCalledWith(item2, "Looks good, ship it!");
  });

  it("minimizes to slim chip via button or Esc and re-expands cleanly", async () => {
    const user = userEvent.setup();
    const onOpenAll = vi.fn();
    const items = [
      makeItem({ id: "i-1", title: "Rotate signing key?" }),
      makeItem({ id: "i-2", title: "PR #412 ready" }),
    ];

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={items}
        totalPendingCount={2}
        onOpenAllDrawer={onOpenAll}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    // Esc minimizes to slim chip
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("focus-deck-minimized-chip")).toBeInTheDocument();
    expect(screen.getByTestId("focus-deck-minimized-chip")).toHaveTextContent(
      "2 need action",
    );
    expect(screen.getByTestId("focus-deck-minimized-chip")).toHaveTextContent(
      "Rotate signing key?",
    );

    // All button on chip opens drawer
    await user.click(screen.getByTestId("focus-deck-chip-open-all"));
    expect(onOpenAll).toHaveBeenCalledTimes(1);

    // Re-expand
    await user.click(screen.getByTestId("focus-deck-expand-btn"));
    expect(screen.getByTestId("captain-focus-triage-deck")).toBeInTheDocument();
  });

  it("shows brief All caught up pill when queue reaches 0 and auto-hides to 0px", () => {
    vi.useFakeTimers();
    const item = makeItem();

    const { rerender, container } = render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[item]}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId("captain-focus-triage-deck")).toBeInTheDocument();

    // Queue clears to 0
    rerender(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[]}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId("focus-deck-all-caught-up")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1900);
    });

    expect(
      screen.queryByTestId("focus-deck-all-caught-up"),
    ).not.toBeInTheDocument();
    expect(container.firstChild).toBeNull();
  });

  it("NEVER fires keyboard shortcuts when typing in the composer textarea or when a modal dialog is open", () => {
    const onTrigger = vi.fn();
    const onJump = vi.fn();
    const items = [
      makeItem({ id: "i-1", title: "Card 1" }),
      makeItem({ id: "i-2", title: "Card 2" }),
    ];

    render(
      <div>
        <textarea data-testid="composer-textarea" />
        <CaptainFocusTriageDeck
          sessionId="cap-1"
          items={items}
          onJumpToMessage={onJump}
          onTriggerSuggestedAction={onTrigger}
        />
      </div>,
    );

    const textarea = screen.getByTestId("composer-textarea");
    textarea.focus();

    fireEvent.keyDown(textarea, { key: "1" });
    fireEvent.keyDown(textarea, { key: "j" });
    fireEvent.keyDown(textarea, { key: "]", altKey: true });
    fireEvent.keyDown(textarea, { key: "Escape" });

    expect(onTrigger).not.toHaveBeenCalled();
    expect(onJump).not.toHaveBeenCalled();
    expect(screen.getByTestId("focus-deck-stepper")).toHaveTextContent("1 of 2");
    expect(screen.getByTestId("captain-focus-triage-deck")).toBeInTheDocument();

    // Blur textarea, mount a modal dialog -> shortcuts must also be blocked
    textarea.blur();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    try {
      fireEvent.keyDown(window, { key: "1" });
      fireEvent.keyDown(window, { key: "j" });
      expect(onTrigger).not.toHaveBeenCalled();
      expect(onJump).not.toHaveBeenCalled();
    } finally {
      document.body.removeChild(dialog);
    }
  });

  it("immediately dismisses card 1 and keeps card 2 enabled while card 1's send promise is still pending", async () => {
    const user = userEvent.setup();
    const pendingResolvers: Array<() => void> = [];
    const dispatched: string[] = [];
    const onTrigger = vi.fn(
      (_item: PendingActionItem, prompt: string) =>
        new Promise<void>((resolve) => {
          dispatched.push(prompt);
          pendingResolvers.push(resolve);
        }),
    );

    const items = [
      makeItem({
        id: "alert-1",
        kind: "alert",
        title: "Alert 1: Deploy check",
        messageId: "m-1",
        suggestedActions: [
          { label: "Approve deploy", prompt: "Approve deploy 1" },
          { label: "Hold deploy", prompt: "Hold deploy 1" },
        ],
      }),
      makeItem({
        id: "alert-2",
        kind: "alert",
        title: "Alert 2: Migration ready",
        messageId: "m-2",
        suggestedActions: [
          { label: "Run migration", prompt: "Run migration 2" },
          { label: "Skip migration", prompt: "Skip migration 2" },
        ],
      }),
    ];

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={items}
        totalPendingCount={2}
        onTriggerSuggestedAction={onTrigger}
      />,
    );

    expect(screen.getByTestId("focus-deck-stepper")).toHaveTextContent("1 of 2");
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Alert 1: Deploy check",
    );

    // Click option on card 1 (underlying send/LLM promise NEVER resolves yet)
    await user.click(screen.getByTestId("focus-deck-action-0"));

    // Card 1 must dismiss immediately and advance to card 2 with enabled buttons
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Alert 2: Migration ready",
    );
    const card2Action0 = screen.getByTestId("focus-deck-action-0");
    const card2Action1 = screen.getByTestId("focus-deck-action-1");
    expect(card2Action0).toBeEnabled();
    expect(card2Action1).toBeEnabled();
    expect(card2Action0).toHaveTextContent("Run migration");

    // Immediately click option on card 2 while card 1's promise is STILL pending
    await user.click(card2Action0);

    // Both prompts were dispatched in exact FIFO order and deck cleared immediately
    expect(dispatched).toEqual(["Approve deploy 1", "Run migration 2"]);
    expect(screen.getByTestId("focus-deck-all-caught-up")).toBeInTheDocument();

    // Resolving pending promises afterwards causes no issues
    pendingResolvers.forEach((r) => r());
  });

  it("supports rapid-fire keyboard triage (1 -> 1 -> 1) across multiple cards without waiting for previous turns", () => {
    const dispatched: string[] = [];
    const onTrigger = vi.fn(
      (_item: PendingActionItem, prompt: string) =>
        new Promise<void>(() => {
          // Intentionally unresolved to simulate long-running Captain LLM turns
          dispatched.push(prompt);
        }),
    );

    const items = [
      makeItem({
        id: "rf-1",
        title: "Card 1",
        messageId: "m-rf-1",
        suggestedActions: [{ label: "Ship 1", prompt: "Prompt 1" }],
      }),
      makeItem({
        id: "rf-2",
        title: "Card 2",
        messageId: "m-rf-2",
        suggestedActions: [{ label: "Ship 2", prompt: "Prompt 2" }],
      }),
      makeItem({
        id: "rf-3",
        title: "Card 3",
        messageId: "m-rf-3",
        suggestedActions: [{ label: "Ship 3", prompt: "Prompt 3" }],
      }),
    ];

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={items}
        totalPendingCount={3}
        onTriggerSuggestedAction={onTrigger}
      />,
    );

    // Rapid-fire "1" across all 3 cards
    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent("Card 2");

    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent("Card 3");

    fireEvent.keyDown(window, { key: "1" });
    expect(screen.getByTestId("focus-deck-all-caught-up")).toBeInTheDocument();

    expect(dispatched).toEqual(["Prompt 1", "Prompt 2", "Prompt 3"]);
    expect(onTrigger).toHaveBeenCalledTimes(3);
  });

  it("rolls back optimistic dismissal when onResolvePermission rejects so the blocking card reappears cleanly for retry", async () => {
    const user = userEvent.setup();
    let rejectFirstAttempt: (err: Error) => void = () => {};
    const onResolvePermission = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirstAttempt = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);

    const permItem = makeItem({
      id: "perm:req-1",
      tier: 0,
      kind: "permission",
      filterBucket: "permissions",
      title: "Run shell command",
      summary: "cargo test --workspace",
      messageId: null,
      notificationId: null,
      permissionRequestId: "req-1",
      suggestedActions: [],
      captainMessageKind: null,
    });
    const nextItem = makeItem({
      id: "milestone-2",
      title: "Second Card",
      messageId: "m-2",
    });

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[permItem, nextItem]}
        totalPendingCount={2}
        onResolvePermission={onResolvePermission}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Run shell command",
    );

    // Clicking Allow once optimistically dismisses the permission card and advances to card 2
    await user.click(screen.getByTestId("focus-deck-action-0"));
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Second Card",
    );

    // First RPC rejects -> permission card rolls back and reappears with enabled buttons
    await act(async () => {
      rejectFirstAttempt(new Error("RPC timeout"));
    });

    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Run shell command",
    );
    const retryAllowBtn = screen.getByTestId("focus-deck-action-0");
    expect(retryAllowBtn).toBeEnabled();

    // User can cleanly retry and resolve it
    await user.click(retryAllowBtn);
    expect(onResolvePermission).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Second Card",
    );
  });

  it("renders card title prominently as a heading above a markdown-stripped summary inside the body", () => {
    const item = makeItem({
      id: "pr-345",
      title: "**PR #345** ready to merge — Lean Captain MCP params & `prompt` hygiene",
      summary:
        "- **[PR #345](https://github.com/toolsmith-dev/helix/pull/345)** (`38bc51ba`) passed independent code review with **zero blockers**.",
    });

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[item]}
        totalPendingCount={2}
        onOpenAllDrawer={vi.fn()}
        onJumpToMessage={vi.fn()}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    const heading = screen.getByTestId("focus-deck-title");
    expect(heading.tagName).toBe("H4");
    expect(heading).toHaveTextContent(
      "PR #345 ready to merge — Lean Captain MCP params & prompt hygiene",
    );
    expect(heading.className).toContain("font-semibold");
    expect(heading.className).toContain("line-clamp-2");

    const summary = screen.getByTestId("focus-deck-summary");
    expect(summary).toHaveTextContent(
      "PR #345 (38bc51ba) passed independent code review with zero blockers.",
    );
    expect(summary.textContent).not.toContain("**");
    expect(summary.textContent).not.toContain("`");
    expect(summary.textContent).not.toContain("](");

    // Title appears before summary in DOM order inside the card body (not inside the kind badge header)
    expect(
      heading.compareDocumentPosition(summary) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("deduplicates summary when body starts with or matches the title, and falls back gracefully when title is absent", async () => {
    const user = userEvent.setup();
    const prefixDupeItem = makeItem({
      id: "dupe-prefix",
      title: "PR #345 ready to merge — Lean Captain MCP params",
      summary:
        "**PR #345 ready to merge — Lean Captain MCP params**\n\nPassed independent code review with zero blockers.",
    });
    const exactDupeItem = makeItem({
      id: "dupe-exact",
      title: "All CI checks passed.",
      summary: "**All CI checks passed**",
    });
    const missingTitleItem = makeItem({
      id: "no-title",
      title: "   ",
      summary: "- Ready to deploy `v0.1.138` to **staging**.",
    });

    const { rerender } = render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[prefixDupeItem]}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "PR #345 ready to merge — Lean Captain MCP params",
    );
    expect(screen.getByTestId("focus-deck-summary")).toHaveTextContent(
      "Passed independent code review with zero blockers.",
    );

    // Exact match omits redundant summary paragraph
    rerender(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[exactDupeItem]}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "All CI checks passed.",
    );
    expect(screen.queryByTestId("focus-deck-summary")).not.toBeInTheDocument();

    // Missing/empty title omits empty heading, renders cleaned summary, and uses summary on minimized chip
    rerender(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[missingTitleItem]}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("focus-deck-title")).not.toBeInTheDocument();
    expect(screen.getByTestId("focus-deck-summary")).toHaveTextContent(
      "Ready to deploy v0.1.138 to staging.",
    );

    await user.click(screen.getByTestId("focus-deck-minimize"));
    expect(screen.getByTestId("focus-deck-minimized-title")).toHaveTextContent(
      "Ready to deploy v0.1.138 to staging.",
    );
  });

  it("renders WorkflowApprovalGate card with pills, steering note, Approve/Request Changes/Abort confirmation, and optimistic rollback on failure", async () => {
    const user = userEvent.setup();
    const onResolveGate = vi.fn().mockResolvedValue(undefined);
    const gateItem = makeItem({
      id: "workflow_gate:gate-1",
      tier: 0,
      kind: "workflow_gate",
      filterBucket: "permissions",
      title: "Ready to Merge PR #368?",
      summary: "All 5 build, check & review stages passed.",
      suggestedActions: [],
      captainMessageKind: null,
      workflowGatePayload: {
        runId: "run-368",
        taskId: "gate-1",
        taskKey: "merge_gate",
        workflowName: "Feature Ship Pipeline",
        stageName: "Merge PR #368",
        title: "Ready to Merge PR #368?",
        prompt: "Review before merge.",
        summary: "All 5 build, check & review stages passed.",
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
          {
            stepId: "review",
            kind: "review",
            label: "✓ APPROVE (2/3)",
            tone: "passed",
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
        createdAt: "2026-12-29T02:00:00Z",
      },
    });
    const nextItem = makeItem({
      id: "item-next",
      title: "Follow-up milestone",
    });

    const { rerender } = render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[gateItem, nextItem]}
        onResolveWorkflowGate={onResolveGate}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    expect(screen.getByTestId("focus-deck-kind-badge")).toHaveTextContent(
      "Human Gate",
    );
    expect(screen.getByTestId("focus-deck-gate-pills")).toHaveTextContent(
      "✓ tsc + 180 tests passed",
    );
    expect(screen.getByTestId("focus-deck-gate-pills")).toHaveTextContent(
      "✓ APPROVE (2/3)",
    );

    // Steering note + Request Changes (action 1)
    await user.type(
      screen.getByTestId("focus-deck-gate-note"),
      "Add edge-case test",
    );
    await user.click(screen.getByTestId("focus-deck-action-1"));
    expect(onResolveGate).toHaveBeenCalledWith(
      gateItem,
      "request_changes",
      "Add edge-case test",
      "implement",
    );
    // Optimistically advances to next card
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Follow-up milestone",
    );

    // Error rollback on failed Approve restores gate card
    let rejectGate!: (err: Error) => void;
    const failingResolve = vi.fn().mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectGate = reject;
        }),
    );
    const gateItem2 = { ...gateItem, id: "workflow_gate:gate-2" };
    rerender(
      <CaptainFocusTriageDeck
        sessionId="cap-2"
        items={[gateItem2]}
        onResolveWorkflowGate={failingResolve}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );

    // Abort shows confirmation bar before resolving
    await user.click(screen.getByTestId("focus-deck-gate-abort"));
    expect(
      screen.getByTestId("focus-deck-gate-abort-confirm-bar"),
    ).toBeInTheDocument();
    expect(failingResolve).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("focus-deck-gate-abort-cancel"));

    // Click Approve -> optimistically clears -> rollback on reject
    await user.click(screen.getByTestId("focus-deck-action-0"));
    expect(failingResolve).toHaveBeenCalledWith(
      gateItem2,
      "approve",
      undefined,
    );
    expect(
      screen.queryByTestId("captain-focus-triage-deck"),
    ).not.toBeInTheDocument();

    await act(async () => {
      rejectGate(new Error("Gate resolution failed"));
      await Promise.resolve();
    });
    expect(
      screen.getByTestId("captain-focus-triage-deck"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Ready to Merge PR #368?",
    );
  });

  it("auto-collapses when the active card duplicates an inline workflow gate, while manual expansion and actions stay intact", async () => {
    const user = userEvent.setup();
    const onResolveGate = vi.fn().mockResolvedValue(undefined);
    const gateItem = makeItem({
      id: "workflow_gate:gate-1",
      tier: 0,
      kind: "workflow_gate",
      filterBucket: "permissions",
      title: "Ready to Merge PR #368?",
      summary: "All stages passed.",
      suggestedActions: [],
      captainMessageKind: null,
      workflowGatePayload: {
        runId: "run-368",
        taskId: "gate-1",
        taskKey: "merge_gate",
        title: "Ready to Merge PR #368?",
        prompt: "Review before merge.",
        previewArtifacts: [],
        upstreamOutputs: {},
        summaryPills: [],
        availableActions: {
          approve: { enabled: true, label: "Approve & Merge" },
          requestChanges: {
            enabled: true,
            label: "Request Changes",
            routeTo: "implement",
          },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-29T02:00:00Z",
      },
    });

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-inline-gate"
        items={[gateItem]}
        inlineVisibleGateIdentities={["run-368:gate-1"]}
        onResolveWorkflowGate={onResolveGate}
      />,
    );

    // Same runId/taskId as the inline gate → compact chip by default.
    expect(screen.getByTestId("focus-deck-minimized-chip")).toHaveTextContent(
      "Ready to Merge PR #368?",
    );
    expect(
      screen.queryByTestId("captain-focus-triage-deck"),
    ).not.toBeInTheDocument();

    // Manual expansion restores the full deck with actions intact.
    await user.click(screen.getByTestId("focus-deck-expand-btn"));
    expect(screen.getByTestId("captain-focus-triage-deck")).toBeInTheDocument();
    expect(screen.getByTestId("focus-deck-action-0")).toHaveTextContent(
      "Approve & Merge",
    );
    await user.click(screen.getByTestId("focus-deck-action-0"));
    expect(onResolveGate).toHaveBeenCalledWith(gateItem, "approve", undefined);
  });

  it("keeps the deck expanded for non-matching gates and other pending action items", () => {
    const gateItem = makeItem({
      id: "workflow_gate:gate-99",
      tier: 0,
      kind: "workflow_gate",
      filterBucket: "permissions",
      title: "Ready to Merge PR #999?",
      suggestedActions: [],
      captainMessageKind: null,
      workflowGatePayload: {
        runId: "run-999",
        taskId: "gate-99",
        taskKey: "merge_gate",
        title: "Ready to Merge PR #999?",
        prompt: "Review before merge.",
        previewArtifacts: [],
        upstreamOutputs: {},
        summaryPills: [],
        availableActions: {
          approve: { enabled: true, label: "Approve" },
          requestChanges: { enabled: false, label: "Request Changes" },
          abort: { enabled: true, label: "Abort" },
        },
        createdAt: "2026-12-29T02:00:00Z",
      },
    });

    const { rerender } = render(
      <CaptainFocusTriageDeck
        sessionId="cap-other-gate"
        items={[gateItem]}
        inlineVisibleGateIdentities={["run-368:gate-1"]}
        onResolveWorkflowGate={vi.fn()}
      />,
    );
    expect(screen.getByTestId("captain-focus-triage-deck")).toBeInTheDocument();
    expect(
      screen.queryByTestId("focus-deck-minimized-chip"),
    ).not.toBeInTheDocument();

    rerender(
      <CaptainFocusTriageDeck
        sessionId="cap-other-item"
        items={[makeItem({ id: "item-other", title: "Other pending item" })]}
        inlineVisibleGateIdentities={["run-368:gate-1"]}
        onTriggerSuggestedAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId("captain-focus-triage-deck")).toBeInTheDocument();
    expect(screen.getByTestId("focus-deck-title")).toHaveTextContent(
      "Other pending item",
    );
  });
});

describe("formatTriageCardText", () => {
  it("strips Markdown and deduplicates leading title prefixes on word boundaries", () => {
    expect(
      formatTriageCardText(
        "**PR #345** ready to merge",
        "**PR #345** ready to merge: Passed [review](https://example.com) with `0` blockers.",
      ),
    ).toEqual({
      title: "PR #345 ready to merge",
      summary: "Passed review with 0 blockers.",
    });

    // Does not strip mid-token when title is a partial numeric prefix of summary
    expect(
      formatTriageCardText("PR #34", "PR #345 passed independent code review."),
    ).toEqual({
      title: "PR #34",
      summary: "PR #345 passed independent code review.",
    });

    // Preserves raw shell/path characters when preserveSummaryRaw is enabled
    expect(
      formatTriageCardText("Run command", "C:\\dev\\helix-acp\\run_tests.ps1", {
        preserveSummaryRaw: true,
      }),
    ).toEqual({
      title: "Run command",
      summary: "C:\\dev\\helix-acp\\run_tests.ps1",
    });
  });

  it("collapses to the compact chip by default on narrow mobile viewports and expands on demand", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("max-width: 639px"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      render(
        <CaptainFocusTriageDeck
          sessionId="cap-mobile"
          items={[makeItem({ id: "item-mobile" })]}
          onOpenAllDrawer={vi.fn()}
        />,
      );
      expect(
        screen.getByTestId("focus-deck-minimized-chip"),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("focus-deck-expand"));
      expect(
        screen.getByTestId("captain-focus-triage-deck"),
      ).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });
});
