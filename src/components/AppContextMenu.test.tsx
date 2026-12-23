import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { openFileLink } from "../api";
import { isLocalBackend } from "../backend";
import AppContextMenu from "./AppContextMenu";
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
