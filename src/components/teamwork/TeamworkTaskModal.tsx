import { useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  ExternalLink,
  Eye,
  FileCode2,
  GitBranch,
  GitMerge,
  Loader2,
  RotateCcw,
  Server,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  TeamworkNote,
  TeamworkTask,
  TeamworkTaskStats,
  UpdateTeamworkTaskPatch,
  WorkerNode,
} from "../../types";
import { cn } from "../../lib/utils";
import {
  formatCompactTokens,
  formatStatDuration,
} from "../../utils/sessionStats";
import {
  formatRetryDisplay,
  resolveTaskExecutionMeta,
  resolveTaskExecutionTarget,
} from "../../utils/teamworkConfig";
import MarkdownMessage from "../MarkdownMessage";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import { getRoleVisualMeta } from "./roleVisualMeta";
import { formatRoleLabel } from "../../utils/roleLabels";
import { useWorktreeMergeState } from "./useWorktreeMergeState";

interface TeamworkTaskModalProps {
  task: TeamworkTask;
  allTasks: TeamworkTask[];
  notes: TeamworkNote[];
  taskStats?: TeamworkTaskStats | null;
  runConfigJson?: string | null;
  agents?: AgentConnection[];
  workerNodes?: WorkerNode[];
  onClose: () => void;
  onViewOutput: (taskId: string) => void;
  onUpdateTask?: (taskId: string, patch: UpdateTeamworkTaskPatch) => void;
  onMergeWorktree?: (taskId: string) => Promise<void> | void;
  mergingTaskIds?: ReadonlySet<string>;
  mergeErrorsByTaskId?: Readonly<Record<string, string>>;
  onOpenWorkerSession?: (sessionId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
}

function parseDeps(dependsOnJson: string): string[] {
  try {
    const parsed = JSON.parse(dependsOnJson);
    return Array.isArray(parsed)
      ? parsed.filter((d): d is string => typeof d === "string")
      : [];
  } catch {
    return [];
  }
}

export function formatTaskSpecificationMarkdown(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.includes("\n")) return trimmed;

  // Turn single-line prompt blobs with inline " - " bullet markers into real Markdown lists.
  const hasInlineBullets = /\s-\s+/.test(trimmed);
  if (!hasInlineBullets) return trimmed;

  return trimmed
    .replace(/:\s+-\s+/g, ":\n- ")
    .replace(/\.\s+-\s+/g, ".\n- ")
    .replace(/\s+-\s+(?=`|[A-Z])/g, "\n- ");
}

export function computeTaskStage(
  task: TeamworkTask,
  allTasks: TeamworkTask[],
): number {
  const byKey = new Map(allTasks.map((t) => [t.task_key, t]));
  const memo = new Map<string, number>();

  const depth = (key: string, visiting: Set<string>): number => {
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return 1;
    const node = byKey.get(key);
    if (!node) return 1;
    const deps = parseDeps(node.depends_on_json);
    if (deps.length === 0) {
      memo.set(key, 1);
      return 1;
    }
    visiting.add(key);
    let maxParent = 0;
    for (const d of deps) {
      maxParent = Math.max(maxParent, depth(d, visiting));
    }
    visiting.delete(key);
    const stage = maxParent + 1;
    memo.set(key, stage);
    return stage;
  };

  return depth(task.task_key, new Set());
}

export function extractTaskFiles(
  task: TeamworkTask,
  taskNotes: TeamworkNote[],
): string[] {
  const sources = [
    task.result_summary ?? "",
    ...taskNotes.filter((n) => n.task_id === task.id).map((n) => n.content),
  ].join("\n");

  const files: string[] = [];
  const matches = sources.match(
    /\b[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|sql|toml|json|md|css|html|yml|yaml|png|jpg|jpeg|webp|gif)\b/g,
  );
  if (matches) {
    for (const m of matches) {
      if (!files.includes(m)) files.push(m);
      if (files.length >= 12) break;
    }
  }
  return files;
}

/** Tasks are active while the worker is executing (backend may emit either status). */
export function isTaskRunning(status: string): boolean {
  return status === "in_progress" || status === "running";
}

export function taskStatusPillClass(status: string): string {
  switch (status) {
    case "completed":
      return "bg-emerald-500/15 text-emerald-400 border-emerald-500/30";
    case "in_progress":
    case "running":
      return "bg-violet-500/15 text-violet-300 border-violet-500/30";
    case "needs_rework":
    case "rework":
      return "bg-amber-500/15 text-amber-400 border-amber-500/30";
    case "failed":
    case "blocked":
      return "bg-destructive/15 text-destructive border-destructive/30";
    default:
      return "bg-muted text-muted-foreground border-border/60";
  }
}

export default function TeamworkTaskModal({
  task,
  allTasks,
  notes,
  taskStats,
  runConfigJson,
  agents = [],
  workerNodes = [],
  onClose,
  onViewOutput,
  onUpdateTask,
  onMergeWorktree,
  mergingTaskIds,
  mergeErrorsByTaskId,
  onOpenWorkerSession,
  onOpenWorkspaceFile,
}: TeamworkTaskModalProps) {
  const { isMerging, getMergeError, triggerMerge } = useWorktreeMergeState({
    onMergeWorktree,
    mergingTaskIds,
    mergeErrorsByTaskId,
  });
  const execMeta = useMemo(
    () => resolveTaskExecutionMeta(task, runConfigJson, agents),
    [task, runConfigJson, agents],
  );
  const targetMeta = useMemo(
    () => resolveTaskExecutionTarget(task, runConfigJson, workerNodes),
    [task, runConfigJson, workerNodes],
  );
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const roleMeta = getRoleVisualMeta(task.assigned_role);
  const deps = useMemo(() => parseDeps(task.depends_on_json), [task.depends_on_json]);
  const blockedKeys = useMemo(
    () =>
      allTasks
        .filter((t) => parseDeps(t.depends_on_json).includes(task.task_key))
        .map((t) => t.task_key),
    [allTasks, task.task_key],
  );
  const stage = useMemo(
    () => computeTaskStage(task, allTasks),
    [task, allTasks],
  );
  const files = useMemo(() => extractTaskFiles(task, notes), [task, notes]);
  const reworkHistory = useMemo(
    () =>
      notes.filter(
        (n) => n.task_id === task.id && n.kind === "rework_request",
      ),
    [notes, task.id],
  );

  const formattedBrief = useMemo(
    () => formatTaskSpecificationMarkdown(task.description),
    [task.description],
  );
  const formattedCriteria = useMemo(
    () => formatTaskSpecificationMarkdown(task.acceptance_criteria),
    [task.acceptance_criteria],
  );

  const totalMs = (taskStats?.llmMs ?? 0) + (taskStats?.toolMs ?? 0);
  const isBlockedOrFailed =
    task.status === "blocked" || task.status === "failed";
  const hasMergeConflict = Boolean(
    task.worktree_branch && !task.worktree_merged && task.worktree_merge_error,
  );
  const merging = isMerging(task.id);
  const mergeError = !task.worktree_merged ? getMergeError(task.id) : null;

  const dependencyParts = [`Stage ${stage}`];
  if (deps.length > 0) dependencyParts.push(`After ${deps.join(", ")}`);
  if (blockedKeys.length > 0) dependencyParts.push(`Blocks ${blockedKeys.join(", ")}`);

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${task.task_key} task details`}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[720px] max-h-[92dvh] sm:max-h-[85dvh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border bg-card/60 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground leading-snug">
                <span className="font-mono text-primary mr-1.5">
                  {task.task_key}
                </span>
                <span className="text-muted-foreground mr-1.5">·</span>
                <span>{task.title}</span>
              </h2>
            </div>
            <button
              type="button"
              aria-label="Close task details"
              onClick={onClose}
              className="shrink-0 h-9 w-9 sm:h-7 sm:w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border uppercase font-medium",
                taskStatusPillClass(task.status),
              )}
            >
              {isTaskRunning(task.status) && (
                <Loader2 className="h-3 w-3 animate-spin text-violet-400" />
              )}
              {task.status === "completed" && (
                <CheckCircle2 className="h-3 w-3 text-emerald-500" />
              )}
              {isBlockedOrFailed && (
                <AlertTriangle className="h-3 w-3 text-destructive" />
              )}
              {task.status.replace("_", " ")}
            </span>

            <span
              className={cn(
                "px-2 py-0.5 rounded-full border font-medium",
                roleMeta.activePillClass,
              )}
            >
              {formatRoleLabel(task.assigned_role)}
            </span>

            {agents.length > 0 && (
              <span className="px-2 py-0.5 rounded-full border border-border/80 bg-muted/40 text-muted-foreground font-mono text-[10px]">
                {execMeta.agentName}
                {execMeta.model ? ` · ${execMeta.model}` : ""}
              </span>
            )}

            {(targetMeta.isRemote || targetMeta.osLabel) && (
              <span
                data-testid="task-target-badge"
                className={cn(
                  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium text-[10px]",
                  targetMeta.isRemote
                    ? "border-sky-500/35 bg-sky-500/10 text-sky-400"
                    : "border-border/80 bg-muted/40 text-muted-foreground",
                )}
              >
                <Server className="h-2.5 w-2.5 shrink-0" />
                {targetMeta.nodeName
                  ? `${targetMeta.nodeName}${targetMeta.osLabel ? ` · ${targetMeta.osLabel}` : ""}`
                  : targetMeta.osLabel ?? "Remote"}
              </span>
            )}

            {onUpdateTask &&
              workerNodes.length > 0 &&
              task.status !== "completed" &&
              task.status !== "skipped" && (
                <SearchableConfigSelect
                  ariaLabel={`Execution target for ${task.task_key}`}
                  optionName="Execution Target"
                  choices={workerNodes
                    .filter((n) => n.enabled)
                    .map((n) => ({
                      value: n.id,
                      name: n.os
                        ? `${n.name} (${n.os}${n.arch ? `/${n.arch}` : ""})`
                        : n.name,
                    }))}
                  value={targetMeta.targetNodeId ?? ""}
                  emptyOptionLabel="Target: Local"
                  variant="compact"
                  triggerClassName="w-auto h-6 px-2 text-[10px]"
                  onChange={(val) =>
                    onUpdateTask(task.id, { targetNodeId: val || null })
                  }
                />
              )}

            <span className="px-2 py-0.5 rounded-full border border-border text-muted-foreground">
              {dependencyParts.join(" · ")}
            </span>

            {task.retry_count > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30 font-medium">
                <RotateCcw className="h-3 w-3" />
                {task.status === "completed" || task.status === "skipped"
                  ? `Reworked ×${task.retry_count}`
                  : `Retry ${formatRetryDisplay(task.retry_count, task.max_retries)}`}
              </span>
            )}

            {taskStats && (taskStats.totalTokens > 0 || totalMs > 0) && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-muted/60 text-muted-foreground font-mono tabular-nums">
                {taskStats.totalTokens > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <Database className="h-3 w-3 text-primary" />
                    {formatCompactTokens(taskStats.totalTokens)} tok
                  </span>
                )}
                {taskStats.totalTokens > 0 && totalMs > 0 && <span>·</span>}
                {totalMs > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3 opacity-70" />
                    {formatStatDuration(totalMs)}
                  </span>
                )}
              </span>
            )}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 text-sm divide-y divide-border/60">
          <section className="space-y-1.5 pt-4 first:pt-0">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Task Brief
            </h3>
            {formattedBrief ? (
              <div className="text-foreground/90">
                <MarkdownMessage content={formattedBrief} />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground italic">
                No detailed brief provided for this task.
              </p>
            )}
          </section>

          {formattedCriteria && (
            <section className="space-y-1.5 pt-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Acceptance Criteria
              </h3>
              <div className="text-foreground/90">
                <MarkdownMessage content={formattedCriteria} />
              </div>
            </section>
          )}

          {hasMergeConflict && task.worktree_merge_error && (
            <section className="space-y-1.5 pt-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-red-400">
                Worktree Merge Conflict
              </h3>
              <div
                role="alert"
                className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-red-500/35 bg-red-500/10 p-3 text-xs text-red-200"
              >
                <div className="flex items-start gap-2 min-w-0 flex-1">
                  <AlertTriangle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
                  <span className="leading-relaxed">
                    {task.worktree_merge_error}
                  </span>
                </div>
                {onMergeWorktree && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={merging}
                    className="h-7 px-2.5 text-[11px] shrink-0 border-red-500/45 bg-red-500/15 text-red-200 hover:bg-red-500/25"
                    onClick={() => void triggerMerge(task.id)}
                  >
                    {merging ? (
                      <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
                    ) : (
                      <GitMerge className="h-3 w-3 mr-1.5" />
                    )}
                    {merging ? "Resolving..." : "Resolve / Merge"}
                  </Button>
                )}
              </div>
              {mergeError && mergeError !== task.worktree_merge_error && (
                <div
                  role="alert"
                  data-testid="worktree-merge-error"
                  className="flex items-start gap-2 rounded-lg border border-red-500/35 bg-red-500/10 p-2.5 text-xs text-red-200"
                >
                  <AlertTriangle className="h-3.5 w-3.5 text-red-400 shrink-0 mt-0.5" />
                  <span className="leading-relaxed">{mergeError}</span>
                </div>
              )}
            </section>
          )}

          {task.rework_feedback &&
            task.status !== "completed" &&
            task.status !== "skipped" && (
              <section className="space-y-1.5 pt-4">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">
                  Rework Feedback
                </h3>
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  {task.rework_feedback}
                </div>
              </section>
            )}

          {reworkHistory.length > 0 && (
            <section className="space-y-2 pt-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">
                Rework History ({reworkHistory.length})
              </h3>
              <div className="space-y-2">
                {reworkHistory.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-1 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-amber-300 font-medium">
                      <span className="inline-flex items-center gap-1">
                        <RotateCcw className="h-3 w-3" />
                        {item.author_label}
                      </span>
                    </div>
                    <div className="text-foreground/90">
                      <MarkdownMessage
                        content={formatTaskSpecificationMarkdown(item.content)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-2 pt-4">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Output Summary
            </h3>
            {task.result_summary ? (
              <div className="text-foreground/90">
                <MarkdownMessage content={task.result_summary} />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground italic">
                {isTaskRunning(task.status)
                  ? "Worker is currently executing this task…"
                  : "No output summary recorded yet."}
              </p>
            )}

            {files.length > 0 && (
              <div className="pt-1 space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Files ({files.length})
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {files.map((file) =>
                    onOpenWorkspaceFile ? (
                      <button
                        key={file}
                        type="button"
                        onClick={() => {
                          onOpenWorkspaceFile(file);
                          onClose();
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-muted/70 hover:bg-accent border border-border/60 font-mono text-[11px] text-foreground transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                      >
                        <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                        <span>{file}</span>
                      </button>
                    ) : (
                      <span
                        key={file}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-muted/70 border border-border/60 font-mono text-[11px] text-foreground"
                      >
                        <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                        <span>{file}</span>
                      </span>
                    ),
                  )}
                </div>
              </div>
            )}
          </section>
        </div>

        {!hasMergeConflict && mergeError && (
          <div
            role="alert"
            data-testid="worktree-merge-error"
            className="shrink-0 mx-5 my-2 flex items-start gap-2 rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-200"
          >
            <AlertTriangle className="h-3.5 w-3.5 text-red-400 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{mergeError}</span>
          </div>
        )}

        {/* Footer */}
        <div className="shrink-0 px-5 py-3 border-t border-border bg-card/50 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex items-center gap-2">
            {task.worktree_branch && (
              <>
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 font-mono text-[11px] truncate",
                    hasMergeConflict ? "text-red-400" : "text-muted-foreground",
                  )}
                >
                  <GitBranch className="h-3.5 w-3.5 shrink-0" />
                  {task.worktree_branch}
                </span>
                {task.worktree_merged ? (
                  <span
                    data-testid="worktree-merged-badge"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 text-[11px] font-medium shrink-0"
                  >
                    <CheckCircle2 className="h-3 w-3" />
                    Merged
                  </span>
                ) : hasMergeConflict && onMergeWorktree ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={merging}
                    className="h-7 px-2 text-[11px] shrink-0 border-red-500/45 bg-red-500/15 text-red-200 hover:bg-red-500/25"
                    onClick={() => void triggerMerge(task.id)}
                  >
                    {merging ? (
                      <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                    ) : (
                      <GitMerge className="h-3 w-3 mr-1" />
                    )}
                    {merging ? "Resolving..." : "Resolve / Merge"}
                  </Button>
                ) : task.status === "completed" && onMergeWorktree ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={merging}
                    className="h-7 px-2 text-[11px] shrink-0"
                    onClick={() => void triggerMerge(task.id)}
                  >
                    {merging ? (
                      <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                    ) : (
                      <GitMerge className="h-3 w-3 mr-1" />
                    )}
                    {merging ? "Merging..." : "Merge Branch"}
                  </Button>
                ) : null}
              </>
            )}
          </div>
          <div className="flex items-center gap-2 ml-auto">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 text-xs"
              onClick={onClose}
            >
              Close
            </Button>
            {task.worker_session_id && onOpenWorkerSession && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                onClick={() => {
                  onOpenWorkerSession(task.worker_session_id!);
                  onClose();
                }}
              >
                <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
                Open in Chat
              </Button>
            )}
            {task.worker_session_id && (
              <Button
                type="button"
                size="sm"
                className="h-8 text-xs"
                onClick={() => {
                  onViewOutput(task.id);
                  onClose();
                }}
              >
                <Eye className="h-3.5 w-3.5 mr-1.5" />
                {isTaskRunning(task.status) ? "Watch Live" : "View Output"}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
