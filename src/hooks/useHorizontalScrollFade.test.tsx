import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import useHorizontalScrollFade from "./useHorizontalScrollFade";

function Harness() {
  const [ref, hasOverflow] = useHorizontalScrollFade<HTMLDivElement>();
  return (
    <div
      ref={ref}
      data-testid="strip"
      data-has-overflow={hasOverflow ? "true" : "false"}
    />
  );
}

function setMetrics(el: HTMLElement, scrollWidth: number, clientWidth: number) {
  Object.defineProperty(el, "scrollWidth", {
    value: scrollWidth,
    configurable: true,
  });
  Object.defineProperty(el, "clientWidth", {
    value: clientWidth,
    configurable: true,
  });
}

describe("useHorizontalScrollFade", () => {
  it("reports overflow only while content remains hidden past the right edge", () => {
    render(<Harness />);
    const el = screen.getByTestId("strip");
    expect(el).toHaveAttribute("data-has-overflow", "false");

    setMetrics(el, 900, 390);
    fireEvent.scroll(el);
    expect(el).toHaveAttribute("data-has-overflow", "true");

    // Scrolled to the end: everything is visible, so the affordance hides again.
    Object.defineProperty(el, "scrollLeft", {
      value: 510,
      configurable: true,
    });
    fireEvent.scroll(el);
    expect(el).toHaveAttribute("data-has-overflow", "false");
  });

  it("stays hidden when content fits the container", () => {
    render(<Harness />);
    const el = screen.getByTestId("strip");
    setMetrics(el, 320, 390);
    fireEvent.scroll(el);
    expect(el).toHaveAttribute("data-has-overflow", "false");
  });
});