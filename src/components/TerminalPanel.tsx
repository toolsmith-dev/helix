import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Terminal as XTerm, type IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import {
  ClipboardPaste,
  Copy,
  Eraser,
  Keyboard,
  Loader2,
  Plus,
  RotateCw,
  Server,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { backendListen } from "../backend";
import {
  listAvailableShells,
  ptyClose,
  ptyCreate,
  ptyGetScrollback,
  ptyList,
  ptyResize,
  ptyWrite,
} from "../api";
import type {
  DetectedShell,
  PtyExitEvent,
  PtyOutputEvent,
  PtySessionInfo,
} from "../types";
import { subscribeToThemeChanges } from "../themes";
import { applyCtrlModifier, buildXtermTheme } from "../utils/terminalTheme";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";
import { getWorkerKindStyle } from "./SessionWorkerPill";
import { cn } from "../lib/utils";

export interface TerminalPanelProps {
  sessionId: string;
  workingDir?: string;
  remoteWorkerName?: string | null;
  remoteWorkerKind?: string | null;
  isVisible: boolean;
  onActiveCountChange?: (runningCount: number) => void;
}

interface XtermInstanceEntry {
  term: XTerm;
  fitAddon: FitAddon;
  container: HTMLDivElement;
  lastSeq: number;
  lastCols: number;
  lastRows: number;
  disposables: IDisposable[];
}

function normalizeCreatedPtySession(raw: unknown): PtySessionInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.trim().length === 0) {
    return null;
  }
  const finite = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return {
    id: record.id,
    sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
    title:
      typeof record.title === "string" && record.title.trim().length > 0
        ? record.title
        : "Terminal",
    shell: typeof record.shell === "string" ? record.shell : "",
    cwd: typeof record.cwd === "string" ? record.cwd : "",
    cols: finite(record.cols, 80),
    rows: finite(record.rows, 24),
    running: typeof record.running === "boolean" ? record.running : true,
    exitCode: typeof record.exitCode === "number" ? record.exitCode : null,
    createdAt:
      typeof record.createdAt === "string"
        ? record.createdAt
        : new Date().toISOString(),
  };
}

export default function TerminalPanel({
  sessionId,
  workingDir,
  remoteWorkerName = null,
  remoteWorkerKind = null,
  isVisible,
  onActiveCountChange,
}: TerminalPanelProps) {
  const { t } = useTranslation("workspace");
  const [tabs, setTabs] = useState<PtySessionInfo[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [shells, setShells] = useState<DetectedShell[]>([]);
  const [selectedShell, setSelectedShell] = useState<string>("auto");
  const [isInitializing, setIsInitializing] = useState<boolean>(true);
  const [isCreating, setIsCreating] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [ctrlSticky, setCtrlSticky] = useState<boolean>(false);
  const [showKeybarDesktop, setShowKeybarDesktop] = useState<boolean>(false);
  const [terminalBg, setTerminalBg] = useState<string>(
    () => buildXtermTheme().background ?? "#0b1120",
  );

  const viewportHostRef = useRef<HTMLDivElement | null>(null);
  const instancesRef = useRef<Map<string, XtermInstanceEntry>>(new Map());
  const ctrlStickyRef = useRef<boolean>(false);
  const activeTabIdRef = useRef<string | null>(null);
  const isVisibleRef = useRef<boolean>(isVisible);
  const tabsRef = useRef<PtySessionInfo[]>([]);
  const hydratedRef = useRef<Set<string>>(new Set());

  ctrlStickyRef.current = ctrlSticky;
  activeTabIdRef.current = activeTabId;
  isVisibleRef.current = isVisible;
  tabsRef.current = tabs;

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId],
  );

  // Notify parent of running PTY count (for badge / active indicator)
  useEffect(() => {
    if (!onActiveCountChange) return;
    const running = tabs.filter((t) => t.running).length;
    onActiveCountChange(running);
  }, [tabs, onActiveCountChange]);

  // Load available shells once for the shell picker
  useEffect(() => {
    let cancelled = false;
    listAvailableShells()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setShells(list);
        }
      })
      .catch(() => {
        // Non-fatal: falls back to configured default shell
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const shellChoices = useMemo<SelectChoice[]>(() => {
    const items: SelectChoice[] = [
      { value: "auto", name: "Default shell" },
    ];
    for (const s of shells) {
      items.push({ value: s.id, name: s.name });
    }
    return items;
  }, [shells]);

  const sendInput = useCallback((ptyId: string, data: string) => {
    if (!ptyId || !data) return;
    ptyWrite(ptyId, data).catch((err) => {
      setError(
        err instanceof Error ? err.message : "Failed to write to terminal",
      );
    });
  }, []);

  const fitAndSyncPtySize = useCallback((ptyId: string) => {
    const entry = instancesRef.current.get(ptyId);
    if (!entry) return;
    const host = viewportHostRef.current;
    if (!host || !isVisibleRef.current) return;
    // Avoid fitting into a collapsed 0x0 container
    if (host.clientWidth < 16 || host.clientHeight < 16) return;

    try {
      entry.fitAddon.fit();
    } catch {
      return;
    }

    const cols = entry.term.cols;
    const rows = entry.term.rows;
    if (cols > 1 && rows > 0 && (cols !== entry.lastCols || rows !== entry.lastRows)) {
      entry.lastCols = cols;
      entry.lastRows = rows;
      ptyResize(ptyId, cols, rows).catch(() => {
        // PTY may have exited before resize completed
      });
    }
  }, []);

  const disposeInstance = useCallback((ptyId: string) => {
    const entry = instancesRef.current.get(ptyId);
    if (!entry) return;
    for (const d of entry.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore
      }
    }
    try {
      entry.term.dispose();
    } catch {
      // ignore
    }
    entry.container.remove();
    instancesRef.current.delete(ptyId);
    hydratedRef.current.delete(ptyId);
  }, []);

  const ensureXtermInstance = useCallback(
    (pty: PtySessionInfo): XtermInstanceEntry | null => {
      const existing = instancesRef.current.get(pty.id);
      if (existing) return existing;
      const host = viewportHostRef.current;
      if (!host) return null;

      const container = document.createElement("div");
      container.dataset.ptyContainerId = pty.id;
      container.className = "h-full w-full";
      container.style.display =
        activeTabIdRef.current === pty.id ? "block" : "none";
      host.appendChild(container);

      const theme = buildXtermTheme();
      const term = new XTerm({
        cursorBlink: true,
        fontSize: 13,
        lineHeight: 1.25,
        fontFamily:
          'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
        scrollback: 5000,
        allowProposedApi: false,
        theme,
      });

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);

      const webLinksAddon = new WebLinksAddon((_event, uri) => {
        window.open(uri, "_blank", "noopener,noreferrer");
      });
      term.loadAddon(webLinksAddon);

      term.open(container);

      term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        if (ev.type !== "keydown") return true;
        const key = ev.key.toLowerCase();
        // Copy: Ctrl+Shift+C or Cmd+C when text is selected
        if (
          ((ev.ctrlKey && ev.shiftKey && key === "c") ||
            (ev.metaKey && !ev.shiftKey && key === "c")) &&
          term.hasSelection()
        ) {
          const sel = term.getSelection();
          if (sel && navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(sel).catch(() => {});
          }
          return false;
        }
        // Paste: Ctrl+Shift+V
        if (ev.ctrlKey && ev.shiftKey && key === "v") {
          if (navigator.clipboard?.readText) {
            navigator.clipboard
              .readText()
              .then((text) => {
                if (text) sendInput(pty.id, text);
              })
              .catch(() => {});
          }
          return false;
        }
        return true;
      });

      const onDataDisposable = term.onData((rawData: string) => {
        let payload = rawData;
        if (ctrlStickyRef.current && rawData.length === 1) {
          const ctrlSeq = applyCtrlModifier(rawData);
          if (ctrlSeq !== null) {
            payload = ctrlSeq;
          }
          setCtrlSticky(false);
        }
        sendInput(pty.id, payload);
      });

      const entry: XtermInstanceEntry = {
        term,
        fitAddon,
        container,
        lastSeq: 0,
        lastCols: pty.cols,
        lastRows: pty.rows,
        disposables: [onDataDisposable],
      };

      instancesRef.current.set(pty.id, entry);
      return entry;
    },
    [sendInput],
  );

  const hydrateScrollback = useCallback(
    async (pty: PtySessionInfo, forceReset = false) => {
      const entry = ensureXtermInstance(pty);
      if (!entry) return;
      try {
        const sb = await ptyGetScrollback(pty.id);
        if (!instancesRef.current.has(pty.id)) return;
        if (forceReset || sb.seq > entry.lastSeq) {
          if (sb.data) {
            if (forceReset || entry.lastSeq > 0) {
              entry.term.reset();
            }
            entry.term.write(sb.data);
          }
          entry.lastSeq = sb.seq;
        }
        hydratedRef.current.add(pty.id);
        setTabs((prev) =>
          prev.map((t) =>
            t.id === pty.id
              ? { ...t, running: sb.running, exitCode: sb.exitCode }
              : t,
          ),
        );
      } catch {
        // Ignore if PTY was closed in the meantime
      }
    },
    [ensureXtermInstance],
  );

  const handleCreateTab = useCallback(
    async (shellOverride?: string, cwdOverride?: string) => {
      setIsCreating(true);
      setError(null);
      try {
        const shellChoice =
          shellOverride ?? (selectedShell !== "auto" ? selectedShell : null);
        const created = normalizeCreatedPtySession(
          await ptyCreate({
            sessionId,
            cwd: cwdOverride ?? workingDir ?? null,
            shell: shellChoice,
            cols: 80,
            rows: 24,
          }),
        );
        if (!created) {
          setError(t("terminal.errors.invalidSession"));
          return;
        }
        setTabs((prev) => [...prev, created]);
        setActiveTabId(created.id);
        activeTabIdRef.current = created.id;
        ensureXtermInstance(created);
        requestAnimationFrame(() => {
          fitAndSyncPtySize(created.id);
          instancesRef.current.get(created.id)?.term.focus();
        });
        // Hydrate any early banner output emitted before listener attached
        void hydrateScrollback(created, false);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to start terminal",
        );
      } finally {
        setIsCreating(false);
      }
    },
    [
      sessionId,
      workingDir,
      selectedShell,
      ensureXtermInstance,
      fitAndSyncPtySize,
      hydrateScrollback,
      t,
    ],
  );

  const handleCloseTab = useCallback(
    async (ptyId: string) => {
      disposeInstance(ptyId);
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === ptyId);
        const next = prev.filter((t) => t.id !== ptyId);
        if (activeTabIdRef.current === ptyId) {
          const fallback = next[Math.max(0, idx - 1)]?.id ?? null;
          setActiveTabId(fallback);
          activeTabIdRef.current = fallback;
        }
        return next;
      });
      try {
        await ptyClose(ptyId);
      } catch {
        // Ignore if already closed on backend
      }
    },
    [disposeInstance],
  );

  const handleRestartTab = useCallback(
    async (tab: PtySessionInfo) => {
      const cwd = tab.cwd || workingDir;
      await handleCloseTab(tab.id);
      await handleCreateTab(undefined, cwd);
    },
    [workingDir, handleCloseTab, handleCreateTab],
  );

  const matchShellChoice = useCallback(
    (ptyShell?: string | null): string | null => {
      if (!ptyShell || shells.length === 0) return null;
      const normalized = ptyShell.toLowerCase();
      const baseName = normalized.split(/[\\/]/).pop() ?? normalized;
      const match = shells.find((s) => {
        const execNorm = s.executable.toLowerCase();
        const execBase = execNorm.split(/[\\/]/).pop() ?? execNorm;
        return (
          s.id.toLowerCase() === normalized ||
          execNorm === normalized ||
          execBase === baseName
        );
      });
      return match?.id ?? null;
    },
    [shells],
  );

  // Keep the shell selector synced with the active tab's shell when switching tabs
  useEffect(() => {
    if (!activeTab) return;
    const matched = matchShellChoice(activeTab.shell);
    if (matched) {
      setSelectedShell(matched);
    }
  }, [activeTab?.id, activeTab?.shell, matchShellChoice]);

  const handleSelectShell = useCallback(
    async (nextShell: string) => {
      setSelectedShell(nextShell);
      const currentTab = tabsRef.current.find(
        (t) => t.id === activeTabIdRef.current,
      );
      if (!currentTab) return;

      // Avoid respawning if the active tab is already running this shell
      const currentMatched = matchShellChoice(currentTab.shell);
      if (nextShell !== "auto" && currentMatched === nextShell) return;

      setIsCreating(true);
      setError(null);
      try {
        const shellChoice = nextShell !== "auto" ? nextShell : null;
        const created = normalizeCreatedPtySession(
          await ptyCreate({
            sessionId,
            cwd: currentTab.cwd || workingDir || null,
            shell: shellChoice,
            cols: 80,
            rows: 24,
          }),
        );
        if (!created) {
          setError(t("terminal.errors.invalidSession"));
          return;
        }
        const oldId = currentTab.id;
        setTabs((prev) =>
          prev.map((t) => (t.id === oldId ? created : t)),
        );
        setActiveTabId(created.id);
        activeTabIdRef.current = created.id;
        disposeInstance(oldId);
        ensureXtermInstance(created);
        requestAnimationFrame(() => {
          fitAndSyncPtySize(created.id);
          instancesRef.current.get(created.id)?.term.focus();
        });
        void hydrateScrollback(created, false);
        ptyClose(oldId).catch(() => {
          // Ignore if already closed on backend
        });
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to switch terminal shell",
        );
      } finally {
        setIsCreating(false);
      }
    },
    [
      sessionId,
      workingDir,
      matchShellChoice,
      disposeInstance,
      ensureXtermInstance,
      fitAndSyncPtySize,
      hydrateScrollback,
      t,
    ],
  );

  // Sync container visibility & focus when activeTabId or isVisible changes
  useEffect(() => {
    for (const [id, entry] of instancesRef.current.entries()) {
      entry.container.style.display = id === activeTabId ? "block" : "none";
    }
    if (isVisible && activeTabId) {
      const tab = tabsRef.current.find((t) => t.id === activeTabId);
      if (tab) {
        ensureXtermInstance(tab);
      }
      requestAnimationFrame(() => {
        fitAndSyncPtySize(activeTabId);
        instancesRef.current.get(activeTabId)?.term.focus();
      });
    }
  }, [activeTabId, isVisible, ensureXtermInstance, fitAndSyncPtySize]);

  // Initial load for session: discover existing PTYs or auto-spawn the first tab
  useEffect(() => {
    let cancelled = false;
    setIsInitializing(true);
    setError(null);

    // Clean up xterm instances from previous sessionId
    for (const id of Array.from(instancesRef.current.keys())) {
      disposeInstance(id);
    }

    ptyList(sessionId)
      .then(async (existing) => {
        if (cancelled) return;
        if (existing.length > 0) {
          setTabs(existing);
          const firstId = existing[0].id;
          setActiveTabId(firstId);
          activeTabIdRef.current = firstId;
          for (const pty of existing) {
            ensureXtermInstance(pty);
            void hydrateScrollback(pty, false);
          }
          requestAnimationFrame(() => {
            fitAndSyncPtySize(firstId);
          });
        } else {
          setTabs([]);
          setActiveTabId(null);
          activeTabIdRef.current = null;
          // Auto-spawn first terminal when panel is opened with no active tabs
          if (isVisibleRef.current) {
            await handleCreateTab();
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : "Failed to load terminal sessions",
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsInitializing(false);
        }
      });

    return () => {
      cancelled = true;
    };
    // Only re-run when sessionId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Subscribe to backend PTY output, exit, and WebSocket reconnect events
  useEffect(() => {
    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    const setup = async () => {
      const unlistenOutput = await backendListen<PtyOutputEvent>(
        "pty-output",
        (ev) => {
          const payload = ev.payload;
          if (!payload || !payload.ptyId) return;
          const entry = instancesRef.current.get(payload.ptyId);
          if (!entry) return;
          if (payload.seq > 0 && payload.seq <= entry.lastSeq) return;
          entry.lastSeq = Math.max(entry.lastSeq, payload.seq);
          if (payload.data) {
            entry.term.write(payload.data);
          }
        },
      );
      if (cancelled) {
        unlistenOutput();
        return;
      }
      unlisteners.push(unlistenOutput);

      const unlistenExit = await backendListen<PtyExitEvent>(
        "pty-exit",
        (ev) => {
          const payload = ev.payload;
          if (!payload || !payload.ptyId) return;
          setTabs((prev) =>
            prev.map((t) =>
              t.id === payload.ptyId
                ? {
                    ...t,
                    running: false,
                    exitCode: payload.exitCode ?? null,
                  }
                : t,
            ),
          );
        },
      );
      if (cancelled) {
        unlistenExit();
        return;
      }
      unlisteners.push(unlistenExit);

      const unlistenReconnect = await backendListen<unknown>(
        "ws-reconnected",
        () => {
          // Re-sync PTY list and replay missed scrollback after network reconnect
          ptyList(sessionId)
            .then((latest) => {
              setTabs(latest);
              for (const pty of latest) {
                ensureXtermInstance(pty);
                void hydrateScrollback(pty, true);
              }
              if (
                activeTabIdRef.current &&
                !latest.some((t) => t.id === activeTabIdRef.current)
              ) {
                const nextId = latest[0]?.id ?? null;
                setActiveTabId(nextId);
                activeTabIdRef.current = nextId;
              }
            })
            .catch(() => {});
        },
      );
      if (cancelled) {
        unlistenReconnect();
        return;
      }
      unlisteners.push(unlistenReconnect);
    };

    void setup();

    return () => {
      cancelled = true;
      for (const un of unlisteners) {
        try {
          un();
        } catch {
          // ignore
        }
      }
    };
  }, [sessionId, ensureXtermInstance, hydrateScrollback]);

  // Sync Helix theme changes to all mounted xterm instances
  useEffect(() => {
    const syncTheme = () => {
      const nextTheme = buildXtermTheme();
      setTerminalBg(nextTheme.background ?? "#0b1120");
      for (const entry of instancesRef.current.values()) {
        entry.term.options.theme = nextTheme;
      }
    };
    const unsubscribe = subscribeToThemeChanges(syncTheme);
    return unsubscribe;
  }, []);

  // ResizeObserver for automatic fit + backend PTY resize
  useEffect(() => {
    const host = viewportHostRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const observer = new ResizeObserver(() => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (activeTabIdRef.current) {
          fitAndSyncPtySize(activeTabIdRef.current);
        }
      });
    });
    observer.observe(host);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [fitAndSyncPtySize]);

  // Clean up xterm DOM instances on unmount (backend PTYs stay alive until explicitly closed)
  useEffect(() => {
    return () => {
      for (const id of Array.from(instancesRef.current.keys())) {
        disposeInstance(id);
      }
    };
  }, [disposeInstance]);

  const handleCopySelection = useCallback(() => {
    if (!activeTabId) return;
    const entry = instancesRef.current.get(activeTabId);
    if (!entry) return;
    const text = entry.term.getSelection();
    if (text && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
  }, [activeTabId]);

  const handlePasteClipboard = useCallback(() => {
    if (!activeTabId) return;
    if (navigator.clipboard?.readText) {
      navigator.clipboard
        .readText()
        .then((text) => {
          if (text) sendInput(activeTabId, text);
          instancesRef.current.get(activeTabId)?.term.focus();
        })
        .catch(() => {});
    }
  }, [activeTabId, sendInput]);

  const handleClearTerminal = useCallback(() => {
    if (!activeTabId) return;
    const entry = instancesRef.current.get(activeTabId);
    if (entry) {
      entry.term.clear();
      entry.term.focus();
    }
  }, [activeTabId]);

  const sendSpecialKey = useCallback(
    (seq: string) => {
      if (!activeTabId) return;
      sendInput(activeTabId, seq);
      instancesRef.current.get(activeTabId)?.term.focus();
    },
    [activeTabId, sendInput],
  );

  return (
    <div
      data-testid="terminal-panel"
      data-terminal-panel="true"
      className="flex-1 flex flex-col min-w-0 min-h-0 bg-background text-foreground"
    >
      {/* Terminal tab bar (full-width row with pinned "+" button) */}
      <div
        data-testid="terminal-tabbar"
        className="flex items-center gap-1 px-2 py-1.5 border-b border-border bg-muted/30 shrink-0"
      >
        <div
          role="tablist"
          aria-label="Terminal tabs"
          className="flex items-center gap-1 overflow-x-auto no-scrollbar min-w-0 flex-1"
        >
          {tabs.map((tab, index) => {
            const isActive = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                data-testid={`terminal-tab-${tab.id}`}
                className={cn(
                  "inline-flex items-center rounded text-xs transition-colors shrink-0 border",
                  isActive
                    ? "bg-background text-foreground border-border font-medium shadow-sm"
                    : "border-transparent text-muted-foreground hover:text-foreground hover:bg-accent/70",
                )}
              >
                <button
                  type="button"
                  onClick={() => setActiveTabId(tab.id)}
                  className="inline-flex items-center gap-1.5 pl-2 pr-1 py-1 text-left max-w-[140px]"
                  title={`${tab.title} (${tab.cwd})`}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full shrink-0",
                      tab.running ? "bg-emerald-500" : "bg-muted-foreground/50",
                    )}
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {tab.title}
                    {tabs.length > 1 ? ` ${index + 1}` : ""}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`Close terminal ${tab.title}`}
                  title="Close terminal"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleCloseTab(tab.id);
                  }}
                  className="pr-1.5 pl-0.5 py-1 text-muted-foreground hover:text-foreground shrink-0"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {shells.length > 1 && (
            <div className="w-[128px] shrink-0">
              <SearchableConfigSelect
                ariaLabel="Shell profile"
                optionName="Shell"
                choices={shellChoices}
                value={selectedShell}
                onChange={(val) => void handleSelectShell(val)}
                disabled={isCreating}
                variant="compact"
              />
            </div>
          )}
          <button
            type="button"
            aria-label="New terminal tab"
            title="New terminal tab"
            disabled={isCreating}
            onClick={() => void handleCreateTab()}
            className="h-7 w-7 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0 disabled:opacity-50"
          >
            {isCreating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Working directory & toolbar sub-bar */}
      <div
        data-testid="terminal-toolbar"
        className="flex items-center justify-between gap-2 px-2 py-1 border-b border-border/60 bg-muted/15 text-[11px] text-muted-foreground shrink-0 min-w-0"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {remoteWorkerName && (
            <span
              data-testid="terminal-remote-worker-badge"
              title={`Remote terminal on ${remoteWorkerName}${workingDir ? ` · ${workingDir}` : ""}`}
              className={cn(
                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium shrink-0 max-w-[140px]",
                getWorkerKindStyle(remoteWorkerKind).sidebarBadge,
              )}
            >
              <Server className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{remoteWorkerName}</span>
            </span>
          )}
          {activeTab && (
            <span
              data-testid="terminal-cwd"
              className="font-mono truncate"
              title={activeTab.cwd}
            >
              {activeTab.cwd}
            </span>
          )}
          {activeTab && !activeTab.running && (
            <div className="flex items-center gap-1.5 shrink-0">
              <span className="text-amber-500 font-medium">
                Exited
                {typeof activeTab.exitCode === "number"
                  ? ` (${activeTab.exitCode})`
                  : ""}
              </span>
              <button
                type="button"
                onClick={() => void handleRestartTab(activeTab)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted hover:bg-accent text-foreground transition-colors"
              >
                <RotateCw className="h-3 w-3" />
                <span>Restart</span>
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            aria-label="Copy selection"
            title="Copy selection (Ctrl+Shift+C)"
            disabled={!activeTabId}
            onClick={handleCopySelection}
            className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-40"
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Paste clipboard"
            title="Paste clipboard (Ctrl+Shift+V)"
            disabled={!activeTabId}
            onClick={handlePasteClipboard}
            className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-40"
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Clear terminal"
            title="Clear terminal buffer"
            disabled={!activeTabId}
            onClick={handleClearTerminal}
            className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-40"
          >
            <Eraser className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="Toggle touch keybar"
            title="Toggle touch keybar"
            onClick={() => setShowKeybarDesktop((v) => !v)}
            className={cn(
              "hidden md:inline-flex h-6 w-6 items-center justify-center rounded transition-colors",
              showKeybarDesktop
                ? "bg-muted text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-accent",
            )}
          >
            <Keyboard className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="px-3 py-1.5 text-xs bg-destructive/15 text-destructive border-b border-destructive/30 flex items-center justify-between gap-2 shrink-0"
        >
          <span className="truncate">{error}</span>
          <button
            type="button"
            aria-label="Dismiss terminal error"
            onClick={() => setError(null)}
            className="text-destructive/80 hover:text-destructive"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Main xterm.js viewport */}
      <div
        className="relative flex-1 min-h-0 min-w-0 overflow-hidden"
        style={{ backgroundColor: terminalBg }}
      >
        <div
          ref={viewportHostRef}
          data-testid="terminal-viewport"
          className="h-full w-full p-1.5"
        />

        {!isInitializing && tabs.length === 0 && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center bg-background/95">
            <TerminalIcon className="h-8 w-8 text-muted-foreground/60" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">
                No active terminal tabs
              </p>
              <p className="text-xs text-muted-foreground max-w-xs">
                Launch an interactive shell scoped to this session&apos;s
                workspace directory.
              </p>
            </div>
            <button
              type="button"
              disabled={isCreating}
              onClick={() => void handleCreateTab()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Terminal</span>
            </button>
          </div>
        )}
      </div>

      {/* Mobile PWA touch keybar (always shown on mobile, toggleable on desktop) */}
      <div
        data-testid="terminal-touch-keybar"
        aria-label="Terminal touch keybar"
        className={cn(
          "items-center gap-1 px-2 py-1.5 border-t border-border bg-muted/40 overflow-x-auto no-scrollbar shrink-0",
          showKeybarDesktop ? "flex" : "flex md:hidden",
        )}
      >
        <button
          type="button"
          aria-pressed={ctrlSticky}
          onClick={() => setCtrlSticky((v) => !v)}
          className={cn(
            "h-8 px-2.5 rounded text-xs font-mono border transition-colors shrink-0",
            ctrlSticky
              ? "bg-primary text-primary-foreground border-primary font-semibold"
              : "bg-background text-foreground border-border hover:bg-accent",
          )}
        >
          Ctrl
        </button>
        <button
          type="button"
          onClick={() => sendSpecialKey("\x1b")}
          className="h-8 px-2.5 rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          Esc
        </button>
        <button
          type="button"
          onClick={() => sendSpecialKey("\t")}
          className="h-8 px-2.5 rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          Tab
        </button>
        <button
          type="button"
          aria-label="Send Ctrl+C"
          onClick={() => {
            setCtrlSticky(false);
            sendSpecialKey("\x03");
          }}
          className="h-8 px-2.5 rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          ^C
        </button>
        <button
          type="button"
          aria-label="Arrow Up"
          onClick={() => sendSpecialKey("\x1b[A")}
          className="h-8 w-8 inline-flex items-center justify-center rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          ↑
        </button>
        <button
          type="button"
          aria-label="Arrow Down"
          onClick={() => sendSpecialKey("\x1b[B")}
          className="h-8 w-8 inline-flex items-center justify-center rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          ↓
        </button>
        <button
          type="button"
          aria-label="Arrow Left"
          onClick={() => sendSpecialKey("\x1b[D")}
          className="h-8 w-8 inline-flex items-center justify-center rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          ←
        </button>
        <button
          type="button"
          aria-label="Arrow Right"
          onClick={() => sendSpecialKey("\x1b[C")}
          className="h-8 w-8 inline-flex items-center justify-center rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          →
        </button>
        <button
          type="button"
          onClick={() => sendSpecialKey("\r")}
          className="h-8 px-2.5 rounded text-xs font-mono bg-background text-foreground border border-border hover:bg-accent transition-colors shrink-0"
        >
          Enter
        </button>
      </div>
    </div>
  );
}
