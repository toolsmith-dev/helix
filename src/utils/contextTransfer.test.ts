import { describe, expect, it } from "vitest";
import type { Message } from "../types";
import {
  classifyTerminalFailureBanner,
  detectPendingTurnPreflight,
} from "./contextTransfer";

function message(
  id: string,
  role: "user" | "assistant",
  content: string,
  metadata_json?: string | null,
): Message {
  return {
    id,
    session_id: "s1",
    role,
    content,
    metadata_json: metadata_json ?? null,
    created_at: "2026-01-01T00:00:00Z",
  };
}

describe("contextTransfer preflight detection", () => {
  it("classifies the exact credits-exhausted banner as credits but ignores ordinary replies mentioning rate limits", () => {
    expect(
      classifyTerminalFailureBanner(
        "⚠ Your AI credits balance is too low to continue.",
      ),
    ).toBe("credits");
    expect(
      classifyTerminalFailureBanner(
        "I handled rate limit exceeded errors in the client with exponential backoff.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "The quota has been exceeded error can be retried after reset.",
      ),
    ).toBeNull();
    expect(classifyTerminalFailureBanner("Quota exceeded")).toBe("quota");
    expect(
      classifyTerminalFailureBanner("Your quota has been exceeded for this model."),
    ).toBe("quota");
    expect(
      classifyTerminalFailureBanner("Authentication failed: invalid API key"),
    ).toBe("auth");
  });

  it("detects the exact credit-banner scenario as a pending credits failure even without completion_state", () => {
    const pending = detectPendingTurnPreflight(
      { completion_state: null, failure_category: null, completion_error: null },
      [
        message("u1", "user", "Add workflow scheduling"),
        message(
          "a1",
          "assistant",
          "⚠ Your AI credits balance is too low to continue.",
        ),
      ],
    );
    expect(pending).toEqual({
      messageId: "u1",
      failureCategory: "credits",
      alreadyReplayed: false,
    });
  });

  it("uses recorded completion_state failures with normal assistant content and ignores completed/cancelled turns", () => {
    const messages = [
      message("u1", "user", "Add workflow scheduling"),
      message("a1", "assistant", "I added the workflow scheduler."),
    ];

    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "credits_exceeded",
          failure_category: "credits",
          completion_error: null,
        },
        messages,
      ),
    ).toEqual({
      messageId: "u1",
      failureCategory: "credits",
      alreadyReplayed: false,
    });

    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "completed",
          failure_category: null,
          completion_error: null,
        },
        messages,
      ),
    ).toBeNull();

    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "cancelled",
          failure_category: "user_cancel",
          completion_error: null,
        },
        [message("u1", "user", "Add workflow scheduling")],
      ),
    ).toBeNull();
  });

  it("treats an unanswered user message as pending unless it was already durably replayed", () => {
    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "failed",
          failure_category: null,
          completion_error: "Provider unavailable",
        },
        [message("u1", "user", "Add workflow scheduling")],
      ),
    ).toEqual({
      messageId: "u1",
      failureCategory: "provider_unavailable",
      alreadyReplayed: false,
    });

    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "credits_exceeded",
          failure_category: "credits",
          completion_error: null,
        },
        [
          message("u1", "user", "Add workflow scheduling", JSON.stringify({
            handoffReplay: {
              handoffMessageId: "h-1",
              replayedAt: "2026-01-01T00:00:01Z",
              targetAgentConnectionId: "a2",
            },
          })),
        ],
      ),
    ).toEqual({
      messageId: "u1",
      failureCategory: "credits",
      alreadyReplayed: true,
    });
  });
});
