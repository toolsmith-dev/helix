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
    expect(body.textContent).toBe(fullQuote);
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
    expect(body.textContent).toBe(longQuote);
    expect(body.className).toContain("whitespace-pre-wrap");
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
});
