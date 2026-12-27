import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import WorkspaceFilesView from "./WorkspaceFilesView";
import FileDownloadsTray from "./FileDownloadsTray";
import { clearFileDownloadsForTest } from "../utils/fileDownloads";
import * as api from "../api";
import * as backend from "../backend";

vi.mock("../utils/mermaidRenderer", () => ({
  getUnclosedMermaidSource: () => null,
  getCachedMermaidSvg: () => null,
  renderMermaidDiagram: vi.fn().mockResolvedValue("<svg></svg>"),
  clearMermaidCacheForTest: vi.fn(),
}));

vi.mock("../utils/katexRenderer", () => ({
  getCachedLatexHtml: () => null,
  renderLatexToHtml: vi.fn().mockResolvedValue("<span>math</span>"),
  clearKatexCacheForTest: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isLocalBackend: vi.fn(() => false),
    isTauriEnv: vi.fn(() => false),
  };
});

vi.mock("../api", () => ({
  listSessionRemoteDirectory: vi.fn().mockResolvedValue({
    path: "/home/justim",
    parentPath: "/home",
    defaultPath: "/home/justim",
    entries: [
      { name: ".hermes", path: "/home/justim/.hermes", isDirectory: true },
      { name: "notes.txt", path: "/home/justim/notes.txt", isDirectory: false },
    ],
  }),
  listSessionWorkspaceDirectory: vi.fn(async (_sid: string, path?: string | null) => {
    if (!path) {
      return [
        { name: "data", path: "data", isDir: true, isSymlink: false, isIgnored: false },
        { name: "src", path: "src", isDir: true, isSymlink: false, isIgnored: false },
        { name: "config.json", path: "config.json", isDir: false, isSymlink: false, isIgnored: false },
        { name: "README.md", path: "README.md", isDir: false, isSymlink: false, isIgnored: false },
      ];
    }
    if (path === "src") {
      return [
        { name: "timer", path: "src/timer", isDir: true, isSymlink: false, isIgnored: false },
        { name: "main.ts", path: "src/main.ts", isDir: false, isSymlink: false, isIgnored: false },
      ];
    }
    if (path === "src/timer") {
      return [
        { name: "controller.ts", path: "src/timer/controller.ts", isDir: false, isSymlink: false, isIgnored: false },
      ];
    }
    if (path === "data") {
      return [
        { name: "stats.csv", path: "data/stats.csv", isDir: false, isSymlink: false, isIgnored: false },
      ];
    }
    return [];
  }),
  listSessionWorkspaceFiles: vi.fn(async (_sid: string, query?: string) => {
    const all = [
      "README.md",
      "src/main.ts",
      "src/timer/controller.ts",
      "data/stats.csv",
      "config.json",
    ];
    const q = query?.trim().toLowerCase();
    return q ? all.filter((p) => p.toLowerCase().includes(q)) : all;
  }),
  readSessionWorkspaceFile: vi.fn(async (_sid: string, path: string) => {
    if (path.endsWith("README.md")) {
      return {
        path: `C:/dev/proj/${path}`,
        relativePath: "README.md",
        content: "# Neon Pomodoro\n\nFocus timer app.",
        sizeBytes: 34,
        truncated: false,
        isBinary: false,
        language: "markdown",
      };
    }
    if (path.endsWith(".csv")) {
      return {
        path: `C:/dev/proj/${path}`,
        relativePath: path,
        content: "mode,minutes\nfocus,25\nbreak,5",
        sizeBytes: 28,
        truncated: false,
        isBinary: false,
        language: "text",
      };
    }
    if (path.endsWith(".json")) {
      return {
        path: `C:/dev/proj/${path}`,
        relativePath: path,
        content: '{"name":"pomodoro","version":1}',
        sizeBytes: 31,
        truncated: false,
        isBinary: false,
        language: "json",
      };
    }
    return {
      path: `C:/dev/proj/${path}`,
      relativePath: path,
      content: "export const ok = true;\nconsole.log(ok);",
      sizeBytes: 40,
      truncated: false,
      isBinary: false,
      language: "typescript",
    };
  }),
  revealSessionWorkspaceFile: vi.fn().mockResolvedValue(undefined),
  openExternalBrowserUrl: vi.fn().mockResolvedValue(undefined),
  openFileLink: vi.fn().mockResolvedValue(undefined),
  openFileInDefaultApp: vi.fn().mockResolvedValue(undefined),
  downloadSessionWorkspaceFile: vi.fn(async (_sid: string, path: string) => ({
    savedPath: `C:\\Users\\test\\Downloads\\${path.split("/").pop() ?? "file.txt"}`,
    fileName: path.split("/").pop() ?? "file.txt",
    sizeBytes: 2048,
  })),
  readSessionWorkspaceFileForDownload: vi.fn(async (_sid: string, path: string) => ({
    name: path.split("/").pop() ?? "file.txt",
    mimeType: "text/plain;charset=utf-8",
    base64Data: "ZXhwb3J0IGNvbnN0IG9rID0gdHJ1ZTs=",
    sizeBytes: 24,
  })),
}));

describe("WorkspaceFilesView", () => {
  beforeEach(() => {
    clearFileDownloadsForTest();
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);
    vi.mocked(api.openExternalBrowserUrl).mockClear();
  });

  it("renders folder tree, modified badges, filters files, opens files, and supports Raw/Preview toggles", async () => {
    render(
      <WorkspaceFilesView
        sessionId="s1"
        workspaceDir="C:\\dev\\proj"
        modifiedFiles={{
          "README.md": { taskKey: "T1", op: "Write" },
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("README.md")).toBeInTheDocument();
      expect(screen.getByText("src")).toBeInTheDocument();
      expect(screen.getByText("T1 · Write")).toBeInTheDocument();
    });
    expect(
      screen.getByText("1 modified by team"),
    ).toBeInTheDocument();

    // Expand src folder (lazy-loads src children on demand)
    fireEvent.click(screen.getByRole("button", { name: /^src$/i }));
    await waitFor(() => {
      expect(screen.getByText("main.ts")).toBeInTheDocument();
    });

    // Open README.md -> Markdown preview by default + Synced indicator, toggle to Raw
    fireEvent.click(screen.getByText("README.md"));
    await waitFor(() => {
      expect(screen.getByText("Neon Pomodoro")).toBeInTheDocument();
      expect(screen.getByText("Synced")).toBeInTheDocument();
    });
    const rawBtn = screen.getByRole("button", { name: /^raw$/i });
    fireEvent.click(rawBtn);
    expect(rawBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("# Neon Pomodoro")).toBeInTheDocument();

    // Switch back to Files and open CSV -> Table toggle
    fireEvent.click(screen.getByRole("button", { name: /^files$/i }));
    fireEvent.change(screen.getByLabelText(/filter workspace files/i), {
      target: { value: "stats.csv" },
    });
    const csvEntry = await screen.findByText("data/stats.csv");
    fireEvent.click(csvEntry);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^table$/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /^table$/i }));
    expect(screen.getByText("focus")).toBeInTheDocument();
    expect(screen.getByText("25")).toBeInTheDocument();
  });

  it("auto-opens a requested file tab when requestedFile prop updates and calls onConsumeRequestedFile", async () => {
    const onConsume = vi.fn();
    render(
      <WorkspaceFilesView
        sessionId="s1"
        workspaceDir="C:\\dev\\proj"
        requestedFile={{
          path: "C:/dev/proj/src/timer/controller.ts",
          nonce: 1,
        }}
        onConsumeRequestedFile={onConsume}
      />,
    );

    await waitFor(() => {
      expect(api.readSessionWorkspaceFile).toHaveBeenCalledWith(
        "s1",
        "C:/dev/proj/src/timer/controller.ts",
      );
      expect(screen.getByText("export const ok = true;")).toBeInTheDocument();
    });
    expect(onConsume).toHaveBeenCalledTimes(1);
  });

  it("closes file tabs on middle-click and supports right-click context menu actions", async () => {
    render(
      <>
        <WorkspaceFilesView sessionId="s1" workspaceDir="C:\\dev\\proj" />
        <FileDownloadsTray />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByText("README.md")).toBeInTheDocument();
      expect(screen.getByText("config.json")).toBeInTheDocument();
    });

    // Open README.md, config.json, and src/main.ts
    fireEvent.click(screen.getByText("README.md"));
    fireEvent.click(screen.getByRole("button", { name: /^files$/i }));
    fireEvent.click(screen.getByText("config.json"));
    fireEvent.click(screen.getByRole("button", { name: /^files$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^src$/i }));
    const mainTs = await screen.findByText("main.ts");
    fireEvent.click(mainTs);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Close README.md" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Close config.json" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Close main.ts" })).toBeInTheDocument();
    });

    // Middle-click main.ts tab closes it
    const mainTabBtn = screen.getByRole("button", { name: "main.ts" });
    fireEvent(
      mainTabBtn.parentElement!,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(screen.queryByRole("button", { name: "Close main.ts" })).not.toBeInTheDocument();

    // Right-click README.md -> Close other tabs
    const readmeTabBtn = screen.getByRole("button", { name: "README.md" });
    fireEvent.contextMenu(readmeTabBtn.parentElement!, { clientX: 50, clientY: 50 });
    expect(screen.getByRole("menu", { name: "File tab actions" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    expect(screen.queryByRole("button", { name: "Close config.json" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close README.md" })).toBeInTheDocument();

    // Right-click README.md -> Close all tabs
    fireEvent.contextMenu(screen.getByRole("button", { name: "README.md" }).parentElement!, {
      clientX: 50,
      clientY: 50,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Close all tabs" }));
    expect(screen.queryByRole("button", { name: "Close README.md" })).not.toBeInTheDocument();
  });

  it("hides the inner Files tab bar until a file tab is open", async () => {
    render(
      <>
        <WorkspaceFilesView sessionId="s1" workspaceDir="C:\\dev\\proj" />
        <FileDownloadsTray />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByText("README.md")).toBeInTheDocument();
    });
    // SessionView already exposes the Chat/Files switch; no redundant strip
    expect(
      screen.queryByRole("button", { name: /^files$/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("README.md"));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^files$/i }),
      ).toBeInTheDocument();
    });
  });

  it("renders inline image preview when imageDataUrl is returned", async () => {
    vi.mocked(api.listSessionWorkspaceDirectory).mockResolvedValueOnce([
      { name: "shot.png", path: "shot.png", isDir: false, isSymlink: false, isIgnored: false },
    ]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValueOnce({
      path: "C:\\dev\\proj\\shot.png",
      relativePath: "shot.png",
      content: "",
      sizeBytes: 1024,
      truncated: false,
      isBinary: true,
      language: "plaintext",
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    render(
      <>
        <WorkspaceFilesView sessionId="s1" workspaceDir="C:\\dev\\proj" />
        <FileDownloadsTray />
      </>,
    );
    await waitFor(() => {
      expect(screen.getByText("shot.png")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText("shot.png"));

    await waitFor(() => {
      const img = screen.getByRole("img", { name: "shot.png" });
      expect(img).toHaveAttribute(
        "src",
        "data:image/png;base64,iVBORw0KGgo=",
      );
    });
  });

  it("renders inline PNG preview when opening a remote Linux desktop_screenshot path", async () => {
    const remoteScreenshotPath =
      "/home/justim/.local/share/helix-server/desktop-screenshots/696eb591-28ab-41b7-bd2d-d97c18da59e3/desktop-20261227T143405Z-b1c5cb69.png";
    vi.mocked(api.listSessionWorkspaceDirectory).mockResolvedValueOnce([]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValueOnce({
      path: remoteScreenshotPath,
      relativePath: remoteScreenshotPath,
      content: "",
      sizeBytes: 4096,
      truncated: false,
      isBinary: true,
      language: "plaintext",
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    });

    render(
      <WorkspaceFilesView
        sessionId="s1"
        workspaceDir="/home/justim/projects/app"
        requestedFile={{ path: remoteScreenshotPath, nonce: 1 }}
      />,
    );

    await waitFor(() => {
      expect(api.readSessionWorkspaceFile).toHaveBeenCalledWith(
        "s1",
        remoteScreenshotPath,
      );
    });
    await waitFor(() => {
      const img = screen.getByRole("img", {
        name: "desktop-20261227T143405Z-b1c5cb69.png",
      });
      expect(img).toHaveAttribute(
        "src",
        "data:image/png;base64,iVBORw0KGgo=",
      );
    });
  });

  it("shows floating Quote action on text selection and quotes file path + selected text", async () => {
    vi.mocked(api.listSessionWorkspaceDirectory)
      .mockResolvedValueOnce([
        { name: "src", path: "src", isDir: true, isSymlink: false, isIgnored: false },
      ])
      .mockResolvedValueOnce([
        { name: "App.tsx", path: "src/App.tsx", isDir: false, isSymlink: false, isIgnored: false },
      ]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "C:\\dev\\proj\\src\\App.tsx",
      relativePath: "src/App.tsx",
      content: "export function App() { return 'Hello'; }",
      sizeBytes: 41,
      truncated: false,
      isBinary: false,
      language: "tsx",
      imageDataUrl: null,
    });
    const onQuoteSelection = vi.fn();

    render(
      <WorkspaceFilesView
        sessionId="s1"
        workspaceDir="C:\\dev\\proj"
        onQuoteSelection={onQuoteSelection}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("src")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText("src"));
    const appFile = await screen.findByText("App.tsx");
    fireEvent.click(appFile);

    const codeEl = await screen.findByText(/export function App/);
    const removeAllRanges = vi.fn();
    const selSpy = vi.spyOn(window, "getSelection").mockImplementation(() => {
      const liveEl = screen.queryByText(/export function App/);
      if (!liveEl) return null;
      return {
        isCollapsed: false,
        rangeCount: 1,
        toString: () => "return 'Hello'",
        anchorNode: liveEl,
        focusNode: liveEl,
        getRangeAt: () =>
          ({
            commonAncestorContainer: liveEl,
            getBoundingClientRect: () => ({
              left: 100,
              right: 220,
              top: 120,
              bottom: 140,
              width: 120,
              height: 20,
            }),
          }) as unknown as Range,
        removeAllRanges,
      } as unknown as Selection;
    });

    try {
      fireEvent.mouseUp(codeEl);
      const toolbar = screen.getByRole("toolbar", {
        name: "File selection actions",
      });
      expect(toolbar).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /Quote/i }));
      expect(onQuoteSelection).toHaveBeenCalledWith({
        text: "return 'Hello'",
        filePath: "src/App.tsx",
        fileLabel: "App.tsx",
      });
      expect(
        screen.queryByRole("toolbar", { name: "File selection actions" }),
      ).not.toBeInTheDocument();
    } finally {
      selSpy.mockRestore();
    }
  });

  it("opens in-file search on Ctrl+F, counts matches, and navigates Next/Prev", async () => {
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue(["notes.txt"]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "C:\\dev\\proj\\notes.txt",
      relativePath: "notes.txt",
      content: "alpha beta\ngamma alpha\nalpha delta",
      sizeBytes: 34,
      truncated: false,
      isBinary: false,
      language: "plaintext",
      imageDataUrl: null,
    });

    render(
      <WorkspaceFilesView
        sessionId="s1"
        workspaceDir="C:\\dev\\proj"
        requestedFile={{ path: "notes.txt", nonce: 1 }}
        isVisible={true}
      />,
    );

    await screen.findByText("alpha beta");

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const searchInput = await screen.findByRole("textbox", {
      name: "Find in file",
    });

    fireEvent.change(searchInput, { target: { value: "alpha" } });
    expect(screen.getByText("1 of 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(screen.getByText("2 of 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(screen.getByText("1 of 3")).toBeInTheDocument();

    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(
      screen.queryByRole("textbox", { name: "Find in file" }),
    ).not.toBeInTheDocument();
  });

  it("highlights requested startLine..endLine briefly when opening a file range", async () => {
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue(["notes.md"]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "C:\\dev\\proj\\notes.md",
      relativePath: "notes.md",
      content: "line one\nline two\nline three\nline four",
      sizeBytes: 38,
      truncated: false,
      isBinary: false,
      language: "markdown",
      imageDataUrl: null,
    });

    const { container } = render(
      <WorkspaceFilesView
        sessionId="s1"
        workspaceDir="C:\\dev\\proj"
        requestedFile={{
          path: "notes.md",
          startLine: 2,
          endLine: 3,
          nonce: 10,
        }}
      />,
    );

    await screen.findByText("line two");

    expect(
      container.querySelector('[data-line="1"]'),
    ).toHaveAttribute("data-highlighted", "false");
    expect(
      container.querySelector('[data-line="2"]'),
    ).toHaveAttribute("data-highlighted", "true");
    expect(
      container.querySelector('[data-line="3"]'),
    ).toHaveAttribute("data-highlighted", "true");
    expect(
      container.querySelector('[data-line="4"]'),
    ).toHaveAttribute("data-highlighted", "false");
  });

  it("supports right-click file actions (Show in File Explorer, Download File, Copy Path, Copy Content) in tree, viewer, tabs, and header menu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue([
      "README.md",
      "src/main.ts",
    ]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "C:/dev/proj/README.md",
      relativePath: "README.md",
      content: "# Neon Pomodoro\n\nFocus timer app.",
      sizeBytes: 34,
      truncated: false,
      isBinary: false,
      language: "markdown",
    });

    render(
      <>
        <WorkspaceFilesView sessionId="s1" workspaceDir="C:\\dev\\proj" />
        <FileDownloadsTray />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByText("README.md")).toBeInTheDocument();
    });

    // 1) Right-click file in tree -> Show in File Explorer
    fireEvent.contextMenu(screen.getByText("README.md"), {
      clientX: 40,
      clientY: 40,
    });
    const treeMenu = screen.getByRole("menu", {
      name: "Workspace file actions",
    });
    expect(treeMenu).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Show in File Explorer" }),
    );
    expect(api.revealSessionWorkspaceFile).toHaveBeenCalledWith(
      "s1",
      "README.md",
    );

    // 2) Right-click file in tree -> Download File
    fireEvent.contextMenu(screen.getByText("README.md"), {
      clientX: 40,
      clientY: 40,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Download File" }));
    await waitFor(() => {
      expect(api.readSessionWorkspaceFileForDownload).toHaveBeenCalledWith(
        "s1",
        "README.md",
      );
      expect(clickSpy).toHaveBeenCalled();
    });

    // 3) Open README.md, click header ⋮ menu -> Copy Path & Search
    fireEvent.click(screen.getAllByText("README.md")[0]);
    await waitFor(() => {
      expect(screen.getByText("Neon Pomodoro")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "File actions" }));
    expect(
      screen.getByRole("menu", { name: "File actions menu" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Path" }));
    expect(writeText).toHaveBeenCalledWith("C:/dev/proj/README.md");

    // 4) Right-click open file viewer body -> Copy Content & Search
    fireEvent.contextMenu(screen.getByText("Neon Pomodoro"), {
      clientX: 80,
      clientY: 80,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Content" }));
    expect(writeText).toHaveBeenCalledWith("# Neon Pomodoro\n\nFocus timer app.");

    fireEvent.contextMenu(screen.getByText("Neon Pomodoro"), {
      clientX: 80,
      clientY: 80,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Search" }));
    expect(screen.getByPlaceholderText("Find in file...")).toBeInTheDocument();

    // 5) Right-click file tab -> includes Show in File Explorer, Download File, Copy Path
    const readmeTabBtn = screen.getByRole("button", { name: "README.md" });
    fireEvent.contextMenu(readmeTabBtn.parentElement!, {
      clientX: 50,
      clientY: 50,
    });
    const tabMenu = screen.getByRole("menu", { name: "File tab actions" });
    expect(tabMenu).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Show in File Explorer" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Download File" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Copy Path" }),
    ).toBeInTheDocument();

    clickSpy.mockRestore();
  });

  it("shows download indicator with progress, Open file, and Show in folder actions on desktop download", async () => {
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    let resolveDownload!: (val: {
      savedPath: string;
      fileName: string;
      sizeBytes: number;
    }) => void;
    vi.mocked(api.downloadSessionWorkspaceFile).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDownload = resolve;
        }),
    );

    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue(["README.md"]);

    render(
      <>
        <WorkspaceFilesView sessionId="s1" workspaceDir="C:\\dev\\proj" />
        <FileDownloadsTray />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByText("README.md")).toBeInTheDocument();
    });

    fireEvent.contextMenu(screen.getByText("README.md"), {
      clientX: 40,
      clientY: 40,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Download File" }));

    const tray = screen.getByRole("status", { name: "File downloads" });
    expect(tray).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
    expect(screen.getByText(/Downloading…/)).toBeInTheDocument();

    resolveDownload({
      savedPath: "C:\\Users\\test\\Downloads\\README.md",
      fileName: "README.md",
      sizeBytes: 2048,
    });

    await waitFor(() => {
      expect(screen.getByText(/Saved to Downloads · 2\.0 KB/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open file" }));
    expect(api.openFileInDefaultApp).toHaveBeenCalledWith(
      "C:\\Users\\test\\Downloads\\README.md",
    );

    fireEvent.click(screen.getByRole("button", { name: "Show in folder" }));
    expect(api.openFileLink).toHaveBeenCalledWith(
      "C:\\Users\\test\\Downloads\\README.md",
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss download" }));
    expect(
      screen.queryByRole("status", { name: "File downloads" }),
    ).not.toBeInTheDocument();

    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
  });

  it("provides a Back-to-files button in the file viewer to return cleanly to the file list on mobile", async () => {
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue([
      "src/App.tsx",
      "README.md",
    ]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "C:\\dev\\proj\\src\\App.tsx",
      relativePath: "src/App.tsx",
      content: "export const x = 1;",
      sizeBytes: 19,
      truncated: false,
      isBinary: false,
      language: "typescript",
      imageDataUrl: null,
    });

    render(
      <WorkspaceFilesView
        sessionId="s1"
        workspaceDir="C:\\dev\\proj"
        requestedFile={{ path: "src/App.tsx", nonce: 1 }}
        isVisible={true}
      />,
    );

    await screen.findByText(/export const x = 1;/);

    const backBtn = screen.getByRole("button", { name: "Back to files" });
    fireEvent.click(backBtn);

    expect(
      screen.getByRole("textbox", { name: "Filter workspace files" }),
    ).toBeInTheDocument();
  });

  it("shows an Open in external browser button for HTML previews on a local backend", async () => {
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue(["index.html"]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "C:\\dev\\flappbird2\\index.html",
      relativePath: "index.html",
      content: "<!doctype html><html><body><canvas></canvas></body></html>",
      sizeBytes: 58,
      truncated: false,
      isBinary: false,
      language: "html",
      imageDataUrl: null,
    });

    render(
      <WorkspaceFilesView
        sessionId="s-html"
        workspaceDir="C:\\dev\\flappbird2"
        requestedFile={{ path: "index.html", nonce: 1 }}
        isVisible={true}
      />,
    );

    const previewBtn = await screen.findByRole("button", { name: "Preview" });
    fireEvent.click(previewBtn);

    const openBtn = await screen.findByRole("button", {
      name: "Open in external browser",
    });
    fireEvent.click(openBtn);

    expect(api.openExternalBrowserUrl).toHaveBeenCalledWith(
      "C:\\dev\\flappbird2\\index.html",
    );
  });

  it("hides the Open in external browser button for HTML previews when connected to a remote backend in Tauri", async () => {
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValue(["index.html"]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValue({
      path: "/srv/remote/index.html",
      relativePath: "index.html",
      content: "<!doctype html><html><body><canvas></canvas></body></html>",
      sizeBytes: 58,
      truncated: false,
      isBinary: false,
      language: "html",
      imageDataUrl: null,
    });

    render(
      <WorkspaceFilesView
        sessionId="s-html-remote"
        workspaceDir="/srv/remote"
        requestedFile={{ path: "index.html", nonce: 1 }}
        isVisible={true}
      />,
    );

    const previewBtn = await screen.findByRole("button", { name: "Preview" });
    fireEvent.click(previewBtn);

    await screen.findByText(
      "Scripts are disabled in inline HTML preview for safety.",
    );
    expect(
      screen.queryByRole("button", { name: "Open in external browser" }),
    ).not.toBeInTheDocument();
  });

  it("browses the remote Hermes filesystem by default when isRemoteHermes is true and allows navigating & switching to Local", async () => {
    vi.mocked(api.listSessionRemoteDirectory)
      .mockResolvedValueOnce({
        path: "/home/justim",
        parentPath: "/home",
        defaultPath: "/home/justim",
        entries: [
          { name: ".hermes", path: "/home/justim/.hermes", isDirectory: true },
          { name: "notes.txt", path: "/home/justim/notes.txt", isDirectory: false },
        ],
      })
      .mockResolvedValueOnce({
        path: "/home/justim/.hermes",
        parentPath: "/home/justim",
        defaultPath: "/home/justim",
        entries: [
          {
            name: "hindsight_litellm_key.txt",
            path: "/home/justim/.hermes/hindsight_litellm_key.txt",
            isDirectory: false,
          },
        ],
      });
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValueOnce({
      path: "/home/justim/.hermes/hindsight_litellm_key.txt",
      relativePath: "/home/justim/.hermes/hindsight_litellm_key.txt",
      content: "sk-test-key",
      sizeBytes: 11,
      truncated: false,
      isBinary: false,
      language: "text",
      imageDataUrl: null,
    });

    vi.mocked(api.listSessionWorkspaceDirectory).mockClear();
    render(
      <WorkspaceFilesView
        sessionId="s-hermes"
        workspaceDir="C:\dev\helix-acp"
        isRemoteHermes={true}
        isVisible={true}
      />,
    );

    await screen.findByText(".hermes");
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(api.listSessionRemoteDirectory).toHaveBeenCalledWith(
      "s-hermes",
      undefined,
    );
    expect(api.listSessionWorkspaceDirectory).not.toHaveBeenCalled();

    // Navigate into `.hermes`
    fireEvent.click(screen.getByText(".hermes"));
    await screen.findByText("hindsight_litellm_key.txt");
    expect(api.listSessionRemoteDirectory).toHaveBeenCalledWith(
      "s-hermes",
      "/home/justim/.hermes",
    );

    // Click remote file to open it
    fireEvent.click(screen.getByText("hindsight_litellm_key.txt"));
    await screen.findByText("sk-test-key");
    expect(api.readSessionWorkspaceFile).toHaveBeenCalledWith(
      "s-hermes",
      "/home/justim/.hermes/hindsight_litellm_key.txt",
    );

    // Switch back to Files tab and toggle to Local workspace
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    fireEvent.click(screen.getByRole("button", { name: "Local" }));
    await waitFor(() => {
      expect(api.listSessionWorkspaceDirectory).toHaveBeenCalledWith("s-hermes", undefined);
    });
  });

  it("renders distinct video/audio icons in the file tree and opens inline video player with metadata and speed controls", async () => {
    const win = window as unknown as Record<string, unknown>;
    const prevTauri = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {
      convertFileSrc: (_filePath: string, protocol: string) =>
        `${protocol}://localhost/`,
    };
    localStorage.removeItem("helix_remote_backends");
    localStorage.setItem("helix_active_backend", "local");
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);

    vi.mocked(api.listSessionWorkspaceDirectory).mockImplementation(
      async (_sid: string, path?: string | null) => {
        if (!path) {
          return [
            { name: "audio", path: "audio", isDir: true, isSymlink: false, isIgnored: false },
            { name: "bin", path: "bin", isDir: true, isSymlink: false, isIgnored: false },
            { name: "videos", path: "videos", isDir: true, isSymlink: false, isIgnored: false },
          ];
        }
        if (path === "videos") {
          return [
            { name: "demo.mp4", path: "videos/demo.mp4", isDir: false, isSymlink: false, isIgnored: false },
          ];
        }
        if (path === "audio") {
          return [
            { name: "voice.mp3", path: "audio/voice.mp3", isDir: false, isSymlink: false, isIgnored: false },
          ];
        }
        if (path === "bin") {
          return [
            { name: "blob.bin", path: "bin/blob.bin", isDir: false, isSymlink: false, isIgnored: false },
          ];
        }
        return [];
      },
    );
    vi.mocked(api.readSessionWorkspaceFile).mockImplementation(
      async (_sid: string, path: string) => {
        if (path.endsWith(".mp4")) {
          return {
            path: "C:\\dev\\proj\\videos\\demo.mp4",
            relativePath: "videos/demo.mp4",
            content: "",
            sizeBytes: 2 * 1024 * 1024,
            truncated: false,
            isBinary: true,
            language: "text",
            imageDataUrl: null,
            mediaKind: "video",
            mimeType: "video/mp4",
          };
        }
        return {
          path: `C:\\dev\\proj\\${path}`,
          relativePath: path,
          content: "",
          sizeBytes: 512,
          truncated: false,
          isBinary: true,
          language: "text",
          imageDataUrl: null,
        };
      },
    );

    try {
      const { container } = render(
        <WorkspaceFilesView sessionId="s-vid" workspaceDir="C:\\dev\\proj" />,
      );

      await screen.findByText("videos");
      fireEvent.click(screen.getByRole("button", { name: /^videos$/i }));
      fireEvent.click(screen.getByRole("button", { name: /^audio$/i }));

      const demoEl = await screen.findByText("demo.mp4");
      const voiceEl = await screen.findByText("voice.mp3");
      const demoRow = demoEl.closest('[role="button"]');
      const voiceRow = voiceEl.closest('[role="button"]');
      expect(demoRow?.querySelector("svg")).toHaveClass("text-fuchsia-400");
      expect(voiceRow?.querySelector("svg")).toHaveClass("text-teal-400");

      // Open demo.mp4 -> inline <video> player
      fireEvent.click(screen.getByText("demo.mp4"));

      const videoEl = await waitFor(() => {
        const el = container.querySelector("video") as HTMLVideoElement | null;
        expect(el).not.toBeNull();
        return el!;
      });

      expect(videoEl).toHaveAttribute("controls");
      expect(videoEl).toHaveAttribute("playsinline");
      expect(videoEl).toHaveAttribute("preload", "metadata");
      expect(videoEl).toHaveAttribute(
        "src",
        "helix-media://localhost/sessions/s-vid/workspace-file-stream?path=videos%2Fdemo.mp4",
      );
      expect(screen.getByText("video/mp4")).toBeInTheDocument();
      expect(screen.getByText("2.0 MB")).toBeInTheDocument();

      // Simulate loadedmetadata -> dimensions and duration appear
      Object.defineProperty(videoEl, "videoWidth", { value: 1920, configurable: true });
      Object.defineProperty(videoEl, "videoHeight", { value: 1080, configurable: true });
      Object.defineProperty(videoEl, "duration", { value: 83, configurable: true });
      fireEvent.loadedMetadata(videoEl);

      expect(screen.getByTestId("media-dimensions")).toHaveTextContent("1920×1080");
      expect(screen.getByTestId("media-duration")).toHaveTextContent("01:23");

      // Playback speed button updates playbackRate without using native <select>
      expect(container.querySelector("select")).toBeNull();
      const speedBtn = screen.getByRole("button", { name: "1.5x" });
      fireEvent.click(speedBtn);
      expect(speedBtn).toHaveAttribute("aria-pressed", "true");
      expect(videoEl.playbackRate).toBe(1.5);
    } finally {
      if (prevTauri === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = prevTauri;
      }
      localStorage.removeItem("helix_active_backend");
    }
  });

  it("renders inline audio player and shows graceful unsupported codec fallback on error with local actions", async () => {
    const win = window as unknown as Record<string, unknown>;
    const prevTauri = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {
      convertFileSrc: (_filePath: string, protocol: string) =>
        `${protocol}://localhost/`,
    };
    localStorage.removeItem("helix_remote_backends");
    localStorage.setItem("helix_active_backend", "local");
    vi.mocked(backend.isLocalBackend).mockReturnValue(true);
    vi.mocked(backend.isTauriEnv).mockReturnValue(true);
    vi.mocked(api.openFileInDefaultApp).mockClear();
    vi.mocked(api.revealSessionWorkspaceFile).mockClear();
    vi.mocked(api.downloadSessionWorkspaceFile).mockClear();

    vi.mocked(api.listSessionWorkspaceDirectory).mockResolvedValueOnce([
      { name: "voice.mp3", path: "voice.mp3", isDir: false, isSymlink: false, isIgnored: false },
      { name: "raw.bin", path: "raw.bin", isDir: false, isSymlink: false, isIgnored: false },
    ]);
    vi.mocked(api.readSessionWorkspaceFile).mockImplementation(
      async (_sid: string, path: string) => {
        if (path.endsWith(".mp3")) {
          return {
            path: "C:\\dev\\proj\\voice.mp3",
            relativePath: "voice.mp3",
            content: "",
            sizeBytes: 4096,
            truncated: false,
            isBinary: true,
            language: "text",
            imageDataUrl: null,
            mediaKind: "audio",
            mimeType: "audio/mpeg",
          };
        }
        return {
          path: "C:\\dev\\proj\\raw.bin",
          relativePath: "raw.bin",
          content: "",
          sizeBytes: 128,
          truncated: false,
          isBinary: true,
          language: "text",
          imageDataUrl: null,
        };
      },
    );

    try {
      const { container } = render(
        <WorkspaceFilesView
          sessionId="s-aud"
          workspaceDir="C:\\dev\\proj"
          requestedFile={{ path: "voice.mp3", nonce: 1 }}
        />,
      );

      const audioEl = await waitFor(() => {
        const el = container.querySelector("audio") as HTMLAudioElement | null;
        expect(el).not.toBeNull();
        return el!;
      });

      expect(audioEl).toHaveAttribute("controls");
      expect(audioEl).toHaveAttribute("preload", "metadata");
      expect(audioEl).toHaveAttribute(
        "src",
        "helix-media://localhost/sessions/s-aud/workspace-file-stream?path=voice.mp3",
      );

      // Trigger media playback / codec error -> fallback card appears
      fireEvent.error(audioEl);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/Unable to play media inline/i);
      expect(alert).toHaveTextContent(/\.mp3/i);
      expect(alert).toHaveTextContent(/audio\/mpeg/i);

      // Action buttons inside fallback card work
      fireEvent.click(screen.getAllByRole("button", { name: "Open Externally" })[0]);
      expect(api.openFileInDefaultApp).toHaveBeenCalledWith("C:\\dev\\proj\\voice.mp3");

      fireEvent.click(screen.getAllByRole("button", { name: "Show in Explorer" })[0]);
      expect(api.revealSessionWorkspaceFile).toHaveBeenCalledWith("s-aud", "voice.mp3");

      fireEvent.click(screen.getAllByRole("button", { name: "Download" })[0]);
      await waitFor(() => {
        expect(api.downloadSessionWorkspaceFile).toHaveBeenCalledWith("s-aud", "voice.mp3");
      });

      // Retry restores the <audio> element
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => {
        expect(container.querySelector("audio")).not.toBeNull();
      });

      // Non-media binary file still displays standard binary fallback
      fireEvent.click(screen.getByRole("button", { name: /^files$/i }));
      fireEvent.click(screen.getByText("raw.bin"));
      await screen.findByText(/Binary file \(128 bytes\) — preview not available\./);
    } finally {
      if (prevTauri === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = prevTauri;
      }
      localStorage.removeItem("helix_active_backend");
    }
  });

  it("builds authenticated remote HTTP stream URL for media files when connected to a remote backend", async () => {
    localStorage.setItem("helix_device_id", "dev-remote-9");
    localStorage.setItem(
      "helix_remote_backends",
      JSON.stringify([
        {
          id: "rem-1",
          name: "Linux Box",
          url: "http://100.64.0.10:7878/",
          token: "tok-secret-42",
        },
      ]),
    );
    localStorage.setItem("helix_active_backend", "rem-1");
    vi.mocked(backend.isLocalBackend).mockReturnValue(false);
    vi.mocked(backend.isTauriEnv).mockReturnValue(false);

    vi.mocked(api.listSessionWorkspaceFiles).mockResolvedValueOnce(["clips/test clip.webm"]);
    vi.mocked(api.readSessionWorkspaceFile).mockResolvedValueOnce({
      path: "/srv/proj/clips/test clip.webm",
      relativePath: "clips/test clip.webm",
      content: "",
      sizeBytes: 512 * 1024,
      truncated: false,
      isBinary: true,
      language: "text",
      imageDataUrl: null,
      mediaKind: "video",
      mimeType: "video/webm",
    });

    try {
      const { container } = render(
        <WorkspaceFilesView
          sessionId="s-rem"
          workspaceDir="/srv/proj"
          requestedFile={{ path: "clips/test clip.webm", nonce: 2 }}
        />,
      );

      const videoEl = await waitFor(() => {
        const el = container.querySelector("video") as HTMLVideoElement | null;
        expect(el).not.toBeNull();
        return el!;
      });

      expect(videoEl).toHaveAttribute(
        "src",
        "http://100.64.0.10:7878/api/sessions/s-rem/workspace-file-stream?path=clips%2Ftest%20clip.webm&token=tok-secret-42&deviceId=dev-remote-9",
      );
      expect(
        screen.queryByRole("button", { name: "Open Externally" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Show in Explorer" }),
      ).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem("helix_remote_backends");
      localStorage.removeItem("helix_active_backend");
      localStorage.removeItem("helix_device_id");
    }
  });

  it("lazy-loads subfolders on expand, dims ignored folders, shows symlinked folders, and handles empty folders", async () => {
    vi.mocked(api.listSessionWorkspaceDirectory).mockReset();
    vi.mocked(api.listSessionWorkspaceDirectory).mockImplementation(
      async (_sid: string, path?: string | null) => {
        if (!path) {
          return [
            { name: "empty_dir", path: "empty_dir", isDir: true, isSymlink: false, isIgnored: false },
            { name: "linked_lib", path: "linked_lib", isDir: true, isSymlink: true, isIgnored: false },
            { name: "node_modules", path: "node_modules", isDir: true, isSymlink: false, isIgnored: true },
          ];
        }
        if (path === "linked_lib") {
          return [
            { name: "helper.ts", path: "linked_lib/helper.ts", isDir: false, isSymlink: false, isIgnored: false },
          ];
        }
        if (path === "node_modules") {
          return [
            { name: "pkg", path: "node_modules/pkg", isDir: true, isSymlink: false, isIgnored: false },
          ];
        }
        return [];
      },
    );

    render(<WorkspaceFilesView sessionId="s-lazy" workspaceDir="/srv/proj" />);

    const nmBtn = await screen.findByRole("button", { name: /node_modules/i });
    const linkBtn = screen.getByRole("button", { name: /linked_lib/i });
    const emptyBtn = screen.getByRole("button", { name: /empty_dir/i });

    expect(nmBtn).toHaveAttribute("data-ignored", "true");
    expect(linkBtn).toHaveAttribute("data-symlink", "true");

    // Only root was fetched on initial mount — no eager subfolder fetches
    expect(api.listSessionWorkspaceDirectory).toHaveBeenCalledTimes(1);
    expect(api.listSessionWorkspaceDirectory).toHaveBeenCalledWith("s-lazy", undefined);

    // Expand symlinked folder -> fetches linked_lib on demand
    fireEvent.click(linkBtn);
    await screen.findByText("helper.ts");
    expect(api.listSessionWorkspaceDirectory).toHaveBeenCalledWith("s-lazy", "linked_lib");

    // Expand ignored folder -> fetches node_modules on demand
    fireEvent.click(nmBtn);
    await screen.findByText("pkg");
    expect(api.listSessionWorkspaceDirectory).toHaveBeenCalledWith("s-lazy", "node_modules");

    // Expand empty folder -> shows Empty folder indicator
    fireEvent.click(emptyBtn);
    await screen.findByText("Empty folder");
  });
});
