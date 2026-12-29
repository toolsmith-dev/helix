import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SentQuoteBadge from "./SentQuoteBadge";
import AppTooltipLayer from "./AppTooltipLayer";

describe("SentQuoteBadge", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders concise first-line preview without any title attribute (no AppTooltipLayer double tooltip)", async () => {
    vi.useFakeTimers();
    render(
      <>
        <AppTooltipLayer />
        <SentQuoteBadge text={"First line of quote\nSecond line with details"} />
      </>,
    );

    const badge = screen.getByTestId("sent-quote-badge");
    expect(badge).toHaveTextContent("First line of quote");
    expect(badge).not.toHaveTextContent("Second line with details");
    expect(badge).not.toHaveAttribute("title");
    expect(badge.querySelector("[title]")).toBeNull();
    expect(badge).toHaveAttribute(
      "aria-label",
      "View quoted text: First line of quote",
    );

    fireEvent.mouseOver(badge);
    fireEvent.mouseEnter(badge);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Our quote popover opens, while AppTooltipLayer must not render a duplicate tooltip.
    expect(screen.getByTestId("sent-quote-popover")).toBeInTheDocument();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("opens full multi-line quote on hover and closes after leave delay unless cursor enters popover", () => {
    vi.useFakeTimers();
    const fullQuote = "Line one\nLine two\nLine three";
    render(<SentQuoteBadge text={fullQuote} />);

    const badge = screen.getByTestId("sent-quote-badge");
    expect(screen.queryByTestId("sent-quote-popover")).toBeNull();

    fireEvent.mouseEnter(badge);
    const popover = screen.getByTestId("sent-quote-popover");
    const body = screen.getByTestId("sent-quote-popover-body");
    expect(body).toHaveTextContent("Line one");
    expect(body).toHaveTextContent("Line two");
    expect(body).toHaveTextContent("Line three");
    expect(body.querySelectorAll("br").length).toBe(2);
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("max-h-60");

    // Moving from trigger to popover cancels close timer.
    fireEvent.mouseLeave(badge);
    act(() => {
      vi.advanceTimersByTime(60);
    });
    fireEvent.mouseEnter(popover);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByTestId("sent-quote-popover")).toBeInTheDocument();

    // Leaving popover closes after delay.
    fireEvent.mouseLeave(popover);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByTestId("sent-quote-popover")).toBeNull();
  });

  it("pins open on click, supports Escape and outside click dismissal, and toggles off on second click", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button type="button">Outside target</button>
        <SentQuoteBadge text="Pinned quoted response" />
      </div>,
    );

    const badge = screen.getByTestId("sent-quote-badge");
    expect(badge).toHaveAttribute("aria-expanded", "false");

    await user.click(badge);
    expect(badge).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("sent-quote-popover")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close quote preview" }),
    ).toBeInTheDocument();

    // Escape closes and restores focus to trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("sent-quote-popover")).toBeNull();
    expect(badge).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(badge);

    // Click again to pin, then outside pointerdown closes it.
    await user.click(badge);
    expect(screen.getByTestId("sent-quote-popover")).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside target" }));
    expect(screen.queryByTestId("sent-quote-popover")).toBeNull();

    // Click to pin, click again to unpin.
    await user.click(badge);
    expect(screen.getByTestId("sent-quote-popover")).toBeInTheDocument();
    await user.click(badge);
    expect(screen.queryByTestId("sent-quote-popover")).toBeNull();
  });

  it("renders nothing for whitespace-only quote text", () => {
    const { container } = render(<SentQuoteBadge text={"   \n  "} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("closes pinned popover via the Close button and handles scroll + viewport placement", async () => {
    const user = userEvent.setup();
    const longQuote = Array.from({ length: 25 }, (_, i) => `Line ${i + 1} of long quote`).join("\n");
    render(<SentQuoteBadge text={longQuote} />);

    const badge = screen.getByTestId("sent-quote-badge");

    // Near top of viewport -> flips below trigger (no translateY(-100%))
    vi.spyOn(badge, "getBoundingClientRect").mockReturnValue({
      top: 40,
      bottom: 64,
      left: 100,
      right: 220,
      width: 120,
      height: 24,
      x: 100,
      y: 40,
      toJSON: () => ({}),
    });

    fireEvent.mouseEnter(badge);
    const hoverPopover = screen.getByTestId("sent-quote-popover");
    expect(hoverPopover.style.transform).toBe("");
    const body = screen.getByTestId("sent-quote-popover-body");
    expect(body).toHaveTextContent("Line 1 of long quote");
    expect(body).toHaveTextContent("Line 25 of long quote");
    expect(body.className).toContain("overflow-y-auto");

    // Scrolling inside the popover body keeps it open
    fireEvent.scroll(body);
    expect(screen.getByTestId("sent-quote-popover")).toBeInTheDocument();

    // External scroll closes an unpinned hover popover
    fireEvent.scroll(window);
    expect(screen.queryByTestId("sent-quote-popover")).toBeNull();

    // Plenty of room above -> positions above trigger with translateY(-100%)
    vi.spyOn(badge, "getBoundingClientRect").mockReturnValue({
      top: 320,
      bottom: 344,
      left: 100,
      right: 220,
      width: 120,
      height: 24,
      x: 100,
      y: 320,
      toJSON: () => ({}),
    });

    await user.click(badge);
    const pinnedPopover = screen.getByTestId("sent-quote-popover");
    expect(pinnedPopover.style.transform).toBe("translateY(-100%)");

    // External scroll does NOT close a pinned popover
    fireEvent.scroll(window);
    expect(screen.getByTestId("sent-quote-popover")).toBeInTheDocument();

    // Close button inside pinned popover dismisses it
    await user.click(screen.getByRole("button", { name: "Close quote preview" }));
    expect(screen.queryByTestId("sent-quote-popover")).toBeNull();
    expect(badge).toHaveAttribute("aria-expanded", "false");
  });

  it("strips raw Markdown syntax in the compact chip preview and renders Markdown cleanly inside the expanded popover", async () => {
    const user = userEvent.setup();
    const markdownQuote = [
      "### **Release** notes with `npm test` and [Helix Docs](https://helix.example.com/docs)",
      "",
      "Includes *italic emphasis*:",
      "- First **bold** bullet",
      "- Second `code` bullet",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    render(
      <>
        <AppTooltipLayer />
        <SentQuoteBadge text={markdownQuote} />
      </>,
    );

    const badge = screen.getByTestId("sent-quote-badge");
    // Compact chip preview & aria-label must strip raw Markdown syntax
    expect(badge).toHaveTextContent(
      "Release notes with npm test and Helix Docs",
    );
    expect(badge.textContent).not.toContain("###");
    expect(badge.textContent).not.toContain("**");
    expect(badge.textContent).not.toContain("`");
    expect(badge.textContent).not.toContain("[Helix Docs]");
    expect(badge).not.toHaveAttribute("title");
    expect(badge).toHaveAttribute(
      "aria-label",
      "View quoted text: Release notes with npm test and Helix Docs",
    );

    // Click to open/pin the popover and verify rendered Markdown elements
    await user.click(badge);
    const body = screen.getByTestId("sent-quote-popover-body");
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Bold & italic
    const strongElements = Array.from(body.querySelectorAll("strong"));
    expect(strongElements.some((el) => el.textContent === "Release")).toBe(true);
    expect(strongElements.some((el) => el.textContent === "bold")).toBe(true);
    const emEl = body.querySelector("em");
    expect(emEl?.textContent).toBe("italic emphasis");

    // Inline code & code block
    const codeElements = Array.from(body.querySelectorAll("code"));
    expect(codeElements.some((el) => el.textContent === "npm test")).toBe(true);
    expect(codeElements.some((el) => el.textContent === "code")).toBe(true);
    const preEl = body.querySelector("pre");
    expect(preEl).not.toBeNull();
    expect(preEl?.textContent).toContain("const ok = true;");

    // Clickable external link with safe target/rel
    const link = body.querySelector("a[href='https://helix.example.com/docs']");
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe("Helix Docs");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    // Compact bullet list
    const list = body.querySelector("ul");
    expect(list).not.toBeNull();
    const items = Array.from(list?.querySelectorAll("li") ?? []);
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toBe("First bold bullet");
    expect(items[1].textContent).toBe("Second code bullet");

    // No raw Markdown markers leaked into rendered text
    expect(body.textContent).not.toContain("###");
    expect(body.textContent).not.toContain("**");
    expect(body.textContent).not.toContain("```");
  });

  it("applies mobile-safe max-w-[min(240px,100%)] min-w-0 and inner truncate containment classes", () => {
    render(
      <SentQuoteBadge text="A very long quoted message that must truncate cleanly inside narrow mobile user bubbles" />,
    );

    const badge = screen.getByTestId("sent-quote-badge");
    expect(badge.className).toContain("max-w-[min(240px,100%)]");
    expect(badge.className).toContain("min-w-0");
    expect(badge.className).not.toContain("max-w-[240px]");

    const icon = badge.querySelector("svg");
    expect(icon?.getAttribute("class")).toContain("shrink-0");

    const label = badge.querySelector("span");
    expect(label?.className).toContain("min-w-0");
    expect(label?.className).toContain("truncate");
  });
});
