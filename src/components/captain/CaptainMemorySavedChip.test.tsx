import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { CaptainMemorySavedChip } from "./CaptainMemorySavedChip";
import type { CaptainMemorySavedEvent } from "../../types";

function makeMemoryEvent(
  id: string,
  content: string,
  source: "mcp" | "auto-flush" = "mcp",
): CaptainMemorySavedEvent {
  return {
    sessionId: "cap-1",
    memoryId: id,
    content,
    scope: { scope: "global" },
    source,
    createdAt: "2026-01-01T00:00:00Z",
  };
}

describe("CaptainMemorySavedChip", () => {
  it("renders a muted single-item one-liner with Undo", () => {
    const onUndo = vi.fn();
    const item = makeMemoryEvent(
      "mem-1",
      "Prefer slide-overs in Simple Mode instead of tabs",
    );

    render(
      <CaptainMemorySavedChip
        group={{ id: "g1", items: [item] }}
        onUndo={onUndo}
        undoneIds={new Set()}
      />,
    );

    expect(screen.getByText(/Saved to memory:/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Prefer slide-overs in Simple Mode instead of tabs/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("captain-memory-undo-mem-1"));
    expect(onUndo).toHaveBeenCalledWith(item);
  });

  it("shows Removed from memory when single item is undone", () => {
    const item = makeMemoryEvent("mem-1", "Prefer slide-overs in Simple Mode");

    render(
      <CaptainMemorySavedChip
        group={{ id: "g1", items: [item] }}
        onUndo={vi.fn()}
        undoneIds={new Set(["mem-1"])}
      />,
    );

    expect(screen.getByText(/Removed from memory/i)).toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-memory-undo-mem-1"),
    ).not.toBeInTheDocument();
  });

  it("groups 2+ items behind a View toggle with per-item Undo", () => {
    const onUndo = vi.fn();
    const item1 = makeMemoryEvent("mem-1", "Always use SearchableConfigSelect");
    const item2 = makeMemoryEvent("mem-2", "Never commit .helix-worktrees/");

    const { rerender } = render(
      <CaptainMemorySavedChip
        group={{ id: "g2", items: [item1, item2] }}
        onUndo={onUndo}
        undoneIds={new Set()}
      />,
    );

    expect(screen.getByText(/Saved 2 items to memory/i)).toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-memory-group-list"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("captain-memory-toggle-view"));
    expect(screen.getByTestId("captain-memory-group-list")).toBeInTheDocument();
    expect(
      screen.getByText("Always use SearchableConfigSelect"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Never commit .helix-worktrees/"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("captain-memory-undo-mem-2"));
    expect(onUndo).toHaveBeenCalledWith(item2);

    rerender(
      <CaptainMemorySavedChip
        group={{ id: "g2", items: [item1, item2] }}
        onUndo={onUndo}
        undoneIds={new Set(["mem-2"])}
      />,
    );
    expect(
      screen.getByText(/Saved 1 of 2 items to memory/i),
    ).toBeInTheDocument();
  });

  it("shows a remove failure message and keeps Undo enabled for a failed single item", () => {
    const item = makeMemoryEvent("mem-1", "Prefer slide-overs in Simple Mode");

    render(
      <CaptainMemorySavedChip
        group={{ id: "g1", items: [item] }}
        onUndo={vi.fn()}
        undoneIds={new Set()}
        failedIds={new Set(["mem-1"])}
      />,
    );

    expect(
      screen.getByTestId("captain-memory-undo-error-mem-1").textContent,
    ).toBe("Couldn't remove, try again");
    const undoButton = screen.getByTestId("captain-memory-undo-mem-1");
    expect((undoButton as HTMLButtonElement).disabled).toBe(false);
    expect(undoButton.textContent).toContain("Undo");
  });

  it("shows a per-item remove failure message in grouped view", () => {
    const item1 = makeMemoryEvent("mem-1", "Always use SearchableConfigSelect");
    const item2 = makeMemoryEvent("mem-2", "Never commit .helix-worktrees/");

    render(
      <CaptainMemorySavedChip
        group={{ id: "g2", items: [item1, item2] }}
        onUndo={vi.fn()}
        undoneIds={new Set()}
        failedIds={new Set(["mem-2"])}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-memory-toggle-view"));
    expect(
      screen.getByTestId("captain-memory-undo-error-mem-2").textContent,
    ).toBe("Couldn't remove, try again");
    expect(
      screen.queryByTestId("captain-memory-undo-error-mem-1"),
    ).not.toBeInTheDocument();
  });
});
