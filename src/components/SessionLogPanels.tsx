import { useCallback, useEffect, useRef, useState } from "react";
import type { AcpConsoleEntry, AcpLogEntry } from "../types";
import { JumpToLatestButton } from "./JumpToLatestButton";
import {
  ACP_LOG_ENTRIES_CHUNK,
  CONSOLE_ENTRIES_CHUNK,
  INITIAL_ACP_LOG_ENTRIES,
  INITIAL_CONSOLE_ENTRIES,
  useStableEntryKey,
  useTailWindow,
} from "../utils/tailWindow";
import {
  useLoadEarlierScrollRestore,
  useScrollFollow,
} from "../utils/scrollFollow";

function LoadEarlierButton({
  hiddenCount,
  onClick,
}: {
  hiddenCount: number;
  onClick: () => void;
}) {
  return (
    <div className="flex justify-center pb-1">
      <button
        type="button"
        onClick={onClick}
        className="px-2 py-0.5 rounded border border-border bg-muted/40 text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
      >
        Load earlier ({hiddenCount} hidden)
      </button>
    </div>
  );
}

export interface AcpConsolePanelProps {
  entries: AcpConsoleEntry[];
  sessionId: string;
  autoScroll: boolean;
}

export function AcpConsolePanel({
  entries,
  sessionId,
  autoScroll,
}: AcpConsolePanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const getEntryKey = useStableEntryKey<AcpConsoleEntry>();
  const {
    visibleItems,
    hiddenCount,
    hasEarlier,
    loadEarlier,
    pinStart,
    releaseStart,
  } = useTailWindow(entries, {
    initialCount: INITIAL_CONSOLE_ENTRIES,
    chunkSize: CONSOLE_ENTRIES_CHUNK,
    resetKey: sessionId,
  });
  const captureBeforeLoadEarlier = useLoadEarlierScrollRestore(
    containerRef,
    visibleItems.length,
  );
  const handleLoadEarlier = useCallback(() => {
    captureBeforeLoadEarlier();
    loadEarlier();
  }, [captureBeforeLoadEarlier, loadEarlier]);
  const scroll = useScrollFollow({
    containerRef,
    enabled: autoScroll,
    contentKey: entries,
    resetKey: sessionId,
    hasContent: entries.length > 0,
    onScrollAway: pinStart,
    onReturnToBottom: releaseStart,
  });

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={containerRef}
        data-testid="acp-console-scroll"
        onScroll={scroll.handleScroll}
        className="flex-1 min-w-0 overflow-auto p-3 font-mono text-xs space-y-2"
      >
        {entries.length === 0 ? (
          <p className="text-muted-foreground">
            No console output yet. Tool commands, stdout, and agent stderr will
            appear here.
          </p>
        ) : (
          <>
            {hasEarlier && (
              <LoadEarlierButton
                hiddenCount={hiddenCount}
                onClick={handleLoadEarlier}
              />
            )}
            {visibleItems.map((entry) => {
              const key = getEntryKey(entry);
              return (
                <div
                  key={key}
                  data-testid="acp-console-entry"
                  className="border-b border-border/60 pb-1.5 last:border-b-0"
                >
                  <div className="flex items-center gap-2 text-[10px] text-muted-foreground mb-0.5">
                    <span>{entry.timestamp.slice(11, 19)}</span>
                    <span
                      className={
                        entry.source === "stderr"
                          ? "text-amber-600 dark:text-amber-400"
                          : entry.source === "command"
                            ? "text-cyan-600 dark:text-cyan-400"
                            : entry.source === "thought"
                              ? "text-purple-600 dark:text-purple-400"
                              : entry.source === "info"
                                ? "text-sky-600 dark:text-sky-400"
                                : "text-emerald-600 dark:text-emerald-400"
                      }
                    >
                      [{entry.source}]
                    </span>
                    {entry.title && (
                      <span className="truncate text-muted-foreground">
                        {entry.title}
                      </span>
                    )}
                  </div>
                  <pre
                    className={`whitespace-pre-wrap break-words ${
                      entry.source === "command"
                        ? "text-cyan-700 dark:text-cyan-300"
                        : entry.source === "stderr"
                          ? "text-amber-700 dark:text-amber-200"
                          : entry.source === "thought"
                            ? "text-purple-700 dark:text-purple-200 italic"
                            : entry.source === "info"
                              ? "text-sky-700 dark:text-sky-200"
                              : "text-foreground/90"
                    }`}
                  >
                    {entry.text}
                  </pre>
                </div>
              );
            })}
          </>
        )}
      </div>
      <JumpToLatestButton
        show={scroll.showJumpToLatest && entries.length > 0}
        hasUnreadBelow={scroll.hasUnreadBelow}
        onClick={scroll.jumpToLatest}
      />
    </div>
  );
}

export interface AcpLogPanelProps {
  entries: AcpLogEntry[];
  sessionId: string;
  autoScroll: boolean;
}

export function AcpLogPanel({
  entries,
  sessionId,
  autoScroll,
}: AcpLogPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const getEntryKey = useStableEntryKey<AcpLogEntry>();
  const [openKeys, setOpenKeys] = useState<Set<number>>(() => new Set());
  const lastSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (lastSessionIdRef.current !== sessionId) {
      lastSessionIdRef.current = sessionId;
      setOpenKeys(new Set());
    }
  }, [sessionId]);
  useEffect(() => {
    if (entries.length === 0) {
      setOpenKeys((prev) => (prev.size === 0 ? prev : new Set()));
    }
  }, [entries.length]);
  const toggleOpen = useCallback((key: number) => {
    setOpenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const {
    visibleItems,
    hiddenCount,
    hasEarlier,
    loadEarlier,
    pinStart,
    releaseStart,
  } = useTailWindow(entries, {
    initialCount: INITIAL_ACP_LOG_ENTRIES,
    chunkSize: ACP_LOG_ENTRIES_CHUNK,
    resetKey: sessionId,
  });
  const captureBeforeLoadEarlier = useLoadEarlierScrollRestore(
    containerRef,
    visibleItems.length,
  );
  const handleLoadEarlier = useCallback(() => {
    captureBeforeLoadEarlier();
    loadEarlier();
  }, [captureBeforeLoadEarlier, loadEarlier]);
  const scroll = useScrollFollow({
    containerRef,
    enabled: autoScroll,
    contentKey: entries,
    resetKey: sessionId,
    hasContent: entries.length > 0,
    onScrollAway: pinStart,
    onReturnToBottom: releaseStart,
  });

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={containerRef}
        data-testid="acp-log-scroll"
        onScroll={scroll.handleScroll}
        className="flex-1 min-w-0 overflow-auto p-2.5 md:p-2 font-mono text-xs space-y-1"
      >
        {entries.length === 0 ? (
          <p className="text-muted-foreground">No ACP traffic yet.</p>
        ) : (
          <>
            {hasEarlier && (
              <LoadEarlierButton
                hiddenCount={hiddenCount}
                onClick={handleLoadEarlier}
              />
            )}
            {visibleItems.map((entry) => {
              const key = getEntryKey(entry);
              const isOpen = openKeys.has(key);
              return (
                <details
                  key={key}
                  data-testid="acp-log-entry"
                  open={isOpen}
                  className="border-b border-border/60 pb-1"
                >
                  <summary
                    className="cursor-pointer select-none py-1.5 md:py-0.5 break-words"
                    onClick={(event) => {
                      event.preventDefault();
                      toggleOpen(key);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        toggleOpen(key);
                      }
                    }}
                  >
                    <span className="text-muted-foreground mr-2">
                      {entry.timestamp.slice(11, 19)}
                    </span>
                    <span
                      className={
                        entry.direction === "error" ||
                        entry.direction === "stderr"
                          ? "text-red-600 dark:text-red-400 mr-2"
                          : entry.direction === "out"
                            ? "text-primary mr-2"
                            : "text-green-700 dark:text-green-400 mr-2"
                      }
                    >
                      [{entry.direction}]
                    </span>
                    <span>{entry.summary}</span>
                  </summary>
                  {isOpen && (
                    <pre className="mt-1 pl-4 text-muted-foreground whitespace-pre-wrap break-all">
                      {entry.raw}
                    </pre>
                  )}
                </details>
              );
            })}
          </>
        )}
      </div>
      <JumpToLatestButton
        show={scroll.showJumpToLatest && entries.length > 0}
        hasUnreadBelow={scroll.hasUnreadBelow}
        onClick={scroll.jumpToLatest}
      />
    </div>
  );
}
