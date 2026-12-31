import { useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  ExternalLink,
  Eye,
  FileCode2,
  FileDiff,
  Loader2,
  RefreshCw,
  RotateCcw,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  AcpConsoleEntry,
  FileChangeEntry,
  Message,
  PlanEntry,
  TeamworkTask,
  TeamworkTaskStats,
  ToolCallState,
} from "../../types";
import { listMessagesForSession } from "../../api";
import { cn } from "../../lib/utils";
import { formatElapsedDuration } from "../../lib/duration";
import {
  formatCompactTokens,
  formatStatDuration,
} from "../../utils/sessionStats";
import { formatRoleLabel } from "../../utils/roleLabels";
import { resolveTaskTitle } from "../../utils/workflowTaskMeta";
import MarkdownMessage from "../MarkdownMessage";
import PlanChecklistCard from "../PlanChecklistCard";
import { Button } from "../ui/button";
import { JumpToLatestButton } from "../JumpToLatestButton";
import {
  CONSOLE_ENTRIES_CHUNK,
  INITIAL_CONSOLE_ENTRIES,
  INITIAL_TRANSCRIPT_UNITS,
  TRANSCRIPT_UNITS_CHUNK,
  useStableEntryKey,
  useTailWindow,
} from "../../utils/tailWindow";
import {
  useLoadEarlierScrollRestore,
  useScrollFollow,
} from "../../utils/scrollFollow";
import { getRoleVisualMeta } from "./roleVisualMeta";
import { isTaskRunning } from "./TeamworkTaskModal";
import {
  clearWorkerLiveStreaming,
  getWorkerLiveSnapshot,
  isFileToolCall,
  subscribeWorkerStreamStore,
} from "./workerStreamStore";
import {
  collapseConsecutiveToolCalls,
  getPrimaryActiveToolCalls,
  isPollingToolCall,
  isToolCallActive,
} from "../../utils/toolCallGrouping";

interface TeamworkWorkerStreamProps {
  task: TeamworkTask;
  taskStats?: TeamworkTaskStats | null;
  workspaceDir?: string | null;
  onRetryTask?: (taskId: string) => void;
  onOpenWorkerSession?: (sessionId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
  /** Mirrors activeSettings.autoScrollChat; defaults to the app default (true). */
  autoScrollChat?: boolean;
}

type WorkerTranscriptEntry =
  | { kind: "message"; key: string; msg: Message }
  | {
      kind: "toolRun";
      key: string;
      items: Array<{ key: string; tc: ToolCallState }>;
    };

function getTranscriptEntryKey(entry: WorkerTranscriptEntry): string {
  return entry.kind === "toolRun" ? entry.key : `message:${entry.msg.id}`;
}

function parseToolMessage(content: string): ToolCallState | null {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && "toolCallId" in parsed) {
      return parsed as ToolCallState;
    }
  } catch {
    // ignore non-JSON
  }
  return null;
}

function WorkerChangesCard({ entries }: { entries: FileChangeEntry[] }) {
  const [openPaths, setOpenPaths] = useState<Record<string, boolean>>({});
  const totalAdded = entries.reduce((acc, e) => acc + (e.added ?? 0), 0);
  const totalRemoved = entries.reduce((acc, e) => acc + (e.removed ?? 0), 0);

  return (
    <div className="rounded-lg border border-border/80 bg-card/60 text-[11px] overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-muted/30 border-b border-border/60">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <FileDiff className="h-3.5 w-3.5 text-primary" />
          <span>
            {entries.length} {entries.length === 1 ? "file" : "files"} changed
          </span>
        </span>
        <span className="flex items-center gap-1.5 font-mono text-[10px]">
          <span className="text-emerald-500">+{totalAdded}</span>
          <span className="text-rose-500">-{totalRemoved}</span>
        </span>
      </div>
      <div className="divide-y divide-border/50">
        {entries.map((entry) => {
          const isOpen = Boolean(openPaths[entry.path]);
          return (
            <div key={entry.path}>
              <button
                type="button"
                onClick={() =>
                  setOpenPaths((prev) => ({
                    ...prev,
                    [entry.path]: !prev[entry.path],
                  }))
                }
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-muted/30 transition-colors text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  {isOpen ? (
                    <ChevronDown className="h-3 w-3 text-muted-foreground shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />
                  )}
                  <FileCode2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span className="font-mono text-foreground truncate">
                    {entry.path}
                  </span>
                  <span className="px-1.5 py-0 rounded bg-muted text-[9px] uppercase text-muted-foreground shrink-0">
                    {entry.status}
                  </span>
                </span>
                <span className="flex items-center gap-1.5 font-mono text-[10px] shrink-0">
                  <span className="text-emerald-500">+{entry.added}</span>
                  <span className="text-rose-500">-{entry.removed}</span>
                </span>
              </button>
              {isOpen && entry.diff && (
                <pre className="border-t border-border/50 bg-[hsl(var(--code-bg))] p-2 font-mono text-[10px] max-h-60 overflow-auto leading-relaxed">
                  {entry.diff.split("\n").map((line, i) => (
                    <div
                      key={i}
                      className={cn(
                        line.startsWith("+") && !line.startsWith("+++")
                          ? "text-emerald-400 bg-emerald-500/10"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "text-rose-400 bg-rose-500/10"
                            : line.startsWith("@@")
                              ? "text-sky-400"
                              : "text-foreground/80",
                      )}
                    >
                      {line}
                    </div>
                  ))}
                </pre>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function normalizeFilePathString(raw: string): string {
  let clean = raw.trim().replace(/^['"]|['"]$/g, "");
  if (/^\/[a-zA-Z]:[\\/]/.test(clean)) {
    clean = clean.slice(1);
  }
  return clean;
}

export function extractFileToolMeta(
  tc: ToolCallState,
  workspaceDir?: string | null,
): {
  fullPath: string;
  displayPath: string;
  opLabel: "Read" | "Write" | "Edit";
} | null {
  if (!isFileToolCall(tc.name, tc.title, tc.kind)) {
    return null;
  }

  let candidate = "";
  if (tc.title && tc.title.startsWith("File ")) {
    candidate = tc.title.slice("File ".length).trim();
  }
  if (!candidate && tc.command) {
    try {
      const parsed = JSON.parse(tc.command) as Record<string, unknown>;
      const p =
        parsed.Path ??
        parsed.path ??
        parsed.TargetFile ??
        parsed.target_file ??
        parsed.filePath;
      if (typeof p === "string") candidate = p;
    } catch {
      // ignore non-JSON command
    }
  }
  if (!candidate) return null;

  const fullPath = normalizeFilePathString(candidate);
  const fullPosix = fullPath.replace(/\\/g, "/");
  let displayPath = fullPosix;
  if (workspaceDir) {
    const rootPosix = normalizeFilePathString(workspaceDir)
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (fullPosix.toLowerCase().startsWith(`${rootPosix.toLowerCase()}/`)) {
      displayPath = fullPosix.slice(rootPosix.length + 1);
    }
  }

  const nameLower = (tc.name || "").toLowerCase();
  const kindLower = (tc.kind || "").toLowerCase();
  const opLabel: "Read" | "Write" | "Edit" =
    nameLower.includes("write") ||
    nameLower.includes("create") ||
    kindLower === "write"
      ? "Write"
      : nameLower.includes("edit") ||
          nameLower.includes("replace") ||
          kindLower === "edit"
        ? "Edit"
        : "Read";

  return { fullPath, displayPath, opLabel };
}

function ToolCallItem({
  tc,
  taskStatus,
  workspaceDir,
  onOpenWorkspaceFile,
}: {
  tc: ToolCallState;
  taskStatus?: string;
  workspaceDir?: string | null;
  onOpenWorkspaceFile?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const status = (tc.status || "pending").toLowerCase();
  const isDone = status === "completed" || status === "done";
  const isFailed =
    status === "failed" || status === "error" || status === "cancelled";

  const fileMeta = extractFileToolMeta(tc, workspaceDir);
  if (fileMeta) {
    return (
      <div className="rounded-lg border border-border/80 bg-card/50 text-[11px] overflow-hidden">
        <button
          type="button"
          title={`Open in Files viewer — ${fileMeta.fullPath}`}
          onClick={() => onOpenWorkspaceFile?.(fileMeta.fullPath)}
          disabled={!onOpenWorkspaceFile}
          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-muted/40 transition-colors text-left disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {isDone ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
            ) : isFailed ? (
              <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
            ) : taskStatus === "in_progress" ? (
              <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
            ) : taskStatus === "completed" ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500/70 shrink-0" />
            ) : (
              <Clock className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            )}
            <FileCode2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="font-mono text-foreground truncate">
              {fileMeta.displayPath}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className={cn(
                "px-1.5 py-0 rounded text-[9px] uppercase font-medium",
                fileMeta.opLabel === "Write"
                  ? "bg-emerald-500/15 text-emerald-400"
                  : fileMeta.opLabel === "Edit"
                    ? "bg-amber-500/15 text-amber-400"
                    : "bg-muted text-muted-foreground",
              )}
            >
              {fileMeta.opLabel}
            </span>
            {onOpenWorkspaceFile && (
              <Eye className="h-3.5 w-3.5 text-muted-foreground" />
            )}
          </div>
        </button>
      </div>
    );
  }

  const isActive = isToolCallActive(status) && taskStatus === "in_progress";
  const isPolling = isPollingToolCall(tc);

  return (
    <div
      className={cn(
        "rounded-lg border text-[11px] overflow-hidden",
        isActive
          ? "border-primary/40 bg-primary/[0.06]"
          : isPolling && !isFailed
            ? "border-border/60 bg-card/30 opacity-75"
            : "border-border/80 bg-card/50",
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-muted/40 transition-colors text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {isDone ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
          ) : isFailed ? (
            <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
          ) : taskStatus === "in_progress" ? (
            <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
          ) : taskStatus === "completed" ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500/70 shrink-0" />
          ) : (
            <Clock className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          )}
          {isPolling ? (
            <RefreshCw className="h-3 w-3 text-muted-foreground shrink-0" />
          ) : (
            <Wrench className="h-3 w-3 text-muted-foreground shrink-0" />
          )}
          <span
            className={cn(
              "truncate",
              isActive
                ? "font-semibold text-foreground"
                : isPolling
                  ? "font-medium text-muted-foreground"
                  : "font-medium text-foreground",
            )}
          >
            {tc.title || tc.name || "Tool call"}
          </span>
        </div>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        )}
      </button>

      {expanded && (
        <div className="border-t border-border/60 p-2 space-y-1.5 bg-background/60">
          {tc.command && (
            <pre className="p-1.5 rounded bg-muted/50 font-mono text-[10px] overflow-x-auto whitespace-pre-wrap break-all">
              {tc.command}
            </pre>
          )}
          {tc.output && (
            <pre className="p-1.5 rounded bg-muted/50 font-mono text-[10px] max-h-48 overflow-auto whitespace-pre-wrap break-words">
              {tc.output}
            </pre>
          )}
          {!tc.command && !tc.output && (
            <span className="text-muted-foreground text-[10px]">
              No command/output details recorded.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function CollapsedToolCallGroup({
  label,
  isPolling,
  items,
  activeCount,
  failedCount,
  taskStatus,
  workspaceDir,
  onOpenWorkspaceFile,
}: {
  label: string;
  isPolling: boolean;
  items: Array<{ key: string; tc: ToolCallState }>;
  activeCount: number;
  failedCount: number;
  taskStatus?: string;
  workspaceDir?: string | null;
  onOpenWorkspaceFile?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isGroupActive = activeCount > 0 && taskStatus === "in_progress";

  return (
    <div
      className={cn(
        "rounded-lg border text-[11px] overflow-hidden",
        isGroupActive
          ? "border-primary/30 bg-card/40"
          : isPolling && failedCount === 0
            ? "border-border/60 bg-card/30 opacity-80"
            : "border-border/80 bg-card/40",
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-muted/40 transition-colors text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {isGroupActive ? (
            <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
          ) : failedCount > 0 ? (
            <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500/80 shrink-0" />
          )}
          <RefreshCw className="h-3 w-3 text-muted-foreground shrink-0" />
          <span className="font-medium text-muted-foreground truncate">
            {label}
          </span>
          <span
            title={
              isPolling
                ? `${items.length} consecutive status checks`
                : `${items.length} consecutive repeated calls`
            }
            className="px-1.5 py-0 rounded bg-muted text-muted-foreground text-[10px] font-medium shrink-0 tabular-nums"
          >
            ×{items.length}
          </span>
          {failedCount > 0 && (
            <span className="px-1.5 py-0 rounded bg-destructive/15 text-destructive text-[10px] font-medium shrink-0 tabular-nums">
              {failedCount} failed
            </span>
          )}
        </div>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        )}
      </button>
      {expanded && (
        <div className="border-t border-border/60 p-1.5 space-y-1 bg-background/50 max-h-64 overflow-y-auto">
          {items.map((item) => (
            <ToolCallItem
              key={item.key}
              tc={item.tc}
              taskStatus={taskStatus}
              workspaceDir={workspaceDir}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default function TeamworkWorkerStream({
  task,
  taskStats,
  workspaceDir,
  onRetryTask,
  onOpenWorkerSession,
  onOpenWorkspaceFile,
  autoScrollChat = true,
}: TeamworkWorkerStreamProps) {
  const workerSessionId = task.worker_session_id;
  const [messages, setMessages] = useState<Message[]>([]);
  const [liveSnap, setLiveSnap] = useState(() =>
    getWorkerLiveSnapshot(workerSessionId),
  );
  const { streamingText, streamingThought, liveToolCalls, consoleEntries } =
    liveSnap;
  const [showThought, setShowThought] = useState(false);
  const [showConsole, setShowConsole] = useState(false);
  const [expandedPinnedActive, setExpandedPinnedActive] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const transcriptContainerRef = useRef<HTMLDivElement | null>(null);
  const consoleContainerRef = useRef<HTMLDivElement | null>(null);
  const getConsoleEntryKey = useStableEntryKey<AcpConsoleEntry>();
  const consoleWindow = useTailWindow(consoleEntries, {
    initialCount: INITIAL_CONSOLE_ENTRIES,
    chunkSize: CONSOLE_ENTRIES_CHUNK,
    resetKey: workerSessionId,
  });
  const captureConsoleScroll = useLoadEarlierScrollRestore(
    consoleContainerRef,
    consoleWindow.visibleItems.length,
  );
  const consoleScroll = useScrollFollow({
    containerRef: consoleContainerRef,
    enabled: autoScrollChat,
    contentKey: consoleEntries,
    resetKey: workerSessionId,
    active: showConsole,
    hasContent: consoleEntries.length > 0,
    onScrollAway: consoleWindow.pinStart,
    onReturnToBottom: consoleWindow.releaseStart,
  });

  const { groupedMessages, allParsedToolCalls } = useMemo(() => {
    const units: WorkerTranscriptEntry[] = [];
    const parsedTools: ToolCallState[] = [];
    let pendingTools: Array<{ key: string; tc: ToolCallState }> = [];
    const flushPendingTools = () => {
      if (pendingTools.length > 0) {
        units.push({
          kind: "toolRun",
          key: `tool-run-${pendingTools[0].key}`,
          items: pendingTools,
        });
        pendingTools = [];
      }
    };
    for (const m of messages) {
      if (m.role === "tool") {
        const tc = parseToolMessage(m.content);
        if (tc) {
          parsedTools.push(tc);
          pendingTools.push({ key: m.id, tc });
        }
        continue;
      }
      flushPendingTools();
      units.push({ kind: "message", key: m.id, msg: m });
    }
    flushPendingTools();
    return { groupedMessages: units, allParsedToolCalls: parsedTools };
  }, [messages]);

  const transcriptWindow = useTailWindow(groupedMessages, {
    initialCount: INITIAL_TRANSCRIPT_UNITS,
    chunkSize: TRANSCRIPT_UNITS_CHUNK,
    resetKey: workerSessionId,
    getKey: getTranscriptEntryKey,
  });
  const hiddenTranscriptMessageCount = useMemo(
    () =>
      groupedMessages
        .slice(0, transcriptWindow.hiddenCount)
        .reduce(
          (sum, entry) =>
            sum + (entry.kind === "toolRun" ? entry.items.length : 1),
          0,
        ),
    [groupedMessages, transcriptWindow.hiddenCount],
  );
  const captureTranscriptScroll = useLoadEarlierScrollRestore(
    transcriptContainerRef,
    transcriptWindow.visibleItems.length,
  );

  const streamContentKey = useMemo(
    () => ({ messages, streamingText, streamingThought, liveToolCalls }),
    [messages, streamingText, streamingThought, liveToolCalls],
  );
  const hasStreamContent = Boolean(workerSessionId) &&
    (messages.length > 0 ||
      Boolean(streamingText) ||
      Boolean(streamingThought) ||
      liveToolCalls.length > 0);
  const transcriptScroll = useScrollFollow({
    containerRef: transcriptContainerRef,
    enabled: autoScrollChat,
    contentKey: streamContentKey,
    resetKey: workerSessionId,
    hasContent: hasStreamContent,
    onScrollAway: transcriptWindow.pinStart,
    onReturnToBottom: transcriptWindow.releaseStart,
  });

  useEffect(() => {
    if (!isTaskRunning(task.status)) {
      setElapsedMs(0);
      return;
    }
    const startMs = Date.parse(task.updated_at) || Date.now();
    const update = () => setElapsedMs(Math.max(0, Date.now() - startMs));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [task.status, task.updated_at]);

  useEffect(() => {
    setLiveSnap(getWorkerLiveSnapshot(workerSessionId));
    if (!workerSessionId) return;
    return subscribeWorkerStreamStore(() => {
      setLiveSnap(getWorkerLiveSnapshot(workerSessionId));
    });
  }, [workerSessionId]);

  useEffect(() => {
    // Reload on worker change / doneVersion. Clearing first intentionally resets
    // the transcript window anchor; the fresh persisted list reloads in tail mode.
    setMessages([]);
    if (!workerSessionId) return;
    let active = true;
    listMessagesForSession(workerSessionId)
      .then((msgs) => {
        if (active && Array.isArray(msgs)) setMessages(msgs);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [workerSessionId, liveSnap.doneVersion]);

  useEffect(() => {
    if (!workerSessionId) return;
    if (
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "blocked" ||
      task.status === "needs_rework" ||
      task.status === "skipped"
    ) {
      let active = true;
      clearWorkerLiveStreaming(workerSessionId);
      listMessagesForSession(workerSessionId)
        .then((msgs) => {
          if (active && Array.isArray(msgs)) setMessages(msgs);
        })
        .catch(() => {});
      return () => {
        active = false;
      };
    }
  }, [workerSessionId, task.status]);

  const roleMeta = getRoleVisualMeta(task.assigned_role);
  const isRunning = isTaskRunning(task.status);

  const collapsedLiveToolCalls = collapseConsecutiveToolCalls(
    liveToolCalls.map((tc) => ({ key: tc.toolCallId, tc })),
    (item) => item.tc,
    (tc) => tc.title || tc.name || "Tool call",
    (item) => item.key,
  );

  const totalToolCallCount = allParsedToolCalls.length + liveToolCalls.length;
  const primaryActiveToolCalls = isRunning
    ? getPrimaryActiveToolCalls(
        [...allParsedToolCalls, ...liveToolCalls],
        (tc) => tc,
      )
    : [];
  const pinnedActiveTool =
    totalToolCallCount > 1 ? (primaryActiveToolCalls[0] ?? null) : null;

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden">
      {/* Header (2-row layout so badges never clip in narrow drawers) */}
      <div className="shrink-0 px-3 py-2 border-b border-border bg-card/60 space-y-1.5">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span
              aria-hidden="true"
              className={cn(
                "h-2 w-2 rounded-full shrink-0",
                roleMeta.dotColorClass,
              )}
            />
            <span className="font-mono text-[11px] font-semibold text-primary shrink-0">
              {task.task_key}
            </span>
            <span
              title={resolveTaskTitle(task)}
              className="text-xs font-semibold text-foreground truncate"
            >
              {resolveTaskTitle(task)}
            </span>
          </div>
          {isRunning && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-violet-500/15 text-violet-300 text-[10px] font-medium shrink-0 tabular-nums">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              Live {elapsedMs > 0 ? `· ${formatElapsedDuration(elapsedMs)}` : ""}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                "px-2 py-0.5 rounded-full border text-[10px] font-medium shrink-0",
                roleMeta.activePillClass,
              )}
            >
              {formatRoleLabel(task.assigned_role)}
            </span>
            {taskStats &&
              (taskStats.totalTokens > 0 ||
                taskStats.llmMs + taskStats.toolMs > 0) && (
                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-muted/60 text-[10px] font-mono text-muted-foreground tabular-nums">
                  {taskStats.totalTokens > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <Database className="h-2.5 w-2.5 opacity-70" />
                      {formatCompactTokens(taskStats.totalTokens)} tok
                    </span>
                  )}
                  {taskStats.llmMs + taskStats.toolMs > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-2.5 w-2.5 opacity-70" />
                      {formatStatDuration(taskStats.llmMs + taskStats.toolMs)}
                    </span>
                  )}
                </span>
              )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {(task.status === "failed" || task.status === "blocked") &&
              onRetryTask && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-6 px-2 text-[10px]"
                  onClick={() => onRetryTask(task.id)}
                >
                  <RotateCcw className="h-3 w-3 mr-1" />
                  Retry
                </Button>
              )}
            <Button
              type="button"
              size="sm"
              variant={showConsole ? "secondary" : "outline"}
              className="h-6 px-2 text-[10px]"
              onClick={() => setShowConsole((v) => !v)}
            >
              <Terminal className="h-3 w-3 mr-1" />
              Console ({consoleEntries.length})
            </Button>
            {workerSessionId && onOpenWorkerSession && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[10px]"
                onClick={() => onOpenWorkerSession(workerSessionId)}
              >
                <ExternalLink className="h-3 w-3 mr-1" />
                Open in Chat
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Pinned Currently Running Task Banner */}
      {isRunning && pinnedActiveTool && (
        <div
          data-testid="worker-active-task-banner"
          className="shrink-0 border-b border-primary/25 bg-primary/[0.07] text-[11px]"
        >
          <button
            type="button"
            aria-expanded={expandedPinnedActive}
            onClick={() => setExpandedPinnedActive((v) => !v)}
            className="w-full flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-primary/10 transition-colors text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
          >
            <span className="flex items-center gap-1.5 min-w-0">
              <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
              <span className="text-[10px] font-semibold uppercase tracking-wider text-primary shrink-0">
                Running
              </span>
              <span
                title={pinnedActiveTool.title || pinnedActiveTool.name}
                className="font-mono font-medium text-foreground truncate"
              >
                {pinnedActiveTool.title || pinnedActiveTool.name || "Tool call"}
              </span>
              {primaryActiveToolCalls.length > 1 && (
                <span className="px-1.5 py-0 rounded bg-primary/15 text-primary text-[10px] font-medium shrink-0 tabular-nums">
                  +{primaryActiveToolCalls.length - 1} more
                </span>
              )}
            </span>
            {expandedPinnedActive ? (
              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            )}
          </button>
          {expandedPinnedActive && (
            <div className="border-t border-primary/15 px-3 py-2 space-y-1.5 bg-background/70">
              {pinnedActiveTool.command && (
                <pre className="p-1.5 rounded bg-muted/50 font-mono text-[10px] overflow-x-auto whitespace-pre-wrap break-all">
                  {pinnedActiveTool.command}
                </pre>
              )}
              {pinnedActiveTool.output && (
                <pre className="p-1.5 rounded bg-muted/50 font-mono text-[10px] max-h-40 overflow-auto whitespace-pre-wrap break-words">
                  {pinnedActiveTool.output}
                </pre>
              )}
              {!pinnedActiveTool.command && !pinnedActiveTool.output && (
                <span className="text-muted-foreground text-[10px]">
                  Waiting for tool output…
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Transcript + Live Stream */}
      <div className="relative flex-1 min-h-0">
      <div
        ref={transcriptContainerRef}
        data-testid="worker-transcript-scroll"
        onScroll={transcriptScroll.handleScroll}
        className="h-full overflow-y-auto pt-3.5 px-3 pb-3 space-y-2.5 text-xs"
      >
        {!workerSessionId ? (
          <div className="text-center text-muted-foreground py-8">
            Worker session has not started yet.
          </div>
        ) : (
          <>
            {transcriptWindow.hasEarlier && (
              <div className="flex justify-center">
                <button
                  type="button"
                  data-testid="worker-transcript-load-earlier"
                  onClick={() => {
                    captureTranscriptScroll();
                    transcriptWindow.loadEarlier();
                  }}
                  className="px-2 py-0.5 rounded border border-border bg-muted/40 text-[10px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                >
                  Load earlier ({hiddenTranscriptMessageCount} hidden)
                </button>
              </div>
            )}
            {transcriptWindow.visibleItems.map((entry) => {
              if (entry.kind === "toolRun") {
                const collapsedRun = collapseConsecutiveToolCalls(
                  entry.items,
                  (item) => item.tc,
                  (tc) => tc.title || tc.name || "Tool call",
                  (item) => item.key,
                );
                return (
                  <div
                    key={entry.key}
                    data-testid="worker-transcript-entry"
                    data-transcript-kind="tool-run"
                    className="space-y-1.5"
                  >
                    {collapsedRun.map((runEntry) =>
                      runEntry.kind === "single" ? (
                        <ToolCallItem
                          key={runEntry.item.key}
                          tc={runEntry.item.tc}
                          taskStatus={task.status}
                          workspaceDir={workspaceDir}
                          onOpenWorkspaceFile={onOpenWorkspaceFile}
                        />
                      ) : (
                        <CollapsedToolCallGroup
                          key={runEntry.groupKey}
                          label={runEntry.label}
                          isPolling={runEntry.isPolling}
                          items={runEntry.items}
                          activeCount={runEntry.activeCount}
                          failedCount={runEntry.failedCount}
                          taskStatus={task.status}
                          workspaceDir={workspaceDir}
                          onOpenWorkspaceFile={onOpenWorkspaceFile}
                        />
                      ),
                    )}
                  </div>
                );
              }

              const m = entry.msg;
              if (m.role === "user") {
                return (
                  <details
                    key={m.id}
                    data-testid="worker-transcript-entry"
                    className="rounded-lg border border-border/60 bg-muted/20 px-2.5 py-1.5 text-[11px]"
                  >
                    <summary className="cursor-pointer font-medium text-muted-foreground select-none">
                      Task assignment prompt
                    </summary>
                    <pre className="mt-1.5 whitespace-pre-wrap break-words text-[11px] text-muted-foreground font-sans">
                      {m.content}
                    </pre>
                  </details>
                );
              }
              if (m.role === "changes") {
                try {
                  const parsed = JSON.parse(m.content);
                  if (Array.isArray(parsed) && parsed.length > 0) {
                    return (
                      <div key={m.id} data-testid="worker-transcript-entry">
                        <WorkerChangesCard
                          entries={parsed as FileChangeEntry[]}
                        />
                      </div>
                    );
                  }
                } catch {
                  // fall through
                }
                return null;
              }
              if (m.role === "plan") {
                try {
                  const parsed = JSON.parse(m.content);
                  if (Array.isArray(parsed) && parsed.length > 0) {
                    return (
                      <div key={m.id} data-testid="worker-transcript-entry">
                        <PlanChecklistCard
                          entries={parsed as PlanEntry[]}
                        />
                      </div>
                    );
                  }
                } catch {
                  // fall through
                }
                return null;
              }
              if (m.role === "error") {
                return (
                  <div
                    key={m.id}
                    data-testid="worker-transcript-entry"
                    className="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-destructive text-[11px]"
                  >
                    {m.content}
                  </div>
                );
              }
              return (
                <div
                  key={m.id}
                  data-testid="worker-transcript-entry"
                  className="rounded-lg border border-border/70 bg-background/70 p-2.5"
                >
                  <MarkdownMessage content={m.content} />
                </div>
              );
            })}

            {streamingThought && (
              <div className="rounded-lg border border-border/70 bg-muted/30 p-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => setShowThought((v) => !v)}
                  className="flex items-center gap-1.5 w-full text-left font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                >
                  <Brain className="h-3.5 w-3.5 text-primary" />
                  <span>{isRunning ? "Thinking…" : "Thought"}</span>
                  {showThought ? (
                    <ChevronDown className="h-3.5 w-3.5 ml-auto" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 ml-auto" />
                  )}
                </button>
                {showThought && (
                  <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[10px] text-muted-foreground border-t border-border/60 pt-1.5 max-h-48 overflow-auto">
                    {streamingThought}
                  </pre>
                )}
              </div>
            )}

            {collapsedLiveToolCalls.length > 0 && (
              <div className="space-y-1.5">
                {collapsedLiveToolCalls.map((entry) =>
                  entry.kind === "single" ? (
                    <ToolCallItem
                      key={entry.item.key}
                      tc={entry.item.tc}
                      taskStatus={task.status}
                      workspaceDir={workspaceDir}
                      onOpenWorkspaceFile={onOpenWorkspaceFile}
                    />
                  ) : (
                    <CollapsedToolCallGroup
                      key={entry.groupKey}
                      label={entry.label}
                      isPolling={entry.isPolling}
                      items={entry.items}
                      activeCount={entry.activeCount}
                      failedCount={entry.failedCount}
                      taskStatus={task.status}
                      workspaceDir={workspaceDir}
                      onOpenWorkspaceFile={onOpenWorkspaceFile}
                    />
                  ),
                )}
              </div>
            )}

            {streamingText && (
              <div className="rounded-lg border border-primary/30 bg-background/80 p-2.5">
                <MarkdownMessage content={streamingText} />
                {isRunning && (
                  <span className="inline-block w-1.5 h-3.5 bg-primary animate-pulse ml-0.5 align-middle" />
                )}
              </div>
            )}

            {messages.length === 0 &&
              !streamingText &&
              !streamingThought &&
              liveToolCalls.length === 0 && (
                <div className="flex items-center justify-center gap-2 text-muted-foreground py-8">
                  {isRunning ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin text-primary" />
                      <span>Waiting for worker output…</span>
                    </>
                  ) : (
                    <span>No transcript recorded for this worker.</span>
                  )}
                </div>
              )}
          </>
        )}
      </div>
      <JumpToLatestButton
        show={transcriptScroll.showJumpToLatest && hasStreamContent}
        hasUnreadBelow={transcriptScroll.hasUnreadBelow}
        onClick={transcriptScroll.jumpToLatest}
      />
      </div>

      {/* Collapsible Console Log */}
      {showConsole && (
        <div className="relative shrink-0 border-t border-border bg-[hsl(var(--code-bg))]">
          <div
            ref={consoleContainerRef}
            data-testid="worker-console-scroll"
            onScroll={consoleScroll.handleScroll}
            className="h-40 text-foreground/90 overflow-auto p-2.5 font-mono text-[11px] space-y-1"
          >
            {consoleEntries.length === 0 ? (
              <div className="text-muted-foreground">No console output yet.</div>
            ) : (
              <>
                {consoleWindow.hasEarlier && (
                  <div className="flex justify-center pb-1">
                    <button
                      type="button"
                      onClick={() => {
                        captureConsoleScroll();
                        consoleWindow.loadEarlier();
                      }}
                      className="px-2 py-0.5 rounded border border-border bg-muted/40 text-[10px] text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                    >
                      Load earlier ({consoleWindow.hiddenCount} hidden)
                    </button>
                  </div>
                )}
                {consoleWindow.visibleItems.map((entry) => {
                  const key = getConsoleEntryKey(entry);
                  return (
                    <div
                      key={key}
                      data-testid="worker-console-entry"
                      className="border-b border-border/60 pb-1 last:border-b-0"
                    >
                      <span className="text-muted-foreground mr-2">
                        {entry.timestamp.slice(11, 19)}
                      </span>
                      <span
                        className={cn(
                          "mr-2",
                          entry.source === "stderr"
                            ? "text-amber-600 dark:text-amber-400"
                            : entry.source === "command"
                              ? "text-cyan-600 dark:text-cyan-400"
                              : entry.source === "thought"
                                ? "text-purple-600 dark:text-purple-400"
                                : entry.source === "info"
                                  ? "text-sky-600 dark:text-sky-400"
                                  : "text-emerald-600 dark:text-emerald-400",
                        )}
                      >
                        [{entry.source}]
                      </span>
                      {entry.title && (
                        <span className="text-sky-600 dark:text-sky-400 mr-2">
                          [{entry.title}]
                        </span>
                      )}
                      <span className="whitespace-pre-wrap break-words">
                        {entry.text}
                      </span>
                    </div>
                  );
                })}
              </>
            )}
          </div>
          <JumpToLatestButton
            show={consoleScroll.showJumpToLatest && consoleEntries.length > 0}
            hasUnreadBelow={consoleScroll.hasUnreadBelow}
            onClick={consoleScroll.jumpToLatest}
          />
        </div>
      )}
    </div>
  );
}
