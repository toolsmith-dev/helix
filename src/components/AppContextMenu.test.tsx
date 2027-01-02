import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { openFileLink } from "../api";
import { isLocalBackend } from "../backend";
import AppContextMenu, {
  computeTouchMenuPosition,
  isCoarsePointerDevice,
} from "./AppContextMenu";
import MarkdownMessage from "./MarkdownMessage";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

vi.mock("../api", () => ({
  openFileLink: vi.fn(),
}));

vi.mock("../backend", () => ({
  isLocalBackend: vi.fn(() => false),
}));

const originalMatchMedia =
  typeof window.matchMedia === "function" ? window.matchMedia : undefined;

const selectionSpies: Array<{ mockRestore: () => void }> = [];
const selectionContainers: HTMLElement[] = [];

function mockCoarsePointer(coarse: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches:
      coarse &&
      (query === "(pointer: coarse)" || query === "(hover: none)"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

function mockTextSelection(
  text: string,
  rect: { left: number; top: number; right: number; bottom: number },
) {
  const container = document.createElement("p");
  container.textContent = text;
  document.body.appendChild(container);
  selectionContainers.push(container);
  const range = document.createRange();
  range.selectNodeContents(container);
  Object.defineProperty(range, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      ...rect,
      x: rect.left,
      y: rect.top,
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
      toJSON: () => ({}),
    }),
  });
  const selection = {
    toString: () => text,
    rangeCount: 1,
    getRangeAt: () => range,
  } as unknown as Selection;
  const spy = vi.spyOn(window, "getSelection").mockReturnValue(selection);
  selectionSpies.push(spy);
  return { selection, range, spy };
}

afterEach(() => {
  selectionSpies.splice(0).forEach((spy) => spy.mockRestore());
  selectionContainers.splice(0).forEach((container) => container.remove());
  vi.useRealTimers();
  if (originalMatchMedia === undefined) {
    Reflect.deleteProperty(window, "matchMedia");
  } else {
    window.matchMedia = originalMatchMedia;
  }
});

describe("AppContextMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isLocalBackend).mockReturnValue(false);
    vi.mocked(openUrl).mockResolvedValue(undefined);
    vi.mocked(openFileLink).mockResolvedValue(undefined);
  });

  it("shows Cut, Copy, Paste, and Select All on right-click inside a textarea and performs edits", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue("WORLD");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText },
    });

    render(
      <div>
        <textarea aria-label="Chat box" defaultValue="Hello there" />
        <AppContextMenu />
      </div>,
    );

    const ta = screen.getByLabelText("Chat box") as HTMLTextAreaElement;
    ta.setSelectionRange(6, 11); // "there"
    fireEvent.contextMenu(ta, { clientX: 50, clientY: 50 });

    expect(
      screen.getByRole("menu", { name: "Edit actions" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Cut/i })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: /Copy/i })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: /Paste/i })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: /Select All/i })).toBeEnabled();

    // Cut "there"
    fireEvent.click(screen.getByRole("menuitem", { name: /Cut/i }));
    expect(writeText).toHaveBeenCalledWith("there");
    expect(ta.value).toBe("Hello ");

    // Paste "WORLD" at caret
    ta.setSelectionRange(6, 6);
    fireEvent.contextMenu(ta, { clientX: 50, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Paste/i }));
    await waitFor(() => {
      expect(ta.value).toBe("Hello WORLD");
    });

    // Select All
    fireEvent.contextMenu(ta, { clientX: 50, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Select All/i }));
    expect(ta.selectionStart).toBe(0);
    expect(ta.selectionEnd).toBe("Hello WORLD".length);
  });

  it("shows Copy when right-clicking selected non-editable text and suppresses menu on empty chrome", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const getSelectionSpy = vi.spyOn(window, "getSelection");

    render(
      <div>
        <p>Some assistant message</p>
        <AppContextMenu />
      </div>,
    );

    // No selection -> menu stays hidden
    getSelectionSpy.mockReturnValue({ toString: () => "" } as Selection);
    fireEvent.contextMenu(screen.getByText("Some assistant message"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    // With selection -> shows Copy menu
    getSelectionSpy.mockReturnValue({
      toString: () => "assistant message",
    } as Selection);
    fireEvent.contextMenu(screen.getByText("Some assistant message"));
    const copyItem = screen.getByRole("menuitem", { name: /Copy/i });
    expect(copyItem).toBeInTheDocument();
    fireEvent.click(copyItem);
    expect(writeText).toHaveBeenCalledWith("assistant message");

    getSelectionSpy.mockRestore();
  });

  it("allows the native context menu on elements with data-allow-native-context-menu and dismisses any open custom menu", () => {
    render(
      <div>
        <input aria-label="Plain input" defaultValue="abc" />
        <textarea
          aria-label="Spellcheck chat box"
          spellCheck={true}
          data-allow-native-context-menu="true"
          defaultValue="teh"
        />
        <AppContextMenu />
      </div>,
    );

    // Open custom menu on a plain input first
    fireEvent.contextMenu(screen.getByLabelText("Plain input"), {
      clientX: 20,
      clientY: 20,
    });
    expect(
      screen.getByRole("menu", { name: "Edit actions" }),
    ).toBeInTheDocument();

    // Right-clicking the spellcheck chat box leaves defaultPrevented=false and closes the custom menu
    const chatBox = screen.getByLabelText("Spellcheck chat box");
    const nativeEvt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 60,
      clientY: 60,
    });
    fireEvent(chatBox, nativeEvt);

    expect(nativeEvt.defaultPrevented).toBe(false);
    expect(
      screen.queryByRole("menu", { name: "Edit actions" }),
    ).not.toBeInTheDocument();
  });

  it("shows Copy Link and Open Link on right-clicking an external https:// hyperlink and respects browser vs local Tauri open behavior", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const getSelectionSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "" } as Selection);
    const onLinkClick = vi.fn((e: React.MouseEvent) => e.preventDefault());

    render(
      <div>
        <a href="https://example.com/docs?ref=chat#top" onClick={onLinkClick}>
          <span>Helix Docs</span>
        </a>
        <AppContextMenu />
      </div>,
    );

    // Right-click a nested element inside the anchor
    const nestedSpan = screen.getByText("Helix Docs");
    const ctxEvt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 140,
    });
    fireEvent(nestedSpan, ctxEvt);
    expect(ctxEvt.defaultPrevented).toBe(true);

    expect(
      screen.getByRole("menu", { name: "Link actions" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    expect(
      screen.getByRole("menuitem", { name: "Copy Link" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Open Link" }),
    ).toBeInTheDocument();

    // Copy Link copies URL without triggering link navigation
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link" }));
    expect(writeText).toHaveBeenCalledWith(
      "https://example.com/docs?ref=chat#top",
    );
    expect(onLinkClick).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    // Open Link in browser/remote mode uses window.open
    vi.mocked(isLocalBackend).mockReturnValue(false);
    fireEvent.contextMenu(nestedSpan, { clientX: 120, clientY: 140 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Link" }));
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com/docs?ref=chat#top",
      "_blank",
      "noopener,noreferrer",
    );
    expect(openUrl).not.toHaveBeenCalled();

    // Open Link in local Tauri mode uses openUrl
    vi.mocked(isLocalBackend).mockReturnValue(true);
    fireEvent.contextMenu(nestedSpan, { clientX: 120, clientY: 140 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Link" }));
    expect(openUrl).toHaveBeenCalledWith(
      "https://example.com/docs?ref=chat#top",
    );

    openSpy.mockRestore();
    getSelectionSpy.mockRestore();
  });

  it("copies mailto: targets and falls back to execCommand when clipboard.writeText fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard denied"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const execCommandMock = vi.fn().mockReturnValue(true);
    const originalExecCommand = document.execCommand;
    document.execCommand = execCommandMock;
    const getSelectionSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "" } as Selection);

    try {
      render(
        <div>
          <a href="mailto:support@helix.dev">Email Support</a>
          <AppContextMenu />
        </div>,
      );

      fireEvent.contextMenu(screen.getByRole("link", { name: "Email Support" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link" }));

      expect(writeText).toHaveBeenCalledWith("mailto:support@helix.dev");
      await waitFor(() => {
        expect(execCommandMock).toHaveBeenCalledWith("copy");
      });
    } finally {
      document.execCommand = originalExecCommand;
      getSelectionSpy.mockRestore();
    }
  });

  it("copies decoded paths for file:// and helix-file:// links and ignores # placeholder links", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const getSelectionSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "" } as Selection);

    render(
      <div>
        <a href="file:///C:/my%20folder/notes.md#L10-L20">Windows File</a>
        <a href="file:///home/user/my%20file.txt">Unix File</a>
        <a href="helix-file://src%2Fcomponents%2FAppContextMenu.tsx#L1-L20">
          Workspace File
        </a>
        <a href="#">Placeholder Link</a>
        <AppContextMenu />
      </div>,
    );

    // Windows file:// link
    fireEvent.contextMenu(screen.getByRole("link", { name: "Windows File" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link" }));
    expect(writeText).toHaveBeenLastCalledWith("C:/my folder/notes.md");

    // Open Link on local file:// in local Tauri mode uses openFileLink
    vi.mocked(isLocalBackend).mockReturnValue(true);
    fireEvent.contextMenu(screen.getByRole("link", { name: "Windows File" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Link" }));
    expect(openFileLink).toHaveBeenCalledWith("C:/my folder/notes.md");

    // Unix file:// link
    fireEvent.contextMenu(screen.getByRole("link", { name: "Unix File" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link" }));
    expect(writeText).toHaveBeenLastCalledWith("/home/user/my file.txt");

    // helix-file:// link
    fireEvent.contextMenu(screen.getByRole("link", { name: "Workspace File" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link" }));
    expect(writeText).toHaveBeenLastCalledWith(
      "src/components/AppContextMenu.tsx",
    );

    // Placeholder "#" link does NOT open a link menu and suppresses default menu
    const placeholder = screen.getByRole("link", { name: "Placeholder Link" });
    const placeholderEvt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 40,
      clientY: 40,
    });
    fireEvent(placeholder, placeholderEvt);
    expect(placeholderEvt.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    getSelectionSpy.mockRestore();
  });

  it("shows both Copy (selected text) and Copy Link / Open Link when right-clicking a link with active text selection", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const getSelectionSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "selected snippet" } as Selection);

    render(
      <div>
        <a href="https://github.com/timmysoft/helix-acp-harness/issues/28">
          Issue #28
        </a>
        <AppContextMenu />
      </div>,
    );

    const link = screen.getByRole("link", { name: "Issue #28" });
    fireEvent.contextMenu(link, { clientX: 5000, clientY: 5000 });

    const menu = screen.getByRole("menu", { name: "Edit actions" });
    expect(menu).toBeInTheDocument();
    // Clamped inside viewport bounds
    expect(parseInt(menu.style.left, 10)).toBeLessThanOrEqual(
      Math.max(8, window.innerWidth - 196),
    );
    expect(parseInt(menu.style.top, 10)).toBeLessThanOrEqual(
      Math.max(8, window.innerHeight - 148),
    );

    expect(screen.getByRole("separator")).toBeInTheDocument();
    const copySelected = screen.getByRole("menuitem", {
      name: /^Copy\s*(?:Ctrl\+|⌘)C$/i,
    });
    const copyLink = screen.getByRole("menuitem", { name: "Copy Link" });
    const openLink = screen.getByRole("menuitem", { name: "Open Link" });
    expect(copySelected).toBeInTheDocument();
    expect(copyLink).toBeInTheDocument();
    expect(openLink).toBeInTheDocument();

    // Clicking Copy copies the selected text
    fireEvent.click(copySelected);
    expect(writeText).toHaveBeenCalledWith("selected snippet");

    // Reopen and click Copy Link -> copies the URL
    fireEvent.contextMenu(link, { clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link" }));
    expect(writeText).toHaveBeenLastCalledWith(
      "https://github.com/timmysoft/helix-acp-harness/issues/28",
    );

    getSelectionSpy.mockRestore();
  });

  it("suppresses the default browser context menu on non-link, non-editable chrome", () => {
    const getSelectionSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "" } as Selection);

    render(
      <div>
        <div data-testid="app-chrome">Non-editable header</div>
        <AppContextMenu />
      </div>,
    );

    const chrome = screen.getByTestId("app-chrome");
    const evt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 40,
      clientY: 40,
    });
    fireEvent(chrome, evt);

    expect(evt.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    getSelectionSpy.mockRestore();
  });

  it("shows both Copy and Copy as Markdown on rendered Markdown selections, excludes code block UI chrome, and preserves plain Copy", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const md = [
      "## Summary",
      "",
      "Use **bold**, *italic*, `inlineCode`, and [Helix](https://helix.dev).",
      "",
      "> Important note",
      "",
      "- First item",
      "- Second item",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const answer = 42;",
      "```",
    ].join("\n");

    const { container } = render(
      <div>
        <MarkdownMessage content={md} />
        <AppContextMenu />
      </div>,
    );

    const mdRoot = container.querySelector('[data-markdown-root="true"]')!;
    expect(mdRoot).toBeInTheDocument();

    const range = document.createRange();
    range.selectNodeContents(mdRoot);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    const expectedPlainText = sel.toString();

    fireEvent.contextMenu(screen.getByText("Summary"), {
      clientX: 5000,
      clientY: 5000,
    });

    const menu = screen.getByRole("menu", { name: "Edit actions" });
    expect(menu).toBeInTheDocument();
    // Clamped inside viewport bounds for the two-item selection menu
    expect(parseInt(menu.style.left, 10)).toBeLessThanOrEqual(
      Math.max(8, window.innerWidth - 196),
    );
    expect(parseInt(menu.style.top, 10)).toBeLessThanOrEqual(
      Math.max(8, window.innerHeight - 96),
    );

    const copyPlainBtn = screen.getByRole("menuitem", {
      name: /^Copy\s*(?:Ctrl\+|⌘)C$/i,
    });
    const copyMdBtn = screen.getByRole("menuitem", {
      name: "Copy as Markdown",
    });
    expect(copyPlainBtn).toBeInTheDocument();
    expect(copyMdBtn).toBeInTheDocument();

    // Clear the live selection before clicking to verify it was captured on contextmenu open
    sel.removeAllRanges();

    fireEvent.click(copyMdBtn);
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedMarkdown = writeText.mock.calls[0][0] as string;
    expect(copiedMarkdown).toBe(
      [
        "## Summary",
        "",
        "Use **bold**, *italic*, `inlineCode`, and [Helix](https://helix.dev).",
        "",
        "> Important note",
        "",
        "- First item",
        "- Second item",
        "",
        "| Col A | Col B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "",
        "```ts",
        "const answer = 42;",
        "```",
      ].join("\n"),
    );
    expect(copiedMarkdown).not.toContain("Copy\n");

    // Re-select and verify standard Copy still copies plain text
    const range2 = document.createRange();
    range2.selectNodeContents(mdRoot);
    sel.removeAllRanges();
    sel.addRange(range2);

    fireEvent.contextMenu(screen.getByText("Summary"), {
      clientX: 100,
      clientY: 100,
    });
    fireEvent.click(
      screen.getByRole("menuitem", { name: /^Copy\s*(?:Ctrl\+|⌘)C$/i }),
    );
    expect(writeText).toHaveBeenLastCalledWith(expectedPlainText);

    sel.removeAllRanges();
  });

  it("defers a coarse-pointer touch context menu until touch ends and anchors it to the selection rect", () => {
    vi.useFakeTimers();
    mockCoarsePointer(true);
    mockTextSelection("Some assistant message", {
      left: 300,
      top: 200,
      right: 500,
      bottom: 240,
    });

    render(
      <div>
        <p>Assistant reply</p>
        <AppContextMenu />
      </div>,
    );

    const target = screen.getByText("Assistant reply");
    fireEvent.touchStart(target);
    const ctxEvt = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 40,
      clientY: 600,
    });
    fireEvent(target, ctxEvt);
    expect(ctxEvt.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.touchEnd(target);
    act(() => {
      vi.advanceTimersByTime(349);
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });

    const menu = screen.getByRole("menu", { name: "Edit actions" });
    // Plain selection menu is 180px wide; centered on the selection center
    // (400) gives x=310. Below selection bottom (240) + 8px gap gives y=248.
    // The original touch coordinates (40, 600) are intentionally ignored.
    expect(parseFloat(menu.style.left)).toBe(310);
    expect(parseFloat(menu.style.top)).toBe(248);
  });

  it("anchors a coarse-pointer link menu to the anchor rect when there is no selection", () => {
    vi.useFakeTimers();
    mockCoarsePointer(true);
    const selectionSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "" } as Selection);
    selectionSpies.push(selectionSpy);

    render(
      <div>
        <a href="https://example.com">Example</a>
        <AppContextMenu />
      </div>,
    );

    const link = screen.getByRole("link", { name: "Example" });
    Object.defineProperty(link, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        left: 400,
        top: 500,
        right: 600,
        bottom: 540,
        x: 400,
        y: 500,
        width: 200,
        height: 40,
        toJSON: () => ({}),
      }),
    });

    fireEvent.touchStart(link);
    fireEvent.contextMenu(link, { clientX: 12, clientY: 34 });
    fireEvent.touchEnd(link);
    act(() => {
      vi.advanceTimersByTime(350);
    });

    const menu = screen.getByRole("menu", { name: "Link actions" });
    // Link menu is 196px wide; centered on the link center (500) gives x=402.
    // Below link bottom (540) + 8px gap gives y=548.
    expect(parseFloat(menu.style.left)).toBe(402);
    expect(parseFloat(menu.style.top)).toBe(548);
  });

  it("cancels a pending coarse-pointer menu when a new touch starts before settle", () => {
    vi.useFakeTimers();
    mockCoarsePointer(true);
    mockTextSelection("Selected", {
      left: 100,
      top: 100,
      right: 200,
      bottom: 130,
    });

    render(
      <div>
        <p>Chat text</p>
        <AppContextMenu />
      </div>,
    );

    const target = screen.getByText("Chat text");
    fireEvent.touchStart(target);
    fireEvent.contextMenu(target, { clientX: 50, clientY: 50 });
    fireEvent.touchEnd(target);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    fireEvent.touchStart(target);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("restarts the coarse-pointer settle timer when selectionchange fires before it settles", () => {
    vi.useFakeTimers();
    mockCoarsePointer(true);
    mockTextSelection("Selected", {
      left: 100,
      top: 100,
      right: 200,
      bottom: 130,
    });

    render(
      <div>
        <p>Chat text</p>
        <AppContextMenu />
      </div>,
    );

    const target = screen.getByText("Chat text");
    fireEvent.touchStart(target);
    fireEvent.contextMenu(target, { clientX: 50, clientY: 50 });
    fireEvent.touchEnd(target);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    document.dispatchEvent(new Event("selectionchange"));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(
      screen.getByRole("menu", { name: "Edit actions" }),
    ).toBeInTheDocument();
  });

  it("opens immediately at the pointer position on fine pointer devices", () => {
    mockCoarsePointer(false);
    const selectionSpy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "" } as Selection);
    selectionSpies.push(selectionSpy);

    render(
      <div>
        <a href="https://example.com">Example</a>
        <AppContextMenu />
      </div>,
    );

    fireEvent.contextMenu(screen.getByRole("link", { name: "Example" }), {
      clientX: 123,
      clientY: 234,
    });
    const menu = screen.getByRole("menu", { name: "Link actions" });
    expect(parseFloat(menu.style.left)).toBe(123);
    expect(parseFloat(menu.style.top)).toBe(234);
  });

  it("dismisses an open coarse-pointer touch menu when a new touch starts outside it", () => {
    vi.useFakeTimers();
    mockCoarsePointer(true);
    mockTextSelection("Selected", {
      left: 100,
      top: 100,
      right: 200,
      bottom: 130,
    });

    render(
      <div>
        <p>Chat text</p>
        <div data-testid="outside">Outside</div>
        <AppContextMenu />
      </div>,
    );

    const target = screen.getByText("Chat text");
    fireEvent.touchStart(target);
    fireEvent.contextMenu(target, { clientX: 50, clientY: 50 });
    fireEvent.touchEnd(target);
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(
      screen.getByRole("menu", { name: "Edit actions" }),
    ).toBeInTheDocument();

    fireEvent.touchStart(screen.getByTestId("outside"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps the native context menu on coarse-pointer touch for inputs and textareas", () => {
    mockCoarsePointer(true);

    render(
      <div>
        <input aria-label="Touch input" defaultValue="hello" />
        <textarea aria-label="Touch textarea" defaultValue="world" />
        <AppContextMenu />
      </div>,
    );

    for (const label of ["Touch input", "Touch textarea"]) {
      const field = screen.getByLabelText(label);
      fireEvent.touchStart(field);
      const evt = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 30,
        clientY: 40,
      });
      fireEvent(field, evt);
      expect(evt.defaultPrevented).toBe(false);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      fireEvent.touchEnd(field);
    }
  });

  it("shows Copy as Markdown alongside link actions when right-clicking a link inside a Markdown selection", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container } = render(
      <div>
        <MarkdownMessage content="Read **bold** [Helix Docs](https://helix.dev/docs)" />
        <AppContextMenu />
      </div>,
    );

    const mdRoot = container.querySelector('[data-markdown-root="true"]')!;
    const range = document.createRange();
    range.selectNodeContents(mdRoot);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    fireEvent.contextMenu(screen.getByRole("link", { name: "Helix Docs" }), {
      clientX: 120,
      clientY: 120,
    });

    expect(
      screen.getByRole("menuitem", { name: /^Copy\s*(?:Ctrl\+|⌘)C$/i }),
    ).toBeInTheDocument();
    const copyMdBtn = screen.getByRole("menuitem", {
      name: "Copy as Markdown",
    });
    expect(copyMdBtn).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Copy Link" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Open Link" }),
    ).toBeInTheDocument();

    fireEvent.click(copyMdBtn);
    expect(writeText).toHaveBeenCalledWith(
      "Read **bold** [Helix Docs](https://helix.dev/docs)",
    );

    sel.removeAllRanges();
  });
});

describe("AppContextMenu touch helpers", () => {
  it("detects coarse pointer media queries and tolerates missing matchMedia", () => {
    mockCoarsePointer(true);
    expect(isCoarsePointerDevice()).toBe(true);

    mockCoarsePointer(false);
    expect(isCoarsePointerDevice()).toBe(false);

    Reflect.deleteProperty(window, "matchMedia");
    expect(isCoarsePointerDevice()).toBe(false);
  });

  it("places touch menus below the anchor rect when they fit and centers horizontally", () => {
    expect(
      computeTouchMenuPosition(
        { left: 400, top: 300, right: 600, bottom: 340 },
        180,
        60,
        1000,
        800,
      ),
    ).toEqual({ x: 410, y: 348 });
  });

  it("flips touch menus above the anchor rect when there is not enough room below", () => {
    expect(
      computeTouchMenuPosition(
        { left: 400, top: 700, right: 600, bottom: 740 },
        180,
        60,
        1000,
        800,
      ),
    ).toEqual({ x: 410, y: 632 });
  });

  it("clamps touch menus within the viewport margin horizontally and vertically", () => {
    expect(
      computeTouchMenuPosition(
        { left: 0, top: 100, right: 40, bottom: 130 },
        196,
        96,
        1000,
        800,
      ),
    ).toEqual({ x: 8, y: 138 });

    expect(
      computeTouchMenuPosition(
        { left: 960, top: 100, right: 1000, bottom: 130 },
        196,
        96,
        1000,
        800,
      ),
    ).toEqual({ x: 796, y: 138 });

    expect(
      computeTouchMenuPosition(
        { left: 300, top: 120, right: 500, bottom: 150 },
        180,
        184,
        1000,
        200,
      ),
    ).toEqual({ x: 310, y: 8 });
  });
});
