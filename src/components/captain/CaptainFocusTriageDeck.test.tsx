import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingActionItem } from "../../hooks/usePendingActions";
import CaptainFocusTriageDeck, {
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
    const item = makeItem();

    render(
      <CaptainFocusTriageDeck
        sessionId="cap-1"
        items={[item]}
        totalPendingCount={4}
        onOpenAllDrawer={onOpenAll}
        onJumpToMessage={onJump}
        onTriggerSuggestedAction={onTrigger}
        onReplyToItem={onReply}
      />,
    );

    // Key "2" triggers second suggested action
    fireEvent.keyDown(window, { key: "2" });
    expect(onTrigger).toHaveBeenCalledWith(
      item,
      "Show diff for PR #412",
      "Review diff",
    );

    // Key "j" jumps to message
    fireEvent.keyDown(window, { key: "j" });
    expect(onJump).toHaveBeenCalledWith("msg-1", "notif-1");

    // All (4) opens NeedsAttentionDrawer
    await user.click(screen.getByTestId("focus-deck-open-all"));
    expect(onOpenAll).toHaveBeenCalledTimes(1);

    // Inline quick reply
    await user.click(screen.getByTestId("focus-deck-reply-toggle"));
    await user.type(
      screen.getByTestId("focus-deck-reply-input"),
      "Looks good, ship it!",
    );
    await user.click(screen.getByTestId("focus-deck-reply-send"));
    expect(onReply).toHaveBeenCalledWith(item, "Looks good, ship it!");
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
});
