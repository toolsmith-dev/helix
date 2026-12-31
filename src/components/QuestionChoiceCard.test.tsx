import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18n from "../i18n";
import {
  AnsweredQuestionCard,
  doesUserReplyAnswerQuestions,
  extractAnsweredQuestionMatchForUserMessage,
  extractAnsweredQuestionsForUserMessage,
  extractPendingQuestions,
  extractQuestionsForAssistantMessage,
  findPendingQuestionToolIndex,
  formatInlineQuestionAnswer,
  InlineQuestionCard,
  matchAnsweredQuestions,
  normalizePersistedAskQuestionToolCall,
  QuestionChoiceCard,
  stripRenderedQuestionsFromContent,
} from "./QuestionChoiceCard";
import type { Message } from "../types";

const mkMsg = (
  id: string,
  role: string,
  content: string,
): Message => ({
  id,
  session_id: "s1",
  role,
  content,
  created_at: "2026-01-01T00:00:00Z",
});

describe("extractPendingQuestions", () => {
  it("parses structured ask_question tool calls and clears after a subsequent user reply", () => {
    const toolMsg = mkMsg(
      "m-tool",
      "tool",
      JSON.stringify({
        toolCallId: "tc1",
        name: "ask_question",
        title: "Run ask_question",
        status: "completed",
        command: JSON.stringify({
          questions: [
            {
              question: "Pick a direction?",
              is_multi_select: false,
              options: [
                "(Recommended) Gameplay mechanics",
                "Visual polish",
              ],
            },
          ],
        }),
      }),
    );

    const parsed = extractPendingQuestions([mkMsg("m0", "user", "hi"), toolMsg]);
    expect(parsed).toEqual([
      {
        question: "Pick a direction?",
        isMultiSelect: false,
        options: ["(Recommended) Gameplay mechanics", "Visual polish"],
      },
    ]);

    const afterReply = extractPendingQuestions([
      mkMsg("m0", "user", "hi"),
      toolMsg,
      mkMsg("m1", "user", "Visual polish"),
    ]);
    expect(afterReply).toEqual([]);
  });

  it("does not re-show ask_question after subsequent tool calls or recorded answers in the same turn", () => {
    const askTool = mkMsg(
      "m-ask",
      "tool",
      JSON.stringify({
        toolCallId: "tc1",
        name: "ask_question",
        title: "Run ask_question",
        status: "completed",
        command: JSON.stringify({
          questions: [
            {
              question: "Which feature?",
              is_multi_select: false,
              options: ["All of them", "Just macros"],
            },
          ],
        }),
      }),
    );

    const laterTool = mkMsg(
      "m-edit",
      "tool",
      JSON.stringify({
        toolCallId: "tc2",
        name: "edit_file",
        title: "Edit file",
        status: "completed",
      }),
    );

    expect(
      extractPendingQuestions([
        mkMsg("m0", "user", "go"),
        askTool,
        laterTool,
        mkMsg("m2", "assistant", "Done implementing!"),
      ]),
    ).toEqual([]);

    const answeredAskTool = mkMsg(
      "m-ask-answered",
      "tool",
      JSON.stringify({
        toolCallId: "tc3",
        name: "ask_question",
        title: "Run ask_question",
        status: "completed",
        command: JSON.stringify({
          questions: [
            {
              question: "Which feature?",
              is_multi_select: false,
              options: ["All of them", "Just macros"],
            },
          ],
        }),
        output: "Duration: 1m25s\nA1: 1. Which feature?: All of them",
      }),
    );

    expect(
      extractPendingQuestions([
        mkMsg("m0", "user", "go"),
        answeredAskTool,
        mkMsg("m2", "assistant", "Got it!"),
      ]),
    ).toEqual([]);
  });

  it("falls back to markdown [1] / [2] choices from assistant message", () => {
    const parsed = extractPendingQuestions([
      mkMsg("u1", "user", "next?"),
      mkMsg(
        "a1",
        "assistant",
        "What direction do you want to take next?\n- [1] Gameplay\n- [2] Visuals",
      ),
    ]);

    expect(parsed).toEqual([
      {
        question: "What direction do you want to take next?",
        isMultiSelect: false,
        options: ["Gameplay", "Visuals"],
      },
    ]);
  });
});

describe("QuestionChoiceCard", () => {
  it("supports single-select and custom answer submission", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(
      <QuestionChoiceCard
        questions={[
          {
            question: "Pick one",
            isMultiSelect: false,
            options: ["(Recommended) Alpha", "Beta"],
          },
        ]}
        onSubmit={onSubmit}
      />,
    );

    const submit = screen.getByRole("button", { name: "Submit answer" });
    expect(submit).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /Alpha/i }));
    expect(submit).toBeEnabled();

    await user.click(screen.getByRole("button", { name: /Custom answer/i }));
    expect(submit).toBeDisabled();

    await user.type(
      screen.getByRole("textbox", { name: "Custom answer for Pick one" }),
      "My own idea",
    );
    await user.click(submit);

    expect(onSubmit).toHaveBeenCalledWith("My own idea");
  });

  it("supports multi-select with multiple options and custom answer combined", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(
      <QuestionChoiceCard
        questions={[
          {
            question: "Pick features",
            isMultiSelect: true,
            options: ["Sound", "Particles", "High scores"],
          },
        ]}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByText("Select multiple")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Sound" }));
    await user.click(screen.getByRole("button", { name: "High scores" }));
    await user.click(screen.getByRole("button", { name: /Custom answer/i }));
    await user.type(
      screen.getByRole("textbox", { name: "Custom answer for Pick features" }),
      "Replay mode",
    );

    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(onSubmit).toHaveBeenCalledWith("Sound, High scores, Replay mode");
  });

  it("renders rich Markdown in pending question bodies and inline Markdown in option descriptions", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const onOpenFile = vi.fn();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    try {
      const richQuestion = [
        "Choose **deployment** *strategy* for `helix-server`:",
        "Please check [Release Docs](https://example.com/release).",
        "",
        "Consider these factors:",
        "- Zero **downtime** cutover",
        "- Automatic rollback",
        "",
        "1. Validate `staging`",
        "2. Promote to production",
      ].join("\n");

      const { container } = render(
        <QuestionChoiceCard
          questions={[
            {
              question: richQuestion,
              isMultiSelect: false,
              options: [
                "(Recommended) **Blue/Green** — *instant* switch via `deploy.sh` ([guide](https://example.com/blue-green))",
                "Canary — inspect `src/api.ts` before full rollout",
              ],
            },
          ]}
          onSubmit={onSubmit}
          onOpenFile={onOpenFile}
        />,
      );

      // Question body Markdown elements
      expect(screen.getByText("deployment").tagName).toBe("STRONG");
      expect(screen.getByText("strategy").tagName).toBe("EM");
      expect(screen.getByText("helix-server").tagName).toBe("CODE");
      expect(screen.getByRole("link", { name: "Release Docs" })).toHaveAttribute(
        "href",
        "https://example.com/release",
      );
      expect(container.querySelector("br")).toBeInTheDocument();
      expect(container.querySelectorAll("ul li")).toHaveLength(2);
      expect(container.querySelectorAll("ol li")).toHaveLength(2);
      expect(screen.getByText("staging").tagName).toBe("CODE");

      // Option inline Markdown elements
      expect(screen.getByText("Blue/Green").tagName).toBe("STRONG");
      expect(screen.getByText("instant").tagName).toBe("EM");
      expect(screen.getByText("deploy.sh").tagName).toBe("CODE");

      const submitBtn = screen.getByRole("button", { name: "Submit answer" });
      expect(submitBtn).toBeDisabled();

      // Clicking a link inside an option opens the link safely without selecting/submitting the option
      const optionLink = screen.getByRole("link", { name: "guide" });
      await user.click(optionLink);
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/blue-green",
        "_blank",
        "noreferrer",
      );
      const blueGreenRow = screen.getByRole("button", { name: /Blue\/Green/i });
      expect(blueGreenRow).toHaveAttribute("aria-pressed", "false");
      expect(submitBtn).toBeDisabled();
      expect(onSubmit).not.toHaveBeenCalled();

      // Pressing Enter on the link inside an option also does NOT toggle the option
      fireEvent.keyDown(optionLink, { key: "Enter" });
      expect(blueGreenRow).toHaveAttribute("aria-pressed", "false");

      // Clicking a workspace file pill inside an option calls onOpenFile without toggling the option
      await user.click(screen.getByRole("button", { name: "src/api.ts" }));
      expect(onOpenFile).toHaveBeenCalledWith("src/api.ts");
      const canaryRow = screen.getByRole("button", { name: /Canary/i });
      expect(canaryRow).toHaveAttribute("aria-pressed", "false");

      // Keyboard activation on the option row itself selects it
      fireEvent.keyDown(blueGreenRow, { key: "Enter" });
      expect(blueGreenRow).toHaveAttribute("aria-pressed", "true");
      expect(submitBtn).toBeEnabled();

      // Custom answer aria-label strips raw Markdown syntax
      await user.click(screen.getByRole("button", { name: /Custom answer/i }));
      const customInput = screen.getByPlaceholderText("Type your custom answer...");
      expect(customInput.getAttribute("aria-label")).not.toContain("**");
      expect(customInput.getAttribute("aria-label")).not.toContain("`");
      expect(customInput.getAttribute("aria-label")).toContain(
        "Choose deployment strategy for helix-server",
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it("localizes reusable labels across locales and renders folded option descriptions separately", async () => {
    await i18n.changeLanguage("de");
    render(
      <QuestionChoiceCard
        questions={[
          {
            question: "Zielumgebung?",
            isMultiSelect: false,
            options: [
              "Staging — Kurze Beschreibung für Staging",
              "Produktion — Direkt live",
            ],
          },
        ]}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByText("Eine auswählen")).toBeInTheDocument();
    expect(screen.getByText("Staging")).toBeInTheDocument();
    expect(
      screen.getByText("Kurze Beschreibung für Staging"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Antwort absenden" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Eigene Antwort/i })).toBeInTheDocument();
  });
});

describe("stripRenderedQuestionsFromContent", () => {
  it("strips inline-appended and standalone question prompts + bracket options while keeping intro prose", () => {
    const content = [
      "Other suggestions for quick project scanning:",
      "1. Collapse / Expand All toggle",
      "",
      "Let me know which combination you want: What should the default expand/collapse state be?",
      "",
      "- [1] (Recommended) All collapsed by default",
      "- [2] Only active project expanded",
      "- [3] Keep current default",
      "",
      "Which extra improvements should we include?",
      "",
      "- [1] Activity dot + chat count",
      "- [2] Accordion mode",
    ].join("\n");

    const questions = [
      {
        question: "What should the default expand/collapse state be?",
        isMultiSelect: false,
        options: [
          "(Recommended) All collapsed by default",
          "Only active project expanded",
          "Keep current default",
        ],
      },
      {
        question: "Which extra improvements should we include?",
        isMultiSelect: true,
        options: ["Activity dot + chat count", "Accordion mode"],
      },
    ];

    expect(stripRenderedQuestionsFromContent(content, questions)).toBe(
      [
        "Other suggestions for quick project scanning:",
        "1. Collapse / Expand All toggle",
        "",
        "Let me know which combination you want:",
      ].join("\n"),
    );
  });

  it("returns an empty string when the message only contains the rendered question and options", () => {
    const content =
      "What direction do you want to take next?\n- [1] Gameplay\n- [2] Visuals";
    const questions = [
      {
        question: "What direction do you want to take next?",
        isMultiSelect: false,
        options: ["Gameplay", "Visuals"],
      },
    ];

    expect(stripRenderedQuestionsFromContent(content, questions)).toBe("");
  });

  it("preserves unrelated prose and non-matching numbered lists", () => {
    const content = "Here are the steps:\n- [1] Unrelated item\n- [2] Another item";
    const questions = [
      {
        question: "Pick a color?",
        isMultiSelect: false,
        options: ["Red", "Blue"],
      },
    ];

    expect(stripRenderedQuestionsFromContent(content, questions)).toBe(content);
  });

  it("does not re-show QuestionChoiceCard after Turn 2 completes the same ask_question toolCallId and keeps Turn 1 fallback text stripped", () => {
    const questionCmd = JSON.stringify({
      questions: [
        {
          question: "What is your go-to morning drink?",
          is_multi_select: false,
          options: ["(Recommended) Coffee", "Tea"],
        },
      ],
    });

    const messages: Message[] = [
      mkMsg("u1", "user", "ask me a random question"),
      mkMsg(
        "t1",
        "tool",
        JSON.stringify({
          toolCallId: "tc-q1",
          name: "ask_question",
          title: "Run ask_question",
          status: "pending",
          command: questionCmd,
        }),
      ),
      mkMsg(
        "a1",
        "assistant",
        "What is your go-to morning drink?\n\n- [1] (Recommended) Coffee\n- [2] Tea",
      ),
      mkMsg("u2", "user", "(Recommended) Coffee"),
      mkMsg(
        "t2",
        "tool",
        JSON.stringify({
          toolCallId: "tc-q1",
          name: "ask_question",
          title: "Run ask_question",
          status: "completed",
          command: questionCmd,
        }),
      ),
      mkMsg(
        "a2",
        "assistant",
        "Coffee is a classic choice! Let me know what you'd like to work on next.",
      ),
    ];

    // Turn 2's completed update for tc-q1 must NOT re-trigger QuestionChoiceCard
    expect(extractPendingQuestions(messages)).toEqual([]);

    // Turn 1's assistant message (index 2) still resolves Turn 1's questions so
    // its duplicated plain text remains stripped even after Turn 2
    const turn1Questions = extractQuestionsForAssistantMessage(messages, 2);
    expect(turn1Questions).toHaveLength(1);
    expect(
      stripRenderedQuestionsFromContent(messages[2].content, turn1Questions),
    ).toBe("");

    // Turn 2's assistant reply (index 5) is untouched
    const turn2Questions = extractQuestionsForAssistantMessage(messages, 5);
    expect(
      stripRenderedQuestionsFromContent(messages[5].content, turn2Questions),
    ).toBe(
      "Coffee is a classic choice! Let me know what you'd like to work on next.",
    );
  });

  it("normalizes persisted ask_question tool calls to completed once answered and awaiting_answer while pending", () => {
    const q1Cmd = JSON.stringify({
      questions: [
        {
          question: "Who can run commands?",
          is_multi_select: false,
          options: ["(Recommended) Any paired sender", "Admins only"],
        },
      ],
    });
    const q2Cmd = JSON.stringify({
      questions: [
        {
          question: "Where should settings save?",
          is_multi_select: false,
          options: ["(Recommended) Connector settings", "Session only"],
        },
      ],
    });
    const tc1 = {
      toolCallId: "tc-q1",
      name: "ask_question",
      title: "Run ask_question",
      status: "in_progress",
      command: q1Cmd,
    };
    const tc2 = {
      toolCallId: "tc-q2",
      name: "ask_question",
      title: "Run ask_question",
      status: "in_progress",
      command: q2Cmd,
    };
    const messages: Message[] = [
      mkMsg("t1", "tool", JSON.stringify(tc1)),
      mkMsg("u1", "user", "(Recommended) Any paired sender"),
      mkMsg("t2", "tool", JSON.stringify(tc2)),
    ];

    expect(normalizePersistedAskQuestionToolCall(messages, 0, tc1).status).toBe(
      "completed",
    );
    expect(normalizePersistedAskQuestionToolCall(messages, 2, tc2).status).toBe(
      "awaiting_answer",
    );
  });

  it("extracts answered questions for user messages and renders AnsweredQuestionCard with expandable options", async () => {
    const user = userEvent.setup();
    const q1Cmd = JSON.stringify({
      questions: [
        {
          question: "Who can run commands?",
          is_multi_select: false,
          options: ["(Recommended) Any paired sender", "Admins only"],
        },
      ],
    });
    const messages: Message[] = [
      mkMsg(
        "t1",
        "tool",
        JSON.stringify({
          toolCallId: "tc-q1",
          name: "ask_question",
          title: "Run ask_question",
          status: "in_progress",
          command: q1Cmd,
        }),
      ),
      mkMsg("u1", "user", "(Recommended) Any paired sender"),
    ];

    const questions = extractAnsweredQuestionsForUserMessage(messages, 1);
    expect(questions).toHaveLength(1);
    expect(questions[0].question).toBe("Who can run commands?");

    render(
      <AnsweredQuestionCard
        questions={questions}
        answerContent="(Recommended) Any paired sender"
      />,
    );

    expect(screen.getByText("Who can run commands?")).toBeInTheDocument();
    expect(screen.getByText("Answered")).toBeInTheDocument();
    expect(screen.getByText("Any paired sender")).toBeInTheDocument();
    expect(screen.getByText("Recommended")).toBeInTheDocument();
    expect(screen.queryByText("Admins only")).not.toBeInTheDocument();

    // Expanding shows all original options
    await user.click(screen.getByRole("button", { name: /Show all 2 options/i }));
    expect(screen.getByText("Admins only")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Hide other options/i }));
    expect(screen.queryByText("Admins only")).not.toBeInTheDocument();
  });

  it("matches multi-question and custom answers cleanly", () => {
    const questions = [
      {
        question: "Pick a DB",
        options: ["(Recommended) SQLite", "Postgres"],
        isMultiSelect: false,
      },
      {
        question: "Pick features",
        options: ["Auth", "Metrics", "Search"],
        isMultiSelect: true,
      },
      {
        question: "Deployment target",
        options: ["Local", "Cloud"],
        isMultiSelect: false,
      },
    ];
    const matched = matchAnsweredQuestions(
      questions,
      "1. Pick a DB: (Recommended) SQLite\n2. Pick features: Auth, Search\n3. Deployment target: Self-hosted Docker",
    );

    expect(matched[0].selectedOptions).toEqual(["(Recommended) SQLite"]);
    expect(matched[0].customAnswer).toBeNull();
    expect(matched[1].selectedOptions).toEqual(["Auth", "Search"]);
    expect(matched[1].customAnswer).toBeNull();
    expect(matched[2].selectedOptions).toEqual([]);
    expect(matched[2].customAnswer).toBe("Self-hosted Docker");
  });

  it("renders rich Markdown in AnsweredQuestionCard question bodies and selected/expanded options", async () => {
    const user = userEvent.setup();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    try {
      const questions = [
        {
          question: [
            "Which **auth** *provider* should `helix-core` use?",
            "",
            "- Supports [OAuth2](https://example.com/oauth)",
            "- Works offline",
            "",
            "1. Primary login",
            "2. Token refresh",
          ].join("\n"),
          options: [
            "(Recommended) **OIDC** with `pkce` ([docs](https://example.com/oidc))",
            "Local *API keys* only",
          ],
          isMultiSelect: false,
        },
      ];

      const { container } = render(
        <AnsweredQuestionCard
          questions={questions}
          answerContent="(Recommended) **OIDC** with `pkce` ([docs](https://example.com/oidc))"
        />,
      );

      // Question body Markdown
      expect(screen.getByText("auth").tagName).toBe("STRONG");
      expect(screen.getByText("provider").tagName).toBe("EM");
      expect(screen.getByText("helix-core").tagName).toBe("CODE");
      expect(screen.getByRole("link", { name: "OAuth2" })).toHaveAttribute(
        "href",
        "https://example.com/oauth",
      );
      expect(container.querySelectorAll("ul li")).toHaveLength(2);
      expect(container.querySelectorAll("ol li")).toHaveLength(2);

      // Selected option inline Markdown
      expect(screen.getByText("OIDC").tagName).toBe("STRONG");
      expect(screen.getByText("pkce").tagName).toBe("CODE");
      await user.click(screen.getByRole("link", { name: "docs" }));
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.com/oidc",
        "_blank",
        "noreferrer",
      );

      // Expanded unselected option also renders inline Markdown
      await user.click(screen.getByRole("button", { name: /Show all 2 options/i }));
      expect(screen.getByText("API keys").tagName).toBe("EM");
    } finally {
      openSpy.mockRestore();
    }
  });

  it("renders custom answers as markdown only when flagged", () => {
    const questions = [
      {
        question: "Which verification command should I use?",
        options: ["cargo check"],
        isMultiSelect: false,
      },
    ];
    const customAnswer = "**Use** `cargo test`";

    const flagged = render(
      <AnsweredQuestionCard
        questions={questions}
        answerContent={customAnswer}
        renderMarkdown
      />,
    );
    expect(screen.getByText("Use").tagName).toBe("STRONG");
    expect(screen.getByText("cargo test").tagName).toBe("CODE");
    expect(screen.getByText("Use").closest('[data-markdown-root="true"]')).not.toBeNull();
    flagged.unmount();

    render(
      <AnsweredQuestionCard
        questions={questions}
        answerContent={customAnswer}
      />,
    );
    const literal = screen.getByText(customAnswer);
    expect(literal.className).toContain("whitespace-pre-wrap");
    expect(screen.queryByText("Use")).not.toBeInTheDocument();
    expect(screen.queryByText("cargo test")).not.toBeInTheDocument();
    expect(literal.closest('[data-markdown-root="true"]')).toBeNull();
  });

  it("renders InlineQuestionCard with 1-click option reply and custom answer support", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(
      <InlineQuestionCard
        questions={[
          {
            header: "Deploy Target",
            question: "Where should we **deploy**?",
            options: ["(Recommended) Staging", "Production"],
            isMultiSelect: false,
          },
        ]}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByText("Deploy Target")).toBeInTheDocument();
    expect(screen.getByText("Unanswered")).toBeInTheDocument();
    expect(screen.getByText("deploy").tagName).toBe("STRONG");

    await user.click(screen.getByRole("button", { name: /Staging/i }));
    expect(onSubmit).toHaveBeenCalledWith("Deploy Target: Staging");

    // Custom answer flow
    await user.click(screen.getByRole("button", { name: /Custom answer/i }));
    await user.type(
      screen.getByRole("textbox", { name: "Custom answer for Where should we deploy?" }),
      "Canary cluster",
    );
    await user.click(screen.getByRole("button", { name: "Send answer" }));
    expect(onSubmit).toHaveBeenLastCalledWith("Deploy Target: Canary cluster");
  });

  it("distinguishes explicit answers from unrelated follow-up messages in requireExplicitMatch mode", () => {
    const questions = [
      {
        header: "Deploy Target",
        question: "Where should we deploy?",
        options: ["(Recommended) Staging", "Production"],
        isMultiSelect: false,
      },
    ];

    expect(doesUserReplyAnswerQuestions(questions, "Staging")).toBe(true);
    expect(
      doesUserReplyAnswerQuestions(questions, "Deploy Target: Production"),
    ).toBe(true);
    expect(
      doesUserReplyAnswerQuestions(questions, "Deploy Target: Custom cluster"),
    ).toBe(true);
    expect(
      doesUserReplyAnswerQuestions(questions, "Hey, also check the CI logs"),
    ).toBe(false);

    expect(formatInlineQuestionAnswer(questions, ["(Recommended) Staging"])).toBe(
      "Deploy Target: Staging",
    );

    const toolMsg = mkMsg(
      "t1",
      "tool",
      JSON.stringify({
        toolCallId: "tc-1",
        name: "ask_question",
        title: "ask_question",
        status: "in_progress",
        command: JSON.stringify({
          questions: [
            {
              header: "Deploy Target",
              question: "Where should we deploy?",
              options: ["(Recommended) Staging", "Production"],
              multiSelect: false,
            },
          ],
        }),
      }),
    );

    expect(
      extractAnsweredQuestionMatchForUserMessage(
        [toolMsg, mkMsg("u1", "user", "Hey, also check the CI logs")],
        1,
        { requireExplicitMatch: true },
      ),
    ).toBeNull();

    const matched = extractAnsweredQuestionMatchForUserMessage(
      [toolMsg, mkMsg("u1", "user", "Deploy Target: Staging")],
      1,
      { requireExplicitMatch: true },
    );
    expect(matched?.toolIndex).toBe(0);
    expect(matched?.questions[0].header).toBe("Deploy Target");
  });
});

describe("planning structured question extraction", () => {
  it("finds a pending planning ask_question across later persisted ACP tool calls in the same turn", () => {
    const askMsg: Message = {
      ...mkMsg(
        "m-ask",
        "tool",
        JSON.stringify({
          toolCallId: "tc-plan-1",
          name: "ask_question",
          title: "ask_question",
          status: "in_progress",
          command: JSON.stringify({
            questions: [
              {
                header: "Auth Strategy",
                question: "Which auth approach should we use?",
                multiSelect: false,
                options: ["Session cookies", "JWT bearer"],
              },
            ],
          }),
        }),
      ),
      metadata_json: JSON.stringify({ captainMessageKind: "question" }),
    };
    const laterReadTool = mkMsg(
      "m-read",
      "tool",
      JSON.stringify({
        toolCallId: "tc-read",
        name: "read_file",
        title: "Read src/auth.ts",
        status: "completed",
      }),
    );
    const msgs: Message[] = [
      mkMsg("m-u0", "user", "Refactor auth"),
      askMsg,
      laterReadTool,
      mkMsg("m-a", "assistant", "I inspected src/auth.ts."),
    ];
    expect(extractPendingQuestions(msgs)).toEqual([
      {
        header: "Auth Strategy",
        question: "Which auth approach should we use?",
        options: ["Session cookies", "JWT bearer"],
        isMultiSelect: false,
      },
    ]);
  });

  it("does not relax latest-tool semantics for standard ask_question without question metadata", () => {
    const askTool = mkMsg(
      "m-std-ask",
      "tool",
      JSON.stringify({
        toolCallId: "tc-std-ask",
        name: "ask_question",
        title: "ask_question",
        status: "in_progress",
        command: JSON.stringify({
          questions: [
            {
              question: "Which feature?",
              is_multi_select: false,
              options: ["All of them", "Just macros"],
            },
          ],
        }),
      }),
    );
    const laterTool = mkMsg(
      "m-std-later",
      "tool",
      JSON.stringify({
        toolCallId: "tc-std-later",
        name: "read_file",
        title: "Read file",
        status: "completed",
      }),
    );
    const pendingMessages = [
      mkMsg("m0", "user", "go"),
      askTool,
      laterTool,
    ];
    expect(extractPendingQuestions(pendingMessages)).toEqual([]);
    expect(findPendingQuestionToolIndex(pendingMessages)).toBeNull();

    const answeredMessages = [
      ...pendingMessages,
      mkMsg("m1", "user", "Just macros"),
    ];
    expect(
      extractAnsweredQuestionMatchForUserMessage(answeredMessages, 3, {
        requireExplicitMatch: false,
      }),
    ).toBeNull();
  });

  it("parses a planning multiSelect question with no header and submits combined selections", async () => {
    const user = userEvent.setup();
    const askMsg: Message = {
      ...mkMsg(
        "m-ms",
        "tool",
        JSON.stringify({
          toolCallId: "tc-ms",
          name: "ask_question",
          title: "ask_question",
          status: "in_progress",
          rawInput: {
            questions: [
              {
                question: "Which platforms must ship?",
                multiSelect: true,
                options: ["iOS", "Android"],
              },
            ],
          },
        }),
      ),
      metadata_json: JSON.stringify({ captainMessageKind: "question" }),
    };

    const parsed = extractPendingQuestions([
      mkMsg("m0", "user", "mobile plan"),
      askMsg,
    ]);
    expect(parsed).toEqual([
      {
        question: "Which platforms must ship?",
        isMultiSelect: true,
        options: ["iOS", "Android"],
      },
    ]);

    const onSubmit = vi.fn();
    render(
      <QuestionChoiceCard
        questions={parsed}
        onSubmit={onSubmit}
        prefixCustomAnswer
      />,
    );
    expect(screen.getByText("Select multiple")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "iOS" }));
    await user.click(screen.getByRole("button", { name: "Android" }));
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(onSubmit).toHaveBeenCalledWith("iOS, Android");
  });

  it("matches a prefixed custom answer to a completed planning question even with an assistant reply and later tool call", () => {
    const askMsg: Message = {
      ...mkMsg(
        "m-ask",
        "tool",
        JSON.stringify({
          toolCallId: "tc-plan-1",
          name: "ask_question",
          title: "ask_question",
          status: "completed",
          command: JSON.stringify({
            questions: [
              {
                header: "Auth Strategy",
                question: "Which auth approach should we use?",
                multiSelect: false,
                options: ["Session cookies", "JWT bearer"],
              },
            ],
          }),
        }),
      ),
      metadata_json: JSON.stringify({ captainMessageKind: "question" }),
    };
    const laterReadTool = mkMsg(
      "m-read",
      "tool",
      JSON.stringify({
        toolCallId: "tc-read",
        name: "read_file",
        title: "Read src/auth.ts",
        status: "completed",
      }),
    );
    const msgs: Message[] = [
      mkMsg("m-u0", "user", "Refactor auth"),
      askMsg,
      laterReadTool,
      mkMsg("m-a", "assistant", "I inspected src/auth.ts."),
      mkMsg("m-u1", "user", "Auth Strategy: Passkeys"),
    ];
    const matched = extractAnsweredQuestionMatchForUserMessage(msgs, 4, {
      requireExplicitMatch: true,
    });
    expect(matched?.toolIndex).toBe(1);
    expect(matched?.questions[0].question).toBe(
      "Which auth approach should we use?",
    );
    const parsed = matchAnsweredQuestions(matched!.questions, "Auth Strategy: Passkeys");
    expect(parsed[0].customAnswer).toBe("Passkeys");
  });
});
