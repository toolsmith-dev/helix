import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  Eye,
  GitBranch,
  GitMerge,
  Loader2,
  Minus,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  SkipForward,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import type {
  AgentConnection,
  ResolveWorkflowGateResult,
  SessionConfigOption,
  TeamworkNote,
  TeamworkRun,
  TeamworkRunStats,
  TeamworkTask,
  UpdateTeamworkTaskPatch,
  UpdateTeamworkRoleOverrides,
  WorkerNode,
  WorkflowSummary,
} from "../../types";
import { probeAgentConfigOptions } from "../../api";
import { cn } from "../../lib/utils";
import { formatRoleLabel, resolveRoleLabel } from "../../utils/roleLabels";
import { resolveConfigOptionForCommand } from "../../utils/slashCommands";
import {
  formatCompactTokens,
  formatStatDuration,
} from "../../utils/sessionStats";
import {
  computeTeamworkRunDuration,
  computeTeamworkStageDuration,
  computeTeamworkTaskDuration,
  isTeamworkRunActive,
  useTeamworkDurationClock,
} from "../../utils/teamworkDuration";
import {
  formatRetryDisplay,
  parseTeamworkRunConfig,
  resolveLoopActorMeta,
  resolveTaskExecutionMeta,
  resolveTaskExecutionTarget,
} from "../../utils/teamworkConfig";
import {
  collectRunStructuredOutputs,
  getTaskNodeKind,
  isWorkflowRun,
  parseLoopExecutionSummary,
  parseShellCheckSummary,
  resolveTaskDescription,
  resolveTaskTitle,
  type WorkflowNodeKind,
} from "../../utils/workflowTaskMeta";
import LoopRoleConfigurator from "./LoopRoleConfigurator";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import TeamworkGoalPrompt from "./TeamworkGoalPrompt";
import { getRoleVisualMeta } from "./roleVisualMeta";
import TeamworkTaskModal, {
  isTaskRunning,
  taskStatusPillClass,
} from "./TeamworkTaskModal";
import { useWorktreeMergeState } from "./useWorktreeMergeState";
import WorkflowHumanGateHeroCard from "./WorkflowHumanGateHeroCard";
import {
  SaveAsWorkflowCard,
  WorkflowRunHeaderStrip,
  WorkflowStructuredOutputsPanel,
} from "./WorkflowLiveRunSections";

interface TeamworkDagGraphProps {
  run: TeamworkRun;
  tasks: TeamworkTask[];
  notes?: TeamworkNote[];
  stats?: TeamworkRunStats | null;
  agents: AgentConnection[];
  workerNodes?: WorkerNode[];
  workflows?: WorkflowSummary[];
  onApprove: (runId: string) => void;
  onResume?: (runId: string) => Promise<void> | void;
  onInspectWorker: (taskId: string) => void;
  onOpenWorkerSession?: (sessionId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
  onRetryTask: (
    taskId: string,
    role?: string | null,
    agentId?: string | null,
    configOptions?: Record<string, string> | null,
    roleOverrides?: UpdateTeamworkRoleOverrides | null,
  ) => void;
  onSkipTask: (taskId: string) => void;
  onMergeWorktree: (taskId: string) => Promise<void> | void;
  mergingTaskIds?: ReadonlySet<string>;
  mergeErrorsByTaskId?: Readonly<Record<string, string>>;
  onUpdateTask?: (taskId: string, patch: UpdateTeamworkTaskPatch) => void;
  onUpdateRunConfig?: (
    runId: string,
    patch: {
      maxRetries?: number;
      maxParallelWorkers?: number;
      autoMergeWorktrees?: boolean;
    },
  ) => void;
  onSaveAsWorkflow?: (
    run: TeamworkRun,
    tasks: TeamworkTask[],
    notes: TeamworkNote[],
  ) => void;
  onGateResolved?: (result: ResolveWorkflowGateResult) => void;
}

export function computeDagStages(tasks: TeamworkTask[]): TeamworkTask[][] {
  if (tasks.length === 0) return [];
  const byKey = new Map<string, TeamworkTask>();
  for (const t of tasks) byKey.set(t.task_key, t);

  const stageByKey = new Map<string, number>();
  const visiting = new Set<string>();

  const getStage = (key: string): number => {
    if (stageByKey.has(key)) return stageByKey.get(key)!;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    const task = byKey.get(key);
    let stage = 0;
    if (task) {
      const deps: string[] = (() => {
        try {
          return JSON.parse(task.depends_on_json);
        } catch {
          return [];
        }
      })();
      for (const d of deps) {
        if (byKey.has(d)) {
          stage = Math.max(stage, getStage(d) + 1);
        }
      }
    }
    visiting.delete(key);
    stageByKey.set(key, stage);
    return stage;
  };

  for (const t of tasks) getStage(t.task_key);

  const maxStage = Math.max(0, ...Array.from(stageByKey.values()));
  const stages: TeamworkTask[][] = Array.from(
    { length: maxStage + 1 },
    () => [],
  );
  for (const t of tasks) {
    const s = stageByKey.get(t.task_key) ?? 0;
    stages[s].push(t);
  }
  return stages.filter((s) => s.length > 0);
}

type DagEdgeState = "active" | "completed" | "failed" | "pending";

interface DagEdge {
  id: string;
  from: string;
  to: string;
  state: DagEdgeState;
  targetRole: string;
}

interface MeasuredEdge extends DagEdge {
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  hasGeometry: boolean;
}

interface RolePromoAccent {
  keyChipClass: string;
  roleTextClass: string;
  activeCardClass: string;
  beamColor: string;
  edgeStroke: string;
}

function getRolePromoAccent(roleKey: string): RolePromoAccent {
  const key = roleKey.toLowerCase();
  const planner: RolePromoAccent = {
    keyChipClass: "bg-loop text-loop-foreground",
    roleTextClass: "text-loop",
    activeCardClass: "border-loop/30 shadow-sm",
    beamColor: "hsl(var(--tone-loop))",
    edgeStroke: "hsl(var(--tone-loop))",
  };
  const implementer: RolePromoAccent = {
    keyChipClass: "bg-info text-info-foreground",
    roleTextClass: "text-info",
    activeCardClass: "border-info/30 shadow-sm",
    beamColor: "hsl(var(--tone-info))",
    edgeStroke: "hsl(var(--tone-info))",
  };
  const tester: RolePromoAccent = {
    keyChipClass: "bg-success text-success-foreground",
    roleTextClass: "text-success",
    activeCardClass: "border-success/30 shadow-sm",
    beamColor: "hsl(var(--tone-success))",
    edgeStroke: "hsl(var(--tone-success))",
  };
  const reviewer: RolePromoAccent = {
    keyChipClass: "bg-warning text-warning-foreground",
    roleTextClass: "text-warning",
    activeCardClass: "border-warning/30 shadow-sm",
    beamColor: "hsl(var(--tone-warning))",
    edgeStroke: "hsl(var(--tone-warning))",
  };

  switch (key) {
    case "planner":
      return planner;
    case "implementer":
      return implementer;
    case "tester":
      return tester;
    case "reviewer":
      return reviewer;
    default:
      if (/plan|architect|producer|design/.test(key)) return planner;
      if (/test|qa|playtest|verify/.test(key)) return tester;
      if (/review|audit|critic/.test(key)) return reviewer;
      if (/implement|engineer|dev|code|gameplay|system/.test(key)) {
        return implementer;
      }
      return {
        keyChipClass: "bg-primary text-primary-foreground",
        roleTextClass: "text-primary",
        activeCardClass: "border-primary/30 shadow-sm",
        beamColor: "hsl(var(--primary))",
        edgeStroke: "hsl(var(--primary))",
      };
  }
}

function getCardFrameClass(
  status: string,
  accent: RolePromoAccent,
  hasMergeConflict = false,
  nodeKind: WorkflowNodeKind = "agent",
): string {
  if (hasMergeConflict) {
    return "border-danger/60 shadow-sm";
  }
  if (status === "awaiting_gate") {
    return "border-warning/70 bg-warning/[0.06] shadow-sm";
  }
  if (nodeKind === "loop") {
    if (status === "failed" || status === "blocked") {
      return "border-dashed border-danger/60 shadow-sm";
    }
    if (status === "completed") {
      return "border-dashed border-loop/55 bg-loop/[0.04] shadow-sm";
    }
    return "border-dashed border-loop/50 bg-loop/[0.04]";
  }
  if (nodeKind === "check") {
    if (status === "failed" || status === "blocked") {
      return "border-danger/55 bg-danger/[0.04] shadow-sm";
    }
    if (status === "completed") {
      return "border-success/50 bg-success/[0.04] shadow-sm";
    }
    return "border-success/35 bg-success/[0.02]";
  }
  if (status === "rework" || status === "needs_rework") {
    return "border-warning/65 shadow-sm";
  }
  if (isTaskRunning(status)) {
    return accent.activeCardClass;
  }
  if (status === "completed") {
    return "border-success/45 shadow-sm";
  }
  if (status === "failed" || status === "blocked") {
    return "border-danger/55 shadow-sm";
  }
  if (status === "skipped") {
    return "border-border/70";
  }
  return "border-border/55";
}

function computeDagEdges(tasks: TeamworkTask[]): DagEdge[] {
  const byKey = new Map<string, TeamworkTask>();
  for (const t of tasks) byKey.set(t.task_key, t);

  const edges: DagEdge[] = [];
  for (const child of tasks) {
    const deps: string[] = (() => {
      try {
        const parsed = JSON.parse(child.depends_on_json);
        return Array.isArray(parsed)
          ? parsed.filter((d): d is string => typeof d === "string")
          : [];
      } catch {
        return [];
      }
    })();

    for (const parentKey of deps) {
      const parent = byKey.get(parentKey);
      if (!parent) continue;

      const isFailed =
        parent.status === "failed" ||
        parent.status === "blocked" ||
        child.status === "failed" ||
        child.status === "blocked";
      const parentDone =
        parent.status === "completed" || parent.status === "skipped";
      const childDone =
        child.status === "completed" || child.status === "skipped";

      let state: DagEdgeState = "pending";
      if (isFailed) {
        state = "failed";
      } else if (isTaskRunning(child.status)) {
        state = "active";
      } else if (parentDone && childDone) {
        state = "completed";
      }

      edges.push({
        id: `${parentKey}->${child.task_key}`,
        from: parentKey,
        to: child.task_key,
        state,
        targetRole: child.assigned_role,
      });
    }
  }
  return edges;
}

type TaskWithOptionalMergeMeta = TeamworkTask & {
  worktree_merge_commit_sha?: string | null;
  merge_commit_sha?: string | null;
  worktree_merged_at?: string | null;
  merged_at?: string | null;
};

interface ResolvedWorktreeMergeMeta {
  sourceBranch: string;
  targetBranch: string | null;
  shortSha: string | null;
  mergedAtFormatted: string | null;
}

function formatMergeTimestamp(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function extractShaFromTaskOutputs(outputsJson?: string | null): string | null {
  if (!outputsJson) return null;
  try {
    const parsed = JSON.parse(outputsJson) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const candidate =
      parsed.worktree_merge_commit_sha ?? parsed.merge_commit_sha ?? null;
    return typeof candidate === "string" && candidate.trim()
      ? candidate.trim()
      : null;
  } catch {
    return null;
  }
}

function resolveWorktreeMergeMeta(
  task: TeamworkTask,
  run: TeamworkRun,
  notes: TeamworkNote[],
): ResolvedWorktreeMergeMeta {
  const sourceBranch = task.worktree_branch?.trim() ?? "";
  const targetBranch = run.integration_branch?.trim() || null;
  const taskMeta = task as TaskWithOptionalMergeMeta;

  let matchingMergeNote: TeamworkNote | null = null;
  for (let i = notes.length - 1; i >= 0; i -= 1) {
    const note = notes[i];
    if (note.run_id !== task.run_id) continue;
    if (!/merged\s+worktree\s+branch|was\s+already\s+merged/i.test(note.content)) {
      continue;
    }
    const matchesTask =
      note.task_id === task.id ||
      (!note.task_id &&
        Boolean(
          (sourceBranch && note.content.includes(sourceBranch)) ||
            note.content.includes(`for ${task.task_key}`),
        ));
    if (matchesTask) {
      matchingMergeNote = note;
      break;
    }
  }

  const noteShaMatch = matchingMergeNote?.content.match(
    /\b(?:commit|sha)[:\s]+`?([0-9a-f]{7,40})`?\b/i,
  );
  const rawSha =
    taskMeta.worktree_merge_commit_sha?.trim() ||
    taskMeta.merge_commit_sha?.trim() ||
    extractShaFromTaskOutputs(task.outputs_json) ||
    noteShaMatch?.[1]?.trim() ||
    null;
  const shortSha = rawSha ? rawSha.slice(0, 7) : null;

  const rawMergedAt =
    taskMeta.worktree_merged_at?.trim() ||
    taskMeta.merged_at?.trim() ||
    matchingMergeNote?.created_at?.trim() ||
    null;

  return {
    sourceBranch,
    targetBranch,
    shortSha,
    mergedAtFormatted: formatMergeTimestamp(rawMergedAt),
  };
}

function renderMergedIntoText(
  localizedText: string,
  sourceBranch: string,
  targetLabel: string,
  hasIntegrationBranch: boolean,
) {
  const srcIdx = localizedText.indexOf(sourceBranch);
  if (srcIdx === -1) return localizedText;
  const afterSrcIdx = srcIdx + sourceBranch.length;
  const tgtIdx = localizedText.indexOf(targetLabel, afterSrcIdx);
  if (tgtIdx === -1) return localizedText;

  const before = localizedText.slice(0, srcIdx);
  const between = localizedText.slice(afterSrcIdx, tgtIdx);
  const after = localizedText.slice(tgtIdx + targetLabel.length);

  return (
    <>
      {before}
      <code className="rounded bg-success/12 px-1 py-0.5 font-mono text-[10.5px] text-success break-all">
        {sourceBranch}
      </code>
      {between}
      <code
        className={cn(
          "rounded px-1 py-0.5 text-[10.5px] break-all",
          hasIntegrationBranch
            ? "bg-info/12 font-mono text-info"
            : "bg-muted font-medium text-foreground",
        )}
      >
        {targetLabel}
      </code>
      {after}
    </>
  );
}

interface WorktreeMergedBadgeProps {
  task: TeamworkTask;
  run: TeamworkRun;
  notes: TeamworkNote[];
}

function WorktreeMergedBadge({ task, run, notes }: WorktreeMergedBadgeProps) {
  const { t } = useTranslation("teamwork");
  const tooltipId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);

  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissedByEscape, setDismissedByEscape] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number }>({
    top: 8,
    left: 8,
  });

  const meta = useMemo(
    () => resolveWorktreeMergeMeta(task, run, notes),
    [task, run, notes],
  );
  const targetLabel = meta.targetBranch || t("dag.targetWorkspaceFallback");
  const mergedIntoText = t("dag.mergedInto", {
    source: meta.sourceBranch,
    target: targetLabel,
  });
  const ariaLabel = t("dag.mergedTooltipAria", {
    source: meta.sourceBranch,
    target: targetLabel,
  });

  const isOpen = !dismissedByEscape && (pinned || hovered || focused);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const margin = 8;
    const gap = 8;

    const hasRealRect = triggerRect.width > 0 || triggerRect.height > 0;
    if (hasRealRect && (triggerRect.bottom < 0 || triggerRect.top > vh)) {
      setPinned(false);
      setHovered(false);
      setFocused(false);
      return;
    }

    const tipRect = tooltipRef.current?.getBoundingClientRect();
    const tipWidth =
      tipRect && tipRect.width > 0
        ? tipRect.width
        : Math.min(280, Math.max(160, vw - margin * 2));
    const tipHeight = tipRect && tipRect.height > 0 ? tipRect.height : 56;

    const idealLeft = triggerRect.left + triggerRect.width / 2 - tipWidth / 2;
    const maxLeft = Math.max(margin, vw - margin - tipWidth);
    const left = Math.round(Math.min(Math.max(margin, idealLeft), maxLeft));

    const aboveTop = triggerRect.top - gap - tipHeight;
    const belowTop = Math.min(
      triggerRect.bottom + gap,
      Math.max(margin, vh - margin - tipHeight),
    );
    const top = Math.round(aboveTop >= margin ? aboveTop : belowTop);

    setPosition({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen, updatePosition, mergedIntoText, meta.shortSha, meta.mergedAtFormatted]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPinned(false);
        setHovered(false);
        setDismissedByEscape(true);
      }
    };
    const handleOutside = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        tooltipRef.current?.contains(target)
      ) {
        return;
      }
      setPinned(false);
      setHovered(false);
      setFocused(false);
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("touchstart", handleOutside, { passive: true });
    document.addEventListener("click", handleOutside);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("touchstart", handleOutside);
      document.removeEventListener("click", handleOutside);
    };
  }, [isOpen]);

  const tooltipNode =
    isOpen && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-testid="worktree-merged-tooltip"
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              top: position.top,
              left: position.left,
            }}
            className="z-[70] w-max max-w-[calc(100vw-16px)] sm:max-w-[360px] rounded-lg border border-border bg-popover px-3 py-2 text-[11px] leading-snug text-popover-foreground shadow-xl space-y-1"
          >
            <div
              data-testid="worktree-merged-tooltip-branches"
              className="flex items-start gap-1.5 text-foreground"
            >
              <GitMerge
                className="h-3.5 w-3.5 mt-0.5 shrink-0 text-success"
                aria-hidden="true"
              />
              <span className="min-w-0 leading-relaxed break-words">
                {renderMergedIntoText(
                  mergedIntoText,
                  meta.sourceBranch,
                  targetLabel,
                  Boolean(meta.targetBranch),
                )}
              </span>
            </div>
            {(meta.shortSha || meta.mergedAtFormatted) && (
              <div
                data-testid="worktree-merged-tooltip-meta"
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-5 text-[10px] text-muted-foreground"
              >
                {meta.shortSha && (
                  <span
                    data-testid="worktree-merged-tooltip-sha"
                    className="font-mono text-foreground/85"
                  >
                    {t("dag.mergeCommitLabel", { sha: meta.shortSha })}
                  </span>
                )}
                {meta.shortSha && meta.mergedAtFormatted && (
                  <span aria-hidden="true">·</span>
                )}
                {meta.mergedAtFormatted && (
                  <span data-testid="worktree-merged-tooltip-time">
                    {t("dag.mergedAtLabel", { time: meta.mergedAtFormatted })}
                  </span>
                )}
              </div>
            )}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="worktree-merged-badge"
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        aria-describedby={isOpen ? tooltipId : undefined}
        onMouseEnter={() => {
          setDismissedByEscape(false);
          setHovered(true);
        }}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => {
          setDismissedByEscape(false);
          setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
          setDismissedByEscape(false);
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (pinned) {
            setPinned(false);
            setHovered(false);
            setFocused(false);
          } else {
            setDismissedByEscape(false);
            setPinned(true);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setPinned(false);
            setHovered(false);
            setDismissedByEscape(true);
          } else if (e.key === "Enter" || e.key === " ") {
            e.stopPropagation();
          }
        }}
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-success/30 bg-success/10 text-success hover:bg-success/15 hover:border-success/45 font-medium shrink-0 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-success/50"
      >
        <CheckCircle2 className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        <span>{t("dag.merged")}</span>
      </button>
      {tooltipNode}
    </>
  );
}

const DAG_FOOTER_ACTION_PILL_CLASS =
  "inline-flex items-center gap-1 h-5 px-2 py-0.5 rounded-full border text-[10px] leading-none font-medium whitespace-nowrap shrink-0 transition-colors";

/** Container width (px) below which the DAG switches to its stacked narrow layout. */
export const DAG_NARROW_CONTAINER_WIDTH = 520;

export default function TeamworkDagGraph({
  run,
  tasks: rawTasks,
  notes: rawNotes = [],
  stats: rawStats,
  agents,
  workerNodes = [],
  workflows = [],
  onApprove,
  onResume,
  onInspectWorker,
  onOpenWorkerSession,
  onOpenWorkspaceFile,
  onRetryTask,
  onSkipTask,
  onMergeWorktree,
  mergingTaskIds,
  mergeErrorsByTaskId,
  onUpdateTask,
  onUpdateRunConfig,
  onSaveAsWorkflow,
  onGateResolved,
}: TeamworkDagGraphProps) {
  const { t } = useTranslation(["workflows", "teamwork", "common"]);
  const {
    effectiveMergingTaskIds,
    effectiveMergeErrorsByTaskId,
    isMerging,
    getMergeError,
    triggerMerge,
  } = useWorktreeMergeState({
    onMergeWorktree,
    mergingTaskIds,
    mergeErrorsByTaskId,
  });
  const [inspectedTaskId, setInspectedTaskId] = useState<string | null>(null);
  const [configuringTaskId, setConfiguringTaskId] = useState<string | null>(
    null,
  );
  const [isNarrowDag, setIsNarrowDag] = useState(false);
  const dagRootRef = useRef<HTMLDivElement | null>(null);
  const [draftAgentId, setDraftAgentId] = useState<string>("");
  const [draftModel, setDraftModel] = useState<string>("");
  const [draftTargetNodeId, setDraftTargetNodeId] = useState<string>("");
  const [probedByAgent, setProbedByAgent] = useState<
    Record<string, SessionConfigOption[]>
  >({});
  const [runSettingsOpen, setRunSettingsOpen] = useState(false);
  const parsedRunCfg = useMemo(
    () => parseTeamworkRunConfig(run.config_json),
    [run.config_json],
  );
  const [draftMaxRetries, setDraftMaxRetries] = useState<number>(
    parsedRunCfg.maxRetries,
  );
  const [draftMaxParallel, setDraftMaxParallel] = useState<number>(
    parsedRunCfg.maxParallelWorkers,
  );
  const [draftAutoMergeWorktrees, setDraftAutoMergeWorktrees] = useState<boolean>(
    parsedRunCfg.autoMergeWorktrees,
  );

  // Only ever render/inspect tasks, notes, and stats that belong to this run.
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
  const stages = useMemo(() => computeDagStages(tasks), [tasks]);
  const dagEdges = useMemo(() => computeDagEdges(tasks), [tasks]);
  const workflowRun = useMemo(() => isWorkflowRun(run, tasks), [run, tasks]);
  const awaitingGateTask = useMemo(
    () =>
      tasks.find((item) => item.status === "awaiting_gate") ??
      (run.status === "awaiting_gate"
        ? (tasks.find((item) => getTaskNodeKind(item) === "human_gate") ?? null)
        : null),
    [tasks, run.status],
  );
  const runStructuredOutputs = useMemo(
    () => collectRunStructuredOutputs(tasks),
    [tasks],
  );
  const showSaveAsWorkflowCard = Boolean(
    onSaveAsWorkflow &&
      (run.status === "completed" || run.status === "awaiting_gate"),
  );
  const nowMs = useTeamworkDurationClock(run, tasks);
  const runActive = isTeamworkRunActive(run);
  const runDuration = computeTeamworkRunDuration(run, nowMs);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [measuredEdges, setMeasuredEdges] = useState<MeasuredEdge[]>([]);
  const inspectedTask = tasks.find((t) => t.id === inspectedTaskId) ?? null;

  const recomputeEdgeGeometry = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || dagEdges.length === 0) {
      setMeasuredEdges([]);
      return;
    }

    const canvasRect = canvas.getBoundingClientRect();
    const cardBoxes = new Map<
      string,
      { centerX: number; top: number; bottom: number; width: number; height: number }
    >();

    const nodes = canvas.querySelectorAll<HTMLElement>("[data-task-key]");
    nodes.forEach((el) => {
      const key = el.getAttribute("data-task-key");
      if (!key) return;
      const rect = el.getBoundingClientRect();
      cardBoxes.set(key, {
        centerX: rect.left - canvasRect.left + rect.width / 2,
        top: rect.top - canvasRect.top,
        bottom: rect.bottom - canvasRect.top,
        width: rect.width,
        height: rect.height,
      });
    });

    const next: MeasuredEdge[] = dagEdges.map((edge) => {
      const fromBox = cardBoxes.get(edge.from);
      const toBox = cardBoxes.get(edge.to);
      const x1 = fromBox ? Math.round(fromBox.centerX * 10) / 10 : 0;
      const y1 = fromBox ? Math.round(fromBox.bottom * 10) / 10 : 0;
      const x2 = toBox ? Math.round(toBox.centerX * 10) / 10 : 0;
      const y2 = toBox ? Math.round(toBox.top * 10) / 10 : 0;
      const midY = Math.round(((y1 + y2) / 2) * 10) / 10;
      const hasGeometry = Boolean(
        fromBox &&
          toBox &&
          (fromBox.width > 0 || fromBox.height > 0) &&
          (toBox.width > 0 || toBox.height > 0),
      );

      return {
        ...edge,
        x1,
        y1,
        x2,
        y2,
        hasGeometry,
        d: `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`,
      };
    });

    setMeasuredEdges(next);
  }, [dagEdges]);

  useEffect(() => {
    const el = dagRootRef.current;
    if (!el) return;
    const updateWidth = (width: number) => {
      if (width > 0) {
        setIsNarrowDag(width < DAG_NARROW_CONTAINER_WIDTH);
      }
    };
    updateWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    recomputeEdgeGeometry();
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      recomputeEdgeGeometry();
    });
    observer.observe(canvas);
    canvas.querySelectorAll<HTMLElement>("[data-task-key]").forEach((el) => {
      observer.observe(el);
    });

    window.addEventListener("resize", recomputeEdgeGeometry);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", recomputeEdgeGeometry);
    };
  }, [recomputeEdgeGeometry, stages, configuringTaskId]);

  const ensureAgentProbed = (agentId: string) => {
    if (!agentId || probedByAgent[agentId]) return;
    Promise.resolve(probeAgentConfigOptions?.(agentId))
      .then((opts) => {
        if (Array.isArray(opts)) {
          setProbedByAgent((prev) => ({ ...prev, [agentId]: opts }));
        }
      })
      .catch(() => {
        // ignore probe errors
      });
  };

  const openTaskConfigurator = (task: TeamworkTask) => {
    if (configuringTaskId === task.id) {
      setConfiguringTaskId(null);
      return;
    }
    if (getTaskNodeKind(task) === "loop") {
      setConfiguringTaskId(task.id);
      return;
    }
    const meta = resolveTaskExecutionMeta(task, run.config_json, agents);
    const targetMeta = resolveTaskExecutionTarget(
      task,
      run.config_json,
      workerNodes,
    );
    const initialAgent = meta.agentId ?? agents[0]?.id ?? "";
    setDraftAgentId(initialAgent);
    setDraftModel(meta.model ?? "");
    setDraftTargetNodeId(targetMeta.targetNodeId ?? "");
    setConfiguringTaskId(task.id);
    if (initialAgent) {
      ensureAgentProbed(initialAgent);
    }
  };

  const canEditRunSettings =
    Boolean(onUpdateRunConfig) &&
    (run.status === "running" ||
      run.status === "paused" ||
      run.status === "awaiting_approval" ||
      run.status === "failed");

  return (
    <div
      ref={dagRootRef}
      data-dag-layout={isNarrowDag ? "narrow" : "wide"}
      className="relative flex-1 min-h-0 flex flex-col bg-background"
    >
      <div
        className={cn(
          "flex-1 overflow-y-auto pb-10",
          workflowRun ? "p-2.5 sm:p-3 space-y-2.5" : "p-4 sm:p-6 space-y-5",
        )}
      >
      {/* Run summary bar */}
      <div
        className={cn(
          "max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-3 border-b border-border/60 text-xs",
          workflowRun ? "pb-1.5" : "pb-3",
        )}
      >
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-semibold text-foreground">
            Execution Graph (DAG)
          </span>
          <span className="text-muted-foreground">
            {stages.length} {stages.length === 1 ? "stage" : "stages"} ·{" "}
            {tasks.length} {tasks.length === 1 ? "task" : "tasks"}
          </span>
        </div>

        <div className="flex items-center gap-3">
          {runDuration && (
            <span
              data-testid="dag-run-duration"
              title={
                runDuration.isLive
                  ? "Elapsed wall-clock run duration (live)"
                  : "Total wall-clock run duration"
              }
              className={cn(
                "inline-flex items-center gap-1 font-mono text-[11px] tabular-nums font-medium",
                runDuration.isLive ? "text-loop" : "text-foreground",
              )}
            >
              <Clock className="h-3 w-3 shrink-0" />
              <span>{runDuration.formatted}</span>
            </span>
          )}
          {stats &&
            (stats.totalTokens > 0 ||
              stats.totalLlmMs + stats.totalToolMs > 0) && (
              <div className="flex items-center gap-2.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                <span className="inline-flex items-center gap-1 text-foreground font-medium">
                  <Database className="h-3 w-3 text-primary" />
                  {formatCompactTokens(stats.totalTokens)} tok
                </span>
                {stats.plannerTokens > 0 && (
                  <span className="hidden md:inline">
                    (Planner {formatCompactTokens(stats.plannerTokens)} · Workers{" "}
                    {formatCompactTokens(
                      Math.max(0, stats.totalTokens - stats.plannerTokens),
                    )}
                    )
                  </span>
                )}
                {stats.totalLlmMs + stats.totalToolMs > 0 && (
                  <span
                    data-testid="dag-run-compute-duration"
                    title="Summed LLM + tool compute time across planner and workers"
                    className="inline-flex items-center gap-1"
                  >
                    <Clock className="h-3 w-3 opacity-70" />
                    {formatStatDuration(stats.totalLlmMs + stats.totalToolMs)}
                    {runDuration ? " compute" : ""}
                  </span>
                )}
              </div>
            )}
          {run.status === "awaiting_approval" && (
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs"
              onClick={() => onApprove(run.id)}
            >
              <Play className="h-3 w-3 mr-1" />
              Approve &amp; Run
            </Button>
          )}
          {(run.status === "paused" || run.status === "failed") && onResume && (
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs"
              onClick={() => void onResume(run.id)}
            >
              {run.status === "failed" ? (
                <RotateCcw className="h-3 w-3 mr-1" />
              ) : (
                <Play className="h-3 w-3 mr-1" />
              )}
              Resume
            </Button>
          )}
          {canEditRunSettings && (
            <div className="relative">
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label="Run settings"
                className="h-7 px-2 text-xs gap-1"
                onClick={() => {
                  setDraftMaxRetries(parsedRunCfg.maxRetries);
                  setDraftMaxParallel(parsedRunCfg.maxParallelWorkers);
                  setDraftAutoMergeWorktrees(parsedRunCfg.autoMergeWorktrees);
                  setRunSettingsOpen((v) => !v);
                }}
              >
                <SlidersHorizontal className="h-3 w-3" />
                <span>Settings</span>
              </Button>
              {runSettingsOpen && (
                <div
                  role="dialog"
                  aria-label="Mid-run settings"
                  className="absolute right-0 top-full mt-1.5 z-30 w-64 rounded-xl border border-border bg-popover p-3 shadow-xl space-y-3 text-xs"
                >
                  <div className="font-semibold text-foreground">
                    Run Settings
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Max retries</span>
                      <button
                        type="button"
                        aria-pressed={draftMaxRetries < 0}
                        onClick={() =>
                          setDraftMaxRetries((prev) => (prev < 0 ? 10 : -1))
                        }
                        className={cn(
                          "px-1.5 py-0.5 rounded text-[10px] font-medium border",
                          draftMaxRetries < 0
                            ? "bg-primary/15 text-primary border-primary/40"
                            : "border-border text-muted-foreground hover:text-foreground",
                        )}
                      >
                        ∞ Unlimited
                      </button>
                    </div>
                    <div className="inline-flex w-full items-center justify-between rounded-md border border-input bg-background">
                      <button
                        type="button"
                        aria-label="Decrease run max retries"
                        disabled={draftMaxRetries < 0}
                        onClick={() =>
                          setDraftMaxRetries((v) => Math.max(0, v - 1))
                        }
                        className="h-6 w-8 flex items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-40"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <span className="font-mono tabular-nums">
                        {draftMaxRetries < 0 ? "∞" : draftMaxRetries}
                      </span>
                      <button
                        type="button"
                        aria-label="Increase run max retries"
                        onClick={() =>
                          setDraftMaxRetries((v) =>
                            v < 0 ? 10 : Math.min(50, v + 1),
                          )
                        }
                        className="h-6 w-8 flex items-center justify-center text-muted-foreground hover:text-foreground"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <span className="text-muted-foreground">
                      Max parallel workers
                    </span>
                    <div className="inline-flex w-full items-center justify-between rounded-md border border-input bg-background">
                      <button
                        type="button"
                        aria-label="Decrease max parallel workers"
                        onClick={() =>
                          setDraftMaxParallel((v) => Math.max(1, v - 1))
                        }
                        className="h-6 w-8 flex items-center justify-center text-muted-foreground hover:text-foreground"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <span className="font-mono tabular-nums">
                        {draftMaxParallel}
                      </span>
                      <button
                        type="button"
                        aria-label="Increase max parallel workers"
                        onClick={() =>
                          setDraftMaxParallel((v) => Math.min(6, v + 1))
                        }
                        className="h-6 w-8 flex items-center justify-center text-muted-foreground hover:text-foreground"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <label className="flex items-center justify-between gap-2 cursor-pointer select-none pt-0.5">
                    <span className="text-muted-foreground leading-snug">
                      Auto-merge clean worktrees between stages
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={draftAutoMergeWorktrees}
                      aria-label="Auto-merge clean worktrees between stages"
                      onClick={() => setDraftAutoMergeWorktrees((v) => !v)}
                      className={cn(
                        "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        draftAutoMergeWorktrees
                          ? "bg-primary"
                          : "bg-muted-foreground/30",
                      )}
                    >
                      <span
                        className={cn(
                          "inline-block h-3 w-3 transform rounded-full bg-primary-foreground transition-transform",
                          draftAutoMergeWorktrees
                            ? "translate-x-3.5"
                            : "translate-x-0.5",
                        )}
                      />
                    </button>
                  </label>
                  <div className="flex justify-end gap-1.5 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setRunSettingsOpen(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-6 px-2.5 text-[11px]"
                      onClick={() => {
                        onUpdateRunConfig?.(run.id, {
                          maxRetries: draftMaxRetries,
                          maxParallelWorkers: draftMaxParallel,
                          autoMergeWorktrees: draftAutoMergeWorktrees,
                        });
                        setRunSettingsOpen(false);
                      }}
                    >
                      Apply
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <TeamworkGoalPrompt
        goalPrompt={run.goal_prompt}
        runId={run.id}
        className="max-w-5xl mx-auto"
      />

      {workflowRun && (
        <WorkflowRunHeaderStrip
          run={run}
          tasks={tasks}
          stages={stages}
          notes={notes}
          workerNodes={workerNodes}
          workflows={workflows}
          runDuration={runDuration}
          onSelectTask={(taskId) => setInspectedTaskId(taskId)}
        />
      )}

      {awaitingGateTask && (
        <WorkflowHumanGateHeroCard
          key={awaitingGateTask.id}
          run={run}
          gateTask={awaitingGateTask}
          tasks={tasks}
          notes={notes}
          variant="hero"
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          onGateResolved={onGateResolved}
          onInspectTask={(taskId) => setInspectedTaskId(taskId)}
          className="max-w-5xl mx-auto"
        />
      )}

      {run.status === "synthesizing" && (
        <div
          role="status"
          className="max-w-5xl mx-auto flex items-center gap-2 rounded-xl border border-loop/30 bg-loop/10 px-4 py-2.5 text-xs text-loop"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin text-loop shrink-0" />
          <span className="font-medium">
            All stages complete — Planner is synthesizing the final report in
            the Chat tab…
          </span>
        </div>
      )}

      {(run.status === "paused" || run.status === "failed") && (
        <div
          role="status"
          className={cn(
            "max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs",
            run.status === "paused"
              ? "border-warning/35 bg-warning/10 text-warning"
              : "border-danger/35 bg-danger/10 text-danger",
          )}
        >
          <div className="flex flex-1 items-start gap-2 min-w-0">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span className="min-w-0 flex-1 font-medium whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed max-h-48 overflow-y-auto">
              {run.error ||
                (run.status === "paused"
                  ? "Teamwork run paused. Click Resume to continue."
                  : "Teamwork run failed. Click Resume to retry failed tasks.")}
            </span>
          </div>
        </div>
      )}

      {/* Stages & Bezier SVG Canvas */}
      <div ref={canvasRef} className="relative max-w-5xl mx-auto">
        {measuredEdges.length > 0 && (
          <svg
            data-testid="dag-edges-svg"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
            style={{ zIndex: 0 }}
          >
            {measuredEdges.map((edge) => {
              const targetAccent = getRolePromoAccent(edge.targetRole);
              if (edge.state === "active") {
                return (
                  <g key={edge.id}>
                    <path
                      d={edge.d}
                      fill="none"
                      stroke={targetAccent.edgeStroke}
                      strokeOpacity={0.22}
                      strokeWidth={6}
                      strokeLinecap="round"
                    />
                    <path
                      data-edge-from={edge.from}
                      data-edge-to={edge.to}
                      data-edge-state="active"
                      d={edge.d}
                      fill="none"
                      stroke={targetAccent.edgeStroke}
                      strokeWidth={2}
                      strokeDasharray="6 6"
                      strokeLinecap="round"
                      className="helix-dag-edge-flow"
                    />
                    {edge.hasGeometry && (
                      <>
                        <circle
                          cx={edge.x1}
                          cy={edge.y1}
                          r={3}
                          fill={targetAccent.edgeStroke}
                          fillOpacity={0.75}
                        />
                        <circle
                          cx={edge.x2}
                          cy={edge.y2}
                          r={3}
                          fill={targetAccent.edgeStroke}
                          fillOpacity={0.9}
                        />
                      </>
                    )}
                  </g>
                );
              }
              if (edge.state === "completed") {
                return (
                  <g key={edge.id}>
                    <path
                      data-edge-from={edge.from}
                      data-edge-to={edge.to}
                      data-edge-state="completed"
                      d={edge.d}
                      fill="none"
                      stroke="hsl(var(--tone-success))"
                      strokeOpacity={0.55}
                      strokeWidth={2}
                      strokeLinecap="round"
                    />
                    {edge.hasGeometry && (
                      <>
                        <circle
                          cx={edge.x1}
                          cy={edge.y1}
                          r={2.5}
                          fill="hsl(var(--tone-success))"
                          fillOpacity={0.65}
                        />
                        <circle
                          cx={edge.x2}
                          cy={edge.y2}
                          r={2.5}
                          fill="hsl(var(--tone-success))"
                          fillOpacity={0.65}
                        />
                      </>
                    )}
                  </g>
                );
              }
              if (edge.state === "failed") {
                return (
                  <path
                    key={edge.id}
                    data-edge-from={edge.from}
                    data-edge-to={edge.to}
                    data-edge-state="failed"
                    d={edge.d}
                    fill="none"
                    stroke="hsl(var(--tone-danger))"
                    strokeOpacity={0.55}
                    strokeWidth={1.75}
                    strokeDasharray="4 4"
                    strokeLinecap="round"
                  />
                );
              }
              return (
                <path
                  key={edge.id}
                  data-edge-from={edge.from}
                  data-edge-to={edge.to}
                  data-edge-state="pending"
                  d={edge.d}
                  fill="none"
                  stroke="hsl(var(--muted-foreground))"
                  strokeOpacity={0.35}
                  strokeWidth={1.5}
                  strokeLinecap="round"
                />
              );
            })}
          </svg>
        )}

        <div className="relative z-10 space-y-12">
          {stages.map((stageTasks, stageIdx) => {
            const stageDuration = computeTeamworkStageDuration(
              stageTasks,
              nowMs,
              { runActive },
            );
            return (
            <div key={stageIdx} className="space-y-4">
              <div
                data-testid="stage-divider"
                className={cn(
                  "flex items-center justify-center gap-2.5 w-full mx-auto text-[11px] font-medium text-muted-foreground",
                  stageTasks.length === 1
                    ? "max-w-[420px]"
                    : stageTasks.length === 2
                      ? "max-w-[780px]"
                      : "max-w-full",
                )}
              >
                <div className="h-px flex-1 bg-border/55" />
                <div className="inline-flex items-center gap-2 shrink-0">
                  <span className="px-2.5 py-0.5 rounded-full border border-border/60 bg-card/90 backdrop-blur-sm text-foreground/85 text-[10px] tracking-wide uppercase">
                    Stage {stageIdx + 1}
                  </span>
                  {stageTasks.length > 1 && (
                    <span className="text-[10px] text-info font-medium">
                      {stageTasks.length} parallel tasks
                    </span>
                  )}
                  {stageDuration && (
                    <span
                      data-testid={`stage-duration-${stageIdx + 1}`}
                      title={
                        stageDuration.isLive
                          ? "Elapsed stage wall-clock duration (live)"
                          : "Stage wall-clock duration"
                      }
                      className={cn(
                        "inline-flex items-center gap-1 font-mono text-[10px] tabular-nums",
                        stageDuration.isLive
                          ? "text-loop font-medium"
                          : "text-muted-foreground",
                      )}
                    >
                      <Clock className="h-2.5 w-2.5 shrink-0 opacity-80" />
                      <span>{stageDuration.formatted}</span>
                    </span>
                  )}
                </div>
                <div className="h-px flex-1 bg-border/55" />
              </div>

              <div className="flex flex-wrap justify-center gap-4">
                {stageTasks.map((task) => {
                  const nodeKind = getTaskNodeKind(task);
                  const shellCheck =
                    nodeKind === "check"
                      ? parseShellCheckSummary(task, notes)
                      : null;
                  const loopSummary =
                    nodeKind === "loop"
                      ? parseLoopExecutionSummary(task, notes)
                      : null;
                  const roleMeta = getRoleVisualMeta(task.assigned_role);
                  const roleAccent = getRolePromoAccent(task.assigned_role);
                  const RoleIcon =
                    nodeKind === "check"
                      ? Terminal
                      : nodeKind === "loop"
                        ? RefreshCw
                        : nodeKind === "human_gate"
                          ? Shield
                          : roleMeta.Icon;
                  const isBlockedOrFailed =
                    task.status === "blocked" || task.status === "failed";
                  const hasMergeConflict = Boolean(
                    task.worktree_branch &&
                      !task.worktree_merged &&
                      task.worktree_merge_error,
                  );
                  const merging = isMerging(task.id);
                  const mergeError = !task.worktree_merged
                    ? getMergeError(task.id)
                    : null;
                  const tStats = stats?.byTask?.[task.id];
                  const tMs = (tStats?.llmMs ?? 0) + (tStats?.toolMs ?? 0);
                  const taskDuration = computeTeamworkTaskDuration(task, nowMs, {
                    runActive,
                  });
                  const execMeta = resolveTaskExecutionMeta(
                    task,
                    run.config_json,
                    agents,
                  );
                  const targetMeta = resolveTaskExecutionTarget(
                    task,
                    run.config_json,
                    workerNodes,
                  );
                  const isConfiguring = configuringTaskId === task.id;
                  const isPending = task.status === "pending";
                  const isDoneOrSkipped =
                    task.status === "completed" || task.status === "skipped";
                  const canConfigureOrRestart =
                    run.status !== "cancelled" &&
                    nodeKind !== "check" &&
                    nodeKind !== "human_gate";
                  const modelConfigOpt = resolveConfigOptionForCommand(
                    "model",
                    probedByAgent[draftAgentId] ?? [],
                  );
                  const agentReadout = execMeta.model
                    ? `${execMeta.agentName} · ${execMeta.model}`
                    : execMeta.agentName;
                  const loopEvaluatorActor = loopSummary
                    ? resolveLoopActorMeta(
                        loopSummary.evaluatorSpec,
                        agents,
                        run.config_json,
                      )
                    : null;
                  const loopOptimizerActor = loopSummary
                    ? resolveLoopActorMeta(
                        loopSummary.optimizerSpec,
                        agents,
                        run.config_json,
                      )
                    : null;
                  const loopActive =
                    nodeKind === "loop" && isTaskRunning(task.status);
                  const normalizedAssignedRole = task.assigned_role
                    .trim()
                    .toLowerCase()
                    .replace(/[-\s]+/g, "_");
                  const normalizedRole = (role?: string | null) =>
                    (role ?? "").trim().toLowerCase().replace(/[-\s]+/g, "_");
                  const effectiveLivePhase = loopSummary && loopActive
                    ? (loopSummary.livePhase ??
                      (loopSummary.optimizerRole &&
                      normalizedAssignedRole ===
                        normalizedRole(loopSummary.optimizerRole)
                        ? "optimizer"
                        : loopSummary.evaluatorRole &&
                            normalizedAssignedRole ===
                              normalizedRole(loopSummary.evaluatorRole)
                          ? "evaluator"
                          : null))
                    : null;
                  const livePhaseLabel =
                    effectiveLivePhase === "evaluator"
                      ? t("workflows:liveRun.loop.phaseEvaluator")
                      : effectiveLivePhase === "optimizer"
                        ? t("workflows:liveRun.loop.phaseOptimizer")
                        : effectiveLivePhase === "post_fix_check"
                          ? t("workflows:liveRun.loop.phasePostFixCheck")
                          : "";
                  const livePhaseRole = loopSummary
                    ? effectiveLivePhase === "optimizer"
                      ? loopSummary.optimizerRole
                      : effectiveLivePhase === "evaluator"
                        ? loopSummary.evaluatorRole
                        : null
                    : null;
                  const liveActorMeta =
                    effectiveLivePhase === "optimizer"
                      ? loopOptimizerActor
                      : effectiveLivePhase === "evaluator"
                        ? loopEvaluatorActor
                        : null;
                  const liveActorDescription =
                    effectiveLivePhase === "post_fix_check"
                      ? livePhaseLabel
                      : liveActorMeta
                        ? `${livePhaseLabel} — ${livePhaseRole ? formatRoleLabel(livePhaseRole) : livePhaseLabel} (${liveActorMeta.readout})`
                        : livePhaseRole
                          ? `${livePhaseLabel} — ${formatRoleLabel(livePhaseRole)}`
                          : livePhaseLabel;
                  const parsedPhaseStart = loopSummary?.phaseStartedAt
                    ? Date.parse(loopSummary.phaseStartedAt)
                    : Number.NaN;
                  const livePhaseElapsedMs = Number.isFinite(parsedPhaseStart)
                    ? Math.max(0, nowMs - parsedPhaseStart)
                    : null;
                  const loopNextStepKey =
                    effectiveLivePhase === "evaluator"
                      ? loopSummary &&
                        loopSummary.currentIteration >=
                          loopSummary.maxIterations
                        ? "nextStepFinalVerdict"
                        : "nextStepApplyFixes"
                      : effectiveLivePhase === "optimizer"
                        ? loopSummary?.hasPostFixCheck
                          ? "nextStepPostFixCheck"
                          : "nextStepReReview"
                        : "nextStepReReview";
                  const lastCompletedPass =
                    loopSummary && loopSummary.history.length > 0
                      ? loopSummary.history[loopSummary.history.length - 1]
                      : null;

                  return (
                    <div
                      key={task.id}
                      data-stage={stageIdx + 1}
                      data-task-key={task.task_key}
                      data-node-kind={nodeKind}
                      role="button"
                      tabIndex={0}
                      onClick={() => setInspectedTaskId(task.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setInspectedTaskId(task.id);
                        }
                      }}
                      className={cn(
                        "relative min-w-0 max-w-full flex flex-col justify-between rounded-2xl border bg-card/85 backdrop-blur-sm cursor-pointer hover:bg-card/95 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isNarrowDag ? "w-full" : "w-[340px]",
                        getCardFrameClass(
                          task.status,
                          roleAccent,
                          hasMergeConflict,
                          nodeKind,
                        ),
                      )}
                    >
                      {isTaskRunning(task.status) && (
                        <div
                          aria-hidden="true"
                          data-testid="task-active-border-beam"
                          className="helix-dag-border-beam pointer-events-none absolute -inset-px rounded-2xl"
                          style={
                            {
                              "--helix-beam-color": roleAccent.beamColor,
                            } as CSSProperties
                          }
                        />
                      )}
                      <div className="p-3.5 text-xs space-y-2.5 flex-1">
                        {/* Header row: solid task-key chip + role/node label | status pill */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            <span
                              data-testid="task-key-chip"
                              className={cn(
                                "inline-flex items-center px-1.5 py-0.5 rounded-md font-mono text-[10px] font-bold tracking-tight shrink-0",
                                nodeKind === "check"
                                  ? "bg-success text-success-foreground"
                                  : nodeKind === "loop"
                                    ? "bg-loop text-loop-foreground"
                                    : nodeKind === "human_gate"
                                      ? "bg-warning text-warning-foreground"
                                      : roleAccent.keyChipClass,
                              )}
                            >
                              {task.task_key}
                            </span>
                            {nodeKind === "check" ? (
                              <span
                                data-testid="dag-node-check-badge"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-success/40 bg-success/12 text-success text-[10px] font-semibold"
                              >
                                <Terminal className="h-2.5 w-2.5 shrink-0" />
                                {t("workflows:liveRun.check.localCheck")}
                              </span>
                            ) : nodeKind === "loop" ? (
                              <span
                                data-testid="dag-node-loop-badge"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-loop/40 bg-loop/12 text-loop text-[10px] font-semibold"
                              >
                                <RefreshCw className="h-2.5 w-2.5 shrink-0" />
                                {t("workflows:liveRun.loop.badge")}
                              </span>
                            ) : nodeKind === "human_gate" ? (
                              <span
                                data-testid="dag-node-gate-badge"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-warning/45 bg-warning/15 text-warning text-[10px] font-semibold"
                              >
                                <Shield className="h-2.5 w-2.5 shrink-0" />
                                {t("workflows:editor.stepKinds.human_gate")}
                              </span>
                            ) : (
                              <div className="relative group/role inline-flex items-center min-w-0">
                                <span
                                  tabIndex={0}
                                  onClick={(e) => e.stopPropagation()}
                                  className={cn(
                                    "inline-flex items-center gap-1 text-[11px] font-semibold cursor-default truncate",
                                    roleAccent.roleTextClass,
                                  )}
                                >
                                  <RoleIcon className="h-3 w-3 shrink-0" />
                                  <span className="truncate">
                                    {resolveRoleLabel(
                                      task.assigned_role,
                                      run.config_json,
                                    )}
                                  </span>
                                </span>
                                <div
                                  role="tooltip"
                                  className="pointer-events-none opacity-0 group-hover/role:opacity-100 group-focus-within/role:opacity-100 transition-opacity absolute left-0 bottom-full mb-1.5 z-30 w-max max-w-[220px] rounded-lg border border-border bg-popover px-2.5 py-1.5 shadow-lg text-[10px] text-popover-foreground space-y-0.5"
                                >
                                  <div className="font-semibold text-foreground">
                                    {execMeta.agentName}
                                  </div>
                                  <div className="text-muted-foreground font-mono truncate">
                                    Model:{" "}
                                    {execMeta.model ?? "Default / Inherited"}
                                  </div>
                                  {execMeta.thinking && (
                                    <div className="text-muted-foreground font-mono">
                                      Thinking: {execMeta.thinking}
                                    </div>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>

                          <span
                            className={cn(
                              "shrink-0 inline-flex items-center gap-1 text-[10px] uppercase font-medium px-2 py-0.5 rounded-full border",
                              taskStatusPillClass(task.status),
                            )}
                          >
                            {isTaskRunning(task.status) && (
                              <Loader2 className="h-2.5 w-2.5 animate-spin text-loop" />
                            )}
                            {task.status === "completed" && (
                              <CheckCircle2 className="h-2.5 w-2.5 text-success" />
                            )}
                            {task.status === "awaiting_gate" && (
                              <Shield className="h-2.5 w-2.5 text-warning" />
                            )}
                            {isBlockedOrFailed && (
                              <AlertTriangle className="h-2.5 w-2.5 text-destructive" />
                            )}
                            {task.status.replace("_", " ")}
                          </span>
                        </div>

                        {/* Title + compact 2-line description */}
                        <div className="space-y-1">
                          <div className="text-[13px] font-semibold text-foreground leading-snug">
                            {resolveTaskTitle(task)}
                          </div>
                          {nodeKind === "check" && shellCheck ? (
                            <div className="space-y-1.5 pt-0.5">
                              {shellCheck.command && (
                                <div className="rounded-md border border-success/25 bg-muted/50 px-2 py-1 font-mono text-[10.5px] text-foreground/90 line-clamp-2 break-all">
                                  $ {shellCheck.command}
                                </div>
                              )}
                              <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                                {shellCheck.timedOut ? (
                                  <span
                                    data-testid="dag-check-exit-pill"
                                    className="px-1.5 py-0.5 rounded border border-danger/45 bg-danger/15 text-danger font-mono font-bold"
                                  >
                                    {t("workflows:liveRun.check.timedOut")}
                                  </span>
                                ) : shellCheck.exitCode !== null ? (
                                  <span
                                    data-testid="dag-check-exit-pill"
                                    className={cn(
                                      "px-1.5 py-0.5 rounded border font-mono font-bold",
                                      shellCheck.passed
                                        ? "border-success/45 bg-success/15 text-success"
                                        : "border-danger/45 bg-danger/15 text-danger",
                                    )}
                                  >
                                    {shellCheck.expectedFailure
                                      ? t(
                                          "workflows:liveRun.check.exitCodeExpected",
                                          { code: shellCheck.exitCode },
                                        )
                                      : t("workflows:liveRun.check.exitCode", {
                                          code: shellCheck.exitCode,
                                        })}
                                  </span>
                                ) : null}
                                {shellCheck.durationMs !== null && (
                                  <span className="inline-flex items-center gap-1 font-mono text-muted-foreground">
                                    <Clock className="h-2.5 w-2.5" />
                                    {formatStatDuration(shellCheck.durationMs)}
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : nodeKind === "loop" && loopSummary ? (
                            <div className="space-y-1.5 pt-0.5 min-w-0">
                              <div
                                data-testid="dag-loop-roles"
                                className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[11px] text-muted-foreground font-medium min-w-0"
                              >
                                <span
                                  data-testid="dag-loop-role-evaluator"
                                  className="inline-flex flex-wrap items-center gap-1 min-w-0"
                                >
                                  <span className="font-semibold text-foreground">
                                    {loopSummary.evaluatorRole
                                      ? formatRoleLabel(
                                          loopSummary.evaluatorRole,
                                        )
                                      : t("workflows:liveRun.loop.evaluator")}
                                  </span>
                                  {loopEvaluatorActor && (
                                    <span className="font-mono text-[10px] text-muted-foreground/90 break-words [overflow-wrap:anywhere]">
                                      {loopEvaluatorActor.readout}
                                    </span>
                                  )}
                                </span>
                                <span aria-hidden="true">⇄</span>
                                <span
                                  data-testid="dag-loop-role-optimizer"
                                  className="inline-flex flex-wrap items-center gap-1 min-w-0"
                                >
                                  <span className="font-semibold text-foreground">
                                    {loopSummary.optimizerRole
                                      ? formatRoleLabel(
                                          loopSummary.optimizerRole,
                                        )
                                      : t("workflows:liveRun.loop.optimizer")}
                                  </span>
                                  {loopOptimizerActor && (
                                    <span className="font-mono text-[10px] text-muted-foreground/90 break-words [overflow-wrap:anywhere]">
                                      {loopOptimizerActor.readout}
                                    </span>
                                  )}
                                </span>
                              </div>
                              {loopActive && effectiveLivePhase && (
                                <div
                                  data-testid="dag-loop-live-phase"
                                  className="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border border-loop/35 bg-loop/10 px-2 py-1 text-[10px] text-loop min-w-0"
                                >
                                  <Loader2 className="h-2.5 w-2.5 animate-spin shrink-0" />
                                  <span className="min-w-0 break-words [overflow-wrap:anywhere] font-medium">
                                    {t(
                                      "workflows:liveRun.loop.currentlyExecuting",
                                      { actor: liveActorDescription },
                                    )}
                                  </span>
                                  {livePhaseElapsedMs !== null && (
                                    <span
                                      className="inline-flex items-center gap-1 font-mono tabular-nums shrink-0"
                                      title={t(
                                        "workflows:liveRun.loop.activeStepElapsedTitle",
                                      )}
                                    >
                                      <Clock className="h-2.5 w-2.5 shrink-0 opacity-80" />
                                      {formatStatDuration(livePhaseElapsedMs)}
                                    </span>
                                  )}
                                  <span className="font-mono text-muted-foreground/90">
                                    {t("workflows:liveRun.loop.nextStep", {
                                      step: t(
                                        `workflows:liveRun.loop.${loopNextStepKey}`,
                                      ),
                                    })}
                                  </span>
                                </div>
                              )}
                              <div className="flex flex-wrap items-center gap-1.5 text-[10px] min-w-0">
                                <span
                                  data-testid="dag-loop-pass-pill"
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-loop/45 bg-loop/15 text-loop font-mono font-bold"
                                >
                                  {t("workflows:liveRun.loop.passBadge", {
                                    current: Math.max(
                                      1,
                                      loopSummary.currentIteration,
                                    ),
                                    max: loopSummary.maxIterations,
                                  })}
                                </span>
                                {loopSummary.verdict && (
                                  <span
                                    data-testid="dag-loop-verdict-pill"
                                    className={cn(
                                      "px-1.5 py-0.5 rounded-full border font-mono font-bold uppercase",
                                      loopSummary.passed
                                        ? "border-success/40 bg-success/15 text-success"
                                        : "border-warning/45 bg-warning/15 text-warning",
                                    )}
                                  >
                                    {loopSummary.verdict}
                                  </span>
                                )}
                                {lastCompletedPass &&
                                  (loopActive || !loopSummary.verdict) && (
                                    <span
                                      data-testid="dag-loop-last-result"
                                      className="px-1.5 py-0.5 rounded-full border border-border/70 bg-muted/40 text-muted-foreground font-mono text-[9.5px] break-words [overflow-wrap:anywhere]"
                                    >
                                      {t(
                                        "workflows:liveRun.loop.historyPassRole",
                                        {
                                          pass: lastCompletedPass.iteration,
                                          role: t(
                                            "workflows:liveRun.loop.phaseEvaluator",
                                          ),
                                          name: loopSummary.evaluatorRole
                                            ? formatRoleLabel(
                                                loopSummary.evaluatorRole,
                                              )
                                            : t(
                                                "workflows:liveRun.loop.evaluator",
                                              ),
                                        },
                                      )}
                                      : {lastCompletedPass.verdict}
                                    </span>
                                  )}
                                {loopSummary.onExhausted && (
                                  <span
                                    data-testid="dag-loop-exhaustion-policy"
                                    className="px-1.5 py-0.5 rounded-full border border-border/70 bg-muted/30 text-muted-foreground font-mono text-[9.5px]"
                                  >
                                    {t(
                                      "workflows:liveRun.loop.onExhaustionPolicy",
                                      {
                                        policy:
                                          loopSummary.onExhausted ===
                                          "human_gate"
                                            ? t(
                                                "workflows:liveRun.loop.onExhaustionHumanGate",
                                              )
                                            : t(
                                                "workflows:liveRun.loop.onExhaustionFail",
                                              ),
                                      },
                                    )}
                                  </span>
                                )}
                              </div>
                            </div>
                          ) : nodeKind === "human_gate" ? (
                            <div className="space-y-1">
                              {resolveTaskDescription(task) && (
                                <p className="text-[11px] text-muted-foreground line-clamp-2 leading-relaxed">
                                  {resolveTaskDescription(task)}
                                </p>
                              )}
                              <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                                {task.status === "awaiting_gate" ? (
                                  <span className="px-1.5 py-0.5 rounded-full border border-info/35 bg-info/10 text-info font-medium">
                                    {t("workflows:liveRun.gate.syncedToInbox")}
                                  </span>
                                ) : task.result_summary ? (
                                  <span className="text-success font-medium">
                                    {task.result_summary}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          ) : (
                            resolveTaskDescription(task) && (
                              <p className="text-[11px] text-muted-foreground line-clamp-2 leading-relaxed">
                                {resolveTaskDescription(task)}
                              </p>
                            )
                          )}
                        </div>

                        {/* Metadata & worktree row */}
                        {nodeKind !== "check" && nodeKind !== "human_gate" && (
                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            {nodeKind !== "loop" && (
                              <span
                                data-testid="task-agent-readout"
                                className="font-mono text-[10px] text-muted-foreground/90 min-w-0 flex-1 truncate"
                                title={
                                  !targetMeta.isRemote && targetMeta.osLabel
                                    ? `${agentReadout} · ${targetMeta.osLabel}`
                                    : agentReadout
                                }
                              >
                                {agentReadout}
                                {!targetMeta.isRemote && targetMeta.osLabel && (
                                  <span
                                    data-testid="task-target-badge"
                                    className="text-muted-foreground/75"
                                  >
                                    {" · "}
                                    {targetMeta.osLabel}
                                  </span>
                                )}
                              </span>
                            )}
                            {task.retry_count > 0 && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-warning/15 text-warning border border-warning/30 font-medium">
                                <RotateCcw className="h-2.5 w-2.5" />
                                {task.status === "completed" ||
                                task.status === "skipped"
                                  ? `Reworked ×${task.retry_count}`
                                  : `Retry ${formatRetryDisplay(task.retry_count, task.max_retries)}`}
                              </span>
                            )}
                            {targetMeta.isRemote && (
                              <span
                                data-testid="task-target-badge"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border font-medium border-info/35 bg-info/10 text-info"
                              >
                                <Server className="h-2.5 w-2.5 shrink-0" />
                                {targetMeta.nodeName
                                  ? `${targetMeta.nodeName}${targetMeta.osLabel ? ` · ${targetMeta.osLabel}` : ""}`
                                  : targetMeta.osLabel ?? "Remote"}
                              </span>
                            )}
                          </div>

                          {task.worktree_branch && (
                            <div className="flex flex-wrap items-center gap-1.5 ml-auto max-w-full min-w-0">
                              <span
                                className={cn(
                                  "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border font-mono text-[10px] min-w-0 max-w-full",
                                  hasMergeConflict
                                    ? "border-danger/40 bg-danger/10 text-danger"
                                    : "border-info/30 bg-info/10 text-info",
                                )}
                                title={task.worktree_branch}
                              >
                                <GitBranch className="h-2.5 w-2.5 shrink-0" />
                                <span className="truncate min-w-0">
                                  {task.worktree_branch}
                                </span>
                              </span>
                              {task.worktree_merged ? (
                                <WorktreeMergedBadge
                                  task={task}
                                  run={run}
                                  notes={notes}
                                />
                              ) : hasMergeConflict ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={merging}
                                  className="h-5 px-1.5 text-[10px] shrink-0 border-danger/45 bg-danger/15 text-danger hover:bg-danger/25"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void triggerMerge(task.id);
                                  }}
                                >
                                  {merging ? (
                                    <Loader2 className="h-2.5 w-2.5 mr-1 animate-spin" />
                                  ) : (
                                    <GitMerge className="h-2.5 w-2.5 mr-1" />
                                  )}
                                  {merging ? "Resolving..." : "Resolve / Merge"}
                                </Button>
                              ) : task.status === "completed" ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  disabled={merging}
                                  className="h-5 px-1.5 text-[10px] shrink-0"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void triggerMerge(task.id);
                                  }}
                                >
                                  {merging ? (
                                    <Loader2 className="h-2.5 w-2.5 mr-1 animate-spin" />
                                  ) : (
                                    <GitMerge className="h-2.5 w-2.5 mr-1" />
                                  )}
                                  {merging ? "Merging..." : "Merge"}
                                </Button>
                              ) : isTaskRunning(task.status) ? (
                                <span className="text-muted-foreground/80 shrink-0">
                                  active branch
                                </span>
                              ) : null}
                            </div>
                          )}
                        </div>
                        )}

                        {hasMergeConflict && task.worktree_merge_error && (
                          <div
                            role="alert"
                            className="flex items-start gap-1.5 rounded-lg bg-danger/10 border border-danger/30 px-2.5 py-1.5 text-[11px] text-danger"
                          >
                            <AlertTriangle className="h-3.5 w-3.5 text-danger shrink-0 mt-0.5" />
                            <span className="min-w-0 flex-1 line-clamp-3 leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                              {task.worktree_merge_error}
                            </span>
                          </div>
                        )}

                        {mergeError && mergeError !== task.worktree_merge_error && (
                          <div
                            role="alert"
                            data-testid="worktree-merge-error"
                            className="flex items-start gap-1.5 rounded-lg bg-danger/10 border border-danger/30 px-2.5 py-1.5 text-[11px] text-danger"
                          >
                            <AlertTriangle className="h-3.5 w-3.5 text-danger shrink-0 mt-0.5" />
                            <span className="min-w-0 flex-1 line-clamp-3 leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                              {mergeError}
                            </span>
                          </div>
                        )}

                        {task.rework_feedback &&
                          task.status !== "completed" &&
                          task.status !== "skipped" && (
                            <div className="flex items-center justify-between gap-2 rounded-lg bg-warning/10 border border-warning/20 px-2.5 py-1.5 text-[11px] text-warning">
                              <span className="min-w-0 flex-1 line-clamp-2 leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                                {task.rework_feedback}
                              </span>
                              {task.worker_session_id && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onInspectWorker(task.id);
                                  }}
                                  className="shrink-0 text-[10px] font-medium text-warning hover:underline underline-offset-2 transition-colors"
                                >
                                  See log ›
                                </button>
                              )}
                            </div>
                          )}

                        {/* Telemetry & actions footer */}
                        {((tStats && (tStats.totalTokens > 0 || tMs > 0)) ||
                          taskDuration ||
                          task.worker_session_id ||
                          nodeKind === "check" ||
                          canConfigureOrRestart) && (
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/40 text-[10px]">
                            {(tStats && (tStats.totalTokens > 0 || tMs > 0)) ||
                            taskDuration ? (
                              <span className="min-w-0 inline-flex flex-wrap items-center gap-1 text-muted-foreground/85 font-mono tabular-nums">
                                {tStats && tStats.totalTokens > 0 && (
                                  <span>
                                    {formatCompactTokens(tStats.totalTokens)} tok
                                  </span>
                                )}
                                {tStats &&
                                  tStats.totalTokens > 0 &&
                                  (taskDuration || tMs > 0) && (
                                    <span aria-hidden="true">·</span>
                                  )}
                                {taskDuration && (
                                  <span
                                    data-testid="task-wall-duration"
                                    title={
                                      taskDuration.isLive
                                        ? `Elapsed wall-clock time${tMs > 0 ? ` · Compute: ${formatStatDuration(tMs)}` : ""}`
                                        : `Wall-clock duration${tMs > 0 ? ` · Compute: ${formatStatDuration(tMs)}` : ""}`
                                    }
                                    className={cn(
                                      "inline-flex items-center gap-1",
                                      taskDuration.isLive &&
                                        "text-loop font-medium",
                                    )}
                                  >
                                    <Clock className="h-2.5 w-2.5 shrink-0 opacity-80" />
                                    <span>{taskDuration.formatted}</span>
                                  </span>
                                )}
                                {tMs > 0 && (
                                  <span
                                    data-testid="task-compute-duration"
                                    title="LLM + tool compute time"
                                    className={
                                      taskDuration
                                        ? "text-muted-foreground/70"
                                        : undefined
                                    }
                                  >
                                    {taskDuration
                                      ? `(${formatStatDuration(tMs)} compute)`
                                      : formatStatDuration(tMs)}
                                  </span>
                                )}
                              </span>
                            ) : (
                              <span aria-hidden="true" />
                            )}
                            <div
                              data-testid="dag-card-footer-actions"
                              className="flex flex-wrap items-center gap-1.5 min-w-0"
                            >
                              {nodeKind === "check" && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setInspectedTaskId(task.id);
                                  }}
                                  className={cn(
                                    DAG_FOOTER_ACTION_PILL_CLASS,
                                    "border-success/35 bg-success/10 text-success hover:bg-success/20",
                                  )}
                                >
                                  <Terminal className="h-2.5 w-2.5 shrink-0" />
                                  <span>
                                    {t("workflows:liveRun.check.inspectOutput")}
                                  </span>
                                </button>
                              )}
                              {canConfigureOrRestart && (
                                <button
                                  type="button"
                                  aria-label={`Configure ${task.task_key}`}
                                  aria-expanded={isConfiguring}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openTaskConfigurator(task);
                                  }}
                                  className={cn(
                                    DAG_FOOTER_ACTION_PILL_CLASS,
                                    isConfiguring
                                      ? "border-loop/55 bg-loop/15 text-loop hover:bg-loop/25"
                                      : "border-border/70 text-muted-foreground hover:text-foreground hover:bg-accent",
                                  )}
                                  title={
                                    isTaskRunning(task.status)
                                      ? "Change agent/model & restart task"
                                      : isPending
                                        ? "Change agent/model before this step runs"
                                        : isDoneOrSkipped
                                          ? "Change agent/model (save or re-run)"
                                          : "Change agent/model & retry task"
                                  }
                                >
                                  <SlidersHorizontal className="h-2.5 w-2.5 shrink-0" />
                                  <span>{t("teamwork:dag.switch")}</span>
                                </button>
                              )}
                              {task.worker_session_id && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onInspectWorker(task.id);
                                  }}
                                  className={cn(
                                    DAG_FOOTER_ACTION_PILL_CLASS,
                                    isTaskRunning(task.status)
                                      ? "border-loop/35 bg-loop/10 text-loop hover:bg-loop/20"
                                      : "border-border/70 text-muted-foreground hover:text-foreground hover:bg-accent",
                                  )}
                                >
                                  <Eye className="h-2.5 w-2.5 shrink-0" />
                                  <span>
                                    {isTaskRunning(task.status)
                                      ? t("teamwork:dag.watchLive")
                                      : t("teamwork:dag.output")}
                                  </span>
                                </button>
                              )}
                            </div>
                          </div>
                        )}

                    {isConfiguring &&
                      nodeKind === "loop" &&
                      loopSummary && (
                        <LoopRoleConfigurator
                          task={task}
                          loopSummary={loopSummary}
                          runConfigJson={run.config_json}
                          agents={agents}
                          workerNodes={workerNodes}
                          onCancel={() => setConfiguringTaskId(null)}
                          onUpdateTask={onUpdateTask}
                          onRetryTask={onRetryTask}
                        />
                      )}

                    {isConfiguring && nodeKind !== "loop" && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="rounded-lg border border-border bg-background/90 p-2.5 space-y-2 text-[11px]"
                      >
                        <div className="font-medium text-foreground">
                          {isTaskRunning(task.status)
                            ? "Switch Agent / Model & Restart"
                            : isPending || isDoneOrSkipped
                              ? "Switch Agent / Model"
                              : "Configure Agent / Model & Retry"}
                        </div>
                        {agents.length > 0 && (
                          <SearchableConfigSelect
                            ariaLabel={`Select agent for ${task.task_key}`}
                            optionName="ACP Agent"
                            choices={agents.map((a) => ({
                              value: a.id,
                              name: a.name,
                            }))}
                            value={draftAgentId}
                            placeholder="Select agent…"
                            variant="compact"
                            stopPropagation
                            onChange={(val) => {
                              setDraftAgentId(val);
                              setDraftModel("");
                              ensureAgentProbed(val);
                            }}
                          />
                        )}
                        {modelConfigOpt && modelConfigOpt.options.length > 0 ? (
                          <SearchableConfigSelect
                            ariaLabel={`Select model for ${task.task_key}`}
                            optionName="Model"
                            choices={modelConfigOpt.options.map((o) => ({
                              value: o.value,
                              name: o.name,
                            }))}
                            value={draftModel}
                            placeholder="Select model…"
                            variant="compact"
                            stopPropagation
                            onChange={(val) => setDraftModel(val)}
                          />
                        ) : (
                          <input
                            type="text"
                            aria-label={`Model override for ${task.task_key}`}
                            value={draftModel}
                            onChange={(e) => setDraftModel(e.target.value)}
                            placeholder="Model ID (optional override)"
                            className="w-full h-7 rounded-md border border-input bg-background px-2 text-[11px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                          />
                        )}
                        {workerNodes.length > 0 && (
                          <SearchableConfigSelect
                            ariaLabel={`Select execution target for ${task.task_key}`}
                            optionName="Execution Target"
                            choices={workerNodes
                              .filter((n) => n.enabled)
                              .map((n) => ({
                                value: n.id,
                                name: n.os
                                  ? `${n.name} (${n.os}${n.arch ? `/${n.arch}` : ""})`
                                  : n.name,
                              }))}
                            value={draftTargetNodeId}
                            emptyOptionLabel="Execution Target: Local"
                            variant="compact"
                            stopPropagation
                            onChange={(val) => setDraftTargetNodeId(val)}
                          />
                        )}
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-[11px]"
                            onClick={() => setConfiguringTaskId(null)}
                          >
                            Cancel
                          </Button>
                          {(() => {
                            const buildNextOpts = () => {
                              const nextOpts = { ...execMeta.configOptions };
                              if (draftModel.trim()) {
                                nextOpts.model = draftModel.trim();
                              } else {
                                delete nextOpts.model;
                              }
                              return nextOpts;
                            };
                            if (isPending) {
                              return (
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-6 px-2.5 text-[11px]"
                                  onClick={() => {
                                    onUpdateTask?.(task.id, {
                                      agentConnectionId: draftAgentId || null,
                                      configOptions: buildNextOpts(),
                                      ...(draftTargetNodeId !==
                                      (targetMeta.targetNodeId ?? "")
                                        ? {
                                            targetNodeId:
                                              draftTargetNodeId || null,
                                          }
                                        : {}),
                                    });
                                    setConfiguringTaskId(null);
                                  }}
                                >
                                  Save
                                </Button>
                              );
                            }
                            if (isDoneOrSkipped) {
                              return (
                                <>
                                  {onUpdateTask && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="secondary"
                                      className="h-6 px-2 text-[11px]"
                                      onClick={() => {
                                        onUpdateTask(task.id, {
                                          agentConnectionId:
                                            draftAgentId || null,
                                          configOptions: buildNextOpts(),
                                          ...(draftTargetNodeId !==
                                          (targetMeta.targetNodeId ?? "")
                                            ? {
                                                targetNodeId:
                                                  draftTargetNodeId || null,
                                              }
                                            : {}),
                                        });
                                        setConfiguringTaskId(null);
                                      }}
                                    >
                                      Save
                                    </Button>
                                  )}
                                  <Button
                                    type="button"
                                    size="sm"
                                    className="h-6 px-2.5 text-[11px]"
                                    onClick={() => {
                                      if (
                                        onUpdateTask &&
                                        draftTargetNodeId !==
                                          (targetMeta.targetNodeId ?? "")
                                      ) {
                                        onUpdateTask(task.id, {
                                          targetNodeId:
                                            draftTargetNodeId || null,
                                        });
                                      }
                                      onRetryTask(
                                        task.id,
                                        null,
                                        draftAgentId || null,
                                        buildNextOpts(),
                                      );
                                      setConfiguringTaskId(null);
                                    }}
                                  >
                                    <RotateCcw className="h-3 w-3 mr-1" />
                                    Save &amp; Re-run
                                  </Button>
                                </>
                              );
                            }
                            return (
                              <Button
                                type="button"
                                size="sm"
                                className="h-6 px-2.5 text-[11px]"
                                onClick={() => {
                                  if (
                                    onUpdateTask &&
                                    draftTargetNodeId !==
                                      (targetMeta.targetNodeId ?? "")
                                  ) {
                                    onUpdateTask(task.id, {
                                      targetNodeId: draftTargetNodeId || null,
                                    });
                                  }
                                  onRetryTask(
                                    task.id,
                                    null,
                                    draftAgentId || null,
                                    buildNextOpts(),
                                  );
                                  setConfiguringTaskId(null);
                                }}
                              >
                                <RotateCcw className="h-3 w-3 mr-1" />
                                {isTaskRunning(task.status)
                                  ? "Restart & Run"
                                  : "Apply & Retry"}
                              </Button>
                            );
                          })()}
                        </div>
                      </div>
                    )}

                    {isBlockedOrFailed && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="flex items-center gap-1.5 pt-1"
                      >
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => onRetryTask(task.id)}
                        >
                          <RotateCcw className="h-3 w-3 mr-1" />
                          Retry
                        </Button>
                        {agents.length > 0 && (
                          <SearchableConfigSelect
                            ariaLabel={`Reassign ${task.task_key}`}
                            optionName="Reassign agent"
                            choices={agents.map((a) => ({
                              value: a.id,
                              name: a.name,
                            }))}
                            value=""
                            placeholder="Reassign…"
                            variant="compact"
                            triggerClassName="w-auto h-6 px-1.5 text-[11px]"
                            stopPropagation
                            onChange={(val) => {
                              if (val) {
                                onRetryTask(task.id, null, val);
                              }
                            }}
                          />
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => onSkipTask(task.id)}
                        >
                          <SkipForward className="h-3 w-3 mr-1" />
                          Skip
                        </Button>
                      </div>
                    )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            );
          })}
        </div>
      </div>
      {/* Bottom Row: Structured Step Outputs + Save as Workflow CTA */}
      {(runStructuredOutputs.length > 0 || showSaveAsWorkflowCard) && (
        <div
          data-testid="dag-workflow-footer-row"
          data-layout={isNarrowDag ? "narrow" : "wide"}
          className={cn(
            "max-w-5xl mx-auto grid grid-cols-1 gap-3",
            runStructuredOutputs.length > 0 &&
              showSaveAsWorkflowCard &&
              !isNarrowDag &&
              "grid-cols-[1.25fr_1fr]",
          )}
        >
          {runStructuredOutputs.length > 0 && (
            <WorkflowStructuredOutputsPanel
              items={runStructuredOutputs}
              compact={isNarrowDag}
              onInspectTask={(taskId) => setInspectedTaskId(taskId)}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
            />
          )}
          {showSaveAsWorkflowCard && onSaveAsWorkflow && (
            <SaveAsWorkflowCard
              run={run}
              tasks={tasks}
              notes={notes}
              compact={isNarrowDag}
              onSaveAsWorkflow={onSaveAsWorkflow}
            />
          )}
        </div>
      )}

      {inspectedTask && (
        <TeamworkTaskModal
          task={inspectedTask}
          allTasks={tasks}
          notes={notes}
          taskStats={stats?.byTask?.[inspectedTask.id] ?? null}
          runConfigJson={run.config_json}
          agents={agents}
          workerNodes={workerNodes}
          onClose={() => setInspectedTaskId(null)}
          onUpdateTask={onUpdateTask}
          onRetryTask={onRetryTask}
          onMergeWorktree={triggerMerge}
          mergingTaskIds={effectiveMergingTaskIds}
          mergeErrorsByTaskId={effectiveMergeErrorsByTaskId}
          onOpenWorkerSession={onOpenWorkerSession}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          onViewOutput={(taskId) => {
            onInspectWorker(taskId);
            setInspectedTaskId(null);
          }}
        />
      )}
      </div>
      <div
        aria-hidden="true"
        data-testid="dag-bottom-fade"
        className="helix-dag-bottom-fade pointer-events-none absolute inset-x-0 bottom-0 h-4 z-20"
      />
    </div>
  );
}
