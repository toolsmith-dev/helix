import { memo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Globe,
  HelpCircle,
  Loader2,
  Pencil,
  RefreshCw,
  Scissors,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { cn } from "../lib/utils";
import type { ToolCallState } from "../types";
import { useStabilizedLiveActive } from "../utils/stabilizeLiveStatus";
import {
  collapseConsecutiveToolCalls,
  getPrimaryActiveToolCalls,
  isPollingToolCall,
} from "../utils/toolCallGrouping";

const TOOL_TRUNCATED_MARKER = "... [truncated]";

export function stripToolTruncationMarker(value?: string): {
  text: string;
  isTruncated: boolean;
} {
  if (!value) return { text: "", isTruncated: false };
  const trimmedEnd = value.trimEnd();
  if (trimmedEnd === TOOL_TRUNCATED_MARKER) {
    return { text: "", isTruncated: true };
  }
  if (trimmedEnd.endsWith(`\n${TOOL_TRUNCATED_MARKER}`)) {
    return {
      text: trimmedEnd.slice(
        0,
        trimmedEnd.length - (`\n${TOOL_TRUNCATED_MARKER}`).length,
      ),
      isTruncated: true,
    };
  }
  if (trimmedEnd.endsWith(TOOL_TRUNCATED_MARKER)) {
    return {
      text: trimmedEnd
        .slice(0, trimmedEnd.length - TOOL_TRUNCATED_MARKER.length)
        .trimEnd(),
      isTruncated: true,
    };
  }
  return { text: value, isTruncated: false };
}

export interface ToolCallGroupItem {
  key: string;
  toolCall: ToolCallState;
}

export interface ToolCallGroupProps {
  items: ToolCallGroupItem[];
  groupKey: string;
  isGroupExpanded: boolean;
  onToggleGroup: (groupKey: string) => void;
  expandedItems: Record<string, boolean>;
  onToggleItem: (itemKey: string) => void;
  workingDir?: string | null;
  isLive?: boolean;
}

function getToolStatusMeta(status: string) {
  const statusLower = status.toLowerCase();
  const isSuccess = statusLower === "completed";
  const isFailure =
    statusLower === "failed" ||
    statusLower === "error" ||
    statusLower === "cancelled";
  const isActive =
    statusLower === "pending" ||
    statusLower === "in_progress" ||
    statusLower === "running";
  const isAwaitingAnswer = statusLower === "awaiting_answer";
  const displayStatus = isAwaitingAnswer ? "awaiting answer" : status;
  const badgeClass = isSuccess
    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
    : isFailure
      ? "bg-destructive/15 text-destructive border-destructive/30"
      : isActive
        ? "bg-primary/15 text-primary border-primary/30 animate-pulse"
        : isAwaitingAnswer
          ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
          : "bg-muted text-muted-foreground border-border";
  return { isSuccess, isFailure, isActive, isAwaitingAnswer, displayStatus, badgeClass };
}

function normalizePathForPrefix(raw: string): string {
  return raw
    .replace(/^\/(?=[A-Za-z]:[/\\])/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
}

export function shortenToolTitle(
  title: string,
  workingDir?: string | null,
): string {
  const { text: withoutTruncMarker, isTruncated } =
    stripToolTruncationMarker(title);
  let cleaned = isTruncated
    ? `${withoutTruncMarker || title}…`
    : title;
  // Strip ACP "File /C:/..." or "File /home/..." prefix
  const filePrefixMatch = cleaned.match(/^File\s+((?:\/?[A-Za-z]:[/\\]|\/).+)$/);
  if (filePrefixMatch) {
    cleaned = filePrefixMatch[1].replace(/^\/(?=[A-Za-z]:[/\\])/, "");
  }

  if (workingDir && workingDir.trim()) {
    const normWd = normalizePathForPrefix(workingDir.trim());
    if (normWd.length > 0) {
      const normCleaned = cleaned
        .replace(/^\/(?=[A-Za-z]:[/\\])/, "")
        .replace(/\\/g, "/");
      const isWinPath = /^[A-Za-z]:\//.test(normWd);
      const cmpCleaned = isWinPath ? normCleaned.toLowerCase() : normCleaned;
      const cmpPrefix = (isWinPath ? normWd.toLowerCase() : normWd) + "/";
      if (cmpCleaned.startsWith(cmpPrefix)) {
        return normCleaned.slice(normWd.length + 1);
      }
    }
  }

  return cleaned;
}

export function formatToolCallLabel(
  tc: ToolCallState,
  workingDir?: string | null,
): string {
  const shortTitle = shortenToolTitle(tc.title, workingDir);
  return tc.name && tc.name !== tc.title
    ? `${tc.name}: ${shortTitle}`
    : shortTitle;
}

function isTerminalToolCall(tc: ToolCallState): boolean {
  const kind = tc.kind?.toLowerCase();
  const name = tc.name?.toLowerCase();
  return (
    kind === "execute" ||
    name === "terminal" ||
    name === "run_command" ||
    name === "bash" ||
    name === "shell"
  );
}

function ToolKindIcon({ tc }: { tc: ToolCallState }) {
  const kind = tc.kind?.toLowerCase();
  const name = tc.name?.toLowerCase() ?? "";
  const iconClass = "h-3.5 w-3.5 text-muted-foreground shrink-0";

  if (isTerminalToolCall(tc)) {
    return <Terminal className={iconClass} />;
  }
  if (kind === "read" || name.includes("read") || name.includes("view")) {
    return <FileText className={iconClass} />;
  }
  if (
    kind === "edit" ||
    kind === "write" ||
    name.includes("edit") ||
    name.includes("write")
  ) {
    return <Pencil className={iconClass} />;
  }
  if (
    kind === "search" ||
    name.includes("search") ||
    name.includes("grep") ||
    name.includes("glob") ||
    name.includes("find")
  ) {
    return <Search className={iconClass} />;
  }
  if (
    kind === "fetch" ||
    name.includes("web") ||
    name.includes("browser") ||
    name.includes("fetch")
  ) {
    return <Globe className={iconClass} />;
  }
  if (name.includes("ask_question") || tc.title.toLowerCase().includes("ask_question")) {
    return <HelpCircle className={iconClass} />;
  }
  return <Wrench className={iconClass} />;
}

interface ToolCallRowProps {
  tc: ToolCallState;
  itemKey: string;
  isExpanded: boolean;
  onToggle: (itemKey: string) => void;
  nested?: boolean;
  workingDir?: string | null;
}

function ToolCallRow({
  tc,
  itemKey,
  isExpanded,
  onToggle,
  nested = false,
  workingDir,
  showStatusBadge = true,
  previewRow = false,
  previewExtraCount = 0,
}: ToolCallRowProps & {
  showStatusBadge?: boolean;
  previewRow?: boolean;
  previewExtraCount?: number;
}) {
  const { isSuccess, isFailure, isActive, displayStatus, badgeClass } =
    getToolStatusMeta(tc.status);
  const isTerminal = isTerminalToolCall(tc);
  const isPolling = isPollingToolCall(tc);
  const label = formatToolCallLabel(tc, workingDir);
  const isPruned = Boolean(tc.pruned);
  const commandState = stripToolTruncationMarker(tc.command);
  const outputState = stripToolTruncationMarker(tc.output);
  const titleTruncated = stripToolTruncationMarker(tc.title).isTruncated;
  const isTruncated =
    commandState.isTruncated || outputState.isTruncated || titleTruncated;

  return (
    <div
      className={cn(
        isActive && nested && "bg-primary/[0.06]",
        isPolling && !isActive && !isFailure && nested && "opacity-75",
      )}
    >
      <button
        type="button"
        aria-expanded={isExpanded}
        onClick={() => onToggle(itemKey)}
        className={cn(
          "w-full flex items-center justify-between gap-2 py-1.5 whitespace-nowrap hover:bg-accent/50 transition-colors text-left",
          previewRow && "h-8",
          nested ? "pl-6 pr-3" : "px-3",
        )}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {isExpanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          )}
          {isActive ? (
            <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
          ) : isPolling ? (
            <RefreshCw className="h-3 w-3 text-muted-foreground shrink-0" />
          ) : (
            <ToolKindIcon tc={tc} />
          )}
          <span
            className={cn(
              "font-mono truncate",
              isActive && "font-medium text-foreground",
            )}
          >
            {label}
          </span>
          {tc.kind && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0">
              {tc.kind}
            </span>
          )}
          {isPruned ? (
            <span
              title="Raw input and output payloads were pruned to save storage space"
              className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-border/70 bg-muted/70 text-muted-foreground shrink-0"
            >
              <Archive className="h-2.5 w-2.5" />
              Pruned
            </span>
          ) : isTruncated ? (
            <span
              title="Payload was truncated to stay within storage limits"
              className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300 shrink-0"
            >
              <Scissors className="h-2.5 w-2.5" />
              Truncated
            </span>
          ) : null}
        </span>
        {previewExtraCount > 0 && (
          <span
            title={`${previewExtraCount} more active`}
            className="text-[10px] leading-4 px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium shrink-0 tabular-nums"
          >
            +{previewExtraCount} more
          </span>
        )}
        {showStatusBadge &&
          (nested && isSuccess ? (
            <span
              title={tc.status}
              aria-label={tc.status}
              className="inline-flex items-center justify-center text-emerald-600 dark:text-emerald-400/80 shrink-0 pr-1"
            >
              <Check className="h-3.5 w-3.5" />
            </span>
          ) : (
            <span
              className={cn(
                "px-2 py-0.5 rounded border text-[11px] font-medium shrink-0",
                badgeClass,
              )}
            >
              {displayStatus}
            </span>
          ))}
      </button>
      {isExpanded && (
        <div
          className={cn(
            "py-2 border-t border-border/60 bg-muted/20 space-y-2",
            nested ? "pl-6 pr-3" : "px-3",
          )}
        >
          {tc.command && (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {isTerminal ? "Command" : "Input / Command"}
                  {commandState.isTruncated && (
                    <span className="normal-case tracking-normal font-medium rounded border border-amber-500/30 bg-amber-500/10 px-1 py-0.25 text-[9px] text-amber-700 dark:text-amber-300">
                      truncated
                    </span>
                  )}
                </span>
                {commandState.text && (
                  <button
                    type="button"
                    aria-label="Copy command"
                    title="Copy command"
                    onClick={() => {
                      void navigator.clipboard?.writeText(commandState.text);
                    }}
                    className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                  >
                    <Copy className="h-3 w-3" />
                    Copy
                  </button>
                )}
              </div>
              {commandState.text && (
                <pre className="p-2 rounded bg-background border border-border font-mono text-[11px] overflow-x-auto whitespace-pre-wrap break-all">
                  {isTerminal && (
                    <span className="select-none text-muted-foreground">$ </span>
                  )}
                  <span>{commandState.text}</span>
                </pre>
              )}
              {commandState.isTruncated && (
                <p className="flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300/90">
                  <Scissors className="h-3 w-3 shrink-0" />
                  <span>
                    {commandState.text
                      ? "Input was truncated to stay within storage limits."
                      : "Input payload was omitted because it exceeded storage limits."}
                  </span>
                </p>
              )}
            </div>
          )}
          {tc.output && (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <span>Output</span>
                {outputState.isTruncated && (
                  <span className="normal-case tracking-normal font-medium rounded border border-amber-500/30 bg-amber-500/10 px-1 py-0.25 text-[9px] text-amber-700 dark:text-amber-300">
                    truncated
                  </span>
                )}
              </div>
              {outputState.text && (
                <pre className="p-2 rounded bg-background border border-border font-mono text-[11px] max-h-72 overflow-auto whitespace-pre-wrap break-words">
                  {outputState.text}
                </pre>
              )}
              {outputState.isTruncated && (
                <p className="flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300/90">
                  <Scissors className="h-3 w-3 shrink-0" />
                  <span>
                    {outputState.text
                      ? "Output was truncated to stay within storage limits."
                      : "Output payload was omitted because it exceeded storage limits."}
                  </span>
                </p>
              )}
            </div>
          )}
          {isPruned && (
            <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <Archive className="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span>
                Raw input and output payloads were pruned to save storage space.
              </span>
            </p>
          )}
          {!isPruned && !tc.command && !tc.output && (
            <p className="text-[11px] text-muted-foreground">
              No additional details recorded.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function CollapsedRepeatGroupRow({
  label,
  isPolling,
  items,
  activeCount,
  failedCount,
  expandedItems,
  onToggleItem,
  workingDir,
}: {
  label: string;
  isPolling: boolean;
  items: ToolCallGroupItem[];
  activeCount: number;
  failedCount: number;
  expandedItems: Record<string, boolean>;
  onToggleItem: (itemKey: string) => void;
  workingDir?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className={cn(isPolling && activeCount === 0 && failedCount === 0 && "opacity-75")}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-2 pl-6 pr-3 py-1.5 hover:bg-accent/50 transition-colors text-left"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          )}
          {activeCount > 0 ? (
            <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
          ) : (
            <RefreshCw className="h-3 w-3 text-muted-foreground shrink-0" />
          )}
          <span className="font-mono truncate text-muted-foreground">
            {label}
          </span>
          <span
            title={
              isPolling
                ? `${items.length} consecutive status checks`
                : `${items.length} consecutive repeated calls`
            }
            className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium shrink-0 tabular-nums"
          >
            ×{items.length}
          </span>
        </span>
        {activeCount > 0 ? (
          <span className="px-2 py-0.5 rounded border text-[11px] font-medium shrink-0 bg-primary/15 text-primary border-primary/30 animate-pulse">
            checking
          </span>
        ) : failedCount > 0 ? (
          <span className="px-2 py-0.5 rounded border text-[11px] font-medium shrink-0 bg-destructive/15 text-destructive border-destructive/30">
            {failedCount} failed
          </span>
        ) : (
          <span
            title="completed"
            aria-label="completed"
            className="inline-flex items-center justify-center text-emerald-600 dark:text-emerald-400/80 shrink-0 pr-1"
          >
            <Check className="h-3.5 w-3.5" />
          </span>
        )}
      </button>
      {expanded && (
        <div className="border-t border-border/50 divide-y divide-border/40 bg-muted/15 pl-3">
          {items.map((item) => (
            <ToolCallRow
              key={item.key}
              tc={item.toolCall}
              itemKey={item.key}
              isExpanded={!!expandedItems[item.key]}
              onToggle={onToggleItem}
              nested
              workingDir={workingDir}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export const ToolCallGroup = memo(function ToolCallGroup({
  items,
  groupKey,
  isGroupExpanded,
  onToggleGroup,
  expandedItems,
  onToggleItem,
  workingDir,
  isLive = false,
}: ToolCallGroupProps) {
  let activeCount = 0;
  let failedCount = 0;
  let completedCount = 0;
  let prunedCount = 0;
  let currentItem = items[items.length - 1];

  for (const item of items) {
    if (item.toolCall.pruned) {
      prunedCount += 1;
    }
    const meta = getToolStatusMeta(item.toolCall.status);
    if (meta.isActive) {
      activeCount += 1;
      currentItem = item;
    } else if (meta.isFailure) {
      failedCount += 1;
    } else if (meta.isSuccess) {
      completedCount += 1;
    }
  }

  const effectiveActive = useStabilizedLiveActive(
    items.length > 1 && activeCount > 0,
    isLive && items.length > 1,
  );
  // Remembers the last preview shown while the header is held in its active
  // state so the preview row does not unmount mid-hold when a tool completes.
  const previewSnapshotRef = useRef<{
    key: string;
    item: ToolCallGroupItem;
    extraCount: number;
  } | null>(null);

  if (items.length === 0) return null;

  if (items.length === 1) {
    const only = items[0];
    return (
      <div className="rounded-lg border border-border bg-card/60 text-xs overflow-hidden">
        <ToolCallRow
          tc={only.toolCall}
          itemKey={only.key}
          isExpanded={!!expandedItems[only.key]}
          onToggle={onToggleItem}
          workingDir={workingDir}
        />
      </div>
    );
  }

  const currentTc = currentItem.toolCall;
  const primaryActiveItems = getPrimaryActiveToolCalls(
    items,
    (item) => item.toolCall,
  );
  // Single fixed-height preview row: show the first primary active tool (plus
  // an inline "+N more" count for parallel active tools), or retain the last
  // preview during the stabilized active hold until the header settles with it.
  let previewItem: ToolCallGroupItem | null = null;
  let previewExtraCount = 0;
  if (primaryActiveItems.length > 0) {
    previewItem = primaryActiveItems[0];
    previewExtraCount = primaryActiveItems.length - 1;
    previewSnapshotRef.current = {
      key: previewItem.key,
      item: previewItem,
      extraCount: previewExtraCount,
    };
  } else if (effectiveActive && previewSnapshotRef.current) {
    const snapshot = previewSnapshotRef.current;
    previewItem =
      items.find((item) => item.key === snapshot.key) ?? snapshot.item;
    previewExtraCount = snapshot.extraCount;
  }
  const collapsedEntries = collapseConsecutiveToolCalls(
    items,
    (item) => item.toolCall,
    (tc) => formatToolCallLabel(tc, workingDir),
    (item) => item.key,
  );

  let summaryStatusText: string;
  let summaryBadgeClass: string;
  if (effectiveActive) {
    summaryStatusText = activeCount > 1 ? `${activeCount} running` : "running";
    summaryBadgeClass =
      "bg-primary/15 text-primary border-primary/30 animate-pulse";
  } else if (failedCount > 0) {
    summaryStatusText =
      failedCount === items.length ? "failed" : `${failedCount} failed`;
    summaryBadgeClass =
      "bg-destructive/15 text-destructive border-destructive/30";
  } else if (completedCount === items.length) {
    summaryStatusText = "completed";
    summaryBadgeClass =
      "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
  } else {
    const currentMeta = getToolStatusMeta(currentTc.status);
    summaryStatusText = currentMeta.displayStatus;
    summaryBadgeClass = currentMeta.badgeClass;
  }

  return (
    <div className="rounded-lg border border-border bg-card/60 text-xs overflow-hidden">
      <button
        type="button"
        aria-expanded={isGroupExpanded}
        onClick={() => onToggleGroup(groupKey)}
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 whitespace-nowrap hover:bg-accent/50 transition-colors text-left"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {isGroupExpanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          )}
          <Wrench className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          {effectiveActive ? (
            <>
              <span className="font-medium text-foreground truncate">
                Executing tools
              </span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium shrink-0 tabular-nums">
                {items.length} tools
              </span>
            </>
          ) : (
            <>
              <span className="font-medium text-muted-foreground truncate">
                Used {items.length} tools
              </span>
              {prunedCount > 0 && (
                <span
                  title="Raw input and output payloads were pruned to save storage space"
                  className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-border/70 bg-muted/70 text-muted-foreground shrink-0"
                >
                  <Archive className="h-2.5 w-2.5" />
                  {prunedCount === items.length
                    ? "pruned"
                    : `${prunedCount} pruned`}
                </span>
              )}
            </>
          )}
        </span>
        <span
          className={cn(
            "px-2 py-0.5 rounded border text-[11px] font-medium shrink-0",
            summaryBadgeClass,
          )}
        >
          {summaryStatusText}
        </span>
      </button>
      {!isGroupExpanded && effectiveActive && previewItem && (
        <div
          data-testid="tool-call-group-active-preview"
          className="border-t border-primary/20 bg-primary/[0.04]"
        >
          <ToolCallRow
            key={previewItem.key}
            tc={previewItem.toolCall}
            itemKey={previewItem.key}
            isExpanded={!!expandedItems[previewItem.key]}
            onToggle={onToggleItem}
            nested
            workingDir={workingDir}
            showStatusBadge={false}
            previewRow
            previewExtraCount={previewExtraCount}
          />
        </div>
      )}
      {isGroupExpanded && (
        <div
          data-testid="tool-call-group-list"
          className="border-t border-border/60 divide-y divide-border/50 bg-background/30 max-h-[21rem] overflow-y-auto overscroll-contain"
        >
          {collapsedEntries.map((entry) =>
            entry.kind === "single" ? (
              <ToolCallRow
                key={entry.item.key}
                tc={entry.item.toolCall}
                itemKey={entry.item.key}
                isExpanded={!!expandedItems[entry.item.key]}
                onToggle={onToggleItem}
                nested
                workingDir={workingDir}
              />
            ) : (
              <CollapsedRepeatGroupRow
                key={entry.groupKey}
                label={entry.label}
                isPolling={entry.isPolling}
                items={entry.items}
                activeCount={entry.activeCount}
                failedCount={entry.failedCount}
                expandedItems={expandedItems}
                onToggleItem={onToggleItem}
                workingDir={workingDir}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
});
