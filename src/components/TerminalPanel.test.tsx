import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PtyScrollback, PtySessionInfo } from "../types";

// Track mock xterm instances created during tests
interface MockXtermRecord {
  writes: string[];
  resets: number;
  clears: number;
  disposed: boolean;
  focused: boolean;
  selection: string;
  options: Record<string, unknown>;
  onDataCb: ((data: string) => void) | null;
}

const xtermRecords: MockXtermRecord[] = [];

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    private record: MockXtermRecord;

    constructor(opts: Record<string, unknown> = {}) {
      this.options = { ...opts };
      this.record = {
        writes: [],
        resets: 0,
        clears: 0,
        disposed: false,
        focused: false,
        selection: "",
        options: this.options,
        onDataCb: null,
      };
      xtermRecords.push(this.record);
    }

    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler() {}
    onData(cb: (data: string) => void) {
      this.record.onDataCb = cb;
      return { dispose: vi.fn() };
    }
    write(data: string) {
      this.record.writes.push(data);
    }
    reset() {
      this.record.resets += 1;
    }
    clear() {
      this.record.clears += 1;
    }
    focus() {
      this.record.focused = true;
    }
    hasSelection() {
      return this.record.selection.length > 0;
    }
    getSelection() {
      return this.record.selection;
    }
    dispose() {
      this.record.disposed = true;
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {},
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

const eventHandlers = new Map<string, Set<(ev: { payload: unknown }) => void>>();

vi.mock("../backend", () => ({
  backendListen: vi.fn(
    async (event: string, handler: (ev: { payload: unknown }) => void) => {
      let set = eventHandlers.get(event);
      if (!set) {
        set = new Set();
        eventHandlers.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  ),
}));

const ptyCreateMock = vi.fn();
const ptyListMock = vi.fn();
const ptyWriteMock = vi.fn();
const ptyResizeMock = vi.fn();
const ptyGetScrollbackMock = vi.fn();
const ptyCloseMock = vi.fn();
const listAvailableShellsMock = vi.fn();

vi.mock("../api", () => ({
  ptyCreate: (...args: unknown[]) => ptyCreateMock(...args),
  ptyList: (...args: unknown[]) => ptyListMock(...args),
  ptyWrite: (...args: unknown[]) => ptyWriteMock(...args),
  ptyResize: (...args: unknown[]) => ptyResizeMock(...args),
  ptyGetScrollback: (...args: unknown[]) => ptyGetScrollbackMock(...args),
  ptyClose: (...args: unknown[]) => ptyCloseMock(...args),
  listAvailableShells: (...args: unknown[]) => listAvailableShellsMock(...args),
}));

import TerminalPanel from "./TerminalPanel";

function emitEvent(event: string, payload: unknown) {
  const set = eventHandlers.get(event);
  if (!set) return;
  for (const h of set) {
    h({ payload });
  }
}

function makePty(id: string, overrides: Partial<PtySessionInfo> = {}): PtySessionInfo {
  return {
    id,
    sessionId: "sess-1",
    title: "PowerShell",
    shell: "powershell.exe",
    cwd: "C:\\dev\\helix-acp",
    cols: 80,
    rows: 24,
    running: true,
    exitCode: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("TerminalPanel", () => {
  beforeEach(() => {
    xtermRecords.length = 0;
    eventHandlers.clear();
    vi.clearAllMocks();
    listAvailableShellsMock.mockResolvedValue([
      { id: "powershell", name: "Windows PowerShell", executable: "powershell.exe" },
      { id: "bash", name: "Git Bash", executable: "bash.exe" },
    ]);
    ptyWriteMock.mockResolvedValue(undefined);
    ptyResizeMock.mockResolvedValue(undefined);
    ptyCloseMock.mockResolvedValue(undefined);
    ptyGetScrollbackMock.mockImplementation(
      async (ptyId: string): Promise<PtyScrollback> => ({
        ptyId,
        data: "",
        seq: 0,
        truncated: false,
        running: true,
        exitCode: null,
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("auto-spawns a PTY scoped to the session working directory when opened empty", async () => {
    ptyListMock.mockResolvedValue([]);
    ptyCreateMock.mockResolvedValue(makePty("pty-1"));

    render(
      <TerminalPanel
        sessionId="sess-1"
        workingDir={"C:\\dev\\helix-acp\\wt-1"}
        isVisible={true}
      />,
    );

    await waitFor(() => {
      expect(ptyCreateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          cwd: "C:\\dev\\helix-acp\\wt-1",
        }),
      );
    });

    expect(await screen.findByTestId("terminal-tab-pty-1")).toBeInTheDocument();
    expect(screen.getByTestId("terminal-cwd")).toHaveTextContent(
      "C:\\dev\\helix-acp",
    );
  });

  it("supports creating, switching, and closing multiple terminal tabs", async () => {
    ptyListMock.mockResolvedValue([makePty("pty-1")]);
    ptyCreateMock.mockResolvedValue(makePty("pty-2", { title: "Git Bash" }));

    render(<TerminalPanel sessionId="sess-1" isVisible={true} />);

    await screen.findByTestId("terminal-tab-pty-1");

    fireEvent.click(screen.getByLabelText("New terminal tab"));
    await screen.findByTestId("terminal-tab-pty-2");

    expect(screen.getByTestId("terminal-tab-pty-2")).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Close second tab -> calls ptyClose and returns to first tab
    fireEvent.click(screen.getByLabelText("Close terminal Git Bash"));

    await waitFor(() => {
      expect(ptyCloseMock).toHaveBeenCalledWith("pty-2");
    });
    expect(screen.queryByTestId("terminal-tab-pty-2")).not.toBeInTheDocument();
    expect(screen.getByTestId("terminal-tab-pty-1")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("wires xterm input, streamed output deduplication, exit banner, and touch keybar", async () => {
    ptyListMock.mockResolvedValue([makePty("pty-1")]);

    render(<TerminalPanel sessionId="sess-1" isVisible={true} />);
    await screen.findByTestId("terminal-tab-pty-1");

    // Simulate user typing into xterm
    act(() => {
      xtermRecords[0].onDataCb?.("ls\r");
    });
    expect(ptyWriteMock).toHaveBeenCalledWith("pty-1", "ls\r");

    // Streamed output chunks write to xterm and ignore duplicate seq
    act(() => {
      emitEvent("pty-output", {
        ptyId: "pty-1",
        sessionId: "sess-1",
        data: "README.md\r\n",
        seq: 1,
      });
      emitEvent("pty-output", {
        ptyId: "pty-1",
        sessionId: "sess-1",
        data: "DUPLICATE",
        seq: 1,
      });
    });
    expect(xtermRecords[0].writes).toEqual(["README.md\r\n"]);

    // Touch keybar buttons send escape sequences and sticky Ctrl works
    fireEvent.click(screen.getByRole("button", { name: "Esc" }));
    expect(ptyWriteMock).toHaveBeenCalledWith("pty-1", "\x1b");

    fireEvent.click(screen.getByRole("button", { name: "Tab" }));
    expect(ptyWriteMock).toHaveBeenCalledWith("pty-1", "\t");

    fireEvent.click(screen.getByRole("button", { name: "Arrow Up" }));
    expect(ptyWriteMock).toHaveBeenCalledWith("pty-1", "\x1b[A");

    const ctrlBtn = screen.getByRole("button", { name: "Ctrl" });
    fireEvent.click(ctrlBtn);
    expect(ctrlBtn).toHaveAttribute("aria-pressed", "true");
    act(() => {
      xtermRecords[0].onDataCb?.("c");
    });
    expect(ptyWriteMock).toHaveBeenCalledWith("pty-1", "\x03");
    expect(ctrlBtn).toHaveAttribute("aria-pressed", "false");

    // Exit event shows exit status and Restart button
    act(() => {
      emitEvent("pty-exit", {
        ptyId: "pty-1",
        sessionId: "sess-1",
        exitCode: 0,
      });
    });
    expect(await screen.findByText("Exited (0)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restart" })).toBeInTheDocument();
  });

  it("hydrates missed scrollback on ws-reconnected", async () => {
    const pty = makePty("pty-1");
    ptyListMock.mockResolvedValue([pty]);
    ptyGetScrollbackMock
      .mockResolvedValueOnce({
        ptyId: "pty-1",
        data: "initial\r\n",
        seq: 1,
        truncated: false,
        running: true,
        exitCode: null,
      })
      .mockResolvedValueOnce({
        ptyId: "pty-1",
        data: "initial\r\nafter-reconnect\r\n",
        seq: 3,
        truncated: false,
        running: true,
        exitCode: null,
      });

    render(<TerminalPanel sessionId="sess-1" isVisible={true} />);
    await screen.findByTestId("terminal-tab-pty-1");

    await waitFor(() => {
      expect(xtermRecords[0].writes).toContain("initial\r\n");
    });

    await act(async () => {
      emitEvent("ws-reconnected", { backendId: "remote-1" });
    });

    await waitFor(() => {
      expect(xtermRecords[0].writes).toContain("initial\r\nafter-reconnect\r\n");
    });
  });

  it("pins the New terminal tab button outside the scrollable tablist and keeps toolbar actions in a separate sub-row", async () => {
    ptyListMock.mockResolvedValue([
      makePty("pty-1", { title: "Windows PowerShell" }),
      makePty("pty-2", { title: "Git Bash" }),
    ]);

    render(<TerminalPanel sessionId="sess-1" isVisible={true} />);

    await screen.findByTestId("terminal-tab-pty-1");
    await screen.findByTestId("terminal-tab-pty-2");

    const tabbar = screen.getByTestId("terminal-tabbar");
    const tablist = screen.getByRole("tablist", { name: "Terminal tabs" });
    const newTabBtn = screen.getByLabelText("New terminal tab");
    const toolbar = screen.getByTestId("terminal-toolbar");

    expect(tabbar.contains(newTabBtn)).toBe(true);
    expect(tablist.contains(newTabBtn)).toBe(false);
    expect(newTabBtn.className).toContain("shrink-0");

    // Toolbar controls live in the dedicated sub-row, not the tab bar
    expect(toolbar.contains(screen.getByLabelText("Copy selection"))).toBe(true);
    expect(toolbar.contains(screen.getByLabelText("Paste clipboard"))).toBe(true);
    expect(toolbar.contains(screen.getByLabelText("Clear terminal"))).toBe(true);
    expect(tabbar.contains(screen.getByLabelText("Copy selection"))).toBe(false);

    // Shell profile selector sits next to the "+" button in the tab bar
    const shellTrigger = await screen.findByRole("button", {
      name: /Shell profile/i,
    });
    expect(tabbar.contains(shellTrigger)).toBe(true);
    expect(tablist.contains(shellTrigger)).toBe(false);
    expect(toolbar.contains(shellTrigger)).toBe(false);
  });

  it("switches the active terminal shell immediately when changing the shell dropdown", async () => {
    ptyListMock.mockResolvedValue([
      makePty("pty-1", {
        title: "Windows PowerShell",
        shell: "powershell.exe",
        cwd: "C:\\dev\\helix-acp\\wt-2",
      }),
    ]);
    ptyCreateMock.mockResolvedValue(
      makePty("pty-2", {
        title: "Git Bash",
        shell: "bash.exe",
        cwd: "C:\\dev\\helix-acp\\wt-2",
      }),
    );

    render(<TerminalPanel sessionId="sess-1" isVisible={true} />);

    await screen.findByTestId("terminal-tab-pty-1");

    const shellTrigger = await screen.findByRole("button", {
      name: /Shell profile/i,
    });
    fireEvent.click(shellTrigger);

    const gitBashOption = await screen.findByRole("option", {
      name: /Git Bash/i,
    });
    fireEvent.click(gitBashOption);

    await waitFor(() => {
      expect(ptyCreateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          cwd: "C:\\dev\\helix-acp\\wt-2",
          shell: "bash",
        }),
      );
    });

    await waitFor(() => {
      expect(ptyCloseMock).toHaveBeenCalledWith("pty-1");
    });

    expect(await screen.findByTestId("terminal-tab-pty-2")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByTestId("terminal-tab-pty-1")).not.toBeInTheDocument();
  });

  it("shows an inline error and keeps the panel usable when pty_create resolves null or lacks a string id", async () => {
    ptyListMock.mockResolvedValue([]);
    ptyCreateMock.mockResolvedValueOnce(null);

    render(<TerminalPanel sessionId="sess-1" isVisible={true} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The server returned an invalid terminal session. Please try again.",
    );
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByText("No active terminal tabs")).toBeInTheDocument();

    ptyCreateMock.mockResolvedValueOnce({ title: "Missing id" });
    fireEvent.click(screen.getByLabelText("New terminal tab"));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The server returned an invalid terminal session. Please try again.",
      );
    });
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.getByText("No active terminal tabs")).toBeInTheDocument();
  });
});
