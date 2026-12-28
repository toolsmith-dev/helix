import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../types";
import TeamworkGoalPrompt, {
  buildTimelineMessagesWithTeamworkPrompt,
} from "./TeamworkGoalPrompt";

describe("TeamworkGoalPrompt", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders nothing when goalPrompt is blank", () => {
    const { container } = render(<TeamworkGoalPrompt goalPrompt="   " />);
    expect(container.firstChild).toBeNull();
  });

  it("is collapsed by default with a single-line preview and expands to plain pre-wrapped text", () => {
    const multiline =
      "Build **markdown** viewer\n- Support line breaks\n- Keep raw syntax";
    render(<TeamworkGoalPrompt goalPrompt={multiline} runId="run-1" />);

    const toggle = screen.getByRole("button", {
      name: /expand initial prompt/i,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("teamwork-goal-prompt-preview")).toHaveTextContent(
      "Build **markdown** viewer - Support line breaks - Keep raw syntax",
    );
    expect(
      screen.queryByTestId("teamwork-goal-prompt-body"),
    ).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(
      screen.getByRole("button", { name: /collapse initial prompt/i }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.queryByTestId("teamwork-goal-prompt-preview"),
    ).not.toBeInTheDocument();
    const body = screen.getByTestId("teamwork-goal-prompt-body");
    expect(body).toHaveClass("whitespace-pre-wrap");
    expect(body.textContent).toBe(multiline);
  });

  it("copies the full trimmed prompt to clipboard and resets feedback", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(
      <TeamworkGoalPrompt goalPrompt={"  Line 1\nLine 2  "} runId="run-1" />,
    );

    const copyBtn = screen.getByRole("button", {
      name: /copy initial prompt/i,
    });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    expect(writeText).toHaveBeenCalledWith("Line 1\nLine 2");
    expect(
      screen.getByRole("button", { name: /copied initial prompt/i }),
    ).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(
      screen.getByRole("button", { name: /copy initial prompt/i }),
    ).toBeInTheDocument();
  });

  it("resets expanded state when switching to a different runId", () => {
    const { rerender } = render(
      <TeamworkGoalPrompt goalPrompt="First goal" runId="run-1" />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: /expand initial prompt/i }),
    );
    expect(screen.getByTestId("teamwork-goal-prompt-body")).toBeInTheDocument();

    rerender(<TeamworkGoalPrompt goalPrompt="Second goal" runId="run-2" />);
    expect(
      screen.queryByTestId("teamwork-goal-prompt-body"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("teamwork-goal-prompt-preview")).toHaveTextContent(
      "Second goal",
    );
  });
});

describe("buildTimelineMessagesWithTeamworkPrompt", () => {
  const baseRun = {
    id: "run-1",
    session_id: "s1",
    goal_prompt: "Build teamwork feature",
    started_at: "2026-12-24T10:05:00Z",
    created_at: "2026-12-24T10:05:00Z",
  };

  it("returns messages unchanged when run is null or goal is empty", () => {
    const msgs: Message[] = [
      {
        id: "m1",
        session_id: "s1",
        role: "assistant",
        content: "Plan created",
        created_at: "2026-12-24T10:06:00Z",
      },
    ];
    expect(buildTimelineMessagesWithTeamworkPrompt(msgs, null)).toBe(msgs);
    expect(
      buildTimelineMessagesWithTeamworkPrompt(msgs, {
        ...baseRun,
        goal_prompt: "   ",
      }),
    ).toBe(msgs);
  });

  it("does not duplicate when a matching user message is already persisted", () => {
    const msgs: Message[] = [
      {
        id: "m0",
        session_id: "s1",
        role: "user",
        content: "Build teamwork feature",
        created_at: "2026-12-24T10:05:00Z",
      },
      {
        id: "m1",
        session_id: "s1",
        role: "assistant",
        content: "Plan created",
        created_at: "2026-12-24T10:06:00Z",
      },
    ];
    expect(buildTimelineMessagesWithTeamworkPrompt(msgs, baseRun)).toBe(msgs);
  });

  it("inserts a synthetic user message chronologically for historical runs lacking one", () => {
    const msgs: Message[] = [
      {
        id: "prior-user",
        session_id: "s1",
        role: "user",
        content: "Earlier discussion",
        created_at: "2026-12-24T10:00:00Z",
      },
      {
        id: "prior-assistant",
        session_id: "s1",
        role: "assistant",
        content: "Sure!",
        created_at: "2026-12-24T10:01:00Z",
      },
      {
        id: "planner-reply",
        session_id: "s1",
        role: "assistant",
        content: "Created 3 tasks.",
        created_at: "2026-12-24T10:06:00Z",
      },
    ];

    const result = buildTimelineMessagesWithTeamworkPrompt(msgs, baseRun);
    expect(result.map((m) => m.id)).toEqual([
      "prior-user",
      "prior-assistant",
      "teamwork-goal-run-1",
      "planner-reply",
    ]);
    expect(result[2].role).toBe("user");
    expect(result[2].content).toBe("Build teamwork feature");
    // Historical synthetic goals have no persisted origin metadata and stay plain.
    expect(result[2].metadata_json).toBeUndefined();
  });

  it("preserves persisted markdown metadata when a matching goal message already exists", () => {
    const persistedMetadata = JSON.stringify({ renderMarkdown: true });
    const msgs: Message[] = [
      {
        id: "m0",
        session_id: "s1",
        role: "user",
        content: "Build teamwork feature",
        metadata_json: persistedMetadata,
        created_at: "2026-12-24T10:05:00Z",
      },
      {
        id: "m1",
        session_id: "s1",
        role: "assistant",
        content: "Plan created",
        created_at: "2026-12-24T10:06:00Z",
      },
    ];
    const result = buildTimelineMessagesWithTeamworkPrompt(msgs, baseRun);
    expect(result).toBe(msgs);
    expect(result[0].metadata_json).toBe(persistedMetadata);
  });
});
