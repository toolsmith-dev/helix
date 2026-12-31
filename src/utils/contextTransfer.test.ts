import { describe, expect, it } from "vitest";
import type { Message } from "../types";
import {
  classifyTerminalFailureBanner,
  detectPendingTurnPreflight,
} from "./contextTransfer";

function message(
  id: string,
  role: string,
  content: string,
  metadata_json?: string | null,
  attachments?: string,
): Message {
  return {
    id,
    session_id: "s1",
    role,
    content,
    attachments: attachments ?? "[]",
    metadata_json: metadata_json ?? null,
    created_at: "2026-01-01T00:00:00Z",
  };
}

function askQuestionToolMessage(
  id: string,
  question: string,
  status = "in_progress",
): Message {
  return message(
    id,
    "tool",
    JSON.stringify({
      toolCallId: "tc-q1",
      name: "ask_question",
      title: "ask_question",
      status,
      rawInput: {
        questions: [
          { question, options: [{ label: "Yes" }, { label: "No" }] },
        ],
      },
    }),
  );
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
        "Rate limit exceeded handling was added with backoff.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed due to a missing env var; I fixed it and reran the tests.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed due to a missing env var.\nI fixed it and reran the tests.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed due to a missing env var - I fixed it and reran the tests.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded for 3 requests; I added backoff.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded for 3 requests.\nI added backoff.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("HTTP 500 response was fixed by retrying."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: retry succeeded."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry eventually succeeded.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry has succeeded.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry finally succeeded.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: retry has succeeded."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "HTTP 500 response was fixed after an earlier attempt failed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "HTTP 500 response was fixed after a previous retry failed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "HTTP 500 response was fixed after an initial attempt failed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: response was fixed after an earlier attempt failed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: retry eventually passed."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: retry eventually worked."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry eventually completed successfully.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: attempt eventually passed."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: second attempt eventually passed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry has eventually succeeded.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry eventually passed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("tests passed zero errors"),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("retry passed zero errors"),
    ).toBeNull();
    expect(classifyTerminalFailureBanner("tests passed no errors")).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry passed not only unit tests but also integration tests.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: I fixed the timeout bug."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: I fixed the failing test."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded for 3 requests; I fixed the failing test.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: I added timeout handling."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Tool execution failed: tests failed and I fixed it.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry failed and I fixed it.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry succeeded after it failed twice.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry failed once, then succeeded.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry failed once, then succeeded.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry succeeded after the first attempt failed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry succeeded after the initial attempt failed.",
      ),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner("Request failed: tests have not failed."),
    ).toBeNull();
    expect(
      classifyTerminalFailureBanner(
        "Quota exceeded: fixed by resetting the counter.",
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
    expect(
      classifyTerminalFailureBanner("Your credits balance is too low to continue."),
    ).toBe("credits");
    expect(
      classifyTerminalFailureBanner(
        "Error: Your AI credits balance is too low to continue.",
      ),
    ).toBe("credits");
    expect(
      classifyTerminalFailureBanner("Warning: Your credit balance is too low"),
    ).toBe("credits");
    expect(
      classifyTerminalFailureBanner(
        "!!! Error: Your AI credits balance is too low to continue.",
      ),
    ).toBe("credits");
    expect(
      classifyTerminalFailureBanner("You have reached your usage limit."),
    ).toBe("quota");
    expect(classifyTerminalFailureBanner("Failed to generate response.")).toBe(
      "provider_unavailable",
    );
    expect(
      classifyTerminalFailureBanner("Request failed with status 500"),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "You have exceeded your quota of 1000 requests.",
      ),
    ).toBe("quota");
    expect(
      classifyTerminalFailureBanner("Rate limit exceeded; retries exhausted"),
    ).toBe("rate_limit");
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retries are exhausted",
      ),
    ).toBe("rate_limit");
    expect(
      classifyTerminalFailureBanner(
        "Tool execution failed: tests failed with exit code 1",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Tool execution failed: tests have failed",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Tool execution failed: tests are failing",
      ),
    ).toBe("provider_unavailable");
    expect(classifyTerminalFailureBanner("Request failed: tests failed")).toBe(
      "provider_unavailable",
    );
    expect(
      classifyTerminalFailureBanner("Request failed: tests are failing"),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Request failed: prefixed by an error code",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Request failed: response was fixed upstream but still failed with status 500",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry eventually succeeded, but then failed.",
      ),
    ).toBe("rate_limit");
    expect(
      classifyTerminalFailureBanner(
        "Request failed: response was fixed, but still failed.",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Request failed: I fixed it, but it still failed with status 500.",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry succeeded, but failed again.",
      ),
    ).toBe("rate_limit");
    expect(
      classifyTerminalFailureBanner(
        "Rate limit exceeded; retry failed with exit code 1",
      ),
    ).toBe("rate_limit");
    expect(
      classifyTerminalFailureBanner("Tool execution failed: passed=false"),
    ).toBe("provider_unavailable");
    expect(classifyTerminalFailureBanner("Request failed: passed false")).toBe(
      "provider_unavailable",
    );
    expect(
      classifyTerminalFailureBanner("Tool execution failed: passed: false"),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner("Request failed: succeeded=false"),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Tool execution failed: passed 0 tests",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner("Request failed: passed 0 tests"),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Request failed: tests passed earlier after the retry the tool ultimately failed.",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner("Request failed: retry eventually failed."),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner(
        "Request failed: retry eventually passed 0 tests.",
      ),
    ).toBe("provider_unavailable");
    expect(
      classifyTerminalFailureBanner("Request failed: retry passed zero tests."),
    ).toBe("provider_unavailable");
  });

  it("does not treat a healthy assistant reply mentioning rate limits as a failed pending turn", () => {
    const completed = {
      completion_state: "completed",
      failure_category: null,
      completion_error: null,
    };
    for (const reply of [
      "Rate limit exceeded handling was added with backoff.",
      "Request failed due to a missing env var; I fixed it and reran the tests.",
      "Request failed due to a missing env var.\nI fixed it and reran the tests.",
      "Request failed due to a missing env var - I fixed it and reran the tests.",
      "Rate limit exceeded for 3 requests; I added backoff.",
      "Rate limit exceeded for 3 requests.\nI added backoff.",
      "HTTP 500 response was fixed by retrying.",
      "Request failed: retry succeeded.",
      "Rate limit exceeded; retry eventually succeeded.",
      "Rate limit exceeded; retry has succeeded.",
      "Rate limit exceeded; retry finally succeeded.",
      "Request failed: retry has succeeded.",
      "Request failed: retry failed once, then succeeded.",
      "Rate limit exceeded; retry failed once, then succeeded.",
      "Request failed: retry succeeded after the first attempt failed.",
      "Request failed: retry succeeded after the initial attempt failed.",
      "Request failed: retry passed.",
      "Request failed: retry is successful.",
      "Request failed: retry now successful.",
      "Request failed: retry finally worked.",
      "Request failed: second attempt succeeded.",
      "Request failed: the second attempt succeeded.",
      "Request failed: retry completed successfully.",
      "HTTP 500 response was fixed after an earlier attempt failed.",
      "HTTP 500 response was fixed after a previous retry failed.",
      "HTTP 500 response was fixed after an initial attempt failed.",
      "Request failed: response was fixed after an earlier attempt failed.",
      "Request failed: retry eventually passed.",
      "Request failed: retry eventually worked.",
      "Request failed: retry eventually completed successfully.",
      "Request failed: attempt eventually passed.",
      "Request failed: second attempt eventually passed.",
      "Request failed: retry has eventually succeeded.",
      "Rate limit exceeded; retry eventually passed.",
      "tests passed zero errors",
      "retry passed zero errors",
      "tests passed no errors",
      "Request failed: retry passed not only unit tests but also integration tests.",
      "Request failed: I fixed the timeout bug.",
      "Request failed: I fixed the failing test.",
      "Rate limit exceeded for 3 requests; I fixed the failing test.",
      "Request failed: I added timeout handling.",
      "Tool execution failed: tests failed and I fixed it.",
      "Rate limit exceeded; retry failed and I fixed it.",
      "Request failed: retry succeeded after it failed twice.",
      "Request failed: tests have not failed.",
    ]) {
      expect(
        detectPendingTurnPreflight(completed, [
          message("u1", "user", "Add retry/backoff for rate limits"),
          message("a1", "assistant", reply),
        ]),
      ).toBeNull();
    }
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

  it("does not treat a completed ask_question or tool-only turn as a failed pending turn", () => {
    const completed = {
      completion_state: "completed",
      failure_category: null,
      completion_error: null,
    };
    const question = askQuestionToolMessage(
      "t1",
      "Deploy the workflow scheduler to staging?",
    );
    expect(
      detectPendingTurnPreflight(completed, [
        message("u1", "user", "Add workflow scheduling"),
        question,
      ]),
    ).toBeNull();
    // Even without a recorded completion state, a pending ask_question card means
    // the agent is waiting for the user's answer, not that the turn failed.
    expect(
      detectPendingTurnPreflight(
        { completion_state: null, failure_category: null, completion_error: null },
        [message("u1", "user", "Add workflow scheduling"), question],
      ),
    ).toBeNull();
    // A generic completed tool-only turn is likewise not pending.
    expect(
      detectPendingTurnPreflight(completed, [
        message("u1", "user", "Run the test suite"),
        message(
          "t2",
          "tool",
          JSON.stringify({ name: "bash", title: "Run tests", status: "completed" }),
        ),
      ]),
    ).toBeNull();
    // A mixed failed+completed tool turn has a tool-shaped answer and is not pending.
    expect(
      detectPendingTurnPreflight(
        { completion_state: null, failure_category: null, completion_error: null },
        [
          message("u1", "user", "Run the test suite"),
          message(
            "t2",
            "tool",
            JSON.stringify({ name: "bash", status: "failed" }),
          ),
          message(
            "t3",
            "tool",
            JSON.stringify({ name: "bash", status: "completed" }),
          ),
        ],
      ),
    ).toBeNull();
  });

  it("matches backend parity for pending ask_question with a recorded failed completion state", () => {
    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "failed",
          failure_category: "provider_unavailable",
          completion_error: "earlier unrelated failure",
        },
        [
          message("u1", "user", "Add workflow scheduling"),
          askQuestionToolMessage(
            "t1",
            "Deploy the workflow scheduler to staging?",
          ),
        ],
      ),
    ).toBeNull();
  });

  it("still detects a pending request when the user's answer after an ask_question failed", () => {
    const pending = detectPendingTurnPreflight(
      {
        completion_state: "credits_exceeded",
        failure_category: "credits",
        completion_error: null,
      },
      [
        message("u1", "user", "Add workflow scheduling"),
        askQuestionToolMessage("t1", "Deploy the workflow scheduler to staging?"),
        message("u2", "user", "Yes"),
        message(
          "a1",
          "assistant",
          "⚠ Your AI credits balance is too low to continue.",
        ),
      ],
    );
    expect(pending).toEqual({
      messageId: "u2",
      failureCategory: "credits",
      alreadyReplayed: false,
    });
  });

  it("detects attachment-only user messages as pending requests", () => {
    const attachments = JSON.stringify([
      { id: "att-1", kind: "file", mimeType: "image/png", name: "spec.png" },
    ]);
    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "credits_exceeded",
          failure_category: "credits",
          completion_error: null,
        },
        [message("u1", "user", "", null, attachments)],
      ),
    ).toEqual({
      messageId: "u1",
      failureCategory: "credits",
      alreadyReplayed: false,
    });
  });

  it("maps recorded model_error, provider_error, and tool_error categories to provider_unavailable", () => {
    const messages = [
      message("u1", "user", "Add workflow scheduling"),
      message("a1", "assistant", "I added the workflow scheduler."),
    ];
    for (const rawCategory of [
      "model_error",
      "provider_error",
      "tool_error",
    ]) {
      expect(
        detectPendingTurnPreflight(
          {
            completion_state: "failed",
            failure_category: rawCategory,
            completion_error: null,
          },
          messages,
        ),
      ).toEqual({
        messageId: "u1",
        failureCategory: "provider_unavailable",
        alreadyReplayed: false,
      });
    }
  });

  it("falls back to unknown only when neither the recorded category nor the error text is recognized", () => {
    expect(
      detectPendingTurnPreflight(
        {
          completion_state: "failed",
          failure_category: "unclassified_backend_category",
          completion_error: null,
        },
        [message("u1", "user", "Add workflow scheduling")],
      ),
    ).toEqual({
      messageId: "u1",
      failureCategory: "unknown",
      alreadyReplayed: false,
    });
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
