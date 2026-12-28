import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import CollapsibleUserMessage, {
  isLongUserMessageText,
  LONG_MESSAGE_CHAR_THRESHOLD,
  LONG_MESSAGE_NEWLINE_THRESHOLD,
} from "./CollapsibleUserMessage";

function makeMultilineMessage(lineCount: number): string {
  return Array.from({ length: lineCount }, (_, idx) => `Line ${idx + 1} of the user prompt`).join(
    "\n",
  );
}

describe("CollapsibleUserMessage", () => {
  it("renders short user messages without a Show more toggle or fade", () => {
    render(<CollapsibleUserMessage content="Please fix the lint warning in App.tsx." />);

    const content = screen.getByTestId("collapsible-user-message-content");
    expect(content).toHaveTextContent("Please fix the lint warning in App.tsx.");
    expect(content.className).not.toContain("max-h-56");
    expect(content.className).not.toContain("overflow-hidden");
    expect(screen.queryByTestId("collapsible-user-message-toggle")).toBeNull();
    expect(screen.queryByTestId("collapsible-user-message-fade")).toBeNull();
  });

  it("renders long multi-line user messages collapsed by default and toggles expand/collapse", async () => {
    const user = userEvent.setup();
    const longMessage = makeMultilineMessage(LONG_MESSAGE_NEWLINE_THRESHOLD + 5);

    render(<CollapsibleUserMessage content={longMessage} />);

    const content = screen.getByTestId("collapsible-user-message-content");
    const toggle = screen.getByTestId("collapsible-user-message-toggle");

    expect(content.className).toContain("max-h-56");
    expect(content.className).toContain("overflow-hidden");
    expect(screen.getByTestId("collapsible-user-message-fade")).toBeInTheDocument();
    expect(toggle).toHaveTextContent("Show more");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", content.id);

    // Click "Show more" -> expands
    await user.click(toggle);

    expect(content.className).not.toContain("max-h-56");
    expect(content.className).not.toContain("overflow-hidden");
    expect(screen.queryByTestId("collapsible-user-message-fade")).toBeNull();
    expect(toggle).toHaveTextContent("Show less");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    // Click "Show less" -> collapses again
    await user.click(toggle);

    expect(content.className).toContain("max-h-56");
    expect(content.className).toContain("overflow-hidden");
    expect(screen.getByTestId("collapsible-user-message-fade")).toBeInTheDocument();
    expect(toggle).toHaveTextContent("Show more");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("collapses long single-paragraph wrapped messages exceeding the character threshold", () => {
    const longParagraph = "a".repeat(LONG_MESSAGE_CHAR_THRESHOLD + 40);
    render(<CollapsibleUserMessage content={longParagraph} />);

    const content = screen.getByTestId("collapsible-user-message-content");
    const toggle = screen.getByTestId("collapsible-user-message-toggle");

    expect(content.className).toContain("max-h-56");
    expect(toggle).toHaveTextContent("Show more");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("auto-expands when forceExpanded is true (e.g. search highlight)", async () => {
    const user = userEvent.setup();
    const longMessage = makeMultilineMessage(LONG_MESSAGE_NEWLINE_THRESHOLD + 4);

    const { rerender } = render(
      <CollapsibleUserMessage content={longMessage} forceExpanded={false} />,
    );

    expect(screen.getByTestId("collapsible-user-message-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    rerender(<CollapsibleUserMessage content={longMessage} forceExpanded={true} />);

    const content = screen.getByTestId("collapsible-user-message-content");
    const toggle = screen.getByTestId("collapsible-user-message-toggle");
    expect(content.className).not.toContain("max-h-56");
    expect(toggle).toHaveTextContent("Show less");
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    // User can still collapse it manually afterwards
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("uses measured scrollHeight vs clientHeight when layout metrics are available", () => {
    const scrollHeightSpy = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollHeight",
    );
    const clientHeightSpy = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );

    try {
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
        configurable: true,
        get: () => 420,
      });
      Object.defineProperty(HTMLElement.prototype, "clientHeight", {
        configurable: true,
        get: () => 224,
      });

      const { unmount } = render(
        <CollapsibleUserMessage content="Short text in narrow viewport" />,
      );
      expect(screen.getByTestId("collapsible-user-message-toggle")).toHaveTextContent(
        "Show more",
      );
      unmount();

      // When measured height fits within clientHeight, never show toggle even for long text
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
        configurable: true,
        get: () => 180,
      });
      Object.defineProperty(HTMLElement.prototype, "clientHeight", {
        configurable: true,
        get: () => 180,
      });

      render(
        <CollapsibleUserMessage
          content={"x".repeat(LONG_MESSAGE_CHAR_THRESHOLD + 20)}
        />,
      );
      expect(screen.queryByTestId("collapsible-user-message-toggle")).toBeNull();
    } finally {
      if (scrollHeightSpy) {
        Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightSpy);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      }
      if (clientHeightSpy) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightSpy);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      }
    }
  });

  it("evaluates isLongUserMessageText threshold boundaries accurately", () => {
    expect(isLongUserMessageText("short")).toBe(false);
    expect(isLongUserMessageText("a".repeat(LONG_MESSAGE_CHAR_THRESHOLD - 1))).toBe(false);
    expect(isLongUserMessageText("a".repeat(LONG_MESSAGE_CHAR_THRESHOLD))).toBe(true);
    expect(isLongUserMessageText(makeMultilineMessage(LONG_MESSAGE_NEWLINE_THRESHOLD))).toBe(
      false,
    );
    expect(
      isLongUserMessageText(makeMultilineMessage(LONG_MESSAGE_NEWLINE_THRESHOLD + 1)),
    ).toBe(true);
  });

  it("keeps plain-text rendering unchanged when renderMarkdown is omitted or false", () => {
    const raw = "**bold** and `code`";
    const { rerender } = render(<CollapsibleUserMessage content={raw} />);
    const content = screen.getByTestId("collapsible-user-message-content");

    expect(content).toHaveTextContent(raw);
    expect(content.className).toContain("whitespace-pre-wrap");
    expect(content.querySelector('[data-markdown-root="true"]')).toBeNull();
    expect(content.querySelector("strong")).toBeNull();

    rerender(<CollapsibleUserMessage content={raw} renderMarkdown={false} />);
    expect(content.className).toContain("whitespace-pre-wrap");
    expect(content.querySelector('[data-markdown-root="true"]')).toBeNull();
  });

  it("renders markdown inside the bubble when renderMarkdown is true", () => {
    const markdown = [
      "## Review plan",
      "",
      "Please **verify** the `SessionView` path:",
      "",
      "1. Read the component",
      "2. Check the bubble",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    render(<CollapsibleUserMessage content={markdown} renderMarkdown />);

    const content = screen.getByTestId("collapsible-user-message-content");
    const root = content.querySelector('[data-markdown-root="true"]');
    expect(root).not.toBeNull();
    expect(content.className).not.toContain("whitespace-pre-wrap");
    expect(root?.querySelector("h2")).toHaveTextContent("Review plan");
    expect(root?.querySelector("strong")).toHaveTextContent("verify");
    expect(root?.querySelector("ol")?.querySelectorAll("li")).toHaveLength(2);
    expect(root?.querySelector("pre")).toHaveTextContent("const ok = true;");
  });

  it("preserves collapse/expand behavior for long markdown prompts", async () => {
    const user = userEvent.setup();
    const longMarkdown = Array.from(
      { length: LONG_MESSAGE_NEWLINE_THRESHOLD + 5 },
      (_, idx) => `- Step ${idx + 1} of the agent prompt with **bold** text`,
    ).join("\n");

    render(<CollapsibleUserMessage content={longMarkdown} renderMarkdown />);

    const content = screen.getByTestId("collapsible-user-message-content");
    const toggle = screen.getByTestId("collapsible-user-message-toggle");
    expect(content.className).toContain("max-h-56");
    expect(content.className).toContain("overflow-hidden");
    expect(screen.getByTestId("collapsible-user-message-fade")).toBeInTheDocument();
    expect(toggle).toHaveTextContent("Show more");

    await user.click(toggle);

    expect(content.className).not.toContain("max-h-56");
    expect(screen.queryByTestId("collapsible-user-message-fade")).toBeNull();
    expect(toggle).toHaveTextContent("Show less");

    await user.click(toggle);

    expect(content.className).toContain("max-h-56");
    expect(screen.getByTestId("collapsible-user-message-fade")).toBeInTheDocument();
    expect(toggle).toHaveTextContent("Show more");
  });
});
