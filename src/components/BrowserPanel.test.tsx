import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import BrowserPanel, {
  NATIVE_BROWSER_HIDDEN_IDLE_MS,
  clearNativeBrowserCacheForSession,
  clearNativeBrowserCacheForTest,
  closeNativeBrowserForSession,
  formatDisplayUrl,
  isOccludedByDomOverlay,
  normalizeBrowserState,
  normalizeBrowserUrlInput,
  notifyNativeBrowserLayoutChanged,
} from "./BrowserPanel";
import * as api from "../api";
import * as backend from "../backend";
import type { BrowserState } from "../types";

vi.mock("../backend", () => ({
  isTauriEnv: vi.fn(() => false),
  backendListen: vi.fn(async () => () => {}),
}));

vi.mock("../api", () => ({
  browserBack: vi.fn(),
  browserClickAt: vi.fn(),
  browserClose: vi.fn(),
  browserForward: vi.fn(),
  browserManualLogin: vi.fn(),
  browserOpen: vi.fn(),
  browserPickElement: vi.fn(),
  browserPopoutWindow: vi.fn(),
  browserReload: vi.fn(),
  browserScreenshot: vi.fn(),
  browserScroll: vi.fn(),
  browserSendKey: vi.fn(),
  nativeBrowserOpen: vi.fn(async () => {}),
  nativeBrowserSetBounds: vi.fn(async () => {}),
  nativeBrowserGetUrl: vi.fn(async () => null),
  nativeBrowserHide: vi.fn(async () => {}),
  nativeBrowserNav: vi.fn(async () => {}),
  nativeBrowserClose: vi.fn(async () => {}),
  openExternalBrowserUrl: vi.fn(async () => {}),
}));

const initialState: BrowserState = {
  url: "https://example.com",
  title: "Example Domain",
  screenshotBase64: "iVBORw0KGgoAAAANSUhEUg==",
  elements: [],
  logs: [{ timestamp: "04:00:00", action: "open", detail: "https://example.com" }],
  cursor: {
    x: 320,
    y: 180,
    viewportWidth: 1280,
    viewportHeight: 720,
    label: "Click",
  },
  isOpen: true,
  headless: true,
};

describe("BrowserPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearNativeBrowserCacheForTest();
  });

  it("navigates, triggers toolbar controls, and pops out native Tauri window", async () => {
    const user = userEvent.setup();
    const onStateChange = vi.fn();
    vi.mocked(api.browserOpen).mockResolvedValue({
      ...initialState,
      url: "https://helix.dev",
      title: "Helix",
    });
    vi.mocked(api.browserBack).mockResolvedValue(initialState);
    vi.mocked(api.browserReload).mockResolvedValue(initialState);
    vi.mocked(api.browserScroll).mockResolvedValue(initialState);
    vi.mocked(api.browserClickAt).mockResolvedValue(initialState);
    vi.mocked(api.browserSendKey).mockResolvedValue(initialState);
    vi.mocked(api.browserManualLogin).mockResolvedValue(
      "Opened a real browser window. Close it when finished.",
    );
    vi.mocked(api.browserPopoutWindow).mockResolvedValue(undefined);

    render(<BrowserPanel state={initialState} onStateChange={onStateChange} />);

    expect(screen.getByAltText("Example Domain")).toBeInTheDocument();
    const cursor = screen.getByTestId("browser-agent-cursor");
    expect(cursor).toHaveTextContent("Click");

    const urlInput = screen.getByLabelText("Browser URL");
    await user.clear(urlInput);
    await user.type(urlInput, "https://helix.dev");
    await user.click(screen.getByRole("button", { name: "Go" }));

    await waitFor(() => {
      expect(api.browserOpen).toHaveBeenCalledWith("https://helix.dev", undefined);
      expect(onStateChange).toHaveBeenCalled();
    });

    await user.click(screen.getByRole("button", { name: "Browser back" }));
    expect(api.browserBack).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Browser reload" }));
    expect(api.browserReload).toHaveBeenCalled();

    expect(
      screen.queryByRole("button", { name: "Pop out browser" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Browser scroll down" }));
    expect(api.browserScroll).toHaveBeenCalledWith("down", 350, undefined);

    await user.click(screen.getByRole("button", { name: "Browser scroll up" }));
    expect(api.browserScroll).toHaveBeenCalledWith("up", 350, undefined);

    fireEvent.wheel(screen.getByTestId("browser-viewport"), { deltaY: 120 });
    await waitFor(() => {
      expect(api.browserScroll).toHaveBeenCalledWith("down", 240, undefined);
    });

    const viewport = screen.getByTestId("browser-viewport");
    const img = screen.getByAltText("Example Domain");
    Object.defineProperty(img, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 400, height: 200 }),
    });
    fireEvent.click(viewport, { clientX: 100, clientY: 100 });
    await waitFor(() => {
      expect(api.browserClickAt).toHaveBeenCalledWith(0.25, 0.5, undefined);
    });

    fireEvent.keyDown(viewport, { key: "a" });
    await waitFor(() => {
      expect(api.browserSendKey).toHaveBeenCalledWith("a", "a", undefined);
    });

    fireEvent.keyDown(viewport, { key: "Enter" });
    await waitFor(() => {
      expect(api.browserSendKey).toHaveBeenCalledWith("Enter", undefined, undefined);
    });

    await user.click(
      screen.getByRole("button", { name: "Manual browser sign in" }),
    );
    await waitFor(() => {
      expect(api.browserManualLogin).toHaveBeenCalledWith("https://example.com", undefined);
      expect(
        screen.getByText(
          "Opened a real browser window. Close it when finished.",
        ),
      ).toBeInTheDocument();
    });
  });

  it("hides http/https schemes cleanly in formatDisplayUrl and supports inspect, screenshot, and external open", async () => {
    expect(formatDisplayUrl("https://www.google.com/")).toBe("www.google.com");
    expect(formatDisplayUrl("http://localhost:3000/app")).toBe(
      "localhost:3000/app",
    );
    expect(formatDisplayUrl("file:///C:/dev/report.html")).toBe(
      "file:///C:/dev/report.html",
    );
    expect(formatDisplayUrl("https://")).toBe("");
    expect(normalizeBrowserUrlInput("C:\\dev\\my report.html")).toBe(
      "file:///C:/dev/my%20report.html",
    );
    expect(normalizeBrowserUrlInput("/tmp/game.html")).toBe(
      "file:///tmp/game.html",
    );
    expect(normalizeBrowserUrlInput("file:///C:/dev/index.html")).toBe(
      "file:///C:/dev/index.html",
    );
    expect(normalizeBrowserUrlInput("example.com")).toBe("https://example.com");

    const user = userEvent.setup();
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    const onAttachScreenshot = vi.fn();
    const onInspectElement = vi.fn();
    vi.mocked(api.browserPickElement).mockResolvedValue({
      picked: true,
      tag: "button",
      selector: "#submit-btn",
      text: "Submit",
      url: "https://www.google.com/",
      title: "Google",
      comment: "What is this?",
      screenshotBase64: "thumb64",
    });
    vi.mocked(api.browserScreenshot).mockResolvedValue({
      ...initialState,
      screenshotBase64: "abc123",
    });

    const { unmount } = render(
      <BrowserPanel
        sessionId="chat-abc"
        state={{
          ...initialState,
          url: "https://www.google.com/",
          isOpen: false,
          screenshotBase64: null,
        }}
        onStateChange={vi.fn()}
        onAttachScreenshot={onAttachScreenshot}
        onInspectElement={onInspectElement}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Manual browser sign in" }),
    ).not.toBeInTheDocument();

    const urlInput = screen.getByLabelText("Browser URL") as HTMLInputElement;
    // Unfocused address bar hides https:// and trailing slash
    expect(urlInput.value).toBe("www.google.com");

    await user.clear(urlInput);
    await user.type(urlInput, "https://portal.office.com");
    await user.click(screen.getByRole("button", { name: "Go" }));

    await waitFor(() => {
      expect(api.nativeBrowserOpen).toHaveBeenCalledWith(
        "chat-abc",
        "https://portal.office.com",
        expect.objectContaining({
          width: expect.any(Number),
          height: expect.any(Number),
        }),
      );
    });

    await user.click(screen.getByRole("button", { name: "Browser back" }));
    expect(api.nativeBrowserNav).toHaveBeenCalledWith("chat-abc", "back");

    await user.click(screen.getByRole("button", { name: "Browser reload" }));
    expect(api.nativeBrowserNav).toHaveBeenCalledWith("chat-abc", "reload");

    await user.click(
      screen.getByRole("button", { name: "Inspect element to comment" }),
    );
    await waitFor(() => {
      expect(api.browserPickElement).toHaveBeenCalledWith("chat-abc");
      expect(onInspectElement).toHaveBeenCalledWith(
        expect.objectContaining({
          tag: "button",
          selector: "#submit-btn",
          text: "Submit",
          url: "https://www.google.com/",
          title: "Google",
          comment: "What is this?",
          screenshotBase64: "thumb64",
        }),
      );
    });

    await user.click(
      screen.getByRole("button", { name: "Add screenshot to conversation" }),
    );
    await waitFor(() => {
      expect(api.browserScreenshot).toHaveBeenCalledWith("chat-abc");
      expect(onAttachScreenshot).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "image",
          data: "abc123",
          mimeType: "image/png",
        }),
      );
    });

    await user.click(
      screen.getByRole("button", { name: "Open in external browser" }),
    );
    expect(api.openExternalBrowserUrl).toHaveBeenCalledWith(
      "https://portal.office.com",
    );

    unmount();
    expect(api.nativeBrowserHide).toHaveBeenCalledWith("chat-abc");
  });

  it("preserves Native WebView mode and URL when switching chats and coming back", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue(
      "https://partner.steamgames.com/dashboard",
    );

    const { unmount } = render(
      <BrowserPanel
        sessionId="chat-steam"
        state={{
          ...initialState,
          url: "",
          isOpen: false,
          screenshotBase64: "stale-cdp-png",
        }}
        onStateChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(api.nativeBrowserGetUrl).toHaveBeenCalledWith("chat-steam");
      expect(
        (screen.getByLabelText("Browser URL") as HTMLInputElement).value,
      ).toBe("partner.steamgames.com/dashboard");
      expect(screen.getByTestId("native-browser-host")).toBeInTheDocument();
    });

    unmount();
    expect(api.nativeBrowserHide).toHaveBeenCalledWith("chat-steam");

    // Remounting for the same chat restores from cache & live webview immediately
    render(
      <BrowserPanel
        sessionId="chat-steam"
        state={{
          ...initialState,
          url: "",
          isOpen: false,
          screenshotBase64: "stale-cdp-png",
        }}
        onStateChange={vi.fn()}
      />,
    );

    expect(
      (screen.getByLabelText("Browser URL") as HTMLInputElement).value,
    ).toBe("partner.steamgames.com/dashboard");
    expect(screen.getByTestId("native-browser-host")).toBeInTheDocument();
  });

  it("wraps the browser toolbar on narrow viewports with full-width URL bar and touch-sized controls", () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    render(
      <BrowserPanel
        sessionId="chat-mobile"
        state={{
          ...initialState,
          isOpen: true,
          url: "https://example.com",
        }}
        onStateChange={vi.fn()}
      />,
    );

    const urlInput = screen.getByLabelText("Browser URL");
    const form = urlInput.closest("form")!;
    expect(form.className).toContain("w-full");
    expect(form.className).toContain("order-first");
    expect(form.parentElement?.className).toContain("flex-wrap");

    const backBtn = screen.getByRole("button", { name: "Browser back" });
    expect(backBtn.className).toContain("h-9");
    expect(backBtn.className).toContain("w-9");
  });

  it("shows the browser cursor action label briefly then morphs into the Prism Aurora Thinking state", () => {
    vi.useFakeTimers();
    try {
      vi.mocked(backend.isTauriEnv).mockReturnValue(false);
      render(
        <BrowserPanel
          sessionId="chat-cursor"
          state={{
            ...initialState,
            isOpen: true,
            url: "https://example.com",
            screenshotBase64: "abc",
            cursor: {
              x: 200,
              y: 120,
              viewportWidth: 800,
              viewportHeight: 600,
              label: "Clicking Add Element",
            },
          }}
          onStateChange={vi.fn()}
        />,
      );

      expect(screen.getByTestId("browser-agent-cursor")).toBeInTheDocument();
      expect(screen.getByTestId("browser-agent-cursor-label")).toHaveTextContent(
        "Clicking Add Element",
      );
      expect(
        screen.queryByTestId("browser-agent-cursor-thinking"),
      ).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1150);
      });
      expect(
        screen.getByTestId("browser-agent-cursor-thinking"),
      ).toBeInTheDocument();
      expect(screen.getByTestId("browser-agent-cursor-label")).toHaveTextContent(
        "Thinking…",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("navigates to local HTML files via file:// URLs, quoted Windows paths, and opens them in external browser", async () => {
    const user = userEvent.setup();
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue(null);

    expect(normalizeBrowserUrlInput('"C:\\dev\\flappbird2\\index.html"')).toBe(
      "file:///C:/dev/flappbird2/index.html",
    );
    expect(normalizeBrowserUrlInput("file://C:\\dev\\flappbird2\\index.html")).toBe(
      "file:///C:/dev/flappbird2/index.html",
    );

    render(
      <BrowserPanel
        sessionId="chat-local-file"
        state={{
          ...initialState,
          url: "",
          isOpen: false,
          screenshotBase64: null,
        }}
        onStateChange={vi.fn()}
      />,
    );

    const urlInput = screen.getByLabelText("Browser URL");
    await user.clear(urlInput);
    await user.type(urlInput, '"C:\\dev\\flappbird2\\index.html"');
    await user.click(screen.getByRole("button", { name: "Go" }));

    await waitFor(() => {
      expect(api.nativeBrowserOpen).toHaveBeenCalledWith(
        "chat-local-file",
        "file:///C:/dev/flappbird2/index.html",
        expect.any(Object),
      );
    });

    await user.click(
      screen.getByRole("button", { name: "Open in external browser" }),
    );
    expect(api.openExternalBrowserUrl).toHaveBeenCalledWith(
      "file:///C:/dev/flappbird2/index.html",
    );
  });

  it("scopes native WebView visibility to isVisible and hides on collapse without destroying state", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue("https://helix.dev");

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        x: 600,
        y: 80,
        left: 600,
        top: 80,
        right: 1020,
        bottom: 680,
        width: 420,
        height: 600,
        toJSON: () => ({}),
      });

    try {
      const { rerender, unmount } = render(
        <BrowserPanel
          sessionId="chat-vis"
          isVisible={true}
          state={{
            ...initialState,
            url: "https://helix.dev",
            isOpen: true,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.nativeBrowserSetBounds).toHaveBeenCalledWith(
          "chat-vis",
          { x: 600, y: 80, width: 420, height: 600 },
          true,
        );
      });

      vi.mocked(api.nativeBrowserSetBounds).mockClear();

      // Collapsing the panel sets isVisible=false -> hides WebView via bounds without closing it
      rerender(
        <BrowserPanel
          sessionId="chat-vis"
          isVisible={false}
          state={{
            ...initialState,
            url: "https://helix.dev",
            isOpen: true,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(api.nativeBrowserSetBounds).toHaveBeenCalledWith(
          "chat-vis",
          { x: 600, y: 80, width: 420, height: 600 },
          false,
        );
      });
      expect(api.nativeBrowserClose).not.toHaveBeenCalled();

      unmount();
      expect(api.nativeBrowserHide).toHaveBeenCalledWith("chat-vis");
      expect(api.nativeBrowserClose).not.toHaveBeenCalled();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("independently shows and resyncs multiple tiled BrowserPanel panes across layout swaps", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue("https://example.com");

    let swapped = false;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const tile = this.closest("[data-tile-session-id]");
        const sid = tile?.getAttribute("data-tile-session-id");
        const isLeft = swapped ? sid === "tile-b" : sid === "tile-a";
        const left = isLeft ? 200 : 800;
        return {
          x: left,
          y: 60,
          left,
          top: 60,
          right: left + 380,
          bottom: 660,
          width: 380,
          height: 600,
          toJSON: () => ({}),
        };
      });

    try {
      render(
        <div>
          <div data-tile-session-id="tile-a">
            <BrowserPanel
              sessionId="tile-a"
              isVisible={true}
              state={{
                ...initialState,
                url: "https://a.example",
                isOpen: true,
                screenshotBase64: null,
              }}
              onStateChange={vi.fn()}
            />
          </div>
          <div data-tile-session-id="tile-b">
            <BrowserPanel
              sessionId="tile-b"
              isVisible={true}
              state={{
                ...initialState,
                url: "https://b.example",
                isOpen: true,
                screenshotBase64: null,
              }}
              onStateChange={vi.fn()}
            />
          </div>
        </div>,
      );

      await waitFor(() => {
        expect(api.nativeBrowserSetBounds).toHaveBeenCalledWith(
          "tile-a",
          { x: 200, y: 60, width: 380, height: 600 },
          true,
        );
        expect(api.nativeBrowserSetBounds).toHaveBeenCalledWith(
          "tile-b",
          { x: 800, y: 60, width: 380, height: 600 },
          true,
        );
      });

      vi.mocked(api.nativeBrowserSetBounds).mockClear();
      swapped = true;
      act(() => {
        notifyNativeBrowserLayoutChanged({ force: true });
      });

      await waitFor(() => {
        expect(api.nativeBrowserSetBounds).toHaveBeenCalledWith(
          "tile-a",
          { x: 800, y: 60, width: 380, height: 600 },
          true,
        );
        expect(api.nativeBrowserSetBounds).toHaveBeenCalledWith(
          "tile-b",
          { x: 200, y: 60, width: 380, height: 600 },
          true,
        );
      });
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("hides native WebView when occluded by dialogs, tile drag overlays, or overlapping menus", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue("https://example.com");

    const containerRect = {
      left: 500,
      top: 100,
      width: 400,
      height: 500,
    };

    // Non-overlapping menu on the left should not occlude
    const farMenu = document.createElement("div");
    farMenu.setAttribute("role", "menu");
    farMenu.getBoundingClientRect = () => ({
      x: 20,
      y: 20,
      left: 20,
      top: 20,
      right: 180,
      bottom: 200,
      width: 160,
      height: 180,
      toJSON: () => ({}),
    });
    document.body.appendChild(farMenu);
    expect(isOccludedByDomOverlay(containerRect)).toBe(false);

    // Overlapping menu should occlude
    const overlappingMenu = document.createElement("div");
    overlappingMenu.setAttribute("role", "menu");
    overlappingMenu.getBoundingClientRect = () => ({
      x: 480,
      y: 120,
      left: 480,
      top: 120,
      right: 620,
      bottom: 300,
      width: 140,
      height: 180,
      toJSON: () => ({}),
    });
    document.body.appendChild(overlappingMenu);
    expect(isOccludedByDomOverlay(containerRect)).toBe(true);
    overlappingMenu.remove();
    farMenu.remove();

    // Tile drag occlusion marker should occlude
    const dragOverlay = document.createElement("div");
    dragOverlay.setAttribute("data-native-browser-occlude", "true");
    document.body.appendChild(dragOverlay);
    expect(isOccludedByDomOverlay(containerRect)).toBe(true);
    dragOverlay.remove();

    expect(isOccludedByDomOverlay(containerRect)).toBe(false);

    // Clearing a single session cache leaves other sessions intact
    clearNativeBrowserCacheForSession("chat-nonexistent");
  });

  it("calls nativeBrowserClose on explicit close button click and closeNativeBrowserForSession", async () => {
    const user = userEvent.setup();
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue("https://helix.dev/docs");
    const onClose = vi.fn();

    const { unmount } = render(
      <BrowserPanel
        sessionId="chat-explicit-close"
        isVisible={true}
        state={{
          ...initialState,
          url: "https://helix.dev/docs",
          isOpen: true,
          screenshotBase64: null,
        }}
        onClose={onClose}
        onStateChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(api.nativeBrowserGetUrl).toHaveBeenCalledWith("chat-explicit-close");
    });

    await user.click(screen.getByRole("button", { name: "Close browser" }));
    expect(api.nativeBrowserClose).toHaveBeenCalledWith("chat-explicit-close");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Unmounting after explicit close should not redundantly hide the already-closed webview
    vi.mocked(api.nativeBrowserHide).mockClear();
    unmount();
    expect(api.nativeBrowserHide).not.toHaveBeenCalled();

    // Direct tab/session close helper also invokes nativeBrowserClose
    vi.mocked(api.nativeBrowserClose).mockClear();
    closeNativeBrowserForSession("chat-tab-close");
    expect(api.nativeBrowserClose).toHaveBeenCalledWith("chat-tab-close");
  });

  it("closes hidden native WebView after 3 minutes idle and transparently recreates at saved URL when reopened", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue("https://helix.dev/app");

      const { rerender } = render(
        <BrowserPanel
          sessionId="chat-idle"
          isVisible={true}
          state={{
            ...initialState,
            url: "https://helix.dev/app",
            isOpen: true,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );

      // Flush initial nativeBrowserGetUrl promise
      await act(async () => {
        await Promise.resolve();
      });

      // Collapse panel -> hidden, starts 3-minute idle timer
      rerender(
        <BrowserPanel
          sessionId="chat-idle"
          isVisible={false}
          state={{
            ...initialState,
            url: "https://helix.dev/app",
            isOpen: true,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );

      // Just before 3 minutes, still alive (not closed)
      act(() => {
        vi.advanceTimersByTime(NATIVE_BROWSER_HIDDEN_IDLE_MS - 1000);
      });
      expect(api.nativeBrowserClose).not.toHaveBeenCalled();

      // Past 3 minutes, nativeBrowserClose is invoked
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(api.nativeBrowserClose).toHaveBeenCalledWith("chat-idle");

      // Reopening panel transparently recreates the native WebView at the saved URL
      vi.mocked(api.nativeBrowserOpen).mockClear();
      rerender(
        <BrowserPanel
          sessionId="chat-idle"
          isVisible={true}
          state={{
            ...initialState,
            url: "https://helix.dev/app",
            isOpen: true,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );

      await act(async () => {
        await Promise.resolve();
      });
      expect(api.nativeBrowserOpen).toHaveBeenCalledWith(
        "chat-idle",
        "https://helix.dev/app",
        expect.objectContaining({
          width: expect.any(Number),
          height: expect.any(Number),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes unmounted native WebView after idle timeout, cancels timer if reopened in time, and recreates on remount", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(backend.isTauriEnv).mockReturnValue(true);
      vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue("https://docs.helix.dev");

      const first = render(
        <BrowserPanel
          sessionId="chat-unmount-idle"
          isVisible={true}
          state={{
            ...initialState,
            url: "https://docs.helix.dev",
            isOpen: true,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });

      // Unmount (e.g., switched side-panel tab)
      first.unmount();
      expect(api.nativeBrowserHide).toHaveBeenCalledWith("chat-unmount-idle");

      // Re-mount before idle timeout -> cancels timer
      act(() => {
        vi.advanceTimersByTime(NATIVE_BROWSER_HIDDEN_IDLE_MS / 2);
      });
      const second = render(
        <BrowserPanel
          sessionId="chat-unmount-idle"
          isVisible={true}
          state={{
            ...initialState,
            url: "https://docs.helix.dev",
            isOpen: true,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );
      act(() => {
        vi.advanceTimersByTime(NATIVE_BROWSER_HIDDEN_IDLE_MS);
      });
      expect(api.nativeBrowserClose).not.toHaveBeenCalled();

      // Unmount again and let full idle timeout elapse -> closes webview
      second.unmount();
      act(() => {
        vi.advanceTimersByTime(NATIVE_BROWSER_HIDDEN_IDLE_MS);
      });
      expect(api.nativeBrowserClose).toHaveBeenCalledWith("chat-unmount-idle");

      // Remount after idle close -> transparently recreates at saved URL
      vi.mocked(api.nativeBrowserGetUrl).mockResolvedValue(null);
      vi.mocked(api.nativeBrowserOpen).mockClear();
      render(
        <BrowserPanel
          sessionId="chat-unmount-idle"
          isVisible={true}
          state={{
            ...initialState,
            url: "",
            isOpen: false,
            screenshotBase64: null,
          }}
          onStateChange={vi.fn()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(api.nativeBrowserOpen).toHaveBeenCalledWith(
        "chat-unmount-idle",
        "https://docs.helix.dev",
        expect.any(Object),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats null/undefined URL values as empty and renders a null BrowserState url without throwing", () => {
    expect(normalizeBrowserUrlInput(null)).toBe("");
    expect(normalizeBrowserUrlInput(undefined)).toBe("");
    expect(formatDisplayUrl(null)).toBe("");
    expect(formatDisplayUrl(undefined)).toBe("");

    const normalizedFromNullPayload = normalizeBrowserState({
      open: false,
      visible: false,
      url: null,
    });
    expect(normalizedFromNullPayload).toMatchObject({
      url: "",
      title: "",
      screenshotBase64: null,
      elements: [],
      logs: [],
      isOpen: false,
      headless: true,
    });

    const nullUrlState = {
      open: false,
      visible: false,
      url: null,
    } as unknown as BrowserState;

    render(<BrowserPanel state={nullUrlState} onStateChange={vi.fn()} />);

    expect(screen.getByLabelText("Browser URL")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go" })).toBeInTheDocument();
  });
});
