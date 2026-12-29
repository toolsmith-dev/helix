import { describe, expect, it } from "vitest";
import type { AgentSkill, ChatMacro } from "../types";
import {
  encodeChatBadgesForMessage,
  formatQuoteBadgePreview,
  parseChatBadgesFromMessage,
  parseLegacySkillSlashMessage,
  resolveMacroBadgesForDisplay,
} from "./chatMessageBadges";

describe("chatMessageBadges utilities", () => {
  it("encodes and parses skill + macro badges including --> escaping", () => {
    const encoded = encodeChatBadgesForMessage(
      {
        skill: { name: "gitnexus-pr-review", description: "Review PRs" },
        macros: [
          {
            trigger: "tellmeajoke",
            description: "Tell a joke",
            expandedText: "Tell a joke about south africa --> make it clean",
          },
        ],
      },
      "south africa",
    );

    expect(encoded).toContain("<!--HELIX_CHAT_BADGES:");
    expect(encoded.endsWith("\nsouth africa")).toBe(true);

    const parsed = parseChatBadgesFromMessage(encoded);
    expect(parsed.cleanContent).toBe("south africa");
    expect(parsed.badges).toEqual({
      skill: { name: "gitnexus-pr-review", description: "Review PRs" },
      macros: [
        {
          trigger: "tellmeajoke",
          description: "Tell a joke",
          expandedText: "Tell a joke about south africa --> make it clean",
        },
      ],
    });
  });

  it("returns original content when no badges are present", () => {
    expect(encodeChatBadgesForMessage({}, "hello world")).toBe("hello world");
    expect(parseChatBadgesFromMessage("hello world")).toEqual({
      badges: null,
      cleanContent: "hello world",
    });
  });

  it("parses legacy /skill-name messages against discovered skills", () => {
    const skills: AgentSkill[] = [
      {
        skillKey: "project:agents:gitnexus-pr-review",
        name: "gitnexus-pr-review",
        description: "Review pull requests",
        scope: "project",
        source: "agents",
        isWritable: true,
        enabled: true,
        shadowedBy: null,
        filePath: "/repo/.agents/skills/gitnexus-pr-review/SKILL.md",
        baseDir: "/repo/.agents/skills/gitnexus-pr-review",
        paths: [],
        metadata: {},
        disableModelInvocation: false,
        resources: { scripts: [], references: [], assets: [] },
        warnings: [],
      },
    ];

    expect(
      parseLegacySkillSlashMessage("/gitnexus-pr-review PR #42", skills),
    ).toEqual({
      skill: {
        name: "gitnexus-pr-review",
        description: "Review pull requests",
      },
      cleanContent: "PR #42",
    });

    expect(parseLegacySkillSlashMessage("/unknown-cmd", skills)).toEqual({
      skill: null,
      cleanContent: "/unknown-cmd",
    });
  });

  it("resolves macro badges from attached chips and inline leading !trigger", () => {
    const jokeMacro: ChatMacro = {
      id: "m1",
      trigger: "tellmeajoke",
      description: "Tell a joke about a topic",
      template: "Please tell me a clean, funny joke about {{args}}.",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    expect(
      resolveMacroBadgesForDisplay(
        [jokeMacro],
        "south africa",
        [jokeMacro],
        "Please tell me a clean, funny joke about south africa.",
      ),
    ).toEqual({
      macros: [
        {
          trigger: "tellmeajoke",
          description: "Tell a joke about a topic",
          expandedText:
            "Please tell me a clean, funny joke about south africa.",
        },
      ],
      displayText: "south africa",
    });

    expect(
      resolveMacroBadgesForDisplay(
        [],
        "!tellmeajoke south africa",
        [jokeMacro],
        "Please tell me a clean, funny joke about south africa.",
      ),
    ).toEqual({
      macros: [
        {
          trigger: "tellmeajoke",
          description: "Tell a joke about a topic",
          expandedText:
            "Please tell me a clean, funny joke about south africa.",
        },
      ],
      displayText: "south africa",
    });
  });

  it("round-trips slash command badges alone and combined with skill/macro badges", () => {
    const encoded = encodeChatBadgesForMessage(
      {
        command: { name: "swarm", description: "Run parallel workers" },
      },
      "Audit this repo",
    );
    expect(parseChatBadgesFromMessage(encoded)).toEqual({
      badges: {
        command: { name: "swarm", description: "Run parallel workers" },
      },
      cleanContent: "Audit this repo",
    });

    const commandOnly = encodeChatBadgesForMessage(
      { command: { name: "compact" } },
      "",
    );
    expect(parseChatBadgesFromMessage(commandOnly)).toEqual({
      badges: { command: { name: "compact" } },
      cleanContent: "",
    });
  });

  it("encodes and parses single, multiple, multi-line, and quote-only badges including --> escaping", () => {
    const single = encodeChatBadgesForMessage(
      { quotes: [{ text: "PKCE login on port 9119" }] },
      "Why PKCE?",
    );
    expect(parseChatBadgesFromMessage(single)).toEqual({
      badges: { quotes: [{ text: "PKCE login on port 9119" }] },
      cleanContent: "Why PKCE?",
    });

    const multi = encodeChatBadgesForMessage(
      {
        quotes: [
          { text: "Line one\r\nLine two --> arrow" },
          { text: "   " },
          { text: "Second snippet" },
        ],
        skill: { name: "review", description: "Code review" },
      },
      "Please compare these two",
    );
    expect(multi).not.toContain("--> arrow-->");
    expect(parseChatBadgesFromMessage(multi)).toEqual({
      badges: {
        quotes: [
          { text: "Line one\nLine two --> arrow" },
          { text: "Second snippet" },
        ],
        skill: { name: "review", description: "Code review" },
      },
      cleanContent: "Please compare these two",
    });

    const quoteOnly = encodeChatBadgesForMessage(
      { quotes: [{ text: "Standalone quoted response" }] },
      "",
    );
    expect(quoteOnly.endsWith("-->")).toBe(true);
    expect(parseChatBadgesFromMessage(quoteOnly)).toEqual({
      badges: { quotes: [{ text: "Standalone quoted response" }] },
      cleanContent: "",
    });
  });

  it("defensively normalizes string entries in quotes payload and ignores empty quotes", () => {
    const raw = `<!--HELIX_CHAT_BADGES:${JSON.stringify({ quotes: ["plain string quote", "", { text: "  " }] })}-->\nHello`;
    expect(parseChatBadgesFromMessage(raw)).toEqual({
      badges: { quotes: [{ text: "plain string quote" }] },
      cleanContent: "Hello",
    });

    const emptyQuotes = `<!--HELIX_CHAT_BADGES:${JSON.stringify({ quotes: [{ text: "  " }] })}-->\nHello`;
    expect(parseChatBadgesFromMessage(emptyQuotes)).toEqual({
      badges: null,
      cleanContent: emptyQuotes,
    });
  });

  it("does not heuristically convert raw leading > markdown lines into quote badges", () => {
    const rawMarkdown = "> Existing blockquote\n\nMy reply";
    expect(parseChatBadgesFromMessage(rawMarkdown)).toEqual({
      badges: null,
      cleanContent: rawMarkdown,
    });

    const mixed = encodeChatBadgesForMessage(
      { quotes: [{ text: "Attached quote" }] },
      "> User typed markdown quote\n\nAnd commentary",
    );
    expect(parseChatBadgesFromMessage(mixed)).toEqual({
      badges: { quotes: [{ text: "Attached quote" }] },
      cleanContent: "> User typed markdown quote\n\nAnd commentary",
    });
  });

  it("formats concise single-line previews with formatQuoteBadgePreview and strips raw Markdown syntax", () => {
    expect(formatQuoteBadgePreview("Hello   world")).toBe("Hello world");
    expect(formatQuoteBadgePreview("\n  \n  First   real   line \nSecond line")).toBe(
      "First real line",
    );
    expect(formatQuoteBadgePreview("   \n\t  ")).toBe("");
    expect(
      formatQuoteBadgePreview(
        "### **Heading** with `inlineCode` and [Helix docs](https://example.com)\nSecond line",
      ),
    ).toBe("Heading with inlineCode and Helix docs");
    expect(formatQuoteBadgePreview("- *Bullet* item\n- Second item")).toBe(
      "Bullet item",
    );
    expect(formatQuoteBadgePreview("```ts\nconst answer = 42;\n```")).toBe(
      "const answer = 42;",
    );
  });

  it("omits badge metadata when all quotes are whitespace-only and coexists with command/skill/macro badges", () => {
    expect(
      encodeChatBadgesForMessage(
        { quotes: [{ text: "   " }, { text: "\n\t" }] },
        "Plain user message",
      ),
    ).toBe("Plain user message");

    const combined = encodeChatBadgesForMessage(
      {
        command: { name: "plan", description: "Plan changes" },
        skill: { name: "review", description: "Review code" },
        macros: [
          {
            trigger: "brief",
            description: "Keep it brief",
            expandedText: "Keep it brief.",
          },
        ],
        quotes: [
          { text: "Quote alpha" },
          { text: "Quote beta\nLine 2" },
        ],
      },
      "Summarize both",
    );

    expect(parseChatBadgesFromMessage(combined)).toEqual({
      badges: {
        command: { name: "plan", description: "Plan changes" },
        skill: { name: "review", description: "Review code" },
        macros: [
          {
            trigger: "brief",
            description: "Keep it brief",
            expandedText: "Keep it brief.",
          },
        ],
        quotes: [
          { text: "Quote alpha" },
          { text: "Quote beta\nLine 2" },
        ],
      },
      cleanContent: "Summarize both",
    });

    const malformed = "<!--HELIX_CHAT_BADGES:{invalid-json-->\nUser text";
    expect(parseChatBadgesFromMessage(malformed)).toEqual({
      badges: null,
      cleanContent: malformed,
    });
  });

  it("encodes and parses workstream badges, deduplicates by sessionId, and coexists with other badges", () => {
    const encoded = encodeChatBadgesForMessage(
      {
        workstreams: [
          {
            sessionId: "ws-1",
            title: "Fix OAuth --> PKCE",
            projectName: "Helix",
            worktreeBranch: "feat/oauth",
            isProjectCaptain: true,
          },
          {
            sessionId: "ws-1",
            title: "Duplicate should be skipped",
          },
          {
            sessionId: "ws-2",
            title: "  ",
          },
          {
            sessionId: "   ",
            title: "Empty id skipped",
          },
        ],
        quotes: [{ text: "Check callback port" }],
      },
      "What is the status?",
    );

    expect(encoded).not.toContain("--> PKCE-->");
    expect(parseChatBadgesFromMessage(encoded)).toEqual({
      badges: {
        workstreams: [
          {
            sessionId: "ws-1",
            title: "Fix OAuth --> PKCE",
            projectName: "Helix",
            worktreeBranch: "feat/oauth",
            isProjectCaptain: true,
          },
          {
            sessionId: "ws-2",
            title: "ws-2",
          },
        ],
        quotes: [{ text: "Check callback port" }],
      },
      cleanContent: "What is the status?",
    });

    // Empty/invalid workstreams alone returns plain userText
    expect(
      encodeChatBadgesForMessage(
        { workstreams: [{ sessionId: "  ", title: "Blank" }] },
        "Plain message",
      ),
    ).toBe("Plain message");
  });

  it("encodes and parses replyToCard badges with optional kind/selectedLabel, --> escaping, and defensive validation", () => {
    const encoded = encodeChatBadgesForMessage(
      {
        replyToCard: {
          messageId: "msg-milestone-1",
          title: "PR #284 --> reviewed & approved",
          kind: "milestone",
          selectedLabel: "Approve & merge #284 on green",
        },
      },
      "Approve and merge PR #284 when CI is green.",
    );

    expect(encoded).toContain("<!--HELIX_CHAT_BADGES:");
    expect(encoded).not.toContain("--> reviewed-->");
    expect(parseChatBadgesFromMessage(encoded)).toEqual({
      badges: {
        replyToCard: {
          messageId: "msg-milestone-1",
          title: "PR #284 --> reviewed & approved",
          kind: "milestone",
          selectedLabel: "Approve & merge #284 on green",
        },
      },
      cleanContent: "Approve and merge PR #284 when CI is green.",
    });

    // Invalid/empty replyToCard is ignored cleanly
    expect(
      encodeChatBadgesForMessage(
        { replyToCard: { messageId: "  ", title: "Missing ID" } },
        "Plain reply",
      ),
    ).toBe("Plain reply");

    // Unknown kind is omitted rather than crashing or rejecting the badge
    const unknownKindRaw = `<!--HELIX_CHAT_BADGES:${JSON.stringify({
      replyToCard: {
        messageId: "msg-q1",
        title: "Deploy target?",
        kind: "unknown_kind",
        selectedLabel: "  Staging  ",
      },
    })}-->\nStaging`;
    expect(parseChatBadgesFromMessage(unknownKindRaw)).toEqual({
      badges: {
        replyToCard: {
          messageId: "msg-q1",
          title: "Deploy target?",
          selectedLabel: "Staging",
        },
      },
      cleanContent: "Staging",
    });
  });
});
