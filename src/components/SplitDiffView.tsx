import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { cn } from "../lib/utils";
import type {
  DiffLineComment,
  DiffLineSide,
  ParsedDiffHunk,
  ParsedDiffLine,
} from "../utils/diffComments";
import {
  MAX_DIFF_SPLIT_RATIO,
  MIN_DIFF_SPLIT_RATIO,
  clampDiffSplitRatio,
  getDiffLineCode,
  type SplitDiffRow,
} from "../utils/diffView";

export interface SplitActiveLineSelection {
  filePath: string;
  side: DiffLineSide;
  anchorLine: number;
  startLine: number;
  endLine: number;
  editingCommentId?: string;
}

interface SplitDiffViewProps {
  filePath: string;
  splitRows: SplitDiffRow[];
  hunks: ParsedDiffHunk[];
  wordWrap: boolean;
  splitRatio: number;
  onSplitRatioChange: (ratio: number, commit?: boolean) => void;
  onSplitRatioAdjust?: (delta: number) => void;
  onSplitRatioReset: () => void;
  inlineCommentingEnabled: boolean;
  activeSelection: SplitActiveLineSelection | null;
  fileDraftNotes: DiffLineComment[];
  onSelectLine: (
    pl: ParsedDiffLine,
    shiftKey: boolean,
    sideOverride?: DiffLineSide,
  ) => void;
  renderHunkRevertControls: (
    hunk: ParsedDiffHunk | null,
    hunkKey: string | null,
  ) => React.ReactNode;
  renderLineNotes: (
    anchoredNotes: DiffLineComment[],
    showEditor: boolean,
  ) => React.ReactNode;
  truncatedFooter: React.ReactNode;
}

export const SplitDiffView: React.FC<SplitDiffViewProps> = ({
  filePath,
  splitRows,
  hunks,
  wordWrap,
  splitRatio,
  onSplitRatioChange,
  onSplitRatioAdjust,
  onSplitRatioReset,
  inlineCommentingEnabled,
  activeSelection,
  fileDraftNotes,
  onSelectLine,
  renderHunkRevertControls,
  renderLineNotes,
  truncatedFooter,
}) => {
  const { t } = useTranslation("git");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const oldScrollbarRef = useRef<HTMLDivElement | null>(null);
  const newScrollbarRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [maxCodeWidths, setMaxCodeWidths] = useState<{
    old: number;
    new: number;
  }>({ old: 0, new: 0 });

  const hasPairedRows = splitRows.some(
    (row) => row.kind === "change" || row.kind === "context",
  );

  // Clean up any active pointer drag listeners / body styles on unmount.
  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  // Track container width so per-pane unwrapped horizontal scrollbars appear only when needed.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = (w: number) => {
      setContainerWidth((prev) => (prev === w ? prev : w));
    };
    updateWidth(Math.round(el.clientWidth || el.getBoundingClientRect().width || 0));
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateWidth(Math.round(entry.contentRect.width));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Measure the widest unwrapped code span in each pane once per diff/mode change.
  useLayoutEffect(() => {
    if (wordWrap) {
      setMaxCodeWidths((prev) =>
        prev.old === 0 && prev.new === 0 ? prev : { old: 0, new: 0 },
      );
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    let maxOld = 0;
    let maxNew = 0;
    const oldSpans = container.querySelectorAll<HTMLElement>(
      '[data-split-code-span="old"]',
    );
    for (const span of oldSpans) {
      const w = span.offsetWidth;
      if (w > maxOld) maxOld = w;
    }
    const newSpans = container.querySelectorAll<HTMLElement>(
      '[data-split-code-span="new"]',
    );
    for (const span of newSpans) {
      const w = span.offsetWidth;
      if (w > maxNew) maxNew = w;
    }
    setMaxCodeWidths((prev) =>
      prev.old === maxOld && prev.new === maxNew
        ? prev
        : { old: maxOld, new: maxNew },
    );
  }, [wordWrap, splitRows, inlineCommentingEnabled]);

  // Keep CSS scroll offset custom properties aligned with scrollbar positions (or reset when wrapped).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (wordWrap) {
      el.style.setProperty("--diff-split-old-scroll-x", "0px");
      el.style.setProperty("--diff-split-new-scroll-x", "0px");
      if (oldScrollbarRef.current) oldScrollbarRef.current.scrollLeft = 0;
      if (newScrollbarRef.current) newScrollbarRef.current.scrollLeft = 0;
      return;
    }
    const syncOffsets = () => {
      el.style.setProperty(
        "--diff-split-old-scroll-x",
        `${oldScrollbarRef.current?.scrollLeft ?? 0}px`,
      );
      el.style.setProperty(
        "--diff-split-new-scroll-x",
        `${newScrollbarRef.current?.scrollLeft ?? 0}px`,
      );
    };
    syncOffsets();
    const rafId = requestAnimationFrame(syncOffsets);
    return () => cancelAnimationFrame(rafId);
  }, [
    wordWrap,
    splitRatio,
    containerWidth,
    maxCodeWidths.old,
    maxCodeWidths.new,
  ]);

  // Forward horizontal wheel / Shift+wheel gestures directly to the hovered pane's horizontal scrollbar.
  useEffect(() => {
    if (wordWrap) return;
    const container = containerRef.current;
    if (!container) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("textarea, input, [contenteditable]")) return;

      const rawHorizontalDelta =
        Math.abs(e.deltaX) > Math.abs(e.deltaY)
          ? e.deltaX
          : e.shiftKey && e.deltaY !== 0
            ? e.deltaY
            : 0;
      if (rawHorizontalDelta === 0) return;

      const horizontalDelta =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? rawHorizontalDelta * 16
          : rawHorizontalDelta;

      const sideEl = target?.closest?.("[data-side]") as HTMLElement | null;
      let side = sideEl?.dataset.side;
      if (side !== "old" && side !== "new") {
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        side =
          ((e.clientX - rect.left) / rect.width) * 100 < splitRatio
            ? "old"
            : "new";
      }

      const scrollbar =
        side === "old" ? oldScrollbarRef.current : newScrollbarRef.current;
      if (!scrollbar) return;
      const maxScroll = scrollbar.scrollWidth - scrollbar.clientWidth;
      if (maxScroll <= 0) return;

      const prev = scrollbar.scrollLeft;
      const next = Math.max(0, Math.min(maxScroll, prev + horizontalDelta));
      if (next !== prev) {
        scrollbar.scrollLeft = next;
        container.style.setProperty(
          side === "old"
            ? "--diff-split-old-scroll-x"
            : "--diff-split-new-scroll-x",
          `${next}px`,
        );
        e.preventDefault();
      }
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [wordWrap, splitRatio]);

  const handleDividerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    dragCleanupRef.current?.();

    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      handleEl.setPointerCapture?.(pointerId);
    } catch {
      // Ignore if pointer capture is unavailable (e.g. synthetic events)
    }

    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    setIsDragging(true);

    let latestRatio = splitRatio;
    const onMove = (ev: PointerEvent) => {
      if (
        typeof pointerId === "number" &&
        typeof ev.pointerId === "number" &&
        ev.pointerId !== pointerId
      ) {
        return;
      }
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const nextRatio = clampDiffSplitRatio(
        ((ev.clientX - rect.left) / rect.width) * 100,
      );
      latestRatio = nextRatio;
      onSplitRatioChange(nextRatio, false);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      try {
        handleEl.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore
      }
      setIsDragging(false);
      dragCleanupRef.current = null;
    };

    const onEnd = (ev: PointerEvent) => {
      if (
        typeof pointerId === "number" &&
        typeof ev.pointerId === "number" &&
        ev.pointerId !== pointerId
      ) {
        return;
      }
      cleanup();
      onSplitRatioChange(latestRatio, true);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };

  const handleDividerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 5;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (onSplitRatioAdjust) {
        onSplitRatioAdjust(-step);
      } else {
        onSplitRatioChange(clampDiffSplitRatio(splitRatio - step), true);
      }
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (onSplitRatioAdjust) {
        onSplitRatioAdjust(step);
      } else {
        onSplitRatioChange(clampDiffSplitRatio(splitRatio + step), true);
      }
    } else if (e.key === "Home") {
      e.preventDefault();
      onSplitRatioReset();
    }
  };

  const gridTemplateColumns = `minmax(0, ${splitRatio}%) minmax(0, ${100 - splitRatio}%)`;
  const gutterWidth = (inlineCommentingEnabled ? 24 : 0) + 36;
  const oldCodeViewport = Math.max(
    0,
    Math.floor(containerWidth * (splitRatio / 100) - gutterWidth),
  );
  const newCodeViewport = Math.max(
    0,
    Math.floor(containerWidth * ((100 - splitRatio) / 100) - gutterWidth),
  );
  const oldOverflows =
    !wordWrap && containerWidth > 0 && maxCodeWidths.old > oldCodeViewport + 1;
  const newOverflows =
    !wordWrap && containerWidth > 0 && maxCodeWidths.new > newCodeViewport + 1;
  const hasAnyOverflow = oldOverflows || newOverflows;

  const renderSplitCell = (
    side: DiffLineSide,
    line: ParsedDiffLine | null,
  ) => {
    const lineNumber = line
      ? side === "old"
        ? line.oldLine
        : line.newLine
      : null;
    const testId =
      side === "old" ? "diff-split-old-cell" : "diff-split-new-cell";
    if (!line || lineNumber === null) {
      return (
        <div
          data-testid={testId}
          data-side={side}
          data-empty="true"
          aria-hidden="true"
          className="min-w-0 bg-muted/15"
        />
      );
    }
    const isCommentable =
      inlineCommentingEnabled &&
      (line.type === "add" ||
        line.type === "del" ||
        line.type === "context");
    const isSelected = Boolean(
      activeSelection &&
        activeSelection.filePath === filePath &&
        activeSelection.side === side &&
        lineNumber >= activeSelection.startLine &&
        lineNumber <= activeSelection.endLine,
    );
    let cellClass = "text-foreground/85";
    if (line.type === "add") {
      cellClass =
        "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300";
    } else if (line.type === "del") {
      cellClass = "bg-rose-500/15 text-rose-800 dark:text-rose-300";
    }
    const code = getDiffLineCode(line);
    return (
      <div
        data-testid={testId}
        data-side={side}
        data-line-number={lineNumber}
        className={cn(
          "group/line min-w-0 flex items-stretch overflow-hidden",
          cellClass,
          isSelected &&
            "bg-sky-500/20 ring-1 ring-inset ring-sky-500/40",
        )}
      >
        {isCommentable && (
          <button
            type="button"
            aria-label={t("diffReview.hunk.addNoteAriaLabel", {
              path: filePath,
              side,
              line: lineNumber,
            })}
            title={t("diffReview.hunk.addNoteTitle")}
            onClick={(e) => onSelectLine(line, e.shiftKey, side)}
            className={cn(
              "w-6 shrink-0 flex items-center justify-center border-r border-border/40 text-sky-600 dark:text-sky-400 hover:bg-sky-500/20 transition-opacity select-none",
              isSelected
                ? "opacity-100 bg-sky-500/20"
                : "opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100",
            )}
          >
            <Plus className="h-3 w-3" />
          </button>
        )}
        <span
          aria-hidden="true"
          data-testid="diff-split-line-number"
          className="w-9 shrink-0 select-none px-1.5 text-right text-[10px] text-muted-foreground/65 border-r border-border/30 tabular-nums"
        >
          {lineNumber}
        </span>
        <div
          data-testid={
            side === "old" ? "diff-split-old-code" : "diff-split-new-code"
          }
          className={cn(
            "min-w-0 flex-1",
            wordWrap
              ? "px-2.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              : "overflow-hidden whitespace-pre",
          )}
        >
          <span
            data-split-code-span={side}
            title={code || undefined}
            style={
              !wordWrap
                ? {
                    transform:
                      side === "old"
                        ? "translate3d(calc(var(--diff-split-old-scroll-x, 0px) * -1), 0, 0)"
                        : "translate3d(calc(var(--diff-split-new-scroll-x, 0px) * -1), 0, 0)",
                  }
                : undefined
            }
            className={cn(!wordWrap && "inline-block px-2.5")}
          >
            {code || " "}
          </span>
        </div>
      </div>
    );
  };

  return (
    <div
      ref={containerRef}
      data-testid="diff-split-container"
      data-split-ratio={splitRatio}
      className="relative w-full min-w-0 overflow-x-clip"
    >
      {hasPairedRows && (
        <div
          role="separator"
          tabIndex={0}
          data-testid="diff-split-divider"
          aria-orientation="vertical"
          aria-label={t("diffReview.splitDivider.ariaLabel")}
          aria-valuemin={MIN_DIFF_SPLIT_RATIO}
          aria-valuemax={MAX_DIFF_SPLIT_RATIO}
          aria-valuenow={Math.round(splitRatio)}
          title={t("diffReview.splitDivider.title")}
          style={{ left: `${splitRatio}%` }}
          onPointerDown={handleDividerPointerDown}
          onDoubleClick={onSplitRatioReset}
          onKeyDown={handleDividerKeyDown}
          className="group/divider absolute inset-y-0 z-10 w-3 -translate-x-1/2 cursor-col-resize touch-none select-none focus-visible:outline-none"
        >
          <div
            aria-hidden="true"
            className={cn(
              "mx-auto h-full transition-all",
              isDragging
                ? "w-[2px] bg-primary"
                : "w-px bg-transparent group-hover/divider:w-[2px] group-hover/divider:bg-primary/70 group-focus-visible/divider:w-[2px] group-focus-visible/divider:bg-primary",
            )}
          />
        </div>
      )}

      {splitRows.map((row) => {
        if (row.kind === "hunk" && row.headerLine) {
          const pl = row.headerLine;
          const hunk = hunks[pl.hunkIndex] ?? null;
          const hunkKey = hunk ? `${filePath}#hunk-${hunk.index}` : null;
          return (
            <div key={row.key} className="relative z-20 bg-[hsl(var(--code-bg))]">
              <div
                data-testid="diff-hunk-header"
                className="group/line flex items-stretch w-full min-w-0 bg-sky-500/10 text-sky-700 dark:text-sky-400"
              >
                <div className="flex-1 px-2.5 flex items-center justify-between gap-2 min-w-0">
                  <span className="truncate min-w-0" title={pl.raw}>
                    {getDiffLineCode(pl) || " "}
                  </span>
                  {renderHunkRevertControls(hunk, hunkKey)}
                </div>
              </div>
            </div>
          );
        }
        if (row.kind === "meta" && row.headerLine) {
          const pl = row.headerLine;
          return (
            <div
              key={row.key}
              data-testid="diff-meta-row"
              className="relative z-20 flex items-stretch min-w-0 bg-[hsl(var(--code-bg))] text-muted-foreground/80"
            >
              <div className="flex-1 px-2.5 flex items-center justify-between gap-2 min-w-0">
                <span className="truncate min-w-0" title={pl.raw}>
                  {getDiffLineCode(pl) || " "}
                </span>
              </div>
            </div>
          );
        }
        const oldLine = row.oldLine;
        const newLine = row.newLine;
        const oldLineNumber = oldLine?.oldLine ?? null;
        const newLineNumber = newLine?.newLine ?? null;
        const oldAnchoredNotes =
          oldLineNumber !== null
            ? fileDraftNotes.filter(
                (n) =>
                  n.side === "old" &&
                  n.endLine === oldLineNumber &&
                  n.id !== activeSelection?.editingCommentId,
              )
            : [];
        const newAnchoredNotes =
          newLineNumber !== null
            ? fileDraftNotes.filter(
                (n) =>
                  n.side === "new" &&
                  n.endLine === newLineNumber &&
                  n.id !== activeSelection?.editingCommentId,
              )
            : [];
        const showOldEditor = Boolean(
          activeSelection &&
            activeSelection.filePath === filePath &&
            activeSelection.side === "old" &&
            oldLineNumber === activeSelection.endLine,
        );
        const showNewEditor = Boolean(
          activeSelection &&
            activeSelection.filePath === filePath &&
            activeSelection.side === "new" &&
            newLineNumber === activeSelection.endLine,
        );
        const hasNotesBlock =
          oldAnchoredNotes.length > 0 ||
          newAnchoredNotes.length > 0 ||
          showOldEditor ||
          showNewEditor;

        return (
          <React.Fragment key={row.key}>
            <div
              data-testid="diff-split-row"
              data-row-kind={row.kind}
              style={{ gridTemplateColumns }}
              className="grid items-stretch divide-x divide-border/40"
            >
              {renderSplitCell("old", oldLine)}
              {renderSplitCell("new", newLine)}
            </div>
            {hasNotesBlock && (
              <div className="relative z-20 bg-[hsl(var(--code-bg))]">
                {renderLineNotes(oldAnchoredNotes, showOldEditor)}
                {renderLineNotes(newAnchoredNotes, showNewEditor)}
              </div>
            )}
          </React.Fragment>
        );
      })}

      {!wordWrap && hasPairedRows && (
        <div
          data-testid="diff-split-scrollbars"
          data-has-overflow={hasAnyOverflow ? "true" : "false"}
          style={{ gridTemplateColumns }}
          className={cn(
            "sticky bottom-0 z-20 grid divide-x divide-border/40 border-t border-border/50 bg-[hsl(var(--code-bg))]/95 backdrop-blur-sm",
            !hasAnyOverflow && "hidden",
          )}
        >
          <div className="min-w-0 flex items-stretch">
            <div
              aria-hidden="true"
              className={cn(
                "shrink-0 border-r border-border/30",
                inlineCommentingEnabled ? "w-[60px]" : "w-9",
              )}
            />
            <div
              ref={oldScrollbarRef}
              data-testid="diff-split-old-scrollbar"
              onScroll={(e) => {
                containerRef.current?.style.setProperty(
                  "--diff-split-old-scroll-x",
                  `${e.currentTarget.scrollLeft}px`,
                );
              }}
              className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden min-h-[12px]"
            >
              <div
                style={{
                  width: `${Math.max(maxCodeWidths.old, 1)}px`,
                  height: "1px",
                }}
              />
            </div>
          </div>
          <div className="min-w-0 flex items-stretch">
            <div
              aria-hidden="true"
              className={cn(
                "shrink-0 border-r border-border/30",
                inlineCommentingEnabled ? "w-[60px]" : "w-9",
              )}
            />
            <div
              ref={newScrollbarRef}
              data-testid="diff-split-new-scrollbar"
              onScroll={(e) => {
                containerRef.current?.style.setProperty(
                  "--diff-split-new-scroll-x",
                  `${e.currentTarget.scrollLeft}px`,
                );
              }}
              className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden min-h-[12px]"
            >
              <div
                style={{
                  width: `${Math.max(maxCodeWidths.new, 1)}px`,
                  height: "1px",
                }}
              />
            </div>
          </div>
        </div>
      )}

      {truncatedFooter && (
        <div className="relative z-20 bg-[hsl(var(--code-bg))]">
          {truncatedFooter}
        </div>
      )}
    </div>
  );
};
