import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  downloadSessionWorkspaceFile,
  openFileLink,
  readSessionWorkspaceFile,
  revealSessionWorkspaceFile,
} from "../api";
import { applyThemeToDocument, DEFAULT_APPEARANCE } from "../themes";
import { clearLatexCacheForTest } from "../utils/katexRenderer";
import { clearMermaidCacheForTest } from "../utils/mermaidRenderer";
import MarkdownMessage, {
  fileUrlToPath,
  preserveSoftLineBreaks,
} from "./MarkdownMessage";

const mermaidMocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock("mermaid", () => ({
  default: {
    initialize: mermaidMocks.initialize,
    render: mermaidMocks.render,
  },
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

vi.mock("../api", () => ({
  openFileLink: vi.fn(),
  readSessionWorkspaceFile: vi.fn(),
  revealSessionWorkspaceFile: vi.fn(),
  downloadSessionWorkspaceFile: vi.fn(),
  readSessionWorkspaceFileForDownload: vi.fn(),
  openFileInDefaultApp: vi.fn(),
}));

vi.mock("../backend", () => ({
  isLocalBackend: () => true,
}));

describe("MarkdownMessage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearMermaidCacheForTest();
    clearLatexCacheForTest();
    mermaidMocks.render.mockResolvedValue({
      svg: '<svg data-testid="mock-mermaid-svg" viewBox="0 0 100 50"><g><text>A to B</text></g></svg>',
    });
    vi.mocked(openUrl).mockResolvedValue(undefined);
    vi.mocked(openFileLink).mockResolvedValue(undefined);
    vi.mocked(revealSessionWorkspaceFile).mockResolvedValue(undefined);
    vi.mocked(downloadSessionWorkspaceFile).mockResolvedValue({
      savedPath: "C:\\Users\\test\\Downloads\\service.rs",
      fileName: "service.rs",
      sizeBytes: 128,
    });
  });

  it("parses file:// URLs into local paths", () => {
    expect(
      fileUrlToPath("file:///C:/temp/live-kill/Protocol-Kill-Switch.exe"),
    ).toBe("C:/temp/live-kill/Protocol-Kill-Switch.exe");
    expect(
      fileUrlToPath("file:///C:/my%20folder/notes.md#L10-L20"),
    ).toBe("C:/my folder/notes.md");
    expect(fileUrlToPath("https://example.com")).toBeNull();
  });

  it("renders GFM tables, bold text, inline code, code blocks, lists, and handles link clicks without navigating", async () => {
    const user = userEvent.setup();
    const md = [
      "Here are the **files** in `C:\\temp`:",
      "",
      "| File | Size |",
      "| :--- | ---: |",
      "| [Protocol-Kill-Switch.exe](file:///C:/temp/live-kill/Protocol-Kill-Switch.exe) | 1.00 GB |",
      "| [app.exe](https://example.com/app) | 10 MB |",
      "",
      "- Item one",
      "- Item two",
      "",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");

    const { container } = render(<MarkdownMessage content={md} />);

    expect(screen.getByText("files").tagName).toBe("STRONG");
    expect(screen.getByText("C:\\temp").tagName).toBe("CODE");
    expect(container.querySelector("table")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "File" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Size" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "10 MB" })).toBeInTheDocument();

    await user.click(
      screen.getByRole("link", { name: "Protocol-Kill-Switch.exe" }),
    );
    expect(openFileLink).toHaveBeenCalledWith(
      "C:/temp/live-kill/Protocol-Kill-Switch.exe",
    );

    await user.click(screen.getByRole("link", { name: "app.exe" }));
    expect(openUrl).toHaveBeenCalledWith("https://example.com/app");

    expect(screen.getByText("Item one")).toBeInTheDocument();
    expect(screen.getByText("const x = 1;")).toBeInTheDocument();
  });

  it("auto-sizes markdown table columns without mid-token breaks and uses semantic dividers", () => {
    const md = [
      "| # | Title | Labels | Code |",
      "| :--- | :--- | ---: | :--- |",
      "| #455 | Markdown tables in chat render cramped and squeeze columns into tall rows | bug, enhancement | `MarkdownMessage.tsx` |",
      "| #456 | Another issue title | fix | `table` |",
    ].join("\n");

    const { container } = render(<MarkdownMessage content={md} />);

    const scroll = screen.getByTestId("markdown-table-scroll");
    expect(scroll).toHaveClass("overflow-x-auto");
    expect(scroll).toHaveAttribute("data-table-wrap", "true");
    expect(scroll).toHaveAttribute("role", "region");
    expect(scroll).toHaveAttribute("aria-label", "Scrollable table");
    expect(scroll).toHaveAttribute("tabindex", "0");

    const table = screen.getByRole("table");
    expect(table).toHaveClass("w-auto", "min-w-full");
    expect(table).not.toHaveClass("w-full");

    const tbody = container.querySelector("tbody");
    expect(tbody).toHaveClass("divide-y", "divide-border");
    expect(tbody?.className).not.toContain("divide-neutral-200");
    expect(tbody?.className).not.toContain("dark:");

    const idCell = screen.getByRole("cell", { name: "#455" });
    expect(idCell).toHaveClass("whitespace-nowrap", "[overflow-wrap:normal]");
    expect(idCell).not.toHaveClass("[overflow-wrap:anywhere]");

    // Short comma-separated values stay on one line in wrap mode.
    const labelsCell = screen.getByRole("cell", { name: "bug, enhancement" });
    expect(labelsCell).toHaveClass("whitespace-nowrap");

    // Long text columns wrap at word boundaries instead of breaking mid-token.
    const titleCell = screen.getByRole("cell", {
      name: /Markdown tables in chat render cramped/,
    });
    expect(titleCell).toHaveClass("whitespace-normal", "break-words");

    const codeCell = screen.getByRole("cell", { name: "MarkdownMessage.tsx" });
    const code = codeCell.querySelector("code");
    expect(code).toBeInTheDocument();
    expect(code).not.toHaveClass("[overflow-wrap:anywhere]");

    // GFM alignment survives the table cell overrides.
    expect(screen.getByRole("columnheader", { name: "Title" })).toHaveStyle({
      textAlign: "left",
    });
    expect(screen.getByRole("columnheader", { name: "Labels" })).toHaveStyle({
      textAlign: "right",
    });
    expect(labelsCell).toHaveStyle({ textAlign: "right" });
  });

  it("toggles inline table wrap mode between wrapping and natural-width horizontal scroll", async () => {
    const user = userEvent.setup();
    const md = [
      "| # | Title |",
      "| --- | --- |",
      "| #455 | A long table title that should wrap when wrap mode is enabled |",
    ].join("\n");
    render(<MarkdownMessage content={md} />);

    const scroll = screen.getByTestId("markdown-table-scroll");
    const table = screen.getByRole("table");
    const wrapButton = screen.getByRole("button", { name: "Wrap" });
    const noWrapButton = screen.getByRole("button", { name: "No wrap" });

    expect(wrapButton).toHaveAttribute("aria-pressed", "true");
    expect(noWrapButton).toHaveAttribute("aria-pressed", "false");
    expect(table).toHaveClass("w-auto", "min-w-full");
    expect(
      screen.getByRole("cell", { name: /A long table title/ }),
    ).toHaveClass("whitespace-normal");

    await user.click(noWrapButton);

    expect(scroll).toHaveAttribute("data-table-wrap", "false");
    expect(table).toHaveClass("w-max", "min-w-full");
    expect(noWrapButton).toHaveAttribute("aria-pressed", "true");
    expect(wrapButton).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByRole("cell", { name: /A long table title/ }),
    ).toHaveClass("whitespace-nowrap");
    expect(screen.getByRole("cell", { name: "#455" })).toHaveClass(
      "whitespace-nowrap",
    );

    await user.click(wrapButton);

    expect(scroll).toHaveAttribute("data-table-wrap", "true");
    expect(table).toHaveClass("w-auto", "min-w-full");
    expect(
      screen.getByRole("cell", { name: /A long table title/ }),
    ).toHaveClass("whitespace-normal");
  });

  it("opens an expanded table modal with wrap toggle, keyboard/backdrop/close dismissal, and focus restore", async () => {
    const user = userEvent.setup();
    const md = [
      "| # | Title |",
      "| --- | --- |",
      "| #455 | A very long table title that should wrap inline and in the expanded modal |",
    ].join("\n");
    render(<MarkdownMessage content={md} />);

    const expandButton = screen.getByRole("button", { name: "Expand table" });
    expandButton.focus();
    await user.keyboard("{Enter}");

    let dialog = screen.getByRole("dialog", { name: "Table" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByRole("heading", { name: "Table" })).toBeInTheDocument();
    const modalScroll = screen.getByTestId("markdown-table-modal-scroll");
    expect(modalScroll).toHaveClass("overflow-x-auto");
    const modalTable = within(dialog).getByRole("table");
    expect(modalTable).toHaveClass("text-sm", "w-auto", "min-w-full");
    expect(
      within(screen.getByTestId("markdown-table-scroll")).getByRole("table"),
    ).toHaveClass("text-xs");

    const closeButton = within(dialog).getByRole("button", {
      name: "Close table",
    });
    expect(closeButton).toHaveFocus();

    // Wrap mode syncs between the expanded modal and the inline table.
    await user.click(within(dialog).getByRole("button", { name: "No wrap" }));
    expect(modalScroll).toHaveAttribute("data-table-wrap", "false");
    expect(screen.getByTestId("markdown-table-scroll")).toHaveAttribute(
      "data-table-wrap",
      "false",
    );
    expect(modalTable).toHaveClass("w-max", "min-w-full");
    expect(within(dialog).getByRole("button", { name: "No wrap" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      within(dialog).getByRole("cell", { name: /A very long table title/ }),
    ).toHaveClass("whitespace-nowrap");

    await user.click(closeButton);
    expect(screen.queryByRole("dialog", { name: "Table" })).not.toBeInTheDocument();
    await waitFor(() => expect(expandButton).toHaveFocus());

    // Reopening keeps the chosen wrap state.
    await user.click(expandButton);
    dialog = screen.getByRole("dialog", { name: "Table" });
    expect(within(dialog).getByRole("button", { name: "No wrap" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Table" })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(expandButton).toHaveFocus());

    // Reopen, verify inner clicks do not dismiss, then close via backdrop click.
    await user.click(expandButton);
    dialog = screen.getByRole("dialog", { name: "Table" });
    fireEvent.click(within(dialog).getByRole("heading", { name: "Table" }));
    expect(screen.getByRole("dialog", { name: "Table" })).toBeInTheDocument();
    fireEvent.click(dialog);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Table" })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(expandButton).toHaveFocus());
  });

  it("copies code block text when Copy code is clicked", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(<MarkdownMessage content={"```ts\nconst x = 42;\n```"} />);

    await user.click(screen.getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledWith("const x = 42;\n");
  });

  it("keeps paragraph DOM nodes mounted across re-renders", () => {
    const { rerender } = render(<MarkdownMessage content="First paragraph" />);
    const pBefore = screen.getByText("First paragraph");

    rerender(<MarkdownMessage content="First paragraph" />);
    expect(pBefore.isConnected).toBe(true);
    expect(screen.getByText("First paragraph")).toBe(pBefore);

    rerender(<MarkdownMessage content="First paragraph updated" />);
    expect(pBefore.isConnected).toBe(true);
    expect(screen.getByText("First paragraph updated")).toBe(pBefore);
  });

  it("opens file:// links, known deliverable inline code, and workspace file paths via onOpenFile", async () => {
    const user = userEvent.setup();
    const onOpenFile = vi.fn();

    render(
      <MarkdownMessage
        onOpenFile={onOpenFile}
        knownFiles={[
          {
            name: "T2-helix-inventory.md",
            path: "C:\\temp\\helix-teamwork\\run-1\\T2-helix-inventory.md",
          },
        ]}
        content={
          "See [Report](file:///C:/temp/report.md), `T2-helix-inventory.md`, `src/types.ts:42`, and `useState`."
        }
      />,
    );

    await user.click(screen.getByRole("link", { name: "Report" }));
    expect(onOpenFile).toHaveBeenCalledWith("C:/temp/report.md");

    await user.click(
      screen.getByRole("button", { name: "T2-helix-inventory.md" }),
    );
    expect(onOpenFile).toHaveBeenCalledWith(
      "C:\\temp\\helix-teamwork\\run-1\\T2-helix-inventory.md",
    );

    await user.click(screen.getByRole("button", { name: "src/types.ts:42" }));
    expect(onOpenFile).toHaveBeenCalledWith("src/types.ts", { startLine: 42 });

    // Non-file inline code remains a plain <code> element, not a button
    expect(
      screen.queryByRole("button", { name: "useState" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("useState").tagName).toBe("CODE");
  });

  it("linkifies contextual filenames and line ranges like (SubagentPanel.tsx) and (L172-L507)", async () => {
    const user = userEvent.setup();
    const onOpenFile = vi.fn();

    render(
      <MarkdownMessage
        onOpenFile={onOpenFile}
        content="Frontend Auditor — Supported Subagent Sources (SubagentPanel.tsx): Parsed via parseSubagentRunsFromToolCall (L172-L507) with backfill (L593-L624)."
      />,
    );

    await user.click(screen.getByRole("link", { name: "SubagentPanel.tsx" }));
    expect(onOpenFile).toHaveBeenCalledWith("SubagentPanel.tsx");

    await user.click(screen.getByRole("link", { name: "L172-L507" }));
    expect(onOpenFile).toHaveBeenCalledWith("SubagentPanel.tsx", {
      startLine: 172,
      endLine: 507,
    });

    await user.click(screen.getByRole("link", { name: "L593-L624" }));
    expect(onOpenFile).toHaveBeenCalledWith("SubagentPanel.tsx", {
      startLine: 593,
      endLine: 624,
    });
  });

  it("opens custom right-click menu on markdown file links and inline code file references", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const onOpenFile = vi.fn();

    render(
      <MarkdownMessage
        sessionId="sess-1"
        onOpenFile={onOpenFile}
        content={
          "See [service.rs](file:///C:/dev/helix-acp/crates/helix-core/src/service.rs#L10-L20) and `src/App.tsx`."
        }
      />,
    );

    // 1) Right-click file:// link -> Show in File Explorer & Download File
    const link = screen.getByRole("link", { name: "service.rs" });
    fireEvent.contextMenu(link, { clientX: 60, clientY: 60 });
    expect(
      screen.getByRole("menu", { name: "Markdown file link actions" }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Show in File Explorer" }),
    );
    expect(revealSessionWorkspaceFile).toHaveBeenCalledWith(
      "sess-1",
      "C:/dev/helix-acp/crates/helix-core/src/service.rs",
    );

    fireEvent.contextMenu(link, { clientX: 60, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Download File" }));
    await waitFor(() => {
      expect(downloadSessionWorkspaceFile).toHaveBeenCalledWith(
        "sess-1",
        "C:/dev/helix-acp/crates/helix-core/src/service.rs",
      );
    });

    // 2) Right-click inline code file button -> Open in Files & Copy Path
    const codeBtn = screen.getByRole("button", { name: /src\/App\.tsx/i });
    fireEvent.contextMenu(codeBtn, { clientX: 90, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in Files" }));
    expect(onOpenFile).toHaveBeenCalledWith("src/App.tsx", undefined);

    fireEvent.contextMenu(codeBtn, { clientX: 90, clientY: 90 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Path" }));
    expect(writeText).toHaveBeenCalledWith("src/App.tsx");
  });

  it("loads local file:// markdown images inline via readSessionWorkspaceFile and opens them on click", async () => {
    const user = userEvent.setup();
    const onOpenFile = vi.fn();
    vi.mocked(readSessionWorkspaceFile).mockResolvedValueOnce({
      path: "C:/Users/justi/cursor.jpg",
      relativePath: "cursor.jpg",
      content: "",
      sizeBytes: 1234,
      truncated: false,
      isBinary: true,
      language: "image",
      imageDataUrl: "data:image/jpeg;base64,ZmFrZQ==",
    });

    render(
      <MarkdownMessage
        sessionId="sess-img"
        onOpenFile={onOpenFile}
        content="![Helix Cursor Styles](file:///C:/Users/justi/cursor.jpg)"
      />,
    );

    const img = await screen.findByRole("img", { name: "Helix Cursor Styles" });
    expect(img).toHaveAttribute("src", "data:image/jpeg;base64,ZmFrZQ==");
    expect(readSessionWorkspaceFile).toHaveBeenCalledWith(
      "sess-img",
      "C:/Users/justi/cursor.jpg",
    );

    await user.click(img);
    expect(onOpenFile).toHaveBeenCalledWith("C:/Users/justi/cursor.jpg");
  });

  it("renders inline image previews in a collapsible section with a keyboard-accessible toggle", async () => {
    const user = userEvent.setup();
    vi.mocked(readSessionWorkspaceFile).mockResolvedValueOnce({
      path: "C:/Users/justi/.copilot/session-state/abc/images/image-110e27b9825125a4.png",
      relativePath: "image-110e27b9825125a4.png",
      content: "",
      sizeBytes: 2048,
      truncated: false,
      isBinary: true,
      language: "image",
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    render(
      <MarkdownMessage
        sessionId="sess-img-toggle"
        content="![Christmas dogs](file:///C:/Users/justi/.copilot/session-state/abc/images/image-110e27b9825125a4.png)"
      />,
    );

    const img = await screen.findByRole("img", { name: "Christmas dogs" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,iVBORw0KGgo=");
    expect(img.parentElement).toHaveClass("flex", "justify-center");
    expect(img).toHaveClass("mx-auto");
    const toggle = screen.getByRole("button", {
      name: "Collapse image preview",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("img", { name: "Christmas dogs" }),
    ).not.toBeInTheDocument();

    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("img", { name: "Christmas dogs" }),
    ).toBeInTheDocument();
  });

  it("pins the first table column for horizontal scrolling and caps wrap-mode column width", () => {
    const md = [
      "| Service | Owner | Runbook |",
      "| --- | --- | --- |",
      "| helix-api-gateway-edge | Platform Core Team | docs/runbooks/api-gateway.md with a long description that must wrap inside a capped column width |",
    ].join("\n");

    render(<MarkdownMessage content={md} />);

    const headers = screen.getAllByRole("columnheader");
    // Tailwind first: variants only apply to :first-child cells at runtime.
    expect(headers[0]).toHaveClass(
      "first:sticky",
      "first:bg-muted",
      "first:border-r",
    );
    expect(headers[1]).toHaveClass("first:sticky", "first:bg-muted");

    const rows = screen.getAllByRole("row");
    const cells = within(rows[1]).getAllByRole("cell");
    expect(cells[0]).toHaveClass(
      "first:sticky",
      "first:bg-card",
      "first:border-r",
    );
    expect(cells[1]).toHaveClass("first:sticky", "first:bg-card");
    expect(cells[2].firstElementChild?.className).toContain("max-w-[200px]");
  });

  it("surfaces the real read error when an inline local image cannot be loaded", async () => {
    vi.mocked(readSessionWorkspaceFile).mockRejectedValueOnce(
      new Error(
        "Failed to open 'C:/Users/justi/missing.png': No such file or directory (os error 2)",
      ),
    );

    render(
      <MarkdownMessage
        sessionId="sess-img-error"
        content="![Missing](file:///C:/Users/justi/missing.png)"
      />,
    );

    expect(
      await screen.findByText(
        /Couldn't load image: Failed to open 'C:\/Users\/justi\/missing\.png': No such file or directory/,
      ),
    ).toBeInTheDocument();
  });

  it("opens custom right-click menu on inline markdown images with Copy Image", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText },
    });
    class MockClipboardItem {
      items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }
    vi.stubGlobal("ClipboardItem", MockClipboardItem);

    vi.mocked(readSessionWorkspaceFile).mockResolvedValueOnce({
      path: "C:/Users/justi/greenhouse.png",
      relativePath: "greenhouse.png",
      content: "",
      sizeBytes: 2048,
      truncated: false,
      isBinary: true,
      language: "image",
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    const onOpenFile = vi.fn();
    try {
      render(
        <MarkdownMessage
          sessionId="sess-img-ctx"
          onOpenFile={onOpenFile}
          content="![Greenhouse](file:///C:/Users/justi/greenhouse.png)"
        />,
      );

      const img = await screen.findByRole("img", { name: "Greenhouse" });
      fireEvent.contextMenu(img, { clientX: 80, clientY: 80 });

      const copyImgItem = screen.getByRole("menuitem", { name: "Copy Image" });
      expect(copyImgItem).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Open in Files" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Download File" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Show in File Explorer" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("menuitem", { name: "Copy Path" }),
      ).toBeInTheDocument();

      fireEvent.click(copyImgItem);
      await waitFor(() => {
        expect(write).toHaveBeenCalledTimes(1);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes Devin Cloud attachment URLs and ATTACHMENT markers through authenticated workspace file handlers", async () => {
    const user = userEvent.setup();
    const devinUrl =
      "https://app.devin.ai/attachments/64a351c6-c235-4ab8-b373-4114cecfa7e5/image.png";
    vi.mocked(readSessionWorkspaceFile).mockResolvedValue({
      path: devinUrl,
      relativePath: "image.png",
      content: "",
      sizeBytes: 84,
      truncated: false,
      isBinary: true,
      language: "text",
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    const onOpenFile = vi.fn();
    render(
      <MarkdownMessage
        sessionId="sess-devin-1"
        onOpenFile={onOpenFile}
        content={[
          `Check this: ATTACHMENT:"${devinUrl}"`,
          "",
          `![Devin Screenshot](${devinUrl})`,
        ].join("\n")}
      />,
    );

    const img = await screen.findByRole("img", { name: "Devin Screenshot" });
    expect(img).toHaveAttribute("src", "data:image/png;base64,iVBORw0KGgo=");
    expect(readSessionWorkspaceFile).toHaveBeenCalledWith(
      "sess-devin-1",
      devinUrl,
    );

    const link = screen.getByRole("link", { name: "image.png" });
    await user.click(link);
    expect(onOpenFile).toHaveBeenCalledWith(devinUrl);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("applies overflow-wrap:anywhere to long unbroken URLs and inline code", () => {
    const longUrl =
      "https://timmysoft.visualstudio.com/DefaultCollection/Test%20Helix%20Integrations/_git/Test%20Helix%20Integrations";
    const { container } = render(
      <MarkdownMessage content={`Clone ${longUrl} or \`${longUrl}\``} />,
    );

    expect(container.firstElementChild).toHaveClass(
      "break-words",
      "[overflow-wrap:anywhere]",
      "min-w-0",
    );
    const link = screen.getByRole("link", { name: longUrl });
    expect(link).toHaveClass("break-words", "[overflow-wrap:anywhere]");

    const code = screen.getByText(longUrl, { selector: "code" });
    expect(code).toHaveClass("break-words", "[overflow-wrap:anywhere]");
  });

  it("renders valid mermaid code blocks as interactive SVG with source toggle, copy, and zoom modal", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(
      <MarkdownMessage
        content={"```mermaid\ngraph TD\n  A[Start] --> B[End]\n```"}
      />,
    );

    const svgContainer = await screen.findByTestId("mermaid-diagram-svg");
    expect(svgContainer.querySelector("svg")).toBeInTheDocument();
    expect(mermaidMocks.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        securityLevel: "strict",
        theme: "base",
      }),
    );

    // Toggle to source view and back to diagram view
    await user.click(screen.getByRole("button", { name: "Show source" }));
    expect(screen.getByTestId("mermaid-source-code")).toHaveTextContent(
      "graph TD",
    );
    await user.click(screen.getByRole("button", { name: "Show diagram" }));
    expect(screen.getByTestId("mermaid-diagram-svg")).toBeInTheDocument();

    // Copy raw Mermaid source
    await user.click(screen.getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledWith("graph TD\n  A[Start] --> B[End]");

    // Open zoom modal, zoom in, reset, and close with Escape
    await user.click(screen.getByRole("button", { name: "Expand diagram" }));
    expect(
      screen.getByRole("dialog", { name: "Mermaid diagram preview" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("mermaid-zoom-level")).toHaveTextContent("100%");
    const zoomCanvas = screen.getByTestId("mermaid-zoom-canvas");
    expect(zoomCanvas).toHaveClass("origin-top", "mx-auto", "shrink-0");
    expect(zoomCanvas).not.toHaveClass("inline-block", "justify-center");

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByTestId("mermaid-zoom-level")).toHaveTextContent("125%");
    expect(zoomCanvas).toHaveClass("origin-top-left");
    expect(zoomCanvas).not.toHaveClass("origin-top");

    await user.click(screen.getByRole("button", { name: "Reset zoom" }));
    expect(screen.getByTestId("mermaid-zoom-level")).toHaveTextContent("100%");
    expect(zoomCanvas).toHaveClass("origin-top");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Mermaid diagram preview" }),
    ).not.toBeInTheDocument();
  });

  it("falls back gracefully to raw code on invalid mermaid syntax", async () => {
    mermaidMocks.render.mockRejectedValueOnce(new Error("Parse error on line 2"));

    render(
      <MarkdownMessage content={"```mermaid\ngraph INVALID\n  ???\n```"} />,
    );

    const errBanner = await screen.findByTestId("mermaid-error-banner");
    expect(errBanner).toHaveTextContent("Parse error on line 2");
    expect(screen.getByTestId("mermaid-source-code")).toHaveTextContent(
      "graph INVALID",
    );
    expect(screen.queryByTestId("mermaid-diagram-svg")).not.toBeInTheDocument();
  });

  it("keeps streaming or unclosed mermaid blocks as raw code until complete", async () => {
    const partial = "```mermaid\ngraph TD\n  A -->";
    const { rerender } = render(
      <MarkdownMessage content={partial} isStreaming={true} />,
    );

    expect(await screen.findByTestId("mermaid-source-code")).toHaveTextContent(
      "graph TD",
    );
    expect(screen.getByText("Streaming…")).toBeInTheDocument();
    expect(mermaidMocks.render).not.toHaveBeenCalled();

    // Unclosed fence without isStreaming prop also stays in fallback mode
    rerender(<MarkdownMessage content={partial} isStreaming={false} />);
    expect(screen.getByTestId("mermaid-source-code")).toBeInTheDocument();
    expect(mermaidMocks.render).not.toHaveBeenCalled();

    // Once fence closes and streaming completes, diagram renders
    rerender(
      <MarkdownMessage
        content={"```mermaid\ngraph TD\n  A --> B\n```"}
        isStreaming={false}
      />,
    );
    expect(await screen.findByTestId("mermaid-diagram-svg")).toBeInTheDocument();
    expect(mermaidMocks.render).toHaveBeenCalledTimes(1);
  });

  it("re-renders mermaid diagrams when Helix theme changes", async () => {
    applyThemeToDocument({
      ...DEFAULT_APPEARANCE,
      colorMode: "dark",
      darkPreset: "tron-grid",
    });

    render(<MarkdownMessage content={"```mermaid\ngraph LR\n  A --> B\n```"} />);
    await screen.findByTestId("mermaid-diagram-svg");
    const callsBefore = mermaidMocks.render.mock.calls.length;

    applyThemeToDocument({
      ...DEFAULT_APPEARANCE,
      colorMode: "light",
      lightPreset: "helix-paper",
    });

    await waitFor(() => {
      expect(mermaidMocks.render.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });

  it("renders inline and block LaTeX math via KaTeX without breaking currency or $skill tokens", async () => {
    const md = [
      "Inline math $E = mc^2$ and subscript $x_1 + x_2 = y$.",
      "",
      "$$",
      "\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}",
      "$$",
      "",
      "Currency: costs $100 (between $100 and $200).",
      "",
      "Skills: run $git-commit and $code-review.",
    ].join("\n");

    const { container } = render(<MarkdownMessage content={md} />);

    const inlineNodes = await screen.findAllByTestId("katex-inline");
    expect(inlineNodes).toHaveLength(2);
    expect(inlineNodes[0].querySelector(".katex")).toBeInTheDocument();
    expect(inlineNodes[1].querySelector(".katex")).toBeInTheDocument();
    expect(inlineNodes[0]).toHaveClass("helix-math-inline");
    expect(inlineNodes[0]).not.toHaveClass("inline-block", "overflow-x-auto");

    const blockNode = await screen.findByTestId("katex-block");
    expect(blockNode.querySelector(".katex-display")).toBeInTheDocument();
    expect(blockNode).toHaveClass("overflow-x-auto", "overflow-y-hidden");

    // Currency and $skill text remain untouched plain text
    expect(
      screen.getByText("Currency: costs $100 (between $100 and $200)."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Skills: run $git-commit and $code-review."),
    ).toBeInTheDocument();

    // Only the 3 real math expressions rendered KaTeX
    expect(container.querySelectorAll(".katex").length).toBe(3);
  });

  it("preserveSoftLineBreaks converts single prose newlines into hard breaks without mangling blocks", () => {
    const input = [
      "First line of prose",
      "Second line of prose",
      "",
      "- Bullet one",
      "- Bullet two",
      "",
      "1. Numbered one",
      "2. Numbered two",
      "",
      "```ts",
      "const a = 1;",
      "const b = 2;",
      "```",
    ].join("\n");

    const result = preserveSoftLineBreaks(input);
    expect(result).toContain("First line of prose  \nSecond line of prose");
    expect(result).toContain("- Bullet one\n- Bullet two");
    expect(result).toContain("1. Numbered one\n2. Numbered two");
    expect(result).toContain("```ts\nconst a = 1;\nconst b = 2;\n```");
  });

  it("renders compact and inline variants cleanly and stops link propagation when stopLinkPropagation is set", async () => {
    const user = userEvent.setup();
    const onParentClick = vi.fn();
    const onParentKeyDown = vi.fn();
    const onOpenFile = vi.fn();

    const compactMd = [
      "Choose **bold**, *italic*, and `inline_code`.",
      "Soft newline preserved.",
      "",
      "Second paragraph with [Docs](https://example.com/docs).",
      "",
      "- Bullet item",
      "",
      "1. First step",
    ].join("\n");

    const { container: compactContainer } = render(
      <MarkdownMessage
        content={compactMd}
        variant="compact"
        preserveLineBreaks
      />,
    );

    expect(compactContainer.firstElementChild).toHaveClass("space-y-1.5");
    expect(screen.getByText("bold").tagName).toBe("STRONG");
    expect(screen.getByText("italic").tagName).toBe("EM");
    expect(screen.getByText("inline_code").tagName).toBe("CODE");
    expect(compactContainer.querySelector("br")).toBeInTheDocument();
    expect(compactContainer.querySelectorAll("p").length).toBeGreaterThanOrEqual(2);
    expect(compactContainer.querySelector("ul li")).toHaveTextContent("Bullet item");
    expect(compactContainer.querySelector("ol li")).toHaveTextContent("First step");

    const { container: inlineContainer } = render(
      <div onClick={onParentClick} onKeyDown={onParentKeyDown}>
        <MarkdownMessage
          content="Use **fast** *mode* (`src/App.tsx`) — see [Spec](https://example.com/spec)"
          variant="inline"
          stopLinkPropagation
          onOpenFile={onOpenFile}
        />
      </div>,
    );

    const inlineRoot = inlineContainer.querySelector('[data-markdown-root="true"]');
    expect(inlineRoot?.tagName).toBe("SPAN");
    expect(inlineRoot?.querySelector("p")).toBeNull();
    expect(screen.getByText("fast").tagName).toBe("STRONG");
    expect(screen.getByText("mode").tagName).toBe("EM");

    const specLink = screen.getByRole("link", { name: "Spec" });
    await user.click(specLink);
    expect(openUrl).toHaveBeenCalledWith("https://example.com/spec");
    expect(onParentClick).not.toHaveBeenCalled();

    fireEvent.keyDown(specLink, { key: "Enter" });
    expect(onParentKeyDown).not.toHaveBeenCalled();

    const fileBtn = screen.getByRole("button", { name: /src\/App\.tsx/i });
    await user.click(fileBtn);
    expect(onOpenFile).toHaveBeenCalledWith("src/App.tsx");
    expect(onParentClick).not.toHaveBeenCalled();
  });
});
