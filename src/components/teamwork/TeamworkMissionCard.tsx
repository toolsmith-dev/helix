import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  FileText,
  GitBranch,
  GitFork,
  GitMerge,
  Layers,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Play,
  RotateCcw,
  Send,
  Server,
  Square,
  Users,
  XCircle,
  Zap,
} from "lucide-react";
import type {
  Message,
  ResolveWorkflowGateResult,
  TeamworkArtifactFile,
  TeamworkNote,
  TeamworkRun,
  TeamworkRunStats,
  TeamworkTask,
  WorkflowSummary,
} from "../../types";
import { cn } from "../../lib/utils";
import { resolveRoleLabel } from "../../utils/roleLabels";
import {
  formatCompactTokens,
  formatStatDuration,
} from "../../utils/sessionStats";
import {
  computeTeamworkRunDuration,
  useTeamworkDurationClock,
} from "../../utils/teamworkDuration";
import {
  getTaskNodeKind,
  isWorkflowRun,
  parseWorkflowInputs,
  resolveTaskTitle,
} from "../../utils/workflowTaskMeta";
import { buildWorkflowRunInputChips } from "../../utils/workflowComposer";
import { Button } from "../ui/button";
import TeamworkGoalPrompt from "./TeamworkGoalPrompt";
import { getRoleVisualMeta } from "./roleVisualMeta";
import { isTaskRunning } from "./TeamworkTaskModal";
import { useWorktreeMergeState } from "./useWorktreeMergeState";
import WorkflowHumanGateHeroCard from "./WorkflowHumanGateHeroCard";
import { resolveWorkflowDisplayName } from "./WorkflowLiveRunSections";

export interface PlannerLivePreview {
  streamingText: string;
  streamingThought: string;
  activeToolTitle: string | null;
}

interface TeamworkMissionCardProps {
  run: TeamworkRun;
  tasks: TeamworkTask[];
  notes?: TeamworkNote[];
  stats?: TeamworkRunStats | null;
  artifacts?: TeamworkArtifactFile[];
  /** Workflow definitions used to resolve human input labels on the run card. */
  workflows?: WorkflowSummary[];
  isBoardOpen?: boolean;
  plannerLivePreview?: PlannerLivePreview | null;
  onOpenBoard: () => void;
  onOpenDag?: () => void;
  onOpenArtifact?: (path: string) => void;
  onInspectWorker?: (taskId: string) => void;
  onApprove: (runId: string) => void;
  onResume?: (runId: string) => Promise<void> | void;
  onRefinePlan?: (runId: string, feedback: string) => Promise<void> | void;
  onCancel: (runId: string) => void;
  onMergeWorktree: (taskId: string) => Promise<void> | void;
  mergingTaskIds?: ReadonlySet<string>;
  mergeErrorsByTaskId?: Readonly<Record<string, string>>;
  onSaveAsWorkflow?: (
    run: TeamworkRun,
    tasks: TeamworkTask[],
    notes: TeamworkNote[],
  ) => void;
  onGateResolved?: (result: ResolveWorkflowGateResult) => void;
}

const STATUS_BADGE: Record<string, string> = {
  planning: "bg-sky-500/15 text-sky-400 border-sky-500/30",
  awaiting_approval: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  awaiting_gate: "bg-amber-500/15 text-amber-500 border-amber-500/40",
  running: "bg-primary/15 text-primary border-primary/30",
  synthesizing: "bg-violet-500/15 text-violet-400 border-violet-500/30",
  completed: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
  paused: "bg-amber-500/15 text-amber-400 border-amber-500/30",
  failed: "bg-red-500/15 text-red-400 border-red-500/35",
  cancelled: "bg-muted text-muted-foreground border-border",
};

export const DEFAULT_VISIBLE_ARTIFACTS = 4;

const TERMINAL_TEAMWORK_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function computeTeamworkCardInsertIndex(
  messages: Pick<Message, "created_at">[],
  run: Pick<TeamworkRun, "status" | "updated_at"> | null,
): number | null {
  if (!run) return null;
  if (!TERMINAL_TEAMWORK_STATUSES.has(run.status)) {
    return messages.length;
  }
  const finishedMs = Date.parse(run.updated_at);
  if (Number.isNaN(finishedMs)) {
    return messages.length;
  }
  for (let i = 0; i < messages.length; i += 1) {
    const msgMs = Date.parse(messages[i].created_at);
    if (!Number.isNaN(msgMs) && msgMs > finishedMs) {
      return i;
    }
  }
  return messages.length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function TeamworkMissionCard({
  run,
  tasks: rawTasks,
  notes: rawNotes = [],
  stats: rawStats,
  artifacts = [],
  workflows = [],
  isBoardOpen = false,
  plannerLivePreview,
  onOpenBoard,
  onOpenDag,
  onOpenArtifact,
  onInspectWorker,
  onApprove,
  onResume,
  onRefinePlan,
  onCancel,
  onMergeWorktree,
  mergingTaskIds,
  mergeErrorsByTaskId,
  onSaveAsWorkflow,
  onGateResolved,
}: TeamworkMissionCardProps) {
  const { t } = useTranslation(["teamwork", "workflows", "common"]);
  // Only ever render tasks, notes, and stats that belong to this run.
  const tasks = useMemo(
    () => rawTasks.filter((t) => t.run_id === run.id),
    [rawTasks, run.id],
  );
  const notes = useMemo(
    () => rawNotes.filter((n) => n.run_id === run.id),
    [rawNotes, run.id],
  );
  const stats = useMemo(
    () => (rawStats && rawStats.runId === run.id ? rawStats : null),
    [rawStats, run.id],
  );
  const workflowRun = useMemo(() => isWorkflowRun(run, tasks), [run, tasks]);
  const workflowName = useMemo(
    () => (workflowRun ? resolveWorkflowDisplayName(run, tasks) : null),
    [workflowRun, run, tasks],
  );
  const workflowForRun = useMemo(
    () =>
      workflows.find(
        (wf) =>
          wf.workflowId === run.workflow_id || wf.slug === run.workflow_slug,
      ) ?? null,
    [workflows, run.workflow_id, run.workflow_slug],
  );
  const workflowInputChips = useMemo(
    () =>
      buildWorkflowRunInputChips(
        parseWorkflowInputs(run.workflow_inputs_json),
        workflowForRun,
      ),
    [run.workflow_inputs_json, workflowForRun],
  );
  const awaitingGateTask = useMemo(
    () =>
      tasks.find((item) => item.status === "awaiting_gate") ??
      (run.status === "awaiting_gate"
        ? (tasks.find((item) => getTaskNodeKind(item) === "human_gate") ?? null)
        : null),
    [tasks, run.status],
  );
  const { isMerging, getMergeError, triggerMerge } = useWorktreeMergeState({
    onMergeWorktree,
    mergingTaskIds,
    mergeErrorsByTaskId,
  });
  const [showRefineInput, setShowRefineInput] = useState(false);
  const [refineFeedback, setRefineFeedback] = useState("");
  const [submittingRefine, setSubmittingRefine] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [showAllArtifacts, setShowAllArtifacts] = useState(false);

  useEffect(() => {
    setShowAllArtifacts(false);
    setResuming(false);
  }, [run.id]);

  const handleResumeClick = async () => {
    if (!onResume || resuming) return;
    setResuming(true);
    try {
      await onResume(run.id);
    } finally {
      setResuming(false);
    }
  };
  const totalMs = (stats?.totalLlmMs ?? 0) + (stats?.totalToolMs ?? 0);
  const hasStats = Boolean(
    stats && (stats.totalTokens > 0 || totalMs > 0),
  );
  const isActive =
    run.status === "planning" ||
    run.status === "running" ||
    run.status === "synthesizing";
  const isInterruptedByRestart = Boolean(
    run.status === "paused" &&
      run.error &&
      /interrupt|restart|closed/i.test(run.error),
  );
  const isPausedByMergeConflict = Boolean(
    run.status === "paused" &&
      ((run.error && /merge conflict/i.test(run.error)) ||
        tasks.some(
          (t) =>
            Boolean(t.worktree_branch) &&
            !t.worktree_merged &&
            Boolean(t.worktree_merge_error),
        )),
  );
  const nowMs = useTeamworkDurationClock(run);
  const runDuration = computeTeamworkRunDuration(run, nowMs);
  const total = tasks.length;
  const doneCount = tasks.filter(
    (t) => t.status === "completed" || t.status === "skipped",
  ).length;
  const activeWorkers = tasks.filter((t) => isTaskRunning(t.status));
  const worktreeTasks = tasks.filter(
    (t) =>
      Boolean(t.worktree_branch) &&
      (t.status === "completed" ||
        t.worktree_merged ||
        Boolean(t.worktree_merge_error)),
  );
  const unmergedWorktreeTasks = worktreeTasks.filter((t) => !t.worktree_merged);
  const conflictedWorktreeTasks = unmergedWorktreeTasks.filter((t) =>
    Boolean(t.worktree_merge_error),
  );
  const cleanUnmergedWorktreeTasks = unmergedWorktreeTasks.filter(
    (t) => !t.worktree_merge_error,
  );
  const mergedWorktreeTasks = worktreeTasks.filter((t) => t.worktree_merged);
  const totalReworks = tasks.reduce((sum, t) => sum + (t.retry_count ?? 0), 0);
  const percent = total > 0 ? Math.round((doneCount / total) * 100) : 0;
  const visibleArtifacts = showAllArtifacts
    ? artifacts
    : artifacts.slice(0, DEFAULT_VISIBLE_ARTIFACTS);
  const hiddenArtifactCount = Math.max(
    0,
    artifacts.length - visibleArtifacts.length,
  );

  return (
    <div
      className="rounded-xl border border-border/80 bg-card/70 p-3 text-xs space-y-2.5"
      aria-label={t("teamwork:missionCard.ariaLabel")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Users className="h-4 w-4 text-violet-400 shrink-0" />
          <span className="font-semibold text-foreground truncate">
            {workflowName ?? t("teamwork:missionCard.title")}
          </span>
          {workflowRun && (
            <span
              data-testid="mission-card-workflow-badge"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 text-[10px] font-semibold shrink-0"
            >
              <Layers className="h-2.5 w-2.5 shrink-0" />
              {t("teamwork:missionCard.workflowRun")}
            </span>
          )}
          <span
            className={cn(
              "px-2 py-0.5 rounded-full border text-[10px] font-medium uppercase tracking-wide",
              STATUS_BADGE[run.status] ?? STATUS_BADGE.running,
            )}
          >
            {t(`teamwork:missionCard.status.${run.status}`, {
              defaultValue: run.status.replace("_", " "),
            })}
          </span>
          {(run.remote_run_id || run.worker_node_id) && (
            <span
              data-testid="teamwork-remote-badge"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-sky-500/35 bg-sky-500/15 text-sky-600 dark:text-sky-300 text-[10px] font-medium"
              title={
                run.remote_run_id
                  ? `Running natively on remote worker (${run.remote_run_id})`
                  : "Targeting remote worker node"
              }
            >
              <Server className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span>
                {run.remote_run_id
                  ? t("teamwork:missionCard.remoteTeamwork")
                  : t("teamwork:missionCard.remoteWorker")}
              </span>
            </span>
          )}
          {total > 0 && (
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {t("teamwork:missionCard.tasksProgress", {
                done: doneCount,
                total,
              })}
            </span>
          )}
          {totalReworks > 0 && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30 text-[10px] font-medium tabular-nums">
              <RotateCcw className="h-2.5 w-2.5" />
              {t("teamwork:missionCard.reworks", { count: totalReworks })}
            </span>
          )}
          {runDuration ? (
            <span
              data-testid="mission-run-duration"
              data-live={runDuration.isLive ? "true" : "false"}
              title={
                runDuration.isLive
                  ? totalMs > 0
                    ? `Elapsed wall-clock time (${formatStatDuration(totalMs)} compute)`
                    : "Elapsed wall-clock time"
                  : totalMs > 0
                    ? `Total run wall-clock duration (${formatStatDuration(totalMs)} compute)`
                    : "Total run wall-clock duration"
              }
              className={cn(
                "inline-flex items-center gap-1 text-[11px] font-mono tabular-nums",
                runDuration.isLive
                  ? "text-violet-400 font-medium"
                  : "text-foreground/90 font-medium",
              )}
            >
              <Clock className="h-3 w-3 opacity-75 shrink-0" />
              {runDuration.formatted}
            </span>
          ) : (
            hasStats &&
            stats &&
            totalMs > 0 && (
              <span
                data-testid="mission-run-compute-duration"
                title="Summed LLM + tool compute time"
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground font-mono tabular-nums"
              >
                <Clock className="h-3 w-3 opacity-70 shrink-0" />
                {formatStatDuration(totalMs)}
              </span>
            )
          )}
          {hasStats && stats && stats.totalTokens > 0 && (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground font-mono tabular-nums">
              <Database className="h-3 w-3 opacity-70" />
              {formatCompactTokens(stats.totalTokens)} tok
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {run.status === "completed" && onSaveAsWorkflow && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="mission-card-save-as-workflow-btn"
              title={t("workflows:saveAsWorkflow.extractTooltip")}
              className="h-7 rounded-lg px-2.5 text-[11px] font-medium border-indigo-500/40 bg-indigo-500/12 text-indigo-700 dark:text-indigo-200 hover:bg-indigo-500/20 transition-colors"
              onClick={() => onSaveAsWorkflow(run, tasks, notes)}
            >
              <Zap className="h-3 w-3 mr-1" />
              {t("teamwork:missionCard.saveAsWorkflow")}
            </Button>
          )}
          {onOpenDag && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-lg px-2.5 text-[11px] font-medium border-violet-500/35 bg-violet-500/10 text-violet-300 hover:bg-violet-500/20 hover:border-violet-500/50 transition-colors"
              onClick={onOpenDag}
            >
              <GitFork className="h-3 w-3 mr-1" />
              {t("teamwork:missionCard.openDag")}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
              "h-7 rounded-lg px-2.5 text-[11px] font-medium transition-colors",
              isBoardOpen
                ? "border-primary/40 bg-primary/15 text-primary hover:bg-primary/20"
                : "border-border/80 bg-background/60 text-foreground/90 hover:bg-accent/70",
            )}
            onClick={onOpenBoard}
          >
            <LayoutGrid className="h-3 w-3 mr-1" />
            {isBoardOpen
              ? t("teamwork:missionCard.closeBoard")
              : t("teamwork:missionCard.openBoard")}
          </Button>
          {isActive && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-lg px-2.5 text-[11px] font-medium border-red-500/30 bg-red-500/10 text-red-400 hover:bg-red-500/20 hover:border-red-500/45 hover:text-red-300 transition-colors"
              onClick={() => onCancel(run.id)}
            >
              <Square className="h-3 w-3 mr-1" />
              {t("common:actions.cancel")}
            </Button>
          )}
        </div>
      </div>

      {total > 0 && (
        <div className="w-full h-1.5 rounded-full bg-muted overflow-hidden">
          <div
            className={cn(
              "h-full transition-all duration-300",
              run.status === "completed"
                ? "bg-emerald-500"
                : run.status === "failed"
                  ? "bg-red-500"
                  : run.status === "paused" || run.status === "awaiting_gate"
                    ? "bg-amber-500"
                    : "bg-violet-500",
            )}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}

      {workflowRun && (workflowInputChips.length > 0 || run.integration_branch) && (
        <div
          data-testid="mission-card-workflow-meta"
          className="flex flex-wrap items-center gap-1.5 text-[10px]"
        >
          {workflowInputChips.slice(0, 4).map((chip) => (
            <span
              key={chip.key}
              data-testid={`mission-card-workflow-input-${chip.key}`}
              className="inline-flex items-center min-w-0 max-w-[180px] pl-2 pr-2.5 py-0.5 rounded-full border border-loop/30 bg-loop/10 text-loop font-medium"
            >
              <span className="min-w-0 truncate">
                {chip.label}:{" "}
                {chip.isBoolean
                  ? chip.value
                    ? t("workflows:launchBar.booleanOn")
                    : t("workflows:launchBar.booleanOff")
                  : typeof chip.value === "string"
                    ? chip.value
                    : JSON.stringify(chip.value)}
              </span>
            </span>
          ))}
          {run.integration_branch && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-border/80 bg-muted/40 text-muted-foreground font-mono max-w-[180px] truncate">
              <GitBranch className="h-2.5 w-2.5 shrink-0" />
              {run.integration_branch}
            </span>
          )}
        </div>
      )}

      <TeamworkGoalPrompt goalPrompt={run.goal_prompt} runId={run.id} />

      {awaitingGateTask && (
        <WorkflowHumanGateHeroCard
          key={awaitingGateTask.id}
          run={run}
          gateTask={awaitingGateTask}
          tasks={tasks}
          notes={notes}
          variant="compact"
          onOpenWorkspaceFile={onOpenArtifact}
          onGateResolved={onGateResolved}
        />
      )}

      {run.error && run.status !== "paused" && (
        <div className="flex items-start gap-1.5 rounded-md border border-red-500/35 bg-red-500/15 px-2.5 py-1.5 text-red-400">
          <XCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed max-h-48 overflow-y-auto">
            {run.error}
          </span>
        </div>
      )}

      {run.status === "paused" && (
        <div
          role="status"
          className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-1.5 min-w-0">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium text-amber-200">
                  {isPausedByMergeConflict
                    ? t("teamwork:missionCard.pausedMergeConflict")
                    : isInterruptedByRestart
                      ? t("teamwork:missionCard.pausedInterrupted")
                      : t("teamwork:missionCard.pausedGeneric")}
                </div>
                <p className="text-[11px] text-amber-300/90 leading-relaxed">
                  {run.error || t("teamwork:missionCard.clickResumeHint")}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 rounded-lg px-2.5 text-[11px] font-medium border-red-500/30 bg-red-500/10 text-red-400 hover:bg-red-500/20 hover:border-red-500/45 hover:text-red-300 transition-colors"
                onClick={() => onCancel(run.id)}
              >
                <Square className="h-3 w-3 mr-1" />
                {t("common:actions.cancel")}
              </Button>
              {onResume && (
                <Button
                  type="button"
                  size="sm"
                  disabled={resuming}
                  className="h-7 rounded-lg px-2.5 text-[11px] font-medium"
                  onClick={() => void handleResumeClick()}
                >
                  {resuming ? (
                    <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                  ) : (
                    <Play className="h-3 w-3 mr-1" />
                  )}
                  {resuming
                    ? t("teamwork:missionCard.resuming")
                    : t("teamwork:missionCard.resume")}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      {run.status === "failed" && onResume && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/25 bg-red-500/5 px-2.5 py-2">
          <span className="text-[11px] text-muted-foreground">
            {t("teamwork:missionCard.resumeFailedHint")}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={resuming}
            className="h-7 rounded-lg px-2.5 text-[11px] font-medium border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 hover:text-amber-200 transition-colors"
            onClick={() => void handleResumeClick()}
          >
            {resuming ? (
              <Loader2 className="h-3 w-3 mr-1 animate-spin" />
            ) : (
              <RotateCcw className="h-3 w-3 mr-1" />
            )}
            {resuming
              ? t("teamwork:missionCard.resuming")
              : t("teamwork:missionCard.resume")}
          </Button>
        </div>
      )}

      {run.status === "planning" && (
        <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 px-2.5 py-2 space-y-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-sky-300">
            <Loader2 className="h-3 w-3 animate-spin shrink-0" />
            <span className="truncate">
              {plannerLivePreview?.activeToolTitle ||
                t("teamwork:missionCard.analyzingGoal")}
            </span>
          </div>
          {(plannerLivePreview?.streamingText ||
            plannerLivePreview?.streamingThought) && (
            <p className="text-[11px] text-muted-foreground line-clamp-3 whitespace-pre-wrap leading-relaxed">
              {plannerLivePreview.streamingText ||
                plannerLivePreview.streamingThought}
            </p>
          )}
        </div>
      )}

      {activeWorkers.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {activeWorkers.map((w) => {
            const roleMeta = getRoleVisualMeta(w.assigned_role);
            return (
              <button
                key={w.id}
                type="button"
                title="Click to watch live worker activity"
                onClick={() => onInspectWorker?.(w.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors cursor-pointer hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                  roleMeta.activePillClass,
                )}
              >
                <Loader2 className="h-3 w-3 animate-spin" />
                <span className="font-medium">{w.task_key}</span>
                <span>{resolveRoleLabel(w.assigned_role, run.config_json)}</span>
              </button>
            );
          })}
        </div>
      )}

      {run.status === "awaiting_approval" && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t("teamwork:missionCard.planReadyForReview", {
                count: tasks.length,
              })}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-[11px]"
                onClick={() => onCancel(run.id)}
              >
                {t("common:actions.cancel")}
              </Button>
              {onRefinePlan && (
                <Button
                  type="button"
                  variant={showRefineInput ? "secondary" : "outline"}
                  size="sm"
                  className="h-7 px-2 text-[11px]"
                  onClick={() => setShowRefineInput((v) => !v)}
                >
                  <MessageSquare className="h-3 w-3 mr-1" />
                  {t("teamwork:missionCard.refinePlan")}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                className="h-7 px-2.5 text-[11px]"
                onClick={() => onApprove(run.id)}
              >
                <Play className="h-3 w-3 mr-1" />
                {t("teamwork:missionCard.approveAndRun")}
              </Button>
            </div>
          </div>
          {showRefineInput && onRefinePlan && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const text = refineFeedback.trim();
                if (!text || submittingRefine) return;
                setSubmittingRefine(true);
                try {
                  await onRefinePlan(run.id, text);
                  setRefineFeedback("");
                  setShowRefineInput(false);
                } finally {
                  setSubmittingRefine(false);
                }
              }}
              className="space-y-1.5 pt-1"
            >
              <textarea
                rows={2}
                aria-label="Refine plan feedback"
                placeholder="Ask the Planner to adjust tasks, dependencies, or roles (Ctrl+Enter to send)..."
                value={refineFeedback}
                onChange={(e) => setRefineFeedback(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                }}
                className="w-full p-2 rounded border border-border/80 bg-background text-[11px] text-foreground resize-none focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <div className="flex justify-end">
                <Button
                  type="submit"
                  size="sm"
                  className="h-6 px-2.5 text-[11px]"
                  disabled={submittingRefine || !refineFeedback.trim()}
                >
                  <Send className="h-3 w-3 mr-1" />
                  {submittingRefine ? "Sending…" : "Send Feedback"}
                </Button>
              </div>
            </form>
          )}
          <ul className="space-y-1">
            {tasks.map((t) => (
              <li
                key={t.id}
                className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground"
              >
                <span className="truncate">
                  <strong className="text-foreground">{t.task_key}</strong>{" "}
                  {resolveTaskTitle(t)}
                </span>
                <span className="flex items-center gap-1 shrink-0">
                  {t.use_worktree && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px]">
                      <GitBranch className="h-2.5 w-2.5" /> worktree
                    </span>
                  )}
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">
                    {resolveRoleLabel(t.assigned_role, run.config_json)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {artifacts.length > 0 && (
        <div
          className={cn(
            "flex flex-wrap items-center gap-1.5 pt-1.5 border-t border-border/60",
            showAllArtifacts && "max-h-36 overflow-y-auto",
          )}
          aria-label="Deliverable files"
        >
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t("teamwork:missionCard.deliverables")}
          </span>
          <span className="text-[10px] text-muted-foreground/70 tabular-nums mr-1">
            ({artifacts.length})
          </span>
          {visibleArtifacts.map((art) => (
            <button
              key={art.path}
              type="button"
              title={`${art.path} (${formatBytes(art.sizeBytes)})`}
              onClick={() => onOpenArtifact?.(art.path)}
              className="inline-flex items-center gap-1.5 rounded-md border border-primary/30 bg-primary/10 hover:bg-primary/20 px-2 py-1 text-[11px] font-mono text-primary  transition-colors cursor-pointer"
            >
              <FileText className="h-3 w-3 shrink-0" />
              <span className="truncate max-w-[220px]">{art.name}</span>
            </button>
          ))}
          {artifacts.length > DEFAULT_VISIBLE_ARTIFACTS && (
            <button
              type="button"
              onClick={() => setShowAllArtifacts((v) => !v)}
              className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 hover:bg-muted px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              {showAllArtifacts ? "Show less" : `+${hiddenArtifactCount} more`}
            </button>
          )}
        </div>
      )}

      {worktreeTasks.length > 0 && (
        <div className="space-y-2 pt-1.5 border-t border-border/60">
          {unmergedWorktreeTasks.length === 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                data-testid="worktree-all-merged-badge"
                className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-500"
              >
                <CheckCircle2 className="h-3 w-3" />
                {worktreeTasks.length === 1
                  ? t("teamwork:missionCard.merged")
                  : t("teamwork:missionCard.branchesMerged", {
                      count: worktreeTasks.length,
                    })}
              </span>
            </div>
          ) : (
            <>
              {conflictedWorktreeTasks.length > 0 && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-500/35 bg-red-500/10 p-2 space-y-1.5"
                >
                  {conflictedWorktreeTasks.map((task) => {
                    const merging = isMerging(task.id);
                    const mergeError = getMergeError(task.id);
                    return (
                      <div
                        key={task.id}
                        className="flex flex-wrap items-start justify-between gap-2 text-[11px]"
                      >
                        <div className="flex items-start gap-1.5 min-w-0 flex-1">
                          <AlertTriangle className="h-3.5 w-3.5 text-red-400 shrink-0 mt-0.5" />
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-red-200">
                                Merge conflict ({task.task_key})
                              </span>
                              <span className="font-mono text-[10px] text-red-300/90">
                                {task.worktree_branch}
                              </span>
                            </div>
                            <p className="text-[11px] text-red-300/90 leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-40 overflow-y-auto">
                              {task.worktree_merge_error}
                            </p>
                            {mergeError && mergeError !== task.worktree_merge_error && (
                              <p
                                data-testid="worktree-merge-error"
                                className="text-[11px] text-red-200 font-medium leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-40 overflow-y-auto"
                              >
                                {mergeError}
                              </p>
                            )}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={merging}
                          className="h-6 px-2 text-[10px] shrink-0 border-red-500/45 bg-red-500/15 text-red-200 hover:bg-red-500/25"
                          onClick={() => void triggerMerge(task.id)}
                        >
                          {merging ? (
                            <Loader2 className="h-2.5 w-2.5 mr-1 animate-spin" />
                          ) : (
                            <GitMerge className="h-2.5 w-2.5 mr-1" />
                          )}
                          {merging
                            ? t("teamwork:missionCard.resolving")
                            : t("teamwork:missionCard.resolveMerge")}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              {(cleanUnmergedWorktreeTasks.length > 0 ||
                mergedWorktreeTasks.length > 0) && (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {cleanUnmergedWorktreeTasks.map((task) => {
                      const merging = isMerging(task.id);
                      return (
                        <div
                          key={task.id}
                          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background/70 px-2 py-1 text-[11px]"
                        >
                          <GitBranch className="h-3 w-3 text-muted-foreground" />
                          <span className="font-mono text-[10px]">
                            {task.worktree_branch}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={merging}
                            className="h-5 px-1.5 text-[10px]"
                            onClick={() => void triggerMerge(task.id)}
                          >
                            {merging ? (
                              <Loader2 className="h-2.5 w-2.5 mr-1 animate-spin" />
                            ) : (
                              <GitMerge className="h-2.5 w-2.5 mr-1" />
                            )}
                            {merging
                              ? t("teamwork:missionCard.merging")
                              : t("teamwork:missionCard.mergeBranch")}
                          </Button>
                        </div>
                      );
                    })}
                    {mergedWorktreeTasks.map((task) => (
                      <div
                        key={task.id}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-background/40 px-2 py-1 text-[11px]"
                      >
                        <GitBranch className="h-3 w-3 text-muted-foreground/70" />
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {task.worktree_branch}
                        </span>
                        <span
                          data-testid="worktree-merged-badge"
                          className="inline-flex items-center gap-0.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-500 font-medium"
                        >
                          <CheckCircle2 className="h-2.5 w-2.5" />{" "}
                          {t("teamwork:missionCard.merged")}
                        </span>
                      </div>
                    ))}
                  </div>
                  {cleanUnmergedWorktreeTasks.some((t) =>
                    Boolean(getMergeError(t.id)),
                  ) && (
                    <div
                      role="alert"
                      data-testid="worktree-merge-error"
                      className="rounded-lg border border-red-500/35 bg-red-500/10 p-2 space-y-1 text-[11px] text-red-300"
                    >
                      {cleanUnmergedWorktreeTasks.map((t) => {
                        const mergeError = getMergeError(t.id);
                        if (!mergeError) return null;
                        return (
                          <div key={t.id} className="flex items-start gap-1.5">
                            <AlertTriangle className="h-3.5 w-3.5 text-red-400 shrink-0 mt-0.5" />
                            <span className="min-w-0 flex-1 leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-40 overflow-y-auto">
                              <strong className="text-red-200">
                                {t.task_key}:
                              </strong>{" "}
                              {mergeError}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
