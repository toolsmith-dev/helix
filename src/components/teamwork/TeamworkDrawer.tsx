import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowLeft,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Eye,
  FileCode2,
  GitBranch,
  GitMerge,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  SkipForward,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Users,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentConnection,
  ResolveWorkflowGateResult,
  TeamRoleConfig,
  TeamworkNote,
  TeamworkRun,
  TeamworkRunStats,
  TeamworkTask,
  UpdateTeamworkTaskPatch,
  UpsertTeamworkTaskInput,
  UpdateTeamworkRoleOverrides,
  WorkerNode,
} from "../../types";
import { cn } from "../../lib/utils";
import { formatRoleLabel, resolveRoleLabel } from "../../utils/roleLabels";
import {
  parseTeamworkRunConfig,
  resolveLoopActorMeta,
  resolveLoopLiveStatus,
  resolveTaskExecutionTarget,
} from "../../utils/teamworkConfig";
import {
  formatCompactTokens,
  formatStatDuration,
} from "../../utils/sessionStats";
import {
  collectRunStructuredOutputs,
  getTaskNodeKind,
  parseLoopExecutionSummary,
  parseShellCheckSummary,
  resolveTaskDescription,
  resolveTaskTitle,
} from "../../utils/workflowTaskMeta";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import TeamworkGoalPrompt from "./TeamworkGoalPrompt";
import { getRoleVisualMeta } from "./roleVisualMeta";
import TeamworkNoteModal, {
  extractHandoffHighlights,
  formatFeedNotePreview,
  getNoteKindMeta,
  parseReworkSummary,
} from "./TeamworkNoteModal";
import TeamworkTaskModal, {
  isTaskRunning,
  taskStatusPillClass,
} from "./TeamworkTaskModal";
import TeamworkWorkerStream from "./TeamworkWorkerStream";
import { subscribeWorkerStreamStore } from "./workerStreamStore";
import { useWorktreeMergeState } from "./useWorktreeMergeState";
import WorkflowHumanGateHeroCard from "./WorkflowHumanGateHeroCard";
import { WorkflowStructuredOutputsPanel } from "./WorkflowLiveRunSections";

interface TeamworkDrawerProps {
  run: TeamworkRun;
  tasks: TeamworkTask[];
  notes: TeamworkNote[];
  stats?: TeamworkRunStats | null;
  agents: AgentConnection[];
  workerNodes?: WorkerNode[];
  embedded?: boolean;
  hideNoteInput?: boolean;
  initialTab?: DrawerTab;
  onTabChange?: (tab: "board" | "workers" | "feed") => void;
  selectedWorkerTaskId?: string | null;
  onSelectWorkerTaskId?: (taskId: string | null) => void;
  onClose: () => void;
  onApprove: (runId: string) => void;
  onResume?: (runId: string) => Promise<void> | void;
  onCancel?: (runId: string) => void;
  onUpdateTask: (taskId: string, patch: UpdateTeamworkTaskPatch) => void;
  onAddTask: (runId: string, task: UpsertTeamworkTaskInput) => void;
  onDeleteTask: (taskId: string) => void;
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
  onAddNote: (runId: string, content: string) => void;
  onOpenWorkerSession?: (sessionId: string) => void;
  workspaceDir?: string | null;
  onOpenWorkspaceFile?: (path: string) => void;
  /** Mirrors activeSettings.autoScrollChat for worker stream follow behavior. */
  autoScrollChat?: boolean;
  onUpdateRunRoles?: (runId: string, roles: TeamRoleConfig[]) => Promise<void> | void;
  onSaveRunTeamAsPreset?: (
    name: string,
    roles: TeamRoleConfig[],
  ) => Promise<void> | void;
  onSaveAsWorkflow?: (
    run: TeamworkRun,
    tasks: TeamworkTask[],
    notes: TeamworkNote[],
  ) => void;
  onGateResolved?: (result: ResolveWorkflowGateResult) => void;
}

type DrawerTab = "board" | "workers" | "feed" | "outputs";

export default function TeamworkDrawer({
  run,
  tasks: rawTasks,
  notes: rawNotes,
  stats: rawStats,
  agents,
  workerNodes = [],
  embedded = false,
  hideNoteInput = false,
  initialTab = "board",
  onTabChange,
  selectedWorkerTaskId: controlledWorkerId,
  onSelectWorkerTaskId,
  onClose,
  onApprove,
  onResume,
  onCancel,
  onUpdateTask,
  onAddTask,
  onDeleteTask,
  onRetryTask,
  onSkipTask,
  onMergeWorktree,
  mergingTaskIds,
  mergeErrorsByTaskId,
  onAddNote,
  onOpenWorkerSession,
  workspaceDir,
  onOpenWorkspaceFile,
  autoScrollChat,
  onUpdateRunRoles,
  onSaveRunTeamAsPreset,
  onSaveAsWorkflow,
  onGateResolved,
}: TeamworkDrawerProps) {
  const { t } = useTranslation(["teamwork", "workflows", "common", "chat"]);
  const [tab, setTab] = useState<DrawerTab>(initialTab);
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
  const runOutputs = useMemo(
    () => collectRunStructuredOutputs(tasks),
    [tasks],
  );
  const awaitingGateTask = useMemo(
    () =>
      tasks.find((item) => item.status === "awaiting_gate") ??
      (run.status === "awaiting_gate"
        ? (tasks.find((item) => getTaskNodeKind(item) === "human_gate") ?? null)
        : null),
    [tasks, run.status],
  );
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  const changeTab = (next: DrawerTab) => {
    setTab(next);
    if (next !== "outputs") {
      onTabChange?.(next);
    }
  };
  const [internalWorkerTaskId, setInternalWorkerTaskId] = useState<
    string | null
  >(null);
  const selectedWorkerTaskId =
    controlledWorkerId !== undefined ? controlledWorkerId : internalWorkerTaskId;
  const setSelectedWorkerTaskId = (id: string | null) => {
    if (onSelectWorkerTaskId) onSelectWorkerTaskId(id);
    else setInternalWorkerTaskId(id);
  };
  const [inspectedTaskId, setInspectedTaskId] = useState<string | null>(null);
  const [inspectedNoteId, setInspectedNoteId] = useState<string | null>(null);
  const [noteInput, setNoteInput] = useState("");
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [rolesExpanded, setRolesExpanded] = useState(false);
  const [editingRoleKey, setEditingRoleKey] = useState<string | null>(null);
  const [savingRoles, setSavingRoles] = useState(false);
  const [showSavePresetForm, setShowSavePresetForm] = useState(false);
  const [presetNameDraft, setPresetNameDraft] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetSaved, setPresetSaved] = useState(false);
  const [resuming, setResuming] = useState(false);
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

  useEffect(() => {
    setResuming(false);
  }, [run.id, run.status]);

  const handleResumeRun = async () => {
    if (!onResume || resuming) return;
    setResuming(true);
    try {
      await onResume(run.id);
    } finally {
      setResuming(false);
    }
  };

  const isInterruptedByRestart = Boolean(
    run.status === "paused" &&
      run.error &&
      /interrupt|restart|closed/i.test(run.error),
  );

  const parsedRunConfig = useMemo(
    () => parseTeamworkRunConfig(run.config_json),
    [run.config_json],
  );

  const normalizedRunRoles: TeamRoleConfig[] = useMemo(
    () =>
      parsedRunConfig.roles.map((r) => ({
        role: r.role,
        label: r.label || resolveRoleLabel(r.role),
        agentConnectionId: r.agentConnectionId ?? null,
        configOptions: r.configOptions ?? {},
        instructions: r.instructions ?? "",
        enabled: r.enabled !== false,
        targetNodeId: r.targetNodeId ?? null,
      })),
    [parsedRunConfig.roles],
  );

  const [roleDrafts, setRoleDrafts] = useState<TeamRoleConfig[]>(normalizedRunRoles);
  useEffect(() => {
    setRoleDrafts(normalizedRunRoles);
  }, [normalizedRunRoles]);

  const workerRoleDrafts = useMemo(
    () => roleDrafts.filter((r) => r.role !== "planner" && r.enabled !== false),
    [roleDrafts],
  );

  const handleSaveRoleDrafts = async (nextDrafts: TeamRoleConfig[]) => {
    setRoleDrafts(nextDrafts);
    if (!onUpdateRunRoles) return;
    setSavingRoles(true);
    try {
      await onUpdateRunRoles(run.id, nextDrafts);
    } finally {
      setSavingRoles(false);
    }
  };

  const handleSaveAsPreset = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = presetNameDraft.trim();
    if (!cleanName || !onSaveRunTeamAsPreset) return;
    setSavingPreset(true);
    try {
      await onSaveRunTeamAsPreset(cleanName, roleDrafts);
      setPresetSaved(true);
      setShowSavePresetForm(false);
      setPresetNameDraft("");
      setTimeout(() => setPresetSaved(false), 3000);
    } finally {
      setSavingPreset(false);
    }
  };

  const availableWorkerRoles = useMemo(() => {
    try {
      const cfg = JSON.parse(run.config_json) as {
        roles?: Array<{ role?: string; enabled?: boolean }>;
      };
      if (Array.isArray(cfg.roles)) {
        const filtered = cfg.roles
          .filter((r) => r.enabled !== false && r.role && r.role !== "planner")
          .map((r) => r.role as string);
        if (filtered.length > 0) return Array.from(new Set(filtered));
      }
    } catch {
      // fall through
    }
    return ["implementer", "tester", "reviewer"];
  }, [run.config_json]);

  const [newTaskRole, setNewTaskRole] = useState(
    () => availableWorkerRoles[0] ?? "implementer",
  );

  useEffect(() => {
    if (!availableWorkerRoles.includes(newTaskRole)) {
      setNewTaskRole(availableWorkerRoles[0] ?? "implementer");
    }
  }, [availableWorkerRoles, newTaskRole]);

  useEffect(() => {
    return subscribeWorkerStreamStore(() => {});
  }, []);

  const editable = run.status === "awaiting_approval";
  const inspectedTask = tasks.find((t) => t.id === inspectedTaskId) ?? null;
  const inspectedNote = notes.find((n) => n.id === inspectedNoteId) ?? null;
  const inspectedNoteTask = inspectedNote?.task_id
    ? (tasks.find((t) => t.id === inspectedNote.task_id) ?? null)
    : null;
  const workerTasks = tasks.filter((t) => Boolean(t.worker_session_id));
  const activeWorkerTask =
    workerTasks.find((t) => t.id === selectedWorkerTaskId) ??
    workerTasks.find((t) => isTaskRunning(t.status)) ??
    workerTasks[0] ??
    null;

  const handleAddTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTaskTitle.trim()) return;
    const nextNum = tasks.length + 1;
    onAddTask(run.id, {
      taskKey: `T${nextNum}`,
      title: newTaskTitle.trim(),
      assignedRole: newTaskRole,
      dependsOn: [],
      useWorktree: false,
    });
    setNewTaskTitle("");
  };

  const handleSendNote = (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteInput.trim()) return;
    onAddNote(run.id, noteInput.trim());
    setNoteInput("");
  };

  return (
    <aside
      aria-label={t("teamwork:drawer.ariaLabel")}
      className={cn(
        "bg-background flex flex-col min-h-0 min-w-0",
        embedded
          ? "flex-1 w-full h-full"
          : "fixed inset-0 z-[45] h-dvh w-full max-w-none pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] md:absolute md:inset-y-0 md:left-auto md:right-0 md:z-20 md:h-full md:p-0 md:w-[380px] md:max-w-[85vw] md:border-l md:border-border md:shadow-2xl lg:static lg:z-auto lg:w-[360px] lg:max-w-[42vw] lg:shadow-none xl:static xl:z-auto xl:w-[420px] xl:max-w-[48vw] xl:shadow-none shrink-0",
      )}
    >
      {!embedded && (
        <div className="shrink-0 h-12 md:h-10 flex items-center justify-between gap-2 px-2.5 md:px-3.5 border-b border-border bg-card/60">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              aria-label={t("chat:sidePanel.backToChatAria")}
              onClick={onClose}
              className="md:hidden inline-flex items-center gap-1 h-9 px-2 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>{t("common:actions.back")}</span>
            </button>
            <Users className="h-4 w-4 text-violet-400 shrink-0" />
            <span className="text-xs font-semibold truncate">
              {t("teamwork:drawer.title")}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {run.status === "completed" && onSaveAsWorkflow && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="drawer-save-as-workflow-btn"
                title={t("workflows:saveAsWorkflow.extractTooltip")}
                onClick={() => onSaveAsWorkflow(run, tasks, notes)}
                className="h-7 px-2 text-[10.5px] font-medium border-indigo-500/40 bg-indigo-500/12 text-indigo-700 dark:text-indigo-200 hover:bg-indigo-500/20"
              >
                <Zap className="h-3 w-3 mr-1" />
                {t("teamwork:drawer.saveAsWorkflow")}
              </Button>
            )}
            <button
              type="button"
              aria-label={t("teamwork:drawer.closeAria")}
              onClick={onClose}
              className="h-9 w-9 md:h-7 md:w-7 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50 shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      <div
        role="tablist"
        aria-label={t("teamwork:drawer.tabsAria")}
        className="shrink-0 flex border-b border-border text-xs overflow-x-auto no-scrollbar"
      >
        {(
          [
            ["board", t("teamwork:drawer.tabs.tasks", { count: tasks.length })],
            ["workers", t("teamwork:drawer.tabs.workers", { count: workerTasks.length })],
            ["feed", t("teamwork:drawer.tabs.feed", { count: notes.length })],
            ...(runOutputs.length > 0
              ? ([
                  [
                    "outputs",
                    t("teamwork:drawer.tabs.outputs", {
                      count: runOutputs.length,
                    }),
                  ],
                ] as Array<[DrawerTab, string]>)
              : []),
          ] as Array<[DrawerTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => changeTab(id)}
            className={cn(
              "flex-1 py-2.5 md:py-2 px-2 text-center font-medium border-b-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500/50",
              tab === id
                ? "border-violet-500 text-violet-400"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "workers" ? (
        <div className="flex-1 min-h-0 flex flex-col text-xs">
          {workerTasks.length === 0 ? (
            <div className="flex flex-col items-center gap-2 text-center py-8 px-3 text-muted-foreground">
              <Users className="h-5 w-5 opacity-40" />
              <p className="text-xs font-medium text-foreground/80">
                {t("teamwork:drawer.noWorkersTitle")}
              </p>
              <p className="text-[11px] max-w-[230px]">
                {t("teamwork:drawer.noWorkersDescription")}
              </p>
            </div>
          ) : (
            <>
              <div className="shrink-0 flex flex-wrap items-center gap-1.5 px-3 py-2.5">
                {workerTasks.map((wt) => {
                  const roleMeta = getRoleVisualMeta(wt.assigned_role);
                  const isActive = activeWorkerTask?.id === wt.id;
                  return (
                    <button
                      key={wt.id}
                      type="button"
                      onClick={() => setSelectedWorkerTaskId(wt.id)}
                      className={cn(
                        "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] transition-colors shrink-0 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                        isActive
                          ? roleMeta.activePillClass
                          : "border-border text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {isTaskRunning(wt.status) ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      ) : (
                        <span
                          aria-hidden="true"
                          className={cn(
                            "h-1.5 w-1.5 rounded-full",
                            roleMeta.dotColorClass,
                          )}
                        />
                      )}
                      <span>
                        {wt.task_key} · {resolveRoleLabel(wt.assigned_role, run.config_json)}
                      </span>
                    </button>
                  );
                })}
              </div>
              {activeWorkerTask && (
                <div className="flex-1 min-h-0 border-t border-border/60">
                  <TeamworkWorkerStream
                    key={activeWorkerTask.id}
                    task={activeWorkerTask}
                    taskStats={stats?.byTask?.[activeWorkerTask.id] ?? null}
                    workspaceDir={workspaceDir}
                    autoScrollChat={autoScrollChat}
                    onRetryTask={(taskId) => onRetryTask(taskId)}
                    onOpenWorkerSession={onOpenWorkerSession}
                    onOpenWorkspaceFile={onOpenWorkspaceFile}
                  />
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-3 text-xs space-y-2.5">
          {tab === "board" && (
            <>
              <TeamworkGoalPrompt goalPrompt={run.goal_prompt} runId={run.id} />

              {embedded && run.status === "completed" && onSaveAsWorkflow && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-2.5 py-2">
                  <span className="text-[11px] font-medium text-indigo-700 dark:text-indigo-200 truncate">
                    {t("workflows:saveAsWorkflow.cardTitle")}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="drawer-save-as-workflow-btn"
                    title={t("workflows:saveAsWorkflow.extractTooltip")}
                    onClick={() => onSaveAsWorkflow(run, tasks, notes)}
                    className="h-7 px-2.5 text-[11px] font-medium border-indigo-500/45 bg-indigo-500/15 text-indigo-700 dark:text-indigo-200 hover:bg-indigo-500/25 shrink-0"
                  >
                    <Zap className="h-3 w-3 mr-1" />
                    {t("teamwork:drawer.saveAsWorkflow")}
                  </Button>
                </div>
              )}

              {awaitingGateTask && (
                <WorkflowHumanGateHeroCard
                  key={awaitingGateTask.id}
                  run={run}
                  gateTask={awaitingGateTask}
                  tasks={tasks}
                  notes={notes}
                  variant="compact"
                  onOpenWorkspaceFile={onOpenWorkspaceFile}
                  onGateResolved={onGateResolved}
                />
              )}
              {stats &&
                (stats.totalTokens > 0 ||
                  stats.totalLlmMs + stats.totalToolMs > 0) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-card/50 px-2.5 py-1.5 text-[11px] font-mono text-muted-foreground tabular-nums">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 text-foreground font-medium">
                        <Database className="h-3 w-3 text-primary" />
                        {formatCompactTokens(stats.totalTokens)} tok
                      </span>
                      {stats.plannerTokens > 0 && (
                        <span>
                          (Planner {formatCompactTokens(stats.plannerTokens)} ·
                          Workers{" "}
                          {formatCompactTokens(
                            Math.max(0, stats.totalTokens - stats.plannerTokens),
                          )}
                          )
                        </span>
                      )}
                    </div>
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3 opacity-70" />
                      {formatStatDuration(stats.totalLlmMs + stats.totalToolMs)}
                    </span>
                  </div>
                )}

              {editable && (
                <div className="flex items-center justify-between rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2">
                  <span className="text-[11px] font-medium">
                    Review &amp; edit tasks before running
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2.5 text-[11px] border-amber-500/40 text-amber-300 hover:bg-amber-500/15 hover:text-amber-200"
                    onClick={() => onApprove(run.id)}
                  >
                    <Play className="h-3 w-3 mr-1" />
                    Approve &amp; Run
                  </Button>
                </div>
              )}

              {(run.status === "paused" || run.status === "failed") && (
                <div
                  role="status"
                  className={cn(
                    "rounded-lg border px-2.5 py-2 space-y-2",
                    run.status === "paused"
                      ? "border-amber-500/35 bg-amber-500/10"
                      : "border-red-500/35 bg-red-500/10",
                  )}
                >
                  <div className="flex items-start gap-1.5">
                    <AlertTriangle
                      className={cn(
                        "h-3.5 w-3.5 shrink-0 mt-0.5",
                        run.status === "paused"
                          ? "text-amber-400"
                          : "text-red-400",
                      )}
                    />
                    <div className="min-w-0 space-y-0.5">
                      <div
                        className={cn(
                          "text-[11px] font-semibold",
                          run.status === "paused"
                            ? "text-amber-200"
                            : "text-red-300",
                        )}
                      >
                        {run.status === "paused"
                          ? isInterruptedByRestart
                            ? "Interrupted by app restart"
                            : "Run paused"
                          : "Run failed"}
                      </div>
                      <p
                        className={cn(
                          "text-[11px] leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-48 overflow-y-auto",
                          run.status === "paused"
                            ? "text-amber-300/90"
                            : "text-red-300/90",
                        )}
                      >
                        {run.error ||
                          (run.status === "paused"
                            ? "Resume to continue running remaining tasks."
                            : "Resume to retry failed or blocked tasks.")}
                      </p>
                    </div>
                  </div>
                  {(onResume || (run.status === "paused" && onCancel)) && (
                    <div className="flex items-center justify-end gap-1.5">
                      {run.status === "paused" && onCancel && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2 text-[11px] border-red-500/30 bg-red-500/10 text-red-400 hover:bg-red-500/20 hover:text-red-300"
                          onClick={() => onCancel(run.id)}
                        >
                          <Square className="h-3 w-3 mr-1" />
                          Cancel
                        </Button>
                      )}
                      {onResume && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={resuming}
                          className="h-7 px-2.5 text-[11px]"
                          onClick={() => void handleResumeRun()}
                        >
                          {resuming ? (
                            <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                          ) : run.status === "failed" ? (
                            <RotateCcw className="h-3 w-3 mr-1" />
                          ) : (
                            <Play className="h-3 w-3 mr-1" />
                          )}
                          {resuming ? "Resuming…" : "Resume"}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {editable && workerRoleDrafts.length > 0 && (
                <div
                  aria-label="Generated team roles"
                  className="rounded-lg border border-violet-500/25 bg-violet-500/5 p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Sparkles className="h-3.5 w-3.5 text-violet-400 shrink-0" />
                      <span className="text-[11px] font-semibold text-foreground truncate">
                        {parsedRunConfig.autoRoles
                          ? "Generated Team"
                          : "Team Roles"}
                      </span>
                      <span className="text-[10px] text-muted-foreground shrink-0">
                        ({workerRoleDrafts.length})
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {onSaveRunTeamAsPreset && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowSavePresetForm((v) => !v);
                            if (!presetNameDraft) {
                              setPresetNameDraft(
                                workerRoleDrafts
                                  .slice(0, 2)
                                  .map((r) => r.label)
                                  .join(" + ") + " Team",
                              );
                            }
                          }}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                        >
                          {presetSaved ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-500" />
                              <span className="text-emerald-500">Saved</span>
                            </>
                          ) : (
                            <>
                              <BookmarkPlus className="h-3 w-3" />
                              <span>Save as Preset</span>
                            </>
                          )}
                        </button>
                      )}
                      {onUpdateRunRoles && (
                        <button
                          type="button"
                          aria-expanded={rolesExpanded}
                          onClick={() => setRolesExpanded((v) => !v)}
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium text-violet-400 hover:bg-violet-500/15 transition-colors"
                        >
                          <span>{rolesExpanded ? "Hide" : "Edit Roles"}</span>
                          {rolesExpanded ? (
                            <ChevronUp className="h-3 w-3" />
                          ) : (
                            <ChevronDown className="h-3 w-3" />
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {workerRoleDrafts.map((role) => {
                      const agentName =
                        agents.find((a) => a.id === role.agentConnectionId)
                          ?.name ?? "Session Default";
                      const modelName = role.configOptions?.model;
                      const meta = getRoleVisualMeta(role.role);
                      return (
                        <button
                          key={role.role}
                          type="button"
                          onClick={() => {
                            if (!onUpdateRunRoles) return;
                            setRolesExpanded(true);
                            setEditingRoleKey(
                              editingRoleKey === role.role ? null : role.role,
                            );
                          }}
                          title={role.instructions || role.label}
                          className={cn(
                            "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[10px] transition-colors",
                            meta.iconBgClass,
                            onUpdateRunRoles && "hover:opacity-90 cursor-pointer",
                          )}
                        >
                          <span className="font-medium">{role.label}</span>
                          <span className="opacity-70">
                            · {modelName || agentName}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {showSavePresetForm && onSaveRunTeamAsPreset && (
                    <form
                      onSubmit={(e) => void handleSaveAsPreset(e)}
                      className="flex items-center gap-1.5 pt-1 border-t border-border/50"
                    >
                      <input
                        type="text"
                        value={presetNameDraft}
                        onChange={(e) => setPresetNameDraft(e.target.value)}
                        placeholder="Preset name..."
                        aria-label="Team preset name"
                        className="flex-1 min-w-0 h-7 px-2 rounded border border-input bg-background text-[11px] focus:outline-none focus:ring-1 focus:ring-violet-500/60"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        disabled={savingPreset || !presetNameDraft.trim()}
                        className="h-7 px-2 text-[11px]"
                      >
                        {savingPreset ? "Saving…" : "Save"}
                      </Button>
                    </form>
                  )}

                  {rolesExpanded && onUpdateRunRoles && (
                    <div className="space-y-2 pt-1.5 border-t border-border/50">
                      {workerRoleDrafts.map((role) => {
                        const isFocused =
                          editingRoleKey === null || editingRoleKey === role.role;
                        if (!isFocused) return null;
                        return (
                          <div
                            key={role.role}
                            className="rounded-md border border-border/70 bg-background/70 p-2 space-y-1.5 text-[11px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-foreground">
                                {role.label}{" "}
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  ({role.role})
                                </span>
                              </span>
                              {agents.length > 0 && (
                                <select
                                  aria-label={`Agent for role ${role.label}`}
                                  value={role.agentConnectionId ?? ""}
                                  onChange={(e) => {
                                    const val = e.target.value || null;
                                    const next = roleDrafts.map((r) =>
                                      r.role === role.role
                                        ? { ...r, agentConnectionId: val }
                                        : r,
                                    );
                                    void handleSaveRoleDrafts(next);
                                  }}
                                  className="h-6 max-w-[140px] rounded border border-input bg-background px-1.5 text-[10px]"
                                >
                                  <option value="">Session Default</option>
                                  {agents.map((a) => (
                                    <option key={a.id} value={a.id}>
                                      {a.name}
                                    </option>
                                  ))}
                                </select>
                              )}
                            </div>
                            <textarea
                              aria-label={`Instructions for role ${role.label}`}
                              value={role.instructions}
                              rows={2}
                              onChange={(e) => {
                                const val = e.target.value;
                                setRoleDrafts((prev) =>
                                  prev.map((r) =>
                                    r.role === role.role
                                      ? { ...r, instructions: val }
                                      : r,
                                  ),
                                );
                              }}
                              onBlur={() => void handleSaveRoleDrafts(roleDrafts)}
                              placeholder="Role instructions..."
                              className="w-full rounded border border-input bg-background px-2 py-1 text-[11px] resize-y focus:outline-none focus:ring-1 focus:ring-violet-500/60"
                            />
                            <div className="flex items-center justify-between gap-2">
                              <input
                                type="text"
                                aria-label={`Model for role ${role.label}`}
                                value={role.configOptions?.model ?? ""}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setRoleDrafts((prev) =>
                                    prev.map((r) => {
                                      if (r.role !== role.role) return r;
                                      const nextOpts = { ...(r.configOptions ?? {}) };
                                      if (val.trim()) nextOpts.model = val;
                                      else delete nextOpts.model;
                                      return { ...r, configOptions: nextOpts };
                                    }),
                                  );
                                }}
                                onBlur={() => void handleSaveRoleDrafts(roleDrafts)}
                                placeholder="Model override (optional)"
                                className="flex-1 h-6 rounded border border-input bg-background px-1.5 text-[10px] focus:outline-none focus:ring-1 focus:ring-violet-500/60"
                              />
                              {savingRoles && (
                                <span className="text-[10px] text-muted-foreground">
                                  Saving…
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {tasks.map((task) => {
                const nodeKind = getTaskNodeKind(task);
                const shellCheck =
                  nodeKind === "check"
                    ? parseShellCheckSummary(task, notes)
                    : null;
                const loopSummary =
                  nodeKind === "loop"
                    ? parseLoopExecutionSummary(task, notes)
                    : null;
                const deps: string[] = (() => {
                  try {
                    return JSON.parse(task.depends_on_json);
                  } catch {
                    return [];
                  }
                })();
                const isBlockedOrFailed =
                  task.status === "blocked" || task.status === "failed";
                const roleMeta = getRoleVisualMeta(task.assigned_role);
                const targetMeta = resolveTaskExecutionTarget(
                  task,
                  run.config_json,
                  workerNodes,
                );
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
                const loopLive = loopSummary
                  ? resolveLoopLiveStatus(
                      task,
                      loopSummary,
                      agents,
                      run.config_json,
                    )
                  : null;
                const loopLiveRoleLabel = loopLive?.roleKey
                  ? formatRoleLabel(loopLive.roleKey)
                  : loopLive?.phase === "evaluator"
                    ? t("workflows:liveRun.loop.phaseEvaluator")
                    : loopLive?.phase === "optimizer"
                      ? t("workflows:liveRun.loop.phaseOptimizer")
                      : t("workflows:liveRun.loop.phasePostFixCheck");
                const loopLivePhaseLabel =
                  loopLive?.phase === "evaluator"
                    ? t("workflows:liveRun.loop.phaseEvaluator")
                    : loopLive?.phase === "optimizer"
                      ? t("workflows:liveRun.loop.phaseOptimizer")
                      : t("workflows:liveRun.loop.phasePostFixCheck");
                const loopLiveDescription =
                  loopLive?.phase === "post_fix_check"
                    ? loopLivePhaseLabel
                    : loopLive?.actor
                      ? `${loopLivePhaseLabel} — ${loopLiveRoleLabel} (${loopLive.actor.readout})`
                      : loopLive?.roleKey
                        ? `${loopLivePhaseLabel} — ${loopLiveRoleLabel}`
                        : loopLivePhaseLabel;
                const loopLiveNextStepKey =
                  loopLive?.nextStep === "apply_fixes"
                    ? "nextStepApplyFixes"
                    : loopLive?.nextStep === "post_fix_check"
                      ? "nextStepPostFixCheck"
                      : loopLive?.nextStep === "final_verdict"
                        ? "nextStepFinalVerdict"
                        : "nextStepReReview";

                return (
                  <div
                    key={task.id}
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
                      "rounded-lg border bg-card/50 p-2.5 space-y-1.5 cursor-pointer hover:border-border/90 hover:bg-card/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                      isTaskRunning(task.status)
                        ? roleMeta.activeCardClass
                        : "border-border",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[11px] font-semibold text-primary shrink-0">
                            {task.task_key}
                          </span>
                          <span className="font-medium text-foreground truncate">
                            {resolveTaskTitle(task)}
                          </span>
                        </div>
                        {resolveTaskDescription(task) && (
                          <p className="mt-0.5 text-[11px] text-muted-foreground line-clamp-2 leading-relaxed">
                            {resolveTaskDescription(task)}
                          </p>
                        )}
                      </div>

                      <span
                        className={cn(
                          "shrink-0 inline-flex items-center gap-1 text-[10px] uppercase font-medium px-1.5 py-0.5 rounded border",
                          taskStatusPillClass(task.status),
                        )}
                      >
                        {isTaskRunning(task.status) && (
                          <Loader2 className="h-2.5 w-2.5 animate-spin text-violet-400" />
                        )}
                        {task.status === "completed" && (
                          <CheckCircle2 className="h-2.5 w-2.5 text-emerald-500" />
                        )}
                        {isBlockedOrFailed && (
                          <AlertTriangle className="h-2.5 w-2.5 text-destructive" />
                        )}
                        {task.status.replace("_", " ")}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      {editable ? (
                        <>
                          <SearchableConfigSelect
                            ariaLabel={`Role for ${task.task_key}`}
                            optionName="Role"
                            choices={(availableWorkerRoles.includes(
                              task.assigned_role,
                            )
                              ? availableWorkerRoles
                              : [task.assigned_role, ...availableWorkerRoles]
                            ).map((roleKey) => ({
                              value: roleKey,
                              name: roleKey,
                            }))}
                            value={task.assigned_role}
                            variant="compact"
                            triggerClassName="w-auto h-6 px-1.5 text-[11px]"
                            stopPropagation
                            onChange={(val) =>
                              onUpdateTask(task.id, {
                                assignedRole: val,
                              })
                            }
                          />
                          <label
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-border cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={task.use_worktree}
                              onChange={(e) =>
                                onUpdateTask(task.id, {
                                  useWorktree: e.target.checked,
                                })
                              }
                            />
                            <span>Worktree</span>
                          </label>
                          {workerNodes.length > 0 && (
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
                              triggerClassName="w-auto h-6 px-1.5 text-[11px]"
                              stopPropagation
                              onChange={(val) =>
                                onUpdateTask(task.id, {
                                  targetNodeId: val || null,
                                })
                              }
                            />
                          )}
                          <button
                            type="button"
                            aria-label={`Delete ${task.task_key}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeleteTask(task.id);
                            }}
                            className="ml-auto text-muted-foreground hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      ) : (
                        <>
                          {nodeKind === "check" ? (
                            <>
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                                <Terminal className="h-2.5 w-2.5" />
                                {t("workflows:liveRun.check.localCheck")}
                              </span>
                              {shellCheck?.exitCode !== null &&
                                shellCheck?.exitCode !== undefined && (
                                  <span
                                    className={cn(
                                      "px-1.5 py-0.5 rounded border font-mono font-bold",
                                      shellCheck.passed
                                        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                        : "border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300",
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
                                )}
                            </>
                          ) : nodeKind === "loop" ? (
                            <>
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300 font-medium">
                                <RefreshCw className="h-2.5 w-2.5" />
                                {loopSummary && loopSummary.maxIterations > 0
                                  ? t("workflows:liveRun.loop.passBadge", {
                                      current: Math.max(
                                        1,
                                        loopSummary.currentIteration,
                                      ),
                                      max: loopSummary.maxIterations,
                                    })
                                  : t("workflows:liveRun.loop.badge")}
                              </span>
                              {loopSummary?.verdict && (
                                <span
                                  className={cn(
                                    "px-1.5 py-0.5 rounded border font-mono uppercase",
                                    loopSummary.passed === false
                                      ? "border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-300"
                                      : "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                                  )}
                                >
                                  {loopSummary.verdict}
                                </span>
                              )}
                              {loopSummary && (
                                <span
                                  data-testid={`drawer-loop-roles-${task.task_key}`}
                                  className="inline-flex flex-wrap items-center gap-1 min-w-0 text-[10px] text-muted-foreground"
                                >
                                  <span className="font-semibold text-foreground">
                                    {loopSummary.evaluatorRole
                                      ? formatRoleLabel(
                                          loopSummary.evaluatorRole,
                                        )
                                      : t("workflows:liveRun.loop.evaluator")}
                                  </span>
                                  {loopEvaluatorActor && (
                                    <span className="font-mono break-words [overflow-wrap:anywhere]">
                                      {loopEvaluatorActor.readout}
                                    </span>
                                  )}
                                  <span aria-hidden="true">⇄</span>
                                  <span className="font-semibold text-foreground">
                                    {loopSummary.optimizerRole
                                      ? formatRoleLabel(
                                          loopSummary.optimizerRole,
                                        )
                                      : t("workflows:liveRun.loop.optimizer")}
                                  </span>
                                  {loopOptimizerActor && (
                                    <span className="font-mono break-words [overflow-wrap:anywhere]">
                                      {loopOptimizerActor.readout}
                                    </span>
                                  )}
                                </span>
                              )}
                            </>
                          ) : nodeKind === "human_gate" ? (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300 font-medium">
                              <Shield className="h-2.5 w-2.5" />
                              {t("workflows:editor.stepKinds.human_gate")}
                            </span>
                          ) : (
                            <span
                              className={cn(
                                "px-2 py-0.5 rounded-full border font-medium",
                                roleMeta.activePillClass,
                              )}
                            >
                              {resolveRoleLabel(
                                task.assigned_role,
                                run.config_json,
                              )}
                            </span>
                          )}
                          {task.retry_count > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400">
                              retry {task.retry_count}/
                              {task.max_retries < 0 ? "∞" : task.max_retries}
                            </span>
                          )}
                          {(targetMeta.isRemote || targetMeta.osLabel) && (
                            <span
                              data-testid="task-target-badge"
                              className={cn(
                                "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border font-medium",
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
                        </>
                      )}

                      {deps.map((d) => (
                        <span
                          key={d}
                          className="px-1.5 py-0.5 rounded border border-border text-muted-foreground"
                        >
                          after {d}
                        </span>
                      ))}

                      {(() => {
                        const tStats = stats?.byTask?.[task.id];
                        const tMs =
                          (tStats?.llmMs ?? 0) + (tStats?.toolMs ?? 0);
                        if (
                          !tStats ||
                          (tStats.totalTokens === 0 && tMs === 0)
                        ) {
                          return null;
                        }
                        return (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground font-mono tabular-nums">
                            {tStats.totalTokens > 0 && (
                              <span>
                                {formatCompactTokens(tStats.totalTokens)} tok
                              </span>
                            )}
                            {tStats.totalTokens > 0 && tMs > 0 && (
                              <span>·</span>
                            )}
                            {tMs > 0 && <span>{formatStatDuration(tMs)}</span>}
                          </span>
                        );
                      })()}

                      {task.worker_session_id && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedWorkerTaskId(task.id);
                            changeTab("workers");
                          }}
                          className={cn(
                            "ml-auto inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                            isTaskRunning(task.status)
                              ? "border-violet-500/35 bg-violet-500/10 text-violet-300 hover:bg-violet-500/20"
                              : "border-border/70 text-muted-foreground hover:text-foreground hover:bg-accent",
                          )}
                        >
                          <Eye className="h-2.5 w-2.5" />
                          <span>
                            {isTaskRunning(task.status)
                              ? "Watch Live"
                              : "View Output"}
                          </span>
                        </button>
                      )}
                    </div>

                    {loopSummary && loopLive?.active && loopLive.phase && (
                      <div
                        data-testid={`drawer-loop-live-phase-${task.task_key}`}
                        className="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border border-loop/35 bg-loop/10 px-2 py-1 text-[10px] text-loop min-w-0"
                      >
                        <Loader2 className="h-2.5 w-2.5 animate-spin shrink-0" />
                        <span className="min-w-0 font-medium break-words [overflow-wrap:anywhere]">
                          {t("workflows:liveRun.loop.currentlyExecuting", {
                            actor: loopLiveDescription,
                          })}
                        </span>
                        <span className="font-mono text-muted-foreground">
                          {t("workflows:liveRun.loop.nextStep", {
                            step: t(
                              `workflows:liveRun.loop.${loopLiveNextStepKey}`,
                            ),
                          })}
                        </span>
                      </div>
                    )}

                    {task.worktree_branch && (() => {
                      const hasMergeConflict = Boolean(
                        !task.worktree_merged && task.worktree_merge_error,
                      );
                      const merging = isMerging(task.id);
                      const mergeError = !task.worktree_merged
                        ? getMergeError(task.id)
                        : null;
                      return (
                        <div className="space-y-1.5 pt-1 border-t border-border/50 text-[10px]">
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 font-mono truncate",
                                hasMergeConflict
                                  ? "text-red-400"
                                  : "text-muted-foreground",
                              )}
                            >
                              <GitBranch className="h-3 w-3 shrink-0" />
                              {task.worktree_branch}
                            </span>
                            {task.worktree_merged ? (
                              <span
                                data-testid="worktree-merged-badge"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 font-medium shrink-0"
                              >
                                <CheckCircle2 className="h-2.5 w-2.5" />
                                Merged
                              </span>
                            ) : hasMergeConflict ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={merging}
                                className="h-5 px-1.5 text-[10px] shrink-0 border-red-500/45 bg-red-500/15 text-red-300 hover:bg-red-500/25 hover:text-red-200"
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
                          {hasMergeConflict && task.worktree_merge_error && (
                            <div
                              role="alert"
                              className="flex items-start gap-1.5 rounded bg-red-500/10 border border-red-500/30 px-2 py-1 text-[11px] text-red-300"
                            >
                              <AlertTriangle className="h-3 w-3 text-red-400 shrink-0 mt-0.5" />
                              <span className="min-w-0 flex-1 line-clamp-3 leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                                {task.worktree_merge_error}
                              </span>
                            </div>
                          )}
                          {mergeError && mergeError !== task.worktree_merge_error && (
                            <div
                              role="alert"
                              data-testid="worktree-merge-error"
                              className="flex items-start gap-1.5 rounded bg-red-500/10 border border-red-500/30 px-2 py-1 text-[11px] text-red-300"
                            >
                              <AlertTriangle className="h-3 w-3 text-red-400 shrink-0 mt-0.5" />
                              <span className="min-w-0 flex-1 line-clamp-3 leading-snug whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                                {mergeError}
                              </span>
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {task.rework_feedback &&
                      task.status !== "completed" &&
                      task.status !== "skipped" && (
                        <div className="rounded bg-amber-500/10 border border-amber-500/20 px-2 py-1 text-[11px] text-amber-200 line-clamp-3 leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                          {task.rework_feedback}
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
                            placeholder="Reassign agent…"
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
                );
              })}

              {editable && (
                <form
                  onSubmit={handleAddTask}
                  className="flex items-center gap-1.5 pt-1"
                >
                  <input
                    type="text"
                    placeholder="Add task title..."
                    value={newTaskTitle}
                    onChange={(e) => setNewTaskTitle(e.target.value)}
                    className="flex-1 h-7 px-2 rounded border border-input bg-background text-xs"
                  />
                  <SearchableConfigSelect
                    ariaLabel="New task role"
                    optionName="Role"
                    choices={availableWorkerRoles.map((roleKey) => ({
                      value: roleKey,
                      name: roleKey,
                    }))}
                    value={newTaskRole}
                    variant="compact"
                    triggerClassName="w-auto h-7 px-1.5 text-xs"
                    onChange={setNewTaskRole}
                  />
                  <Button type="submit" size="sm" className="h-7 px-2">
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </form>
              )}
            </>
          )}

          {tab === "outputs" && (
            <div data-testid="drawer-outputs-tab-panel" className="space-y-2.5">
              {runOutputs.length === 0 ? (
                <p className="text-xs text-muted-foreground italic py-4 text-center">
                  {t("workflows:liveRun.outputs.emptyOutputs")}
                </p>
              ) : (
                <WorkflowStructuredOutputsPanel
                  items={runOutputs}
                  maxVisible={50}
                  onInspectTask={(taskId) => setInspectedTaskId(taskId)}
                  onOpenWorkspaceFile={onOpenWorkspaceFile}
                />
              )}
            </div>
          )}

          {tab === "feed" && (
            <div className="space-y-2">
              {notes.length === 0 ? (
                <div className="flex flex-col items-center gap-2 text-center py-8 text-muted-foreground">
                  <MessageSquare className="h-5 w-5 opacity-40" />
                  <p className="text-xs font-medium text-foreground/80">
                    No handoff notes yet
                  </p>
                  <p className="text-[11px] max-w-[230px]">
                    Steering notes, handoffs, and rework requests will stream
                    here as the team works.
                  </p>
                </div>
              ) : (
                notes.map((n) => {
                  const roleMeta = getRoleVisualMeta(n.author_role);
                  const { badges, files } = extractHandoffHighlights(n.content);
                  const preview = formatFeedNotePreview(n.content);
                  const isRework = n.kind === "rework_request";
                  const kindMeta = getNoteKindMeta(n.kind);
                  const reworkInfo = isRework
                    ? parseReworkSummary(n.content)
                    : null;

                  return (
                    <div
                      key={n.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setInspectedNoteId(n.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setInspectedNoteId(n.id);
                        }
                      }}
                      className={cn(
                        "rounded-lg border transition-colors cursor-pointer p-2.5 space-y-1.5",
                        isRework
                          ? "border-amber-500/40 bg-amber-500/10 hover:border-amber-400/70 hover:bg-amber-500/15"
                          : "border-border/70 bg-card/40 hover:border-primary/40 hover:bg-card/70",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            aria-hidden="true"
                            className={cn(
                              "h-2 w-2 rounded-full shrink-0",
                              roleMeta.dotColorClass,
                            )}
                          />
                          <span className="font-semibold text-foreground truncate">
                            {n.author_label}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {reworkInfo && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-mono">
                              {reworkInfo.fromKey === reworkInfo.toKey
                                ? reworkInfo.toKey
                                : `${reworkInfo.fromKey} → ${reworkInfo.toKey}`}
                              {reworkInfo.retryLabel
                                ? ` · ${reworkInfo.retryLabel}`
                                : ""}
                            </span>
                          )}
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 uppercase px-1.5 py-0.5 rounded shrink-0",
                              kindMeta.badgeClass,
                            )}
                          >
                            {isRework && <RotateCcw className="h-2.5 w-2.5" />}
                            {kindMeta.label}
                          </span>
                        </div>
                      </div>

                      {(badges.length > 0 || files.length > 0) && (
                        <div className="flex flex-wrap gap-1">
                          {badges.map((b) => (
                            <span
                              key={b}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[10px] font-medium"
                            >
                              <CheckCircle2 className="h-2.5 w-2.5" />
                              {b}
                            </span>
                          ))}
                          {files.map((f) => (
                            <span
                              key={f}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted/70 border border-border/60 font-mono text-[10px] text-foreground"
                            >
                              <FileCode2 className="h-2.5 w-2.5 text-muted-foreground" />
                              {f}
                            </span>
                          ))}
                        </div>
                      )}

                      <p className="text-[11px] text-muted-foreground leading-relaxed line-clamp-3">
                        {preview}
                      </p>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      )}
      {tab === "feed" && hideNoteInput && (
        <div className="shrink-0 px-3 py-2 border-t border-border bg-card/40 text-[11px] text-muted-foreground">
          Team is active — send steering instructions from the chat composer.
        </div>
      )}

      {tab === "feed" && !hideNoteInput && (
        <form
          onSubmit={handleSendNote}
          className="p-2.5 border-t border-border flex items-center gap-1.5"
        >
          <MessageSquare className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <input
            type="text"
            placeholder="Post steering note to team..."
            value={noteInput}
            onChange={(e) => setNoteInput(e.target.value)}
            className="flex-1 h-7 px-2 rounded border border-input bg-background text-xs"
          />
          <Button type="submit" size="sm" className="h-7 px-2.5 text-[11px]">
            Send
          </Button>
        </form>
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
          onUpdateTask={onUpdateTask}
          onRetryTask={onRetryTask}
          onMergeWorktree={triggerMerge}
          mergingTaskIds={effectiveMergingTaskIds}
          mergeErrorsByTaskId={effectiveMergeErrorsByTaskId}
          onClose={() => setInspectedTaskId(null)}
          onOpenWorkerSession={onOpenWorkerSession}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          onViewOutput={(taskId) => {
            setSelectedWorkerTaskId(taskId);
            changeTab("workers");
            setInspectedTaskId(null);
          }}
        />
      )}
      {inspectedNote && (
        <TeamworkNoteModal
          note={inspectedNote}
          linkedTask={inspectedNoteTask}
          onClose={() => setInspectedNoteId(null)}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          onInspectTask={(taskId) => {
            setInspectedNoteId(null);
            setInspectedTaskId(taskId);
          }}
          onViewWorkerOutput={(taskId) => {
            setSelectedWorkerTaskId(taskId);
            changeTab("workers");
            setInspectedNoteId(null);
          }}
        />
      )}
    </aside>
  );
}
