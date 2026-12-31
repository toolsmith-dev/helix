import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import * as api from "../api";
import type { Message, Session } from "../types";
import { baseSession, resetSessionViewMocks } from "./sessionViewTestHelpers";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: () => "local",
    getActiveRemoteBackend: () => null,
  };
});

vi.mock("../api", async () => {
  const { createSessionViewApiMock } = await import("./sessionViewTestHelpers");
  return createSessionViewApiMock();
});

const planningSession: Session = {
  ...baseSession,
  id: "plan-1",
  title: "Grill Me: Auth middleware",
  parent_session_id: "cap-1",
  session_kind: "planning",
};

const questionPayload = JSON.stringify({
  toolCallId: "tc-plan-q1",
  name: "ask_question",
  title: "ask_question",
  status: "in_progress",
  kind: "other",
  command: JSON.stringify({
    questions: [
      {
        header: "Auth Strategy",
        question: "Which auth approach should we use?",
        multiSelect: false,
        options: [
          { label: "Session cookies", description: "Server-rendered" },
          { label: "JWT bearer", description: "Stateless API" },
        ],
      },
    ],
  }),
  rawInput: {
    questions: [
      {
        header: "Auth Strategy",
        question: "Which auth approach should we use?",
        multiSelect: false,
        options: [
          { label: "Session cookies", description: "Server-rendered" },
          { label: "JWT bearer", description: "Stateless API" },
        ],
      },
    ],
  },
});

function makeQuestionMessage(
  overrides: Partial<Message> = {},
): Message {
  return {
    id: "m-plan-q1",
    session_id: "plan-1",
    role: "tool",
    content: questionPayload,
    visibility: "visible",
    metadata_json: JSON.stringify({ captainMessageKind: "question" }),
    created_at: "2026-12-28T10:00:01Z",
    ...overrides,
  };
}

const laterReadToolMessage: Message = {
  id: "m-plan-read",
  session_id: "plan-1",
  role: "tool",
  content: JSON.stringify({
    toolCallId: "tc-read-1",
    name: "read_file",
    title: "Read src/auth.ts",
    status: "completed",
  }),
  visibility: "visible",
  created_at: "2026-12-28T10:00:02Z",
};

const assistantMessage: Message = {
  id: "m-plan-a1",
  session_id: "plan-1",
  role: "assistant",
  content: "I inspected `src/auth.ts` and found two viable approaches.",
  visibility: "visible",
  created_at: "2026-12-28T10:00:03Z",
};

describe("SessionView planning structured questions", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
  });

  it("renders options + custom answer for a planning question persisted before later ACP tool calls and submits a prefixed custom answer", async () => {
    const user = userEvent.setup();
    let visibleMessages: Message[] = [
      {
        id: "m-plan-u0",
        session_id: "plan-1",
        role: "user",
        content: "Refactor auth middleware",
        visibility: "visible",
        created_at: "2026-12-28T10:00:00Z",
      },
      makeQuestionMessage(),
      laterReadToolMessage,
      assistantMessage,
    ];
    vi.mocked(api.listMessagesForSession).mockImplementation(
      async () => visibleMessages,
    );
    vi.mocked(api.createMessage).mockImplementation(
      async (_sessionId, role, content) => {
        const msg: Message = {
          id: "m-plan-answer",
          session_id: "plan-1",
          role,
          content,
          visibility: "visible",
          created_at: "2026-12-28T10:00:04Z",
        };
        visibleMessages = [...visibleMessages, msg];
        return msg;
      },
    );
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(
      <SessionView
        session={planningSession}
        onBack={vi.fn()}
      />,
    );

    // Pending question card renders even though ACP tool-call messages were
    // persisted after the synthetic ask_question message at turn end.
    expect(
      await screen.findByText("Which auth approach should we use?"),
    ).toBeInTheDocument();
    expect(screen.getByText("Session cookies")).toBeInTheDocument();
    expect(screen.getByText("Server-rendered")).toBeInTheDocument();
    expect(screen.getByText("JWT bearer")).toBeInTheDocument();
    expect(screen.getByText("Stateless API")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Custom answer/i }));
    await user.type(
      screen.getByRole("textbox", {
        name: "Custom answer for Which auth approach should we use?",
      }),
      "Passkeys with WebAuthn",
    );
    await user.click(screen.getByRole("button", { name: "Submit answer" }));

    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledWith(
        "plan-1",
        "user",
        "Auth Strategy: Passkeys with WebAuthn",
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "plan-1",
        "Auth Strategy: Passkeys with WebAuthn",
        undefined,
      );
    });

    const answered = await screen.findByTestId("answered-question-card");
    expect(answered).toHaveTextContent("Auth Strategy");
    expect(answered).toHaveTextContent("Which auth approach should we use?");
    expect(answered).toHaveTextContent("Passkeys with WebAuthn");
    expect(answered).toHaveTextContent("Answered");
  });

  it("reloads an answered planning question cleanly with a custom answer and an assistant message after the question", async () => {
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-plan-u0",
        session_id: "plan-1",
        role: "user",
        content: "Refactor auth middleware",
        visibility: "visible",
        created_at: "2026-12-28T10:00:00Z",
      },
      makeQuestionMessage({
        content: questionPayload.replace(
          '"status":"in_progress"',
          '"status":"completed"',
        ),
      }),
      laterReadToolMessage,
      assistantMessage,
      {
        id: "m-plan-u-ans",
        session_id: "plan-1",
        role: "user",
        content: "Auth Strategy: Passkeys with WebAuthn",
        visibility: "visible",
        created_at: "2026-12-28T10:00:04Z",
      },
    ]);

    render(<SessionView session={planningSession} onBack={vi.fn()} />);

    const answered = await screen.findByTestId("answered-question-card");
    expect(answered).toHaveTextContent("Which auth approach should we use?");
    expect(answered).toHaveTextContent("Passkeys with WebAuthn");
    expect(answered).toHaveTextContent("Custom");
    expect(answered).toHaveTextContent("Answered");

    // No duplicate inline card or bare ask_question tool pill on reload.
    expect(screen.queryByTestId("inline-question-card")).not.toBeInTheDocument();
    expect(screen.queryByText("ask_question")).not.toBeInTheDocument();
  });

  it("submits multiple selections for a headerless planning multiSelect question", async () => {
    const user = userEvent.setup();
    const multiPayload = JSON.stringify({
      toolCallId: "tc-plan-ms",
      name: "ask_question",
      title: "ask_question",
      status: "in_progress",
      kind: "other",
      rawInput: {
        questions: [
          {
            question: "Which platforms must ship?",
            multiSelect: true,
            options: ["iOS", "Android"],
          },
        ],
      },
    });
    let visibleMessages: Message[] = [
      {
        id: "m-plan-u0",
        session_id: "plan-1",
        role: "user",
        content: "Plan mobile launch",
        visibility: "visible",
        created_at: "2026-12-28T10:00:00Z",
      },
      makeQuestionMessage({
        id: "m-plan-ms",
        content: multiPayload,
      }),
    ];
    vi.mocked(api.listMessagesForSession).mockImplementation(
      async () => visibleMessages,
    );
    vi.mocked(api.createMessage).mockImplementation(
      async (_sessionId, role, content) => {
        const msg: Message = {
          id: "m-plan-ms-answer",
          session_id: "plan-1",
          role,
          content,
          visibility: "visible",
          created_at: "2026-12-28T10:00:04Z",
        };
        visibleMessages = [...visibleMessages, msg];
        return msg;
      },
    );
    vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

    render(<SessionView session={planningSession} onBack={vi.fn()} />);

    expect(
      await screen.findByText("Which platforms must ship?"),
    ).toBeInTheDocument();
    expect(screen.getByText("Select multiple")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "iOS" }));
    await user.click(screen.getByRole("button", { name: "Android" }));
    await user.click(screen.getByRole("button", { name: "Submit answer" }));

    await waitFor(() => {
      expect(api.createMessage).toHaveBeenCalledWith(
        "plan-1",
        "user",
        "iOS, Android",
      );
      expect(api.sendPrompt).toHaveBeenCalledWith(
        "plan-1",
        "iOS, Android",
        undefined,
      );
    });
  });

  it("reloads a headerless custom-only planning question and its custom answer", async () => {
    const customOnlyPayload = JSON.stringify({
      toolCallId: "tc-plan-custom",
      name: "ask_question",
      title: "ask_question",
      status: "completed",
      kind: "other",
      rawInput: {
        questions: [
          {
            question: "Which database should we target?",
            multiSelect: false,
          },
        ],
      },
    });
    vi.mocked(api.listMessagesForSession).mockResolvedValue([
      {
        id: "m-plan-u0",
        session_id: "plan-1",
        role: "user",
        content: "Plan persistence",
        visibility: "visible",
        created_at: "2026-12-28T10:00:00Z",
      },
      makeQuestionMessage({
        id: "m-plan-custom",
        content: customOnlyPayload,
      }),
      laterReadToolMessage,
      assistantMessage,
      {
        id: "m-plan-u-ans",
        session_id: "plan-1",
        role: "user",
        content: "Which database should we target?: Postgres",
        visibility: "visible",
        created_at: "2026-12-28T10:00:04Z",
      },
    ]);

    render(<SessionView session={planningSession} onBack={vi.fn()} />);

    const answered = await screen.findByTestId("answered-question-card");
    expect(answered).toHaveTextContent("Which database should we target?");
    expect(answered).toHaveTextContent("Postgres");
    expect(answered).toHaveTextContent("Custom");
    expect(answered).toHaveTextContent("Answered");
  });
});
