import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AcpConsolePanel } from "./SessionLogPanels";
import type { AcpConsoleEntry } from "../types";

const originalScrollHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollHeight",
);
const originalClientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientHeight",
);
const originalScrollTop = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollTop",
);
let scrollTops = new WeakMap<HTMLElement, number>();

const restoreDescriptor = (
  prop: "scrollHeight" | "clientHeight" | "scrollTop",
  descriptor: PropertyDescriptor | undefined,
) => {
  if (descriptor) {
    Object.defineProperty(HTMLElement.prototype, prop, descriptor);
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop];
  }
};

const makeEntry = (i: number): AcpConsoleEntry => ({
  sessionId: "s1",
  timestamp: "2026-12-28T18:00:00Z",
  source: "stdout",
  title: `step-${i}`,
  text: `console-${i}`,
});

describe("AcpConsolePanel scroll follow", () => {
  beforeEach(() => {
    scrollTops = new WeakMap<HTMLElement, number>();
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return 1200;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return 400;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get() {
        return scrollTops.get(this) ?? 0;
      },
      set(value: number) {
        scrollTops.set(this, value);
      },
    });
  });

  afterEach(() => {
    restoreDescriptor("scrollHeight", originalScrollHeight);
    restoreDescriptor("clientHeight", originalClientHeight);
    restoreDescriptor("scrollTop", originalScrollTop);
  });

  it("scrolls to the bottom on initial mount when autoScroll is on", () => {
    render(
      <AcpConsolePanel
        entries={Array.from({ length: 5 }, (_, i) => makeEntry(i))}
        sessionId="s1"
        autoScroll
      />,
    );
    const scroll = screen.getByTestId("acp-console-scroll");
    expect(scroll.scrollTop).toBe(1200);
  });

  it("does not force an initial bottom scroll when autoScroll is off", () => {
    render(
      <AcpConsolePanel
        entries={Array.from({ length: 5 }, (_, i) => makeEntry(i))}
        sessionId="s1"
        autoScroll={false}
      />,
    );
    const scroll = screen.getByTestId("acp-console-scroll");
    expect(scroll.scrollTop).toBe(0);
  });
});
