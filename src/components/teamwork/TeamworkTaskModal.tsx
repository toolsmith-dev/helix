import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  ExternalLink,
  Eye,
  FileCode2,
  GitBranch,
  GitMerge,
  Loader2,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  Terminal,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  TeamworkNote,
  TeamworkTask,
  TeamworkTaskStats,
  UpdateTeamworkTaskPatch,
  UpdateTeamworkRoleOverrides,
  WorkerNode,
} from "../../types";
import { cn } from "../../lib/utils";
import {
  formatCompactTokens,
  formatStatDuration,
} from "../../utils/sessionStats";
import {
  formatRetryDisplay,
  resolveLoopActorMeta,
  resolveLoopLiveStatus,
  resolveTaskExecutionMeta,
  resolveTaskExecutionTarget,
} from "../../utils/teamworkConfig";
import {
  extractStructuredOutputs,
  getTaskNodeKind,
  isTaskFieldTemplateUnresolved,
  parseGatePayload,
  parseLoopExecutionSummary,
  parseShellCheckSummary,
  resolveTaskAcceptanceCriteria,
  resolveTaskDescription,
  resolveTaskTitle,
} from "../../utils/workflowTaskMeta";
import MarkdownMessage from "../MarkdownMessage";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import LoopRoleConfigurator, {
  type LoopRoleKey,
} from "./LoopRoleConfigurator";
import { getRoleVisualMeta } from "./roleVisualMeta";
import { formatRoleLabel } from "../../utils/roleLabels";
import { useWorktreeMergeState } from "./useWorktreeMergeState";
import { WorkflowNodeKindBadge } from "./WorkflowLiveRunSections";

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
  onRetryTask?: (
    taskId: string,
    role?: string | null,
    agentId?: string | null,
    configOptions?: Record<string, string> | null,
    roleOverrides?: UpdateTeamworkRoleOverrides | null,
  ) => void;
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
  const byKey = new Map(
    allTasks
      .filter((t) => t.run_id === task.run_id)
      .map((t) => [t.task_key, t]),
  );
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
    ...taskNotes
      .filter((n) => n.run_id === task.run_id && n.task_id === task.id)
      .map((n) => n.content),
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
      return "bg-success/15 text-success border-success/30";
    case "in_progress":
    case "running":
      return "bg-loop/15 text-loop border-loop/30";
    case "awaiting_gate":
      return "bg-warning/15 text-warning border-warning/45";
    case "needs_rework":
    case "rework":
      return "bg-warning/15 text-warning border-warning/30";
    case "failed":
    case "blocked":
      return "bg-destructive/15 text-destructive border-destructive/30";
    default:
      return "bg-muted text-muted-foreground border-border/60";
  }
}

type TaskModalTab = "details" | "check" | "loop" | "outputs";

export default function TeamworkTaskModal({
  task,
  allTasks,
  notes: rawNotes,
  taskStats,
  runConfigJson,
  agents = [],
  workerNodes = [],
  onClose,
  onViewOutput,
  onUpdateTask,
  onRetryTask,
  onMergeWorktree,
  mergingTaskIds,
  mergeErrorsByTaskId,
  onOpenWorkerSession,
  onOpenWorkspaceFile,
}: TeamworkTaskModalProps) {
  const { t } = useTranslation(["workflows", "teamwork", "common"]);
  const { isMerging, getMergeError, triggerMerge } = useWorktreeMergeState({
    onMergeWorktree,
    mergingTaskIds,
    mergeErrorsByTaskId,
  });
  const nodeKind = useMemo(() => getTaskNodeKind(task), [task]);
  // Only ever render notes that belong to this task's run.
  const notes = useMemo(
    () => rawNotes.filter((n) => n.run_id === task.run_id),
    [rawNotes, task.run_id],
  );
  const shellCheck = useMemo(
    () => parseShellCheckSummary(task, notes),
    [task, notes],
  );
  const loopSummary = useMemo(
    () => parseLoopExecutionSummary(task, notes),
    [task, notes],
  );
  const structuredOutputs = useMemo(
    () => extractStructuredOutputs(task),
    [task],
  );
  const gatePayload = useMemo(() => parseGatePayload(task), [task]);

  const defaultTab: TaskModalTab =
    nodeKind === "check" && shellCheck
      ? "check"
      : nodeKind === "loop" && loopSummary
        ? "loop"
        : "details";
  const [activeTab, setActiveTab] = useState<TaskModalTab>(defaultTab);
  const [selectedIteration, setSelectedIteration] = useState<number>(() =>
    loopSummary && loopSummary.history.length > 0
      ? loopSummary.history[loopSummary.history.length - 1].iteration
      : 1,
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showLoopSwitch, setShowLoopSwitch] = useState(false);

  useEffect(() => {
    setActiveTab(defaultTab);
  }, [task.id, defaultTab]);

  useEffect(() => {
    setShowLoopSwitch(false);
  }, [task.id]);

  useEffect(() => {
    if (loopSummary && loopSummary.history.length > 0) {
      setSelectedIteration(
        loopSummary.history[loopSummary.history.length - 1].iteration,
      );
    }
  }, [task.id, loopSummary]);

  const hasOutputsTab =
    structuredOutputs.length > 0 ||
    Boolean(gatePayload && gatePayload.previewArtifacts.length > 0);
  const showModalTabs = Boolean(shellCheck || loopSummary || hasOutputsTab);

  const selectedLoopIter = useMemo(() => {
    if (!loopSummary || loopSummary.history.length === 0) return null;
    return (
      loopSummary.history.find((h) => h.iteration === selectedIteration) ??
      loopSummary.history[loopSummary.history.length - 1]
    );
  }, [loopSummary, selectedIteration]);

  const handleCopyOutputValue = (key: string, value: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };
  const execMeta = useMemo(
    () => resolveTaskExecutionMeta(task, runConfigJson, agents),
    [task, runConfigJson, agents],
  );
  const targetMeta = useMemo(
    () => resolveTaskExecutionTarget(task, runConfigJson, workerNodes),
    [task, runConfigJson, workerNodes],
  );
  const [loopClockNow, setLoopClockNow] = useState(() => Date.now());
  useEffect(() => {
    const active =
      task.status === "in_progress" || task.status === "running";
    if (!active) return;
    const timer = setInterval(() => setLoopClockNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [task.status]);
  const loopEvaluatorActor = useMemo(
    () =>
      resolveLoopActorMeta(loopSummary?.evaluatorSpec, agents, runConfigJson),
    [loopSummary?.evaluatorSpec, agents, runConfigJson],
  );
  const loopOptimizerActor = useMemo(
    () =>
      resolveLoopActorMeta(loopSummary?.optimizerSpec, agents, runConfigJson),
    [loopSummary?.optimizerSpec, agents, runConfigJson],
  );
  const loopLive = useMemo(
    () => resolveLoopLiveStatus(task, loopSummary, agents, runConfigJson),
    [task, loopSummary, agents, runConfigJson],
  );
  const loopRoleName = (role: LoopRoleKey) => {
    const spec =
      role === "evaluator" ? loopSummary?.evaluatorSpec : loopSummary?.optimizerSpec;
    const actor = role === "evaluator" ? loopEvaluatorActor : loopOptimizerActor;
    const roleKey = actor?.role ?? spec?.role ?? null;
    return roleKey
      ? formatRoleLabel(roleKey)
      : role === "evaluator"
        ? t("workflows:liveRun.loop.phaseEvaluator")
        : t("workflows:liveRun.loop.phaseOptimizer");
  };
  const loopPhaseLabel =
    loopLive.phase === "evaluator"
      ? t("workflows:liveRun.loop.phaseEvaluator")
      : loopLive.phase === "optimizer"
        ? t("workflows:liveRun.loop.phaseOptimizer")
        : loopLive.phase === "post_fix_check"
          ? t("workflows:liveRun.loop.phasePostFixCheck")
          : "";
  const loopRoleText = loopLive.roleKey
    ? formatRoleLabel(loopLive.roleKey)
    : loopPhaseLabel;
  const loopLiveDescription =
    loopLive.phase === "post_fix_check"
      ? loopPhaseLabel
      : loopLive.actor
        ? `${loopPhaseLabel} — ${loopRoleText} (${loopLive.actor.readout})`
        : loopLive.roleKey
          ? `${loopPhaseLabel} — ${loopRoleText}`
          : loopPhaseLabel;
  const loopLiveNextStepKey =
    loopLive.nextStep === "apply_fixes"
      ? "nextStepApplyFixes"
      : loopLive.nextStep === "post_fix_check"
        ? "nextStepPostFixCheck"
        : loopLive.nextStep === "final_verdict"
          ? "nextStepFinalVerdict"
          : "nextStepReReview";
  const loopPhaseStartMs = loopSummary?.phaseStartedAt
    ? Date.parse(loopSummary.phaseStartedAt)
    : Number.NaN;
  const loopPhaseElapsedMs = Number.isFinite(loopPhaseStartMs)
    ? Math.max(0, loopClockNow - loopPhaseStartMs)
    : null;
  const resolveHistoryActorReadout = (
    iteration: NonNullable<typeof selectedLoopIter>,
    role: LoopRoleKey,
  ): string | null => {
    const base =
      role === "evaluator" ? loopEvaluatorActor : loopOptimizerActor;
    const agentId =
      (role === "evaluator"
        ? iteration.evaluatorAgentConnectionId
        : iteration.optimizerAgentConnectionId) ?? base?.agentId ?? null;
    const agent = agentId ? agents.find((a) => a.id === agentId) : undefined;
    const agentName =
      agent?.name ??
      (role === "evaluator"
        ? iteration.evaluatorAgentName
        : iteration.optimizerAgentName) ??
      base?.agentName ??
      null;
    const model =
      (role === "evaluator"
        ? iteration.evaluatorModel
        : iteration.optimizerModel) ?? base?.model ?? null;
    if (!agentName) return null;
    return model ? `${agentName} · ${model}` : agentName;
  };
  const loopEvaluatorReadout = loopEvaluatorActor?.readout ?? null;
  const loopOptimizerReadout = loopOptimizerActor?.readout ?? null;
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
  // Belt-and-braces: task events/payloads can carry tasks from other runs
  // (e.g. concurrent workflows); never compute stage/Blocks across run boundaries.
  const runTasks = useMemo(
    () => allTasks.filter((t) => t.run_id === task.run_id),
    [allTasks, task.run_id],
  );
  const blockedKeys = useMemo(
    () =>
      runTasks
        .filter((t) => parseDeps(t.depends_on_json).includes(task.task_key))
        .map((t) => t.task_key),
    [runTasks, task.task_key],
  );
  const stage = useMemo(
    () => computeTaskStage(task, runTasks),
    [task, runTasks],
  );
  const files = useMemo(() => extractTaskFiles(task, notes), [task, notes]);
  const reworkHistory = useMemo(
    () =>
      notes.filter(
        (n) =>
          n.run_id === task.run_id &&
          n.task_id === task.id &&
          n.kind === "rework_request",
      ),
    [notes, task.id, task.run_id],
  );

  const displayTitle = resolveTaskTitle(task);
  const briefText = resolveTaskDescription(task);
  const criteriaText = resolveTaskAcceptanceCriteria(task);
  const briefUnresolved = isTaskFieldTemplateUnresolved(
    task.description,
    task.resolved_description,
  );
  const criteriaUnresolved = isTaskFieldTemplateUnresolved(
    task.acceptance_criteria,
    task.resolved_acceptance_criteria,
  );
  const formattedBrief = useMemo(
    () => formatTaskSpecificationMarkdown(briefText),
    [briefText],
  );
  const formattedCriteria = useMemo(
    () => formatTaskSpecificationMarkdown(criteriaText),
    [criteriaText],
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
                <span>{displayTitle}</span>
              </h2>
            </div>
            <button
              type="button"
              aria-label="Close task details"
              onClick={onClose}
              className="shrink-0 h-9 w-9 sm:h-7 sm:w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                <Loader2 className="h-3 w-3 animate-spin text-loop" />
              )}
              {task.status === "completed" && (
                <CheckCircle2 className="h-3 w-3 text-success" />
              )}
              {task.status === "awaiting_gate" && (
                <Shield className="h-3 w-3 text-warning" />
              )}
              {isBlockedOrFailed && (
                <AlertTriangle className="h-3 w-3 text-destructive" />
              )}
              {task.status.replace("_", " ")}
            </span>

            {nodeKind !== "agent" && <WorkflowNodeKindBadge kind={nodeKind} />}

            {loopSummary && loopSummary.maxIterations > 0 && (
              <span
                data-testid="modal-loop-pass-badge"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-loop/35 bg-loop/12 text-loop font-mono text-[10px] font-semibold"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                {t("workflows:liveRun.loop.passBadge", {
                  current: Math.max(1, loopSummary.currentIteration),
                  max: loopSummary.maxIterations,
                })}
              </span>
            )}

            {loopSummary ? (
              <span
                data-testid="modal-loop-roles"
                className="inline-flex flex-wrap items-center gap-1 px-2 py-0.5 rounded-full border border-loop/35 bg-loop/10 text-[10px] min-w-0"
              >
                <span
                  data-testid="modal-loop-role-evaluator"
                  className="inline-flex flex-wrap items-center gap-1 min-w-0"
                >
                  <span className="font-semibold text-foreground">
                    {loopSummary.evaluatorRole
                      ? formatRoleLabel(loopSummary.evaluatorRole)
                      : t("workflows:liveRun.loop.evaluator")}
                  </span>
                  {loopEvaluatorReadout && (
                    <span className="font-mono text-muted-foreground">
                      {loopEvaluatorReadout}
                    </span>
                  )}
                </span>
                <span aria-hidden="true">⇄</span>
                <span
                  data-testid="modal-loop-role-optimizer"
                  className="inline-flex flex-wrap items-center gap-1 min-w-0"
                >
                  <span className="font-semibold text-foreground">
                    {loopSummary.optimizerRole
                      ? formatRoleLabel(loopSummary.optimizerRole)
                      : t("workflows:liveRun.loop.optimizer")}
                  </span>
                  {loopOptimizerReadout && (
                    <span className="font-mono text-muted-foreground">
                      {loopOptimizerReadout}
                    </span>
                  )}
                </span>
              </span>
            ) : (
              <>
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
              </>
            )}

            {(targetMeta.isRemote || targetMeta.osLabel) && (
              <span
                data-testid="task-target-badge"
                className={cn(
                  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium text-[10px]",
                  targetMeta.isRemote
                    ? "border-info/35 bg-info/10 text-info"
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
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-warning/15 text-warning border border-warning/30 font-medium">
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

        {/* Optional Workflow Inspector Tabs */}
        {showModalTabs && (
          <div
            role="tablist"
            aria-label="Task inspector tabs"
            className="shrink-0 flex items-center gap-1 px-4 sm:px-5 border-b border-border bg-card/30 text-xs overflow-x-auto"
          >
            {shellCheck && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "check"}
                onClick={() => setActiveTab("check")}
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-2 font-medium border-b-2 whitespace-nowrap transition-colors",
                  activeTab === "check"
                    ? "border-success text-success"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                <Terminal className="h-3.5 w-3.5" />
                {t("workflows:liveRun.outputs.checkOutputTab")}
              </button>
            )}
            {loopSummary && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "loop"}
                onClick={() => setActiveTab("loop")}
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-2 font-medium border-b-2 whitespace-nowrap transition-colors",
                  activeTab === "loop"
                    ? "border-loop text-loop"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t("workflows:liveRun.outputs.loopHistoryTab")}
                {loopSummary.history.length > 0 && (
                  <>
                    {" "}
                    <span className="font-mono text-[10px] opacity-80">
                      ({loopSummary.history.length})
                    </span>
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "details"}
              onClick={() => setActiveTab("details")}
              className={cn(
                "inline-flex items-center gap-1.5 px-2.5 py-2 font-medium border-b-2 whitespace-nowrap transition-colors",
                activeTab === "details"
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              Details
            </button>
            {hasOutputsTab && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "outputs"}
                onClick={() => setActiveTab("outputs")}
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-2 font-medium border-b-2 whitespace-nowrap transition-colors",
                  activeTab === "outputs"
                    ? "border-success text-success"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {t("workflows:liveRun.outputs.outputsTab")}
                {structuredOutputs.length > 0 && (
                  <>
                    {" "}
                    <span className="font-mono text-[10px] opacity-80">
                      ({structuredOutputs.length})
                    </span>
                  </>
                )}
              </button>
            )}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 text-sm divide-y divide-border/60">
          {activeTab === "check" && shellCheck && (
            <div
              data-testid="task-modal-check-inspector"
              className="space-y-4 divide-y-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border border-success/40 bg-success/12 text-success text-[11px] font-semibold">
                    <Terminal className="h-3 w-3" />
                    {t("workflows:liveRun.check.deterministicCheck")}
                  </span>
                  {shellCheck.timedOut ? (
                    <span className="px-2 py-0.5 rounded-full border border-danger/45 bg-danger/15 text-danger font-mono text-[11px] font-bold">
                      {t("workflows:liveRun.check.timedOut")}
                    </span>
                  ) : shellCheck.exitCode !== null ? (
                    <span
                      data-testid="modal-check-exit-badge"
                      className={cn(
                        "px-2 py-0.5 rounded-full border font-mono text-[11px] font-bold",
                        shellCheck.passed
                          ? "border-success/45 bg-success/15 text-success"
                          : "border-danger/45 bg-danger/15 text-danger",
                      )}
                    >
                      {shellCheck.expectedFailure
                        ? t("workflows:liveRun.check.exitCodeExpected", {
                            code: shellCheck.exitCode,
                          })
                        : t("workflows:liveRun.check.exitCode", {
                            code: shellCheck.exitCode,
                          })}
                    </span>
                  ) : null}
                </div>
                {shellCheck.durationMs !== null && (
                  <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground tabular-nums">
                    <Clock className="h-3.5 w-3.5" />
                    {formatStatDuration(shellCheck.durationMs)}
                  </span>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("workflows:liveRun.check.command")}
                </div>
                <pre className="rounded-lg border border-border/80 bg-muted/50 px-3 py-2 font-mono text-xs text-foreground overflow-x-auto whitespace-pre-wrap break-all">
                  {shellCheck.command || "—"}
                </pre>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                <span>
                  <strong className="text-foreground">
                    {t("workflows:liveRun.check.expectation")}:
                  </strong>{" "}
                  <code className="font-mono">{shellCheck.expect}</code>
                </span>
                {shellCheck.pattern && (
                  <span>
                    <strong className="text-foreground">Pattern:</strong>{" "}
                    <code className="font-mono">{shellCheck.pattern}</code>
                  </span>
                )}
                {shellCheck.routeTo && (
                  <span>
                    <strong className="text-foreground">On fail:</strong>{" "}
                    <code className="font-mono">
                      → {shellCheck.routeTo}
                      {shellCheck.maxIterations
                        ? ` (max ${shellCheck.maxIterations})`
                        : ""}
                    </code>
                  </span>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("workflows:liveRun.check.stdout")}
                </div>
                {shellCheck.stdoutTail ? (
                  <pre
                    data-testid="modal-check-stdout"
                    className="rounded-lg border border-border/80 bg-muted/40 p-3 font-mono text-[11.5px] leading-relaxed text-foreground/90 max-h-56 overflow-auto whitespace-pre-wrap break-words"
                  >
                    {shellCheck.stdoutTail}
                  </pre>
                ) : (
                  <p className="text-xs text-muted-foreground italic">
                    {t("workflows:liveRun.check.noOutput")}
                  </p>
                )}
              </div>

              {shellCheck.stderrTail && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-danger">
                    {t("workflows:liveRun.check.stderr")}
                  </div>
                  <pre
                    data-testid="modal-check-stderr"
                    className="rounded-lg border border-danger/35 bg-danger/10 p-3 font-mono text-[11.5px] leading-relaxed text-danger max-h-56 overflow-auto whitespace-pre-wrap break-words"
                  >
                    {shellCheck.stderrTail}
                  </pre>
                </div>
              )}
            </div>
          )}

          {activeTab === "loop" && loopSummary && (
            <div
              data-testid="task-modal-loop-inspector"
              className="space-y-4 divide-y-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
                  {loopSummary.verdict && (
                    <span
                      data-testid="modal-loop-verdict"
                      className={cn(
                        "px-2 py-0.5 rounded-full border font-mono text-[11px] font-bold uppercase",
                        loopSummary.passed
                          ? "border-success/40 bg-success/15 text-success"
                          : "border-warning/45 bg-warning/15 text-warning",
                      )}
                    >
                      {loopSummary.verdict}
                    </span>
                  )}
                </div>
                {loopSummary.onExhausted && (
                  <span
                    data-testid="modal-loop-exhaustion-policy"
                    className="text-[11px] font-mono text-muted-foreground"
                  >
                    {t("workflows:liveRun.loop.onExhaustionPolicy", {
                      policy:
                        loopSummary.onExhausted === "human_gate"
                          ? t("workflows:liveRun.loop.onExhaustionHumanGate")
                          : t("workflows:liveRun.loop.onExhaustionFail"),
                    })}
                  </span>
                )}
              </div>

              {loopLive.active && loopLive.phase && (
                <div
                  data-testid="modal-loop-live-phase"
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-loop/35 bg-loop/10 px-3 py-2 text-xs text-loop min-w-0"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                  <span className="min-w-0 font-medium break-words [overflow-wrap:anywhere]">
                    {t("workflows:liveRun.loop.currentlyExecuting", {
                      actor: loopLiveDescription,
                    })}
                  </span>
                  {loopPhaseElapsedMs !== null && (
                    <span
                      className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground"
                      title={t("workflows:liveRun.loop.activeStepElapsedTitle")}
                    >
                      <Clock className="h-3 w-3 shrink-0 opacity-80" />
                      {formatStatDuration(loopPhaseElapsedMs)}
                    </span>
                  )}
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {t("workflows:liveRun.loop.nextStep", {
                      step: t(
                        `workflows:liveRun.loop.${loopLiveNextStepKey}`,
                      ),
                    })}
                  </span>
                </div>
              )}

              {loopSummary.exhausted && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-warning/45 bg-warning/12 px-3 py-2 text-xs text-warning"
                >
                  <AlertTriangle className="h-4 w-4 text-warning shrink-0 mt-0.5" />
                  <span>
                    {t("workflows:liveRun.loop.exhaustedBanner", {
                      current: loopSummary.currentIteration,
                      max: loopSummary.maxIterations,
                    })}
                  </span>
                </div>
              )}

              {loopSummary.history.length === 0 ? (
                <p className="text-xs text-muted-foreground italic">
                  {t("workflows:liveRun.loop.noHistory")}
                </p>
              ) : (
                <>
                  <div
                    role="tablist"
                    aria-label="Loop iterations"
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    {loopSummary.history.map((iter) => {
                      const active = selectedLoopIter?.iteration === iter.iteration;
                      return (
                        <button
                          key={iter.iteration}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          data-testid={`loop-iteration-tab-${iter.iteration}`}
                          onClick={() => setSelectedIteration(iter.iteration)}
                          className={cn(
                            "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-medium transition-colors",
                            active
                              ? "border-loop bg-loop/15 text-loop"
                              : "border-border bg-muted/40 text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <span>
                            {t("workflows:liveRun.loop.iterationTab", {
                              index: iter.iteration,
                            })}
                          </span>
                          <span
                            className={cn(
                              "font-mono text-[10px] font-bold uppercase",
                              iter.passed
                                ? "text-success"
                                : "text-warning",
                            )}
                          >
                            {iter.passed ? "✓" : "↺"}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {selectedLoopIter && (
                    <div
                      data-testid={`loop-iteration-panel-${selectedLoopIter.iteration}`}
                      className="space-y-3 pt-1"
                    >
                      {/* Evaluator */}
                      <div className="rounded-xl border border-border/80 bg-card/70 p-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <span className="font-semibold text-foreground">
                              {t("workflows:liveRun.loop.historyPassRole", {
                                pass: selectedLoopIter.iteration,
                                role: t("workflows:liveRun.loop.phaseEvaluator"),
                                name: loopRoleName("evaluator"),
                              })}
                            </span>
                            {(() => {
                              const readout = resolveHistoryActorReadout(
                                selectedLoopIter,
                                "evaluator",
                              );
                              return readout ? (
                                <div
                                  data-testid="loop-iteration-evaluator-actor"
                                  className="font-mono text-[10px] text-muted-foreground"
                                >
                                  {readout}
                                </div>
                              ) : null;
                            })()}
                          </div>
                          <div className="flex items-center gap-2">
                            <span
                              className={cn(
                                "px-2 py-0.5 rounded-full border font-mono text-[10px] font-bold uppercase",
                                selectedLoopIter.passed
                                  ? "border-success/40 bg-success/15 text-success"
                                  : "border-warning/45 bg-warning/15 text-warning",
                              )}
                            >
                              {selectedLoopIter.verdict}
                            </span>
                            {selectedLoopIter.evaluatorDurationMs !== null && (
                              <span className="font-mono text-[10.5px] text-muted-foreground">
                                {formatStatDuration(
                                  selectedLoopIter.evaluatorDurationMs,
                                )}
                              </span>
                            )}
                          </div>
                        </div>
                        {selectedLoopIter.evaluatorSummary && (
                          <p className="text-xs text-foreground/90 leading-relaxed">
                            {selectedLoopIter.evaluatorSummary}
                          </p>
                        )}
                        {selectedLoopIter.findings.length > 0 ? (
                          <div className="space-y-1">
                            <div className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
                              {t("workflows:liveRun.loop.findingsTitle", {
                                count: selectedLoopIter.findings.length,
                              })}
                            </div>
                            <ul className="list-disc pl-4 space-y-1 text-xs text-warning">
                              {selectedLoopIter.findings.map((finding, idx) => (
                                <li key={idx}>{finding}</li>
                              ))}
                            </ul>
                          </div>
                        ) : !selectedLoopIter.evaluatorSummary ? (
                          <div className="text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
                            {t("workflows:liveRun.loop.noFindings")}
                          </div>
                        ) : null}
                      </div>

                      {/* Optimizer / Fixer */}
                      {selectedLoopIter.optimizerSummary && (
                        <div className="rounded-xl border border-border/80 bg-card/70 p-3 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="min-w-0">
                              <span className="font-semibold text-foreground">
                                {t("workflows:liveRun.loop.historyPassRole", {
                                  pass: selectedLoopIter.iteration,
                                  role: t(
                                    "workflows:liveRun.loop.phaseOptimizer",
                                  ),
                                  name: loopRoleName("optimizer"),
                                })}
                              </span>
                              {(() => {
                                const readout = resolveHistoryActorReadout(
                                  selectedLoopIter,
                                  "optimizer",
                                );
                                return readout ? (
                                  <div
                                    data-testid="loop-iteration-optimizer-actor"
                                    className="font-mono text-[10px] text-muted-foreground"
                                  >
                                    {readout}
                                  </div>
                                ) : null;
                              })()}
                            </div>
                            <div className="flex items-center gap-2">
                              {selectedLoopIter.optimizerWorktreeBranch && (
                                <span className="inline-flex items-center gap-1 font-mono text-[10px] text-info">
                                  <GitBranch className="h-3 w-3" />
                                  {selectedLoopIter.optimizerWorktreeBranch}
                                </span>
                              )}
                              {typeof selectedLoopIter.optimizerDurationMs === "number" && (
                                <span className="font-mono text-[10.5px] text-muted-foreground">
                                  {formatStatDuration(
                                    selectedLoopIter.optimizerDurationMs,
                                  )}
                                </span>
                              )}
                            </div>
                          </div>
                          <p className="text-xs text-foreground/90 leading-relaxed">
                            {selectedLoopIter.optimizerSummary}
                          </p>
                        </div>
                      )}

                      {/* Post-Fix Check */}
                      {selectedLoopIter.postFixCheck && (
                        <div
                          data-testid="loop-postfix-check-card"
                          className="rounded-xl border border-success/35 bg-success/[0.06] p-3 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="inline-flex items-center gap-1.5 font-semibold text-success">
                              <Terminal className="h-3.5 w-3.5" />
                              {t("workflows:liveRun.loop.postFixCheck")}
                            </span>
                            <div className="flex items-center gap-2 font-mono text-[10.5px]">
                              {selectedLoopIter.postFixCheck.exitCode !== null && (
                                <span
                                  className={cn(
                                    "px-1.5 py-0.5 rounded border font-bold",
                                    selectedLoopIter.postFixCheck.passed
                                      ? "border-success/40 bg-success/15 text-success"
                                      : "border-danger/40 bg-danger/15 text-danger",
                                  )}
                                >
                                  {t("workflows:liveRun.check.exitCode", {
                                    code: selectedLoopIter.postFixCheck.exitCode,
                                  })}
                                </span>
                              )}
                              {selectedLoopIter.postFixCheck.durationMs !== null && (
                                <span className="text-muted-foreground">
                                  {formatStatDuration(
                                    selectedLoopIter.postFixCheck.durationMs,
                                  )}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="font-mono text-[11px] text-foreground/90 break-all">
                            $ {selectedLoopIter.postFixCheck.command}
                          </div>
                          {selectedLoopIter.postFixCheck.stdoutTail && (
                            <pre className="rounded bg-background/80 border border-border/70 p-2 font-mono text-[10.5px] text-muted-foreground max-h-28 overflow-auto whitespace-pre-wrap">
                              {selectedLoopIter.postFixCheck.stdoutTail}
                            </pre>
                          )}
                          {selectedLoopIter.postFixCheck.stderrTail && (
                            <pre className="rounded bg-danger/10 border border-danger/35 p-2 font-mono text-[10.5px] text-danger max-h-28 overflow-auto whitespace-pre-wrap">
                              {selectedLoopIter.postFixCheck.stderrTail}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {activeTab === "outputs" && (
            <div
              data-testid="task-modal-outputs-inspector"
              className="space-y-4 divide-y-0"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("workflows:liveRun.outputs.sectionTitle")}
                  </h3>
                  <span className="px-2 py-0.5 rounded-full border border-success/35 bg-success/12 text-success text-[10px] font-semibold">
                    {t("workflows:liveRun.outputs.typedContract")}
                  </span>
                </div>
                {structuredOutputs.length === 0 ? (
                  <p className="text-xs text-muted-foreground italic">
                    {t("workflows:liveRun.outputs.emptyOutputs")}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {structuredOutputs.map((entry) => (
                      <div
                        key={entry.key}
                        data-testid={`modal-output-entry-${entry.key}`}
                        className="rounded-lg border border-border/80 bg-muted/35 p-2.5 space-y-1 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-mono font-semibold text-foreground truncate">
                              {entry.key}
                            </span>
                            <span className="px-1.5 py-0.2 rounded bg-muted text-muted-foreground font-mono text-[10px]">
                              {entry.kind}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              handleCopyOutputValue(
                                entry.key,
                                entry.formattedValue,
                              )
                            }
                            className="inline-flex items-center gap-1 text-[10.5px] text-muted-foreground hover:text-foreground shrink-0"
                          >
                            {copiedKey === entry.key ? (
                              <>
                                <Check className="h-3 w-3 text-success" />
                                <span>{t("workflows:liveRun.outputs.copied")}</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>{t("workflows:liveRun.outputs.copyValue")}</span>
                              </>
                            )}
                          </button>
                        </div>

                        {entry.kind === "url" ? (
                          <a
                            href={String(entry.value)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-xs text-info hover:underline break-all"
                          >
                            <span>{entry.formattedValue}</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                        ) : entry.kind === "file_path" && onOpenWorkspaceFile ? (
                          <button
                            type="button"
                            onClick={() => {
                              onOpenWorkspaceFile(String(entry.value));
                              onClose();
                            }}
                            className="inline-flex items-center gap-1 font-mono text-xs text-success hover:underline break-all"
                          >
                            <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                            <span>{entry.formattedValue}</span>
                          </button>
                        ) : entry.kind === "file_path_array" &&
                          Array.isArray(entry.value) ? (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {(entry.value as string[]).map((fp) =>
                              onOpenWorkspaceFile ? (
                                <button
                                  key={fp}
                                  type="button"
                                  onClick={() => {
                                    onOpenWorkspaceFile(fp);
                                    onClose();
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-background/80 hover:bg-accent border border-border/70 font-mono text-[11px] text-foreground transition-colors"
                                >
                                  <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                                  <span>{fp}</span>
                                </button>
                              ) : (
                                <span
                                  key={fp}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-background/80 border border-border/70 font-mono text-[11px] text-foreground"
                                >
                                  <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                                  <span>{fp}</span>
                                </span>
                              ),
                            )}
                          </div>
                        ) : (
                          <div className="font-mono text-xs text-success break-words">
                            {entry.formattedValue}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {gatePayload && gatePayload.previewArtifacts.length > 0 && (
                <div className="space-y-2 pt-3 border-t border-border/60">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("workflows:liveRun.outputs.artifactsTab")} (
                    {gatePayload.previewArtifacts.length})
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {gatePayload.previewArtifacts.map((art) =>
                      onOpenWorkspaceFile ? (
                        <button
                          key={art.path}
                          type="button"
                          onClick={() => {
                            onOpenWorkspaceFile(art.path);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded bg-muted/70 hover:bg-accent border border-border/60 font-mono text-[11px] text-foreground transition-colors"
                        >
                          <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                          <span>{art.path}</span>
                        </button>
                      ) : (
                        <span
                          key={art.path}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded bg-muted/70 border border-border/60 font-mono text-[11px] text-foreground"
                        >
                          <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                          <span>{art.path}</span>
                        </span>
                      ),
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === "details" && (
            <>
              <section className="space-y-1.5 pt-4 first:pt-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Task Brief
                  </h3>
                  {briefUnresolved && (
                    <span
                      data-testid="task-brief-unresolved"
                      className="inline-flex items-center gap-1 rounded-full border border-warning/45 bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                    >
                      {t("teamwork:taskModal.templateUnresolved")}
                    </span>
                  )}
                </div>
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
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Acceptance Criteria
                </h3>
                {criteriaUnresolved && (
                  <span
                    data-testid="task-criteria-unresolved"
                    className="inline-flex items-center gap-1 rounded-full border border-warning/45 bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning"
                  >
                    {t("teamwork:taskModal.templateUnresolved")}
                  </span>
                )}
              </div>
              <div className="text-foreground/90">
                <MarkdownMessage content={formattedCriteria} />
              </div>
            </section>
          )}

          {hasMergeConflict && task.worktree_merge_error && (
            <section className="space-y-1.5 pt-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-danger">
                Worktree Merge Conflict
              </h3>
              <div
                role="alert"
                className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-danger/35 bg-danger/10 p-3 text-xs text-danger"
              >
                <div className="flex items-start gap-2 min-w-0 flex-1">
                  <AlertTriangle className="h-4 w-4 text-danger shrink-0 mt-0.5" />
                  <span className="min-w-0 flex-1 leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-56 overflow-y-auto">
                    {task.worktree_merge_error}
                  </span>
                </div>
                {onMergeWorktree && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={merging}
                    className="h-7 px-2.5 text-[11px] shrink-0 border-danger/45 bg-danger/15 text-danger hover:bg-danger/25"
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
                  className="flex items-start gap-2 rounded-lg border border-danger/35 bg-danger/10 p-2.5 text-xs text-danger"
                >
                  <AlertTriangle className="h-3.5 w-3.5 text-danger shrink-0 mt-0.5" />
                  <span className="min-w-0 flex-1 leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-56 overflow-y-auto">
                    {mergeError}
                  </span>
                </div>
              )}
            </section>
          )}

          {task.rework_feedback &&
            task.status !== "completed" &&
            task.status !== "skipped" && (
              <section className="space-y-1.5 pt-4">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-warning">
                  Rework Feedback
                </h3>
                <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-warning max-h-56 overflow-y-auto leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                  {task.rework_feedback}
                </div>
              </section>
            )}

          {reworkHistory.length > 0 && (
            <section className="space-y-2 pt-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-warning">
                Rework History ({reworkHistory.length})
              </h3>
              <div className="space-y-2">
                {reworkHistory.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-warning/30 bg-warning/10 p-3 space-y-1 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-warning font-medium">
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
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-muted/70 hover:bg-accent border border-border/60 font-mono text-[11px] text-foreground transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            </>
          )}
        </div>

        {!hasMergeConflict && mergeError && (
          <div
            role="alert"
            data-testid="worktree-merge-error"
            className="shrink-0 mx-5 my-2 flex items-start gap-2 rounded-lg border border-danger/35 bg-danger/10 px-3 py-2 text-xs text-danger"
          >
            <AlertTriangle className="h-3.5 w-3.5 text-danger shrink-0 mt-0.5" />
            <span className="min-w-0 flex-1 leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-40 overflow-y-auto">
              {mergeError}
            </span>
          </div>
        )}

        {showLoopSwitch && loopSummary && (
          <div
            data-testid="modal-loop-switch-panel"
            className="shrink-0 px-4 sm:px-5 py-2.5 border-t border-border/60 bg-card/40"
          >
            <LoopRoleConfigurator
              task={task}
              loopSummary={loopSummary}
              runConfigJson={runConfigJson}
              agents={agents}
              workerNodes={workerNodes}
              onCancel={() => setShowLoopSwitch(false)}
              onUpdateTask={onUpdateTask}
              onRetryTask={onRetryTask}
            />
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
                    hasMergeConflict ? "text-danger" : "text-muted-foreground",
                  )}
                >
                  <GitBranch className="h-3.5 w-3.5 shrink-0" />
                  {task.worktree_branch}
                </span>
                {task.worktree_merged ? (
                  <span
                    data-testid="worktree-merged-badge"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-success/25 bg-success/10 text-success text-[11px] font-medium shrink-0"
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
                    className="h-7 px-2 text-[11px] shrink-0 border-danger/45 bg-danger/15 text-danger hover:bg-danger/25"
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
            {loopSummary && (onUpdateTask || onRetryTask) && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="modal-loop-switch-btn"
                aria-pressed={showLoopSwitch}
                aria-expanded={showLoopSwitch}
                className={cn(
                  "h-8 text-xs",
                  showLoopSwitch &&
                    "border-loop/50 bg-loop/15 text-loop hover:bg-loop/25",
                )}
                onClick={() => setShowLoopSwitch((v) => !v)}
              >
                <RefreshCw className="h-3.5 w-3.5 mr-1.5" />
                {t("teamwork:dag.switch")}
              </Button>
            )}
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
