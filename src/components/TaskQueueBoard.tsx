import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  CircleDot,
  Compass,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitMerge,
  GitPullRequest,
  ListTodo,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  SlidersHorizontal,
  Trash2,
  Users,
  X,
  XCircle,
} from "lucide-react";
import {
  approveQueuedTask,
  cancelQueuedTask,
  createQueuedTask,
  deleteQueuedTask,
  getProjectTaskQueueConfig,
  getQueuedTaskDiff,
  linkQueuedTaskPr,
  listAgentConnections,
  listQueuedTasks,
  listTeamPresets,
  listWorkerNodes,
  processTaskQueueNow,
  retryQueuedTask,
  updateProjectTaskQueueConfig,
  updateQueuedTask,
} from "../api";
import { backendListen } from "../backend";
import type {
  AgentConnection,
  AutomationExecutionMode,
  Project,
  ProjectSourceControl,
  ProjectTaskQueueConfig,
  PullRequestSummary,
  QueuedTask,
  TaskDiffDetail,
  TaskDiffSummary,
  TeamPreset,
  WorkerNode,
} from "../types";
import SearchableConfigSelect from "./SearchableConfigSelect";
import OriginPlatformBadge, { getOriginPlatform } from "./OriginPlatformBadge";
import {
  TaskQueueHelpBanner,
  TaskQueueHelpButton,
  useTaskQueueHelpState,
} from "./TaskQueueHelpGuide";
import { CreatePullRequestModal } from "./sourceControl/prUi";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { cn } from "../lib/utils";
import { openExternalUrl } from "../utils/openExternalUrl";
import {
  buildTaskPlanPrefill,
  type CaptainPlanPrefill,
} from "../utils/plannerHandoff";

interface TaskQueueBoardProps {
  project: Project;
  sourceControl: ProjectSourceControl | null;
  onOpenSession?: (sessionId: string) => void;
  onOpenPullRequestTab?: (pr: PullRequestSummary, repoPath?: string) => void;
  onSendToPlanner?: (prefill: CaptainPlanPrefill) => void | Promise<void>;
}

const PRIORITY_OPTIONS = [
  { value: "2", name: "Urgent" },
  { value: "1", name: "High" },
  { value: "0", name: "Normal" },
  { value: "-1", name: "Low" },
];

const CONCURRENCY_OPTIONS = Array.from({ length: 8 }, (_, idx) => ({
  value: String(idx + 1),
  name: `${idx + 1} concurrent ${idx === 0 ? "task" : "tasks"}`,
}));

const RETRY_OPTIONS = [
  { value: "0", name: "No automatic retries" },
  { value: "1", name: "1 retry" },
  { value: "2", name: "2 retries" },
  { value: "3", name: "3 retries" },
];

function priorityBadge(priority: number): { label: string; className: string } {
  if (priority >= 2) {
    return {
      label: "Urgent",
      className: "border-destructive/40 bg-destructive/10 text-destructive",
    };
  }
  if (priority === 1) {
    return {
      label: "High",
      className: "border-amber-500/40 bg-amber-500/10 text-amber-500",
    };
  }
  if (priority < 0) {
    return {
      label: "Low",
      className: "border-border bg-muted/50 text-muted-foreground",
    };
  }
  return {
    label: "Normal",
    className: "border-border bg-muted/40 text-muted-foreground",
  };
}

function parseDiffSummary(raw?: string | null): TaskDiffSummary | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TaskDiffSummary;
  } catch {
    return null;
  }
}

function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function TaskQueueBoard({
  project,
  sourceControl,
  onOpenSession,
  onOpenPullRequestTab,
  onSendToPlanner,
}: TaskQueueBoardProps) {
  const [tasks, setTasks] = useState<QueuedTask[]>([]);
  const [config, setConfig] = useState<ProjectTaskQueueConfig | null>(null);
  const [agents, setAgents] = useState<AgentConnection[]>([]);
  const [presets, setPresets] = useState<TeamPreset[]>([]);
  const [workerNodes, setWorkerNodes] = useState<WorkerNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyTaskIds, setBusyTaskIds] = useState<Record<string, boolean>>({});

  // Create / Edit Task modal
  const [isTaskModalOpen, setIsTaskModalOpen] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [priority, setPriority] = useState("0");
  const [executionMode, setExecutionMode] = useState<AutomationExecutionMode>("prompt");
  const [agentConnectionId, setAgentConnectionId] = useState("");
  const [teamPresetId, setTeamPresetId] = useState("");
  const [targetNodeId, setTargetNodeId] = useState("");
  const [useWorktree, setUseWorktree] = useState(true);
  const [maxRetries, setMaxRetries] = useState("1");
  const [savingTask, setSavingTask] = useState(false);
  const [taskModalError, setTaskModalError] = useState<string | null>(null);

  // Queue Settings modal
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [cfgConcurrency, setCfgConcurrency] = useState("1");
  const [cfgAutoStart, setCfgAutoStart] = useState(true);
  const [cfgAgentId, setCfgAgentId] = useState("");
  const [cfgPresetId, setCfgPresetId] = useState("");
  const [cfgNodeId, setCfgNodeId] = useState("");
  const [cfgUseWorktree, setCfgUseWorktree] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const queueHelp = useTaskQueueHelpState(false);

  // Diff Review modal
  const [reviewTask, setReviewTask] = useState<QueuedTask | null>(null);
  const [diffDetail, setDiffDetail] = useState<TaskDiffDetail | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);

  // Create PR modal for a task
  const [prModalTask, setPrModalTask] = useState<QueuedTask | null>(null);
  const isMountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [taskList, queueCfg, conns, teamPresets, nodes] = await Promise.all([
        listQueuedTasks(project.id),
        getProjectTaskQueueConfig(project.id),
        listAgentConnections().catch(() => [] as AgentConnection[]),
        listTeamPresets(project.id).catch(() => [] as TeamPreset[]),
        listWorkerNodes().catch(() => [] as WorkerNode[]),
      ]);
      if (!isMountedRef.current || seq !== loadSeqRef.current) return;
      setTasks(taskList);
      setReviewTask((prev) => {
        if (!prev) return null;
        const latest = taskList.find((t) => t.id === prev.id);
        if (!latest || latest.status !== "needs_review") return null;
        return latest;
      });
      setConfig(queueCfg);
      setAgents(conns);
      setPresets(teamPresets);
      setWorkerNodes(nodes);
    } catch (err) {
      if (!isMountedRef.current || seq !== loadSeqRef.current) return;
      setError(String(err));
    } finally {
      if (isMountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [project.id]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRefresh = () => {
      if (!active) return;
      if (refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (active) void loadAll();
      }, 25);
    };

    const register = (promise?: Promise<() => void>) => {
      if (!promise) return;
      void promise
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    };

    if (typeof backendListen === "function") {
      register(
        backendListen<{ projectId?: string }>("task-queue-updated", (event) => {
          if (!event.payload?.projectId || event.payload.projectId === project.id) {
            scheduleRefresh();
          }
        }),
      );
      register(
        backendListen("ws-reconnected", () => {
          scheduleRefresh();
        }),
      );
    }

    return () => {
      active = false;
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }, [loadAll, project.id]);

  const columns = useMemo(() => {
    const queued: QueuedTask[] = [];
    const running: QueuedTask[] = [];
    const needsReview: QueuedTask[] = [];
    const completed: QueuedTask[] = [];
    for (const t of tasks) {
      if (t.status === "queued") queued.push(t);
      else if (t.status === "running") running.push(t);
      else if (t.status === "needs_review") needsReview.push(t);
      else completed.push(t);
    }
    return { queued, running, needsReview, completed };
  }, [tasks]);

  const openNewTaskModal = () => {
    setEditingTaskId(null);
    setTitle("");
    setDescription("");
    setPrompt("");
    setPriority("0");
    setExecutionMode("prompt");
    setAgentConnectionId(config?.defaultAgentConnectionId || "");
    setTeamPresetId(config?.defaultTeamPresetId || "");
    setTargetNodeId(config?.defaultTargetNodeId || "");
    setUseWorktree(config?.defaultUseWorktree ?? true);
    setMaxRetries("1");
    setTaskModalError(null);
    setIsTaskModalOpen(true);
  };

  const openEditTaskModal = (task: QueuedTask) => {
    setEditingTaskId(task.id);
    setTitle(task.title);
    setDescription(task.description || "");
    setPrompt(task.prompt);
    setPriority(String(task.priority));
    setExecutionMode(task.executionMode === "teamwork" ? "teamwork" : "prompt");
    setAgentConnectionId(task.agentConnectionId || "");
    setTeamPresetId(task.teamPresetId || "");
    setTargetNodeId(task.targetNodeId || "");
    setUseWorktree(task.useWorktree);
    setMaxRetries(String(task.maxRetries));
    setTaskModalError(null);
    setIsTaskModalOpen(true);
  };

  const openSettingsModal = () => {
    setCfgConcurrency(String(config?.maxConcurrency ?? 1));
    setCfgAutoStart(config?.autoStart ?? true);
    setCfgAgentId(config?.defaultAgentConnectionId || "");
    setCfgPresetId(config?.defaultTeamPresetId || "");
    setCfgNodeId(config?.defaultTargetNodeId || "");
    setCfgUseWorktree(config?.defaultUseWorktree ?? true);
    setIsSettingsOpen(true);
  };

  const handleSaveTask = async () => {
    if (!title.trim()) {
      setTaskModalError("Please enter a task title.");
      return;
    }
    if (!prompt.trim()) {
      setTaskModalError("Please enter task instructions/prompt.");
      return;
    }
    setSavingTask(true);
    setTaskModalError(null);
    try {
      if (editingTaskId) {
        await updateQueuedTask(editingTaskId, {
          title: title.trim(),
          description: description.trim(),
          prompt: prompt.trim(),
          priority: Number.parseInt(priority, 10) || 0,
          executionMode,
          agentConnectionId: agentConnectionId || null,
          teamPresetId: teamPresetId || null,
          targetNodeId: targetNodeId || null,
          useWorktree,
          maxRetries: Number.parseInt(maxRetries, 10) || 1,
        });
      } else {
        await createQueuedTask({
          projectId: project.id,
          title: title.trim(),
          description: description.trim(),
          prompt: prompt.trim(),
          priority: Number.parseInt(priority, 10) || 0,
          executionMode,
          agentConnectionId: agentConnectionId || null,
          teamPresetId: teamPresetId || null,
          targetNodeId: targetNodeId || null,
          useWorktree,
          maxRetries: Number.parseInt(maxRetries, 10) || 1,
        });
      }
      setIsTaskModalOpen(false);
      await loadAll();
    } catch (err) {
      setTaskModalError(String(err));
    } finally {
      setSavingTask(false);
    }
  };

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const updated = await updateProjectTaskQueueConfig(project.id, {
        maxConcurrency: Number.parseInt(cfgConcurrency, 10) || 1,
        autoStart: cfgAutoStart,
        defaultAgentConnectionId: cfgAgentId || null,
        defaultTeamPresetId: cfgPresetId || null,
        defaultTargetNodeId: cfgNodeId || null,
        defaultUseWorktree: cfgUseWorktree,
      });
      setConfig(updated);
      setIsSettingsOpen(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleToggleAutoStart = async () => {
    if (!config) return;
    try {
      const updated = await updateProjectTaskQueueConfig(project.id, {
        autoStart: !config.autoStart,
      });
      setConfig(updated);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleProcessNow = async () => {
    setProcessing(true);
    setError(null);
    try {
      await processTaskQueueNow(project.id);
      await loadAll();
    } catch (err) {
      setError(String(err));
    } finally {
      setProcessing(false);
    }
  };

  const withTaskBusy = async (taskId: string, fn: () => Promise<void>) => {
    setBusyTaskIds((prev) => ({ ...prev, [taskId]: true }));
    setError(null);
    try {
      await fn();
      await loadAll();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusyTaskIds((prev) => ({ ...prev, [taskId]: false }));
    }
  };

  const openDiffReview = async (task: QueuedTask) => {
    setReviewTask(task);
    setLoadingDiff(true);
    setReviewError(null);
    setDiffDetail(null);
    setSelectedDiffFile(null);
    try {
      const detail = await getQueuedTaskDiff(task.id);
      setDiffDetail(detail);
      setSelectedDiffFile(detail.files[0]?.path ?? null);
    } catch (err) {
      setReviewError(String(err));
    } finally {
      setLoadingDiff(false);
    }
  };

  const handleApproveTask = async (task: QueuedTask, mergeWorktree: boolean) => {
    setApproving(true);
    setReviewError(null);
    try {
      await approveQueuedTask(task.id, mergeWorktree);
      setReviewTask(null);
      await loadAll();
    } catch (err) {
      setReviewError(String(err));
    } finally {
      setApproving(false);
    }
  };

  const agentOptions = useMemo(
    () => [
      { value: "", name: "Project Default Agent" },
      ...agents.map((a) => ({ value: a.id, name: a.name })),
    ],
    [agents],
  );

  const presetOptions = useMemo(
    () => [
      { value: "", name: "Auto-select Teamwork roles" },
      ...presets.map((p) => ({
        value: p.id,
        name: p.name,
        description: p.description || undefined,
      })),
    ],
    [presets],
  );

  const workerOptions = useMemo(
    () => [
      { value: "", name: "Local (this machine)" },
      ...workerNodes
        .filter((n) => n.enabled)
        .map((n) => ({
          value: n.id,
          name: n.name,
          description: `${n.kind} · ${n.url || "local"}`,
        })),
    ],
    [workerNodes],
  );

  const workspaceOptions = useMemo(
    () => [
      { value: "worktree", name: "Isolated git worktree (new branch)" },
      { value: "current", name: "Current branch (working directory)" },
    ],
    [],
  );

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const presetMap = useMemo(() => new Map(presets.map((p) => [p.id, p])), [presets]);
  const nodeMap = useMemo(() => new Map(workerNodes.map((n) => [n.id, n])), [workerNodes]);

  const renderTaskCard = (task: QueuedTask) => {
    const busy = Boolean(busyTaskIds[task.id]);
    const prio = priorityBadge(task.priority);
    const agent = task.agentConnectionId ? agentMap.get(task.agentConnectionId) : null;
    const preset = task.teamPresetId ? presetMap.get(task.teamPresetId) : null;
    const node = task.targetNodeId ? nodeMap.get(task.targetNodeId) : null;
    const diffSummary = parseDiffSummary(task.diffSummaryJson);

    return (
      <div
        key={task.id}
        data-task-id={task.id}
        className="rounded-lg border border-border bg-card p-3 space-y-2 shadow-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 mb-1">
              <Badge variant="outline" className={cn("text-[10px] px-1.5 py-0", prio.className)}>
                {prio.label}
              </Badge>
              {getOriginPlatform(task) && (
                <OriginPlatformBadge
                  platform={getOriginPlatform(task)}
                  compact
                  testId={`task-origin-badge-${task.id}`}
                />
              )}
              {task.sourceIssueKey && (
                <Badge
                  variant="outline"
                  className="text-[10px] px-1.5 py-0 border-violet-500/35 bg-violet-500/10 text-violet-500"
                >
                  <CircleDot className="h-2.5 w-2.5 mr-1" />
                  {task.sourceIssueKey}
                </Badge>
              )}
              {task.status === "failed" && (
                <Badge
                  variant="outline"
                  className="text-[10px] px-1.5 py-0 border-destructive/40 bg-destructive/10 text-destructive"
                >
                  Failed
                </Badge>
              )}
              {task.status === "cancelled" && (
                <Badge
                  variant="outline"
                  className="text-[10px] px-1.5 py-0 border-muted-foreground/30 bg-muted text-muted-foreground"
                >
                  Cancelled
                </Badge>
              )}
              {task.status === "done" && (
                <Badge
                  variant="outline"
                  className="text-[10px] px-1.5 py-0 border-emerald-500/35 bg-emerald-500/10 text-emerald-500"
                >
                  Done
                </Badge>
              )}
            </div>
            <h5 className="text-xs font-semibold text-foreground leading-snug break-words">
              {task.title}
            </h5>
          </div>
          {task.status === "running" && (
            <Loader2 className="h-3.5 w-3.5 text-sky-500 animate-spin shrink-0 mt-0.5" />
          )}
        </div>

        {task.description && (
          <p className="text-[11px] text-muted-foreground line-clamp-2">{task.description}</p>
        )}

        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
          {task.executionMode === "teamwork" ? (
            <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
              <Users className="h-2.5 w-2.5" />
              {preset ? preset.name : "Teamwork"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
              <Bot className="h-2.5 w-2.5" />
              {agent ? agent.name : "Default Agent"}
            </span>
          )}
          {node && (
            <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5">
              <Server className="h-2.5 w-2.5" />
              {node.name}
            </span>
          )}
          {task.worktreeBranch && (
            <span
              className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono truncate max-w-[175px]"
              title={task.worktreeBranch}
            >
              <GitBranch className="h-2.5 w-2.5 shrink-0" />
              {task.worktreeBranch}
            </span>
          )}
          {diffSummary && diffSummary.filesChanged > 0 && (
            <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono">
              {diffSummary.filesChanged}f{" "}
              <span className="text-emerald-500">+{diffSummary.insertions}</span>{" "}
              <span className="text-destructive">-{diffSummary.deletions}</span>
            </span>
          )}
          {task.attemptCount > 0 && (
            <span className="text-[10px] text-muted-foreground">
              Attempt {task.attemptCount}
            </span>
          )}
        </div>

        {task.resultSummary && (
          <p className="text-[11px] text-foreground/85 bg-muted/40 rounded px-2 py-1.5 line-clamp-2">
            {task.resultSummary}
          </p>
        )}

        {task.error && (
          <p className="text-[11px] text-destructive bg-destructive/10 rounded px-2 py-1.5 line-clamp-2">
            {task.error}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-border/60">
          <div className="flex flex-wrap items-center gap-1">
            {task.status === "queued" && (
              <>
                {onSendToPlanner && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`task-send-to-planner-${task.id}`}
                    aria-label="Send to Planner"
                    title="Send to Planner"
                    className="h-6 px-1.5 sm:px-2 text-[11px]"
                    onClick={() =>
                      void onSendToPlanner(
                        buildTaskPlanPrefill({
                          projectId: project.id,
                          task,
                          projectName: project.name,
                        }),
                      )
                    }
                  >
                    <Compass className="h-3 w-3 sm:mr-1 shrink-0" />
                    <span className="hidden sm:inline">Send to Planner</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => openEditTaskModal(task)}
                >
                  <Pencil className="h-3 w-3 mr-1" />
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                  disabled={busy}
                  onClick={() =>
                    void withTaskBusy(task.id, async () => {
                      await cancelQueuedTask(task.id);
                    })
                  }
                >
                  <XCircle className="h-3 w-3 mr-1" />
                  Cancel
                </Button>
              </>
            )}

            {task.status === "running" && (
              <>
                {task.sessionId && onOpenSession && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => onOpenSession(task.sessionId!)}
                  >
                    <ExternalLink className="h-3 w-3 mr-1" />
                    Session
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px] text-destructive"
                  disabled={busy}
                  onClick={() =>
                    void withTaskBusy(task.id, async () => {
                      await cancelQueuedTask(task.id);
                    })
                  }
                >
                  <XCircle className="h-3 w-3 mr-1" />
                  Cancel
                </Button>
              </>
            )}

            {task.status === "needs_review" && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => void openDiffReview(task)}
                >
                  <FileDiff className="h-3 w-3 mr-1" />
                  Review Diff
                </Button>
                {sourceControl && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => setPrModalTask(task)}
                  >
                    <GitPullRequest className="h-3 w-3 mr-1" />
                    PR
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  disabled={busy}
                  onClick={() =>
                    void withTaskBusy(task.id, async () => {
                      await approveQueuedTask(task.id, false);
                    })
                  }
                >
                  <Check className="h-3 w-3 mr-1" />
                  Approve
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                  disabled={busy}
                  title="Dismiss task"
                  aria-label={`Dismiss ${task.title}`}
                  onClick={() =>
                    void withTaskBusy(task.id, async () => {
                      await cancelQueuedTask(task.id);
                    })
                  }
                >
                  <XCircle className="h-3 w-3 mr-1" />
                  Dismiss
                </Button>
              </>
            )}

            {(task.status === "done" ||
              task.status === "failed" ||
              task.status === "cancelled") && (
              <>
                {task.sessionId && onOpenSession && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => onOpenSession(task.sessionId!)}
                  >
                    <ExternalLink className="h-3 w-3 mr-1" />
                    Session
                  </Button>
                )}
                {task.prUrl && (
                  <a
                    href={task.prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openExternalUrl(task.prUrl!);
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-border px-2 h-6 text-[11px] text-primary hover:bg-muted/60 cursor-pointer"
                  >
                    <GitPullRequest className="h-3 w-3" />
                    View PR
                  </a>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  disabled={busy}
                  onClick={() =>
                    void withTaskBusy(task.id, async () => {
                      await retryQueuedTask(task.id);
                    })
                  }
                >
                  <RotateCcw className="h-3 w-3 mr-1" />
                  Retry
                </Button>
              </>
            )}
          </div>

          {task.status !== "running" && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-muted-foreground hover:text-destructive"
              disabled={busy}
              aria-label={`Delete ${task.title}`}
              onClick={() =>
                void withTaskBusy(task.id, async () => {
                  await deleteQueuedTask(task.id);
                })
              }
            >
              <Trash2 className="h-3 w-3" />
            </Button>
          )}
        </div>

        {(task.completedAt || task.startedAt) && (
          <div className="text-[10px] text-muted-foreground/80">
            {task.completedAt
              ? `Finished ${formatShortTime(task.completedAt)}`
              : `Started ${formatShortTime(task.startedAt)}`}
          </div>
        )}
      </div>
    );
  };

  const activeDiffFile = useMemo(
    () => diffDetail?.files.find((f) => f.path === selectedDiffFile) ?? diffDetail?.files[0] ?? null,
    [diffDetail, selectedDiffFile],
  );

  return (
    <div className="space-y-4">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 md:gap-3 rounded-xl border border-border bg-card/60 px-3 py-2 md:px-4 md:py-3">
        <div className="space-y-0.5 min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 md:gap-2">
            <ListTodo className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">Unattended Task Queue</h3>
            <Badge
              variant="outline"
              title={
                config?.autoStart
                  ? "Auto-run is active: queued tasks are claimed automatically while this project is active."
                  : "Auto-run is paused: queued tasks wait until you click Resume Queue or Run Next."
              }
              className={cn(
                "text-[10px] px-1.5 py-0",
                config?.autoStart
                  ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-500"
                  : "border-amber-500/35 bg-amber-500/10 text-amber-500",
              )}
            >
              {config?.autoStart ? "Auto-Run Active" : "Paused"}
            </Badge>
            <Badge
              variant="outline"
              title="Maximum number of queued tasks that can run in parallel for this project (configure in Queue Settings)."
              className="text-[10px] px-1.5 py-0"
            >
              Max Concurrency: {config?.maxConcurrency ?? 1}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {columns.queued.length} queued · {columns.running.length} running ·{" "}
            {columns.needsReview.length} needs review · {columns.completed.length} finished
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            title={
              config?.autoStart
                ? "Stop automatically claiming new queued tasks (running tasks finish cleanly)"
                : "Resume automatically claiming queued tasks for this project"
            }
            onClick={() => void handleToggleAutoStart()}
            disabled={!config}
          >
            {config?.autoStart ? (
              <>
                <Pause className="h-3.5 w-3.5 mr-1.5" />
                Pause Queue
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5 mr-1.5" />
                Resume Queue
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            title="Manually claim and run the next queued task now (even if Auto-Run is paused)"
            onClick={() => void handleProcessNow()}
            disabled={processing || columns.queued.length === 0}
          >
            {processing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
            ) : (
              <Play className="h-3.5 w-3.5 mr-1.5" />
            )}
            Run Next
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            title="Configure max concurrency, default agent, Teamwork preset, Remote Worker, and worktree defaults"
            onClick={openSettingsModal}
          >
            <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" />
            Queue Settings
          </Button>
          <TaskQueueHelpButton
            open={queueHelp.open}
            onToggle={queueHelp.toggle}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="h-8 w-8"
            onClick={() => void loadAll()}
            aria-label="Refresh task queue"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
          <Button type="button" size="sm" onClick={openNewTaskModal}>
            <Plus className="h-3.5 w-3.5 mr-1.5" />
            Add Task
          </Button>
        </div>
      </div>

      <TaskQueueHelpBanner
        open={queueHelp.open}
        onDismiss={queueHelp.dismiss}
      />

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span className="flex-1">{error}</span>
        </div>
      )}

      {/* 4-Column Task Board */}
      <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-4 gap-3 items-start">
        {(
          [
            {
              key: "queued",
              title: "Queued",
              items: columns.queued,
              empty: "No queued tasks. Add a task manually or queue one from Issues.",
              accent: "bg-muted-foreground",
            },
            {
              key: "running",
              title: "Running",
              items: columns.running,
              empty: "No tasks currently executing.",
              accent: "bg-sky-500",
            },
            {
              key: "needs_review",
              title: "Needs Review",
              items: columns.needsReview,
              empty: "Completed tasks awaiting diff review or PR creation appear here.",
              accent: "bg-amber-500",
            },
            {
              key: "completed",
              title: "Done / Failed",
              items: columns.completed,
              empty: "Approved, failed, or cancelled tasks appear here.",
              accent: "bg-emerald-500",
            },
          ] as const
        ).map((col) => (
          <div
            key={col.key}
            data-column={col.key}
            className="rounded-xl border border-border bg-muted/25 p-3 space-y-2.5 min-h-[260px]"
          >
            <div className="flex items-center justify-between px-0.5">
              <div className="flex items-center gap-2">
                <span className={cn("h-2 w-2 rounded-full", col.accent)} />
                <h4 className="text-xs font-semibold uppercase tracking-wide text-foreground">
                  {col.title}
                </h4>
              </div>
              <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                {col.items.length}
              </Badge>
            </div>

            {col.items.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border/80 bg-background/40 p-4 text-center text-[11px] text-muted-foreground">
                {col.empty}
              </div>
            ) : (
              <div className="space-y-2">{col.items.map(renderTaskCard)}</div>
            )}
          </div>
        ))}
      </div>

      {/* Create / Edit Task Modal (portaled at z-[60]) */}
      {isTaskModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setIsTaskModalOpen(false);
            }}
          >
            <div className="w-full max-w-xl max-h-[88vh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                <div>
                  <h4 className="text-sm font-semibold text-foreground">
                    {editingTaskId ? "Edit Queued Task" : "Queue New Unattended Task"}
                  </h4>
                  <p className="text-xs text-muted-foreground">
                    Executes in an isolated git worktree or Remote Worker for {project.name}.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => setIsTaskModalOpen(false)}
                  aria-label="Close task modal"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5">
                {taskModalError && (
                  <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {taskModalError}
                  </div>
                )}

                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">Title *</label>
                  <Input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Add pagination to audit log endpoint"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">Short Description</label>
                  <Input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Optional card summary"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">
                    Instructions / Prompt *
                  </label>
                  <Textarea
                    rows={5}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Describe the implementation, acceptance criteria, and tests to run..."
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">Priority</label>
                    <SearchableConfigSelect
                      value={priority}
                      choices={PRIORITY_OPTIONS}
                      optionName="Priority"
                      onChange={setPriority}
                      ariaLabel="Task priority"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">Execution Mode</label>
                    <SearchableConfigSelect
                      value={executionMode}
                      choices={[
                        { value: "prompt", name: "Single Agent Prompt" },
                        { value: "teamwork", name: "Teamwork Mission Preset" },
                      ]}
                      optionName="Execution Mode"
                      onChange={(v) =>
                        setExecutionMode(v === "teamwork" ? "teamwork" : "prompt")
                      }
                      ariaLabel="Task execution mode"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {executionMode === "prompt" ? (
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">Agent</label>
                      <SearchableConfigSelect
                        value={agentConnectionId}
                        choices={agentOptions}
                        optionName="Agent"
                        onChange={setAgentConnectionId}
                        ariaLabel="Task agent"
                      />
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        Teamwork Preset
                      </label>
                      <SearchableConfigSelect
                        value={teamPresetId}
                        choices={presetOptions}
                        optionName="Teamwork Preset"
                        onChange={setTeamPresetId}
                        ariaLabel="Task teamwork preset"
                      />
                    </div>
                  )}

                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">
                      Execution Target
                    </label>
                    <SearchableConfigSelect
                      value={targetNodeId}
                      choices={workerOptions}
                      optionName="Execution Target"
                      onChange={setTargetNodeId}
                      ariaLabel="Task worker target"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">Workspace</label>
                    <SearchableConfigSelect
                      value={useWorktree ? "worktree" : "current"}
                      choices={workspaceOptions}
                      optionName="Workspace"
                      onChange={(v) => setUseWorktree(v !== "current")}
                      ariaLabel="Task workspace"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">Max Retries</label>
                    <SearchableConfigSelect
                      value={maxRetries}
                      choices={RETRY_OPTIONS}
                      optionName="Max Retries"
                      onChange={setMaxRetries}
                      ariaLabel="Max retries"
                    />
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setIsTaskModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={savingTask}
                  onClick={() => void handleSaveTask()}
                >
                  {savingTask && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
                  {editingTaskId ? "Save Task" : "Queue Task"}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Queue Settings Modal (portaled at z-[60]) */}
      {isSettingsOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setIsSettingsOpen(false);
            }}
          >
            <div className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                <div>
                  <h4 className="text-sm font-semibold text-foreground">Task Queue Settings</h4>
                  <p className="text-xs text-muted-foreground">
                    Configure concurrency and defaults for {project.name}.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => setIsSettingsOpen(false)}
                  aria-label="Close queue settings"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="p-5 space-y-3.5">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">Max Concurrency</label>
                  <SearchableConfigSelect
                    value={cfgConcurrency}
                    choices={CONCURRENCY_OPTIONS}
                    optionName="Max Concurrency"
                    onChange={setCfgConcurrency}
                    ariaLabel="Max concurrency"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">Default Agent</label>
                  <SearchableConfigSelect
                    value={cfgAgentId}
                    choices={agentOptions}
                    optionName="Default Agent"
                    onChange={setCfgAgentId}
                    ariaLabel="Default queue agent"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">
                    Default Teamwork Preset
                  </label>
                  <SearchableConfigSelect
                    value={cfgPresetId}
                    choices={presetOptions}
                    optionName="Default Teamwork Preset"
                    onChange={setCfgPresetId}
                    ariaLabel="Default teamwork preset"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">
                    Default Execution Target
                  </label>
                  <SearchableConfigSelect
                    value={cfgNodeId}
                    choices={workerOptions}
                    optionName="Default Execution Target"
                    onChange={setCfgNodeId}
                    ariaLabel="Default worker node"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground">
                    Default Workspace
                  </label>
                  <SearchableConfigSelect
                    value={cfgUseWorktree ? "worktree" : "current"}
                    choices={workspaceOptions}
                    optionName="Default Workspace"
                    onChange={(v) => setCfgUseWorktree(v !== "current")}
                    ariaLabel="Default workspace"
                  />
                </div>
                <div className="flex flex-col gap-2 pt-1 text-xs text-foreground">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cfgAutoStart}
                      onChange={(e) => setCfgAutoStart(e.target.checked)}
                    />
                    Automatically claim and run queued tasks
                  </label>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setIsSettingsOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                >
                  {savingConfig && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />}
                  Save Settings
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Task Diff Review Modal (portaled at z-[60]) */}
      {reviewTask &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setReviewTask(null);
            }}
          >
            <div className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-xl border border-border bg-background shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                <div className="min-w-0">
                  <h4 className="text-sm font-semibold text-foreground truncate">
                    Review Changes — {reviewTask.title}
                  </h4>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground mt-0.5">
                    {reviewTask.worktreeBranch && (
                      <span className="inline-flex items-center gap-1 font-mono">
                        <GitBranch className="h-3 w-3" />
                        {reviewTask.worktreeBranch}
                      </span>
                    )}
                    {diffDetail && (
                      <span>
                        {diffDetail.summary.filesChanged} files ·{" "}
                        <span className="text-emerald-500">
                          +{diffDetail.summary.insertions}
                        </span>{" "}
                        <span className="text-destructive">
                          -{diffDetail.summary.deletions}
                        </span>
                      </span>
                    )}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => setReviewTask(null)}
                  aria-label="Close diff review"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              {reviewError && (
                <div className="mx-5 mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {reviewError}
                </div>
              )}

              <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
                {loadingDiff ? (
                  <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground gap-2 py-12">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Loading worktree diff…
                  </div>
                ) : !diffDetail || diffDetail.files.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-center p-8 text-xs text-muted-foreground space-y-2">
                    <CheckCircle2 className="h-7 w-7 text-muted-foreground/60" />
                    <p className="font-medium text-foreground">No uncommitted file changes found</p>
                    <p>
                      {reviewTask.resultSummary ||
                        "You can still open the task session, approve the task, or create a PR."}
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="w-full md:w-64 border-b md:border-b-0 md:border-r border-border overflow-y-auto p-2 space-y-1 bg-muted/20">
                      {diffDetail.files.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          onClick={() => setSelectedDiffFile(f.path)}
                          className={cn(
                            "w-full text-left rounded-md px-2.5 py-2 text-xs transition-colors",
                            activeDiffFile?.path === f.path
                              ? "bg-primary/15 text-primary font-medium"
                              : "hover:bg-muted/60 text-foreground",
                          )}
                        >
                          <div className="truncate font-mono text-[11px]">{f.path}</div>
                          <div className="flex items-center justify-between text-[10px] text-muted-foreground mt-0.5">
                            <span className="capitalize">{f.status}</span>
                            <span>
                              <span className="text-emerald-500">+{f.insertions}</span>{" "}
                              <span className="text-destructive">-{f.deletions}</span>
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                    <div className="flex-1 overflow-auto p-3 font-mono text-[11px] leading-relaxed bg-background">
                      {activeDiffFile?.patch ? (
                        activeDiffFile.patch.split("\n").map((line, i) => (
                          <div
                            key={i}
                            className={cn(
                              "px-2 whitespace-pre",
                              line.startsWith("+") && !line.startsWith("+++")
                                ? "bg-emerald-500/12 text-emerald-500"
                                : line.startsWith("-") && !line.startsWith("---")
                                  ? "bg-destructive/12 text-destructive"
                                  : line.startsWith("@@")
                                    ? "bg-sky-500/10 text-sky-500"
                                    : "text-foreground/85",
                            )}
                          >
                            {line || " "}
                          </div>
                        ))
                      ) : (
                        <div className="text-muted-foreground p-4">No patch preview available.</div>
                      )}
                    </div>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
                <div className="flex items-center gap-2">
                  {reviewTask.sessionId && onOpenSession && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const sid = reviewTask.sessionId!;
                        setReviewTask(null);
                        onOpenSession(sid);
                      }}
                    >
                      <ExternalLink className="h-3.5 w-3.5 mr-1.5" />
                      Open Session
                    </Button>
                  )}
                  {sourceControl && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const target = reviewTask;
                        setReviewTask(null);
                        setPrModalTask(target);
                      }}
                    >
                      <GitPullRequest className="h-3.5 w-3.5 mr-1.5" />
                      Create Pull Request
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {reviewTask.worktreeBranch && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={approving}
                      onClick={() => void handleApproveTask(reviewTask, true)}
                    >
                      <GitMerge className="h-3.5 w-3.5 mr-1.5" />
                      Merge Branch &amp; Done
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    disabled={approving}
                    onClick={() => void handleApproveTask(reviewTask, false)}
                  >
                    {approving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                    ) : (
                      <Check className="h-3.5 w-3.5 mr-1.5" />
                    )}
                    Approve &amp; Mark Done
                  </Button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Create Pull Request Modal for a Task */}
      {prModalTask && sourceControl && (
        <CreatePullRequestModal
          projects={[
            {
              id: project.id,
              name: project.name,
              defaultBranch: sourceControl.defaultBranch || "main",
            },
          ]}
          initialProjectId={project.id}
          initialHead={prModalTask.worktreeBranch || ""}
          initialTitle={prModalTask.title}
          initialBody={
            prModalTask.resultSummary ||
            (prModalTask.sourceIssueKey
              ? `Closes ${prModalTask.sourceIssueKey}\n\n${prModalTask.description}`
              : prModalTask.description)
          }
          onClose={() => setPrModalTask(null)}
          onCreated={(_projectId, pr) => {
            const tid = prModalTask.id;
            setPrModalTask(null);
            void linkQueuedTaskPr(tid, pr.url, true)
              .then(() => loadAll())
              .catch(() => {});
            onOpenPullRequestTab?.(pr, sourceControl.repoPath);
          }}
        />
      )}
    </div>
  );
}
