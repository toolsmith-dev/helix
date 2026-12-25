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
});
