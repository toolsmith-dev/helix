import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  FileCode2,
  GitBranch,
  Layers,
  PauseCircle,
  RefreshCw,
  Server,
  Shield,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import { cn } from "../../lib/utils";
import type {
  TeamworkNote,
  TeamworkRun,
  TeamworkTask,
  WorkerNode,
} from "../../types";
import { formatStatDuration } from "../../utils/sessionStats";
import type { WallClockDuration } from "../../utils/teamworkDuration";
import {
  type RunStructuredOutputItem,
  getTaskNodeKind,
  parseLoopExecutionSummary,
  parseShellCheckSummary,
  parseWorkflowInputs,
  parseWorkflowNodeConfig,
} from "../../utils/workflowTaskMeta";
import { Button } from "../ui/button";
import { isTaskRunning } from "./TeamworkTaskModal";

export function resolveWorkflowDisplayName(
  run: TeamworkRun,
  tasks: TeamworkTask[],
): string {
  for (const task of tasks) {
    const cfg = parseWorkflowNodeConfig(task.node_config_json);
    if (cfg?.workflowName) return cfg.workflowName;
  }
  if (run.workflow_slug) {
    return run.workflow_slug
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  if (run.workflow_id) {
    const raw = run.workflow_id.includes(":")
      ? run.workflow_id.split(":").slice(1).join(":")
      : run.workflow_id;
    return raw || run.workflow_id;
  }
  return "Workflow";
}

function formatInputChipValue(val: unknown): string {
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

interface StageSummaryPill {
  index: number;
  label: string;
  title: string;
  meta: string;
  status: "completed" | "awaiting_gate" | "running" | "failed" | "pending";
  primaryTaskId: string;
  rightText: string;
}

function buildStageSummaryPills(
  stages: TeamworkTask[][],
  notes: TeamworkNote[],
): StageSummaryPill[] {
  return stages.map((stageTasks, idx) => {
    const first = stageTasks[0];
    const cfg = parseWorkflowNodeConfig(first.node_config_json);
    const kind = getTaskNodeKind(first);
    const isParallel = stageTasks.length > 1;
    const num = String(idx + 1).padStart(2, "0");

    let status: StageSummaryPill["status"] = "pending";
    if (stageTasks.some((t) => t.status === "awaiting_gate")) {
      status = "awaiting_gate";
    } else if (
      stageTasks.some((t) => t.status === "failed" || t.status === "blocked")
    ) {
      status = "failed";
    } else if (
      stageTasks.some(
        (t) =>
          isTaskRunning(t.status) ||
          t.status === "rework" ||
          t.status === "needs_rework",
      )
    ) {
      status = "running";
    } else if (
      stageTasks.every(
        (t) => t.status === "completed" || t.status === "skipped",
      )
    ) {
      status = "completed";
    }

    const kindShort = isParallel
      ? `${stageTasks.length}∥`
      : kind === "human_gate"
        ? "Gate"
        : kind === "check"
          ? "Check"
          : kind === "loop"
            ? "Loop"
            : cfg?.stageName || "Step";

    const title = isParallel
      ? cfg?.stageName || `${stageTasks.length}∥ Parallel`
      : first.title;

    let rightText = "";
    let meta = "";

    if (kind === "loop" && !isParallel) {
      const loopSummary = parseLoopExecutionSummary(first, notes);
      if (loopSummary && loopSummary.maxIterations > 0) {
        const cur = Math.max(1, loopSummary.currentIteration);
        rightText =
          status === "completed"
            ? `✓ ${cur}/${loopSummary.maxIterations}`
            : `${cur}/${loopSummary.maxIterations}`;
      }
      meta = loopSummary?.verdict
        ? `Verdict: ${loopSummary.verdict.toUpperCase()}`
        : `${first.assigned_role}`;
    } else if (kind === "check" && !isParallel) {
      const checkSummary = parseShellCheckSummary(first, notes);
      if (checkSummary?.durationMs) {
        rightText = `${status === "completed" ? "✓ " : ""}${formatStatDuration(checkSummary.durationMs)}`;
      } else if (status === "completed") {
        rightText = "✓";
      }
      meta =
        checkSummary?.exitCode !== null && checkSummary?.exitCode !== undefined
          ? `EXIT ${checkSummary.exitCode}`
          : checkSummary?.command || first.assigned_role;
    } else if (kind === "human_gate" && !isParallel) {
      rightText =
        status === "awaiting_gate"
          ? "⏸ Now"
          : status === "completed"
            ? "✓"
            : "";
      meta =
        status === "awaiting_gate"
          ? "Inbox + Mobile"
          : first.result_summary || "Human Gate";
    } else if (isParallel) {
      rightText = status === "completed" ? "✓" : status === "running" ? "…" : "";
      meta = stageTasks.map((t) => t.task_key).join(" ∥ ");
    } else {
      rightText = status === "completed" ? "✓" : status === "running" ? "…" : "";
      meta = first.assigned_role;
    }

    return {
      index: idx,
      label: `${num} · ${kindShort}`,
      title,
      meta,
      status,
      primaryTaskId:
        stageTasks.find((t) => t.status === "awaiting_gate")?.id ?? first.id,
      rightText,
    };
  });
}

export interface WorkflowRunHeaderStripProps {
  run: TeamworkRun;
  tasks: TeamworkTask[];
  stages: TeamworkTask[][];
  notes?: TeamworkNote[];
  workerNodes?: WorkerNode[];
  runDuration?: WallClockDuration | null;
  onSelectTask?: (taskId: string) => void;
}

export function WorkflowRunHeaderStrip({
  run,
  tasks,
  stages,
  notes = [],
  workerNodes = [],
  runDuration,
  onSelectTask,
}: WorkflowRunHeaderStripProps) {
  const { t } = useTranslation(["workflows", "teamwork"]);

  const workflowName = useMemo(
    () => resolveWorkflowDisplayName(run, tasks),
    [run, tasks],
  );
  const inputEntries = useMemo(
    () => Object.entries(parseWorkflowInputs(run.workflow_inputs_json)),
    [run.workflow_inputs_json],
  );
  const stagePills = useMemo(
    () => buildStageSummaryPills(stages, notes),
    [stages, notes],
  );

  const awaitingGateCount = tasks.filter(
    (item) => item.status === "awaiting_gate",
  ).length;
  const isAwaitingGate =
    run.status === "awaiting_gate" || awaitingGateCount > 0;
  const completedStageCount = stagePills.filter(
    (s) => s.status === "completed",
  ).length;

  const workerLabel = useMemo(() => {
    const nodeId =
      run.worker_node_id ??
      tasks.find((item) => Boolean(item.target_node_id))?.target_node_id ??
      null;
    if (!nodeId) return null;
    const found = workerNodes.find((n) => n.id === nodeId);
    return found ? found.name : nodeId;
  }, [run.worker_node_id, tasks, workerNodes]);

  const checkHeadline = useMemo(() => {
    const checkTask = [...tasks]
      .reverse()
      .find((item) => getTaskNodeKind(item) === "check");
    if (!checkTask) return null;
    const summary = parseShellCheckSummary(checkTask, notes);
    if (!summary) return null;
    const outputs = (() => {
      if (!checkTask.outputs_json) return null;
      try {
        return JSON.parse(checkTask.outputs_json) as Record<string, unknown>;
      } catch {
        return null;
      }
    })();
    const testsPassed = outputs?.tests_passed;
    if (typeof testsPassed === "number") {
      return `${t("workflows:liveRun.header.deterministicCheck")} · ${testsPassed} passed`;
    }
    if (summary.exitCode !== null) {
      return `${t("workflows:liveRun.header.deterministicCheck")} · ${t("workflows:liveRun.check.exitCode", { code: summary.exitCode })}`;
    }
    return t("workflows:liveRun.header.deterministicCheck");
  }, [tasks, notes, t]);

  return (
    <div
      data-testid="workflow-run-header-strip"
      className="max-w-5xl mx-auto rounded-2xl border border-border/80 bg-card/85 overflow-hidden shadow-sm"
    >
      {/* Top Identity Bar */}
      <div className="px-3.5 sm:px-4 py-2.5 border-b border-border/60 flex flex-wrap items-center justify-between gap-2 bg-card/90">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold uppercase tracking-wide shrink-0">
            <Layers className="h-3 w-3 shrink-0" />
            {t("workflows:liveRun.header.workflowBadge")}
          </span>
          <span className="font-semibold text-sm text-foreground truncate">
            {workflowName}
          </span>
          {isAwaitingGate ? (
            <span
              data-testid="workflow-header-paused-gate-pill"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300 text-[10.5px] font-semibold shrink-0"
            >
              <PauseCircle className="h-3 w-3 shrink-0" />
              {t("workflows:liveRun.header.pausedHumanGate")}
            </span>
          ) : (
            <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-border bg-muted/60 text-muted-foreground text-[10px] font-medium uppercase tracking-wide shrink-0">
              {t(`teamwork:missionCard.status.${run.status}`, {
                defaultValue: run.status.replace("_", " "),
              })}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {run.integration_branch && (
            <span
              data-testid="workflow-header-branch-pill"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border/80 bg-muted/50 text-foreground/85 font-mono text-[10.5px] max-w-[220px] truncate"
              title={run.integration_branch}
            >
              <GitBranch className="h-3 w-3 text-muted-foreground shrink-0" />
              <span className="truncate">
                {t("workflows:liveRun.header.branch", {
                  branch: run.integration_branch,
                })}
              </span>
            </span>
          )}
          {runDuration && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-mono text-[10.5px] tabular-nums shrink-0">
              <Clock className="h-3 w-3 shrink-0" />
              <span>{runDuration.formatted}</span>
            </span>
          )}
        </div>
      </div>

      {/* Subbar: Resolved Inputs + Worker + Check summary */}
      {(inputEntries.length > 0 || workerLabel || checkHeadline) && (
        <div className="px-3.5 sm:px-4 py-2 border-b border-border/50 bg-muted/20 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {inputEntries.map(([key, value], idx) => (
              <span
                key={key}
                data-testid={`workflow-input-chip-${key}`}
                className={cn(
                  "inline-flex items-center px-2 py-0.5 rounded-full border font-mono text-[10.5px] max-w-[200px] truncate",
                  idx === 0
                    ? "border-indigo-500/35 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300"
                    : "border-border/80 bg-background/70 text-foreground/85",
                )}
                title={`${key}: ${formatInputChipValue(value)}`}
              >
                {key}: {formatInputChipValue(value)}
              </span>
            ))}
            {workerLabel && (
              <span
                data-testid="workflow-header-worker-pill"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300 text-[10.5px] font-medium"
              >
                <Server className="h-2.5 w-2.5 shrink-0" />
                {t("workflows:liveRun.header.worker", { worker: workerLabel })}
              </span>
            )}
          </div>
          {checkHeadline && (
            <span className="font-mono text-[10.5px] text-muted-foreground truncate">
              {checkHeadline}
            </span>
          )}
        </div>
      )}

      {/* Stage-DAG Execution Progress Strip */}
      {stagePills.length > 0 && (
        <div className="px-3.5 sm:px-4 py-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-foreground">
              {t("workflows:liveRun.dag.executionProgress")}
            </span>
            <span
              data-testid="workflow-stage-progress-summary"
              className="font-mono text-[10.5px] text-emerald-700 dark:text-emerald-400"
            >
              {t("workflows:liveRun.header.stagesCompletedSummary", {
                completed: completedStageCount,
              })}
              {awaitingGateCount > 0 && (
                <>
                  {" · "}
                  <span className="text-amber-700 dark:text-amber-300">
                    {t("workflows:liveRun.header.awaitingApprovalSummary", {
                      count: awaitingGateCount,
                    })}
                  </span>
                </>
              )}
            </span>
          </div>

          <div
            data-testid="workflow-stage-progress-track"
            className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 min-w-0"
          >
            {stagePills.map((pill) => (
              <button
                key={pill.index}
                type="button"
                onClick={() => onSelectTask?.(pill.primaryTaskId)}
                className={cn(
                  "rounded-xl border px-2.5 py-2 text-left flex flex-col gap-0.5 min-w-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                  pill.status === "completed"
                    ? "border-emerald-500/40 bg-emerald-500/[0.10] hover:bg-emerald-500/[0.15]"
                    : pill.status === "awaiting_gate"
                      ? "border-amber-500/65 bg-amber-500/[0.14] ring-1 ring-amber-500/25 hover:bg-amber-500/[0.20]"
                      : pill.status === "running"
                        ? "border-violet-500/50 bg-violet-500/[0.10] hover:bg-violet-500/[0.16]"
                        : pill.status === "failed"
                          ? "border-red-500/50 bg-red-500/[0.10] hover:bg-red-500/[0.16]"
                          : "border-border/70 bg-muted/30 hover:bg-muted/50",
                )}
              >
                <div
                  className={cn(
                    "flex items-center justify-between gap-1 text-[10px] font-bold",
                    pill.status === "completed"
                      ? "text-emerald-700 dark:text-emerald-300"
                      : pill.status === "awaiting_gate"
                        ? "text-amber-800 dark:text-amber-300"
                        : pill.status === "running"
                          ? "text-violet-700 dark:text-violet-300"
                          : pill.status === "failed"
                            ? "text-red-700 dark:text-red-300"
                            : "text-muted-foreground",
                  )}
                >
                  <span className="truncate">{pill.label}</span>
                  {pill.rightText && (
                    <span className="font-mono shrink-0">{pill.rightText}</span>
                  )}
                </div>
                <div className="text-[11.5px] font-semibold text-foreground truncate">
                  {pill.title}
                </div>
                <div className="font-mono text-[10px] text-muted-foreground truncate">
                  {pill.meta}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export interface WorkflowStructuredOutputsPanelProps {
  items: RunStructuredOutputItem[];
  onInspectTask?: (taskId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
  maxVisible?: number;
  className?: string;
}

export function WorkflowStructuredOutputsPanel({
  items,
  onInspectTask,
  onOpenWorkspaceFile,
  maxVisible = 6,
  className,
}: WorkflowStructuredOutputsPanelProps) {
  const { t } = useTranslation(["workflows"]);

  if (items.length === 0) return null;

  const visible = items.slice(0, maxVisible);

  return (
    <section
      data-testid="workflow-structured-outputs-panel"
      aria-label={t("workflows:liveRun.outputs.sectionTitle")}
      className={cn(
        "rounded-2xl border border-border/80 bg-card/85 p-3.5 flex flex-col gap-2 min-w-0",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
          {t("workflows:liveRun.outputs.sectionTitle")}
        </span>
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold shrink-0">
          <CheckCircle2 className="h-2.5 w-2.5 shrink-0" />
          {t("workflows:liveRun.outputs.typedContract")}
        </span>
      </div>

      <div className="space-y-1.5 min-w-0">
        {visible.map((item) => {
          const isString = typeof item.entry.value === "string";
          const displayValue = isString
            ? `"${item.entry.formattedValue}"`
            : item.entry.formattedValue;
          const isUrl = item.entry.kind === "url";
          const isFile = item.entry.kind === "file_path";

          return (
            <div
              key={item.path}
              data-testid={`structured-output-row-${item.taskKey}-${item.entry.key}`}
              onClick={() => onInspectTask?.(item.taskId)}
              className={cn(
                "flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 dark:bg-slate-950/65 px-2.5 py-1.5 font-mono text-[11px] min-w-0",
                onInspectTask && "cursor-pointer hover:border-primary/40 transition-colors",
              )}
            >
              <span className="text-muted-foreground truncate min-w-0">
                {item.path}
              </span>
              {isUrl ? (
                <a
                  href={String(item.entry.value)}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-300 font-semibold hover:underline shrink-0 max-w-[45%] truncate"
                >
                  <span className="truncate">{item.entry.formattedValue}</span>
                  <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                </a>
              ) : isFile && onOpenWorkspaceFile ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenWorkspaceFile(String(item.entry.value));
                  }}
                  className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 font-semibold hover:underline shrink-0 max-w-[45%] truncate"
                >
                  <FileCode2 className="h-3 w-3 shrink-0" />
                  <span className="truncate">{item.entry.formattedValue}</span>
                </button>
              ) : (
                <span className="text-emerald-700 dark:text-emerald-400 font-bold shrink-0 max-w-[45%] truncate">
                  {displayValue}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export interface SaveAsWorkflowCardProps {
  run: TeamworkRun;
  tasks: TeamworkTask[];
  notes: TeamworkNote[];
  onSaveAsWorkflow: (
    run: TeamworkRun,
    tasks: TeamworkTask[],
    notes: TeamworkNote[],
  ) => void;
  className?: string;
}

export function SaveAsWorkflowCard({
  run,
  tasks,
  notes,
  onSaveAsWorkflow,
  className,
}: SaveAsWorkflowCardProps) {
  const { t } = useTranslation(["workflows"]);

  return (
    <section
      data-testid="save-as-workflow-card"
      className={cn(
        "rounded-2xl border border-indigo-500/40 bg-gradient-to-br from-indigo-500/[0.10] via-card to-card p-3.5 flex flex-col justify-between gap-3 min-w-0",
        className,
      )}
    >
      <div className="space-y-1">
        <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-700 dark:text-indigo-300">
          <Sparkles className="h-3.5 w-3.5 shrink-0" />
          <span>{t("workflows:saveAsWorkflow.cardTitle")}</span>
        </div>
        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
          {t("workflows:saveAsWorkflow.cardDescription")}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[10.5px] text-muted-foreground">
          .helix/workflows/
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="dag-save-as-workflow-btn"
          title={t("workflows:saveAsWorkflow.extractTooltip")}
          onClick={() => onSaveAsWorkflow(run, tasks, notes)}
          className="h-7 px-3 text-[11px] font-semibold border-indigo-500/45 bg-indigo-500/15 text-indigo-700 dark:text-indigo-200 hover:bg-indigo-500/25"
        >
          <Zap className="h-3 w-3 mr-1" />
          {t("workflows:saveAsWorkflow.buttonLabel")}
        </Button>
      </div>
    </section>
  );
}

export function WorkflowNodeKindBadge({
  kind,
}: {
  kind: "agent" | "check" | "human_gate" | "loop";
}) {
  const { t } = useTranslation(["workflows"]);
  if (kind === "check") {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
        <Terminal className="h-2.5 w-2.5 shrink-0" />
        {t("workflows:liveRun.check.localCheck")}
      </span>
    );
  }
  if (kind === "loop") {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300 text-[10px] font-semibold">
        <RefreshCw className="h-2.5 w-2.5 shrink-0" />
        {t("workflows:liveRun.loop.badge")}
      </span>
    );
  }
  if (kind === "human_gate") {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300 text-[10px] font-semibold">
        <Shield className="h-2.5 w-2.5 shrink-0" />
        {t("workflows:editor.stepKinds.human_gate")}
      </span>
    );
  }
  return null;
}
