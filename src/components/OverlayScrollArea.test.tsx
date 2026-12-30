import React from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { OverlayScrollArea } from "./OverlayScrollArea";

function mockViewportDimensions(
  viewport: HTMLElement,
  {
    clientHeight,
    scrollHeight,
    scrollTop = 0,
  }: { clientHeight: number; scrollHeight: number; scrollTop?: number }
) {
  let currentScrollTop = scrollTop;
  Object.defineProperty(viewport, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(viewport, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => currentScrollTop,
    set: (value: number) => {
      currentScrollTop = value;
    },
  });
}

describe("OverlayScrollArea", () => {
  it("keeps the scrollbar hidden by default and shows it only on hover when overflowing", () => {
    const { container } = render(
      <OverlayScrollArea className="h-40">
        <div>Sidebar content</div>
      </OverlayScrollArea>
    );

    const root = container.firstElementChild as HTMLElement;
    const viewport = root.firstElementChild as HTMLElement;
    mockViewportDimensions(viewport, { clientHeight: 160, scrollHeight: 640 });

    fireEvent.scroll(viewport);

    const track = screen.getByTestId("overlay-scrollbar-track");
    expect(track).toHaveAttribute("data-visible", "false");
    expect(track.className).toContain("opacity-0");

    fireEvent.mouseEnter(root);
    expect(track).toHaveAttribute("data-visible", "true");
    expect(track.className).toContain("opacity-100");

    fireEvent.mouseLeave(root);
    expect(track).toHaveAttribute("data-visible", "false");
    expect(track.className).toContain("opacity-0");
  });

  it("grows the thumb while dragging, stays visible if mouse leaves, and scrolls viewport", () => {
    const { container } = render(
      <OverlayScrollArea className="h-40">
        <div>Sidebar content</div>
      </OverlayScrollArea>
    );

    const root = container.firstElementChild as HTMLElement;
    const viewport = root.firstElementChild as HTMLElement;
    mockViewportDimensions(viewport, { clientHeight: 200, scrollHeight: 800, scrollTop: 0 });

    fireEvent.mouseEnter(root);

    const track = screen.getByTestId("overlay-scrollbar-track");
    const thumb = screen.getByTestId("overlay-scrollbar-thumb");
    expect(thumb).toHaveAttribute("data-dragging", "false");
    expect(thumb.className).toContain("w-1");

    fireEvent.pointerDown(thumb, { clientY: 20 });
    expect(thumb).toHaveAttribute("data-dragging", "true");
    expect(thumb.className).toContain("w-2");

    // Moving mouse outside the sidebar during drag should keep scrollbar visible and keep scrolling.
    fireEvent.mouseLeave(root);
    expect(track).toHaveAttribute("data-visible", "true");

    fireEvent.pointerMove(window, { clientY: 92 });
    expect(viewport.scrollTop).toBeGreaterThan(0);

    fireEvent.pointerUp(window);
    expect(thumb).toHaveAttribute("data-dragging", "false");
    expect(thumb.className).toContain("w-1");
    expect(track).toHaveAttribute("data-visible", "false");
  });

  it("stays hidden when content does not overflow", () => {
    const { container } = render(
      <OverlayScrollArea className="h-40">
        <div>Short content</div>
      </OverlayScrollArea>
    );

    const root = container.firstElementChild as HTMLElement;
    const viewport = root.firstElementChild as HTMLElement;
    mockViewportDimensions(viewport, { clientHeight: 200, scrollHeight: 200 });

    fireEvent.mouseEnter(root);

    const track = screen.getByTestId("overlay-scrollbar-track");
    expect(track).toHaveAttribute("data-visible", "false");
    expect(screen.queryByTestId("overlay-scrollbar-thumb")).toBeNull();
  });

  it("forwards wheel, pointer, and touch handlers and reports scrollbar interactions", () => {
    const viewportRef = React.createRef<HTMLDivElement>();
    const onWheel = vi.fn();
    const onPointerDown = vi.fn();
    const onTouchStart = vi.fn();
    const onTouchMove = vi.fn();
    const onScrollbarInteractStart = vi.fn();
    const onScrollbarInteractEnd = vi.fn();

    const { container } = render(
      <OverlayScrollArea
        className="h-40"
        viewportRef={viewportRef}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onScrollbarInteractStart={onScrollbarInteractStart}
        onScrollbarInteractEnd={onScrollbarInteractEnd}
      >
        <div>Chat content</div>
      </OverlayScrollArea>
    );

    const root = container.firstElementChild as HTMLElement;
    const viewport = root.firstElementChild as HTMLElement;
    mockViewportDimensions(viewport, { clientHeight: 200, scrollHeight: 800 });

    fireEvent.wheel(viewport, { deltaY: -50 });
    fireEvent.pointerDown(viewport, { clientY: 10 });
    fireEvent.touchStart(viewport, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(viewport, { touches: [{ clientY: 60 }] });

    expect(onWheel).toHaveBeenCalledTimes(1);
    expect(onPointerDown).toHaveBeenCalledTimes(1);
    expect(onTouchStart).toHaveBeenCalledTimes(1);
    expect(onTouchMove).toHaveBeenCalledTimes(1);

    fireEvent.mouseEnter(root);
    const track = screen.getByTestId("overlay-scrollbar-track");
    const thumb = screen.getByTestId("overlay-scrollbar-thumb");

    fireEvent.pointerDown(thumb, { clientY: 20 });
    expect(onScrollbarInteractStart).toHaveBeenCalledTimes(1);
    expect(onScrollbarInteractEnd).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    expect(onScrollbarInteractEnd).toHaveBeenCalledTimes(1);

    Object.defineProperty(track, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        top: 0,
        left: 0,
        right: 12,
        bottom: 200,
        width: 12,
        height: 200,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    });
    fireEvent.pointerDown(track, { clientY: 100 });
    expect(onScrollbarInteractStart).toHaveBeenCalledTimes(2);
    expect(onScrollbarInteractEnd).toHaveBeenCalledTimes(2);
    expect(viewport.scrollTop).toBeGreaterThan(0);
  });

  it("forwards viewportRef and onScroll, onMouseUp, and onKeyUp handlers", () => {
    const viewportRef = React.createRef<HTMLDivElement>();
    const onScroll = vi.fn();
    const onMouseUp = vi.fn();
    const onKeyUp = vi.fn();

    render(
      <OverlayScrollArea
        className="h-40"
        viewportRef={viewportRef}
        onScroll={onScroll}
        onMouseUp={onMouseUp}
        onKeyUp={onKeyUp}
      >
        <div>Chat content</div>
      </OverlayScrollArea>
    );

    expect(viewportRef.current).not.toBeNull();
    fireEvent.scroll(viewportRef.current!);
    fireEvent.mouseUp(viewportRef.current!);
    fireEvent.keyUp(viewportRef.current!, { key: "Escape" });

    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(onMouseUp).toHaveBeenCalledTimes(1);
    expect(onKeyUp).toHaveBeenCalledTimes(1);
  });
});
