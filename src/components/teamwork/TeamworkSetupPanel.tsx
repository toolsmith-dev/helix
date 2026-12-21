import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Compass,
  Copy,
  Download,
  GripVertical,
  Loader2,
  Minus,
  Plus,
  Save,
  ScanSearch,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Users,
  Workflow,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  ConfigOptionChoice,
  ProjectNodeMapping,
  SessionConfigOption,
  TeamPreset,
  TeamPresetInput,
  TeamRoleConfig,
  TeamWorkflowDefinition,
  TeamWorkflowMode,
  WorkerNode,
  WorkerNodeProbeResult,
} from "../../types";
import {
  generateTeamPreset,
  listProjectNodeMappings,
  probeAgentConfigOptions,
  probeWorkerAgentConfigOptions,
  probeWorkerNode,
} from "../../api";
import { resolveConfigOptionForCommand } from "../../utils/slashCommands";
import { cn } from "../../lib/utils";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import type { TeamworkDraftConfig } from "./TeamworkComposerControl";
import TeamImportModal from "./TeamImportModal";
import TeamWorkflowDesignerModal from "./TeamWorkflowDesignerModal";
import {
  downloadPortableTeamJson,
  exportTeamToPortableJson,
  serializePortableTeam,
} from "./teamExport";

const EMPTY_CONFIG_OPTIONS: SessionConfigOption[] = [];
const EMPTY_WORKER_NODES: WorkerNode[] = [];

const FALLBACK_THINKING_LEVELS: ConfigOptionChoice[] = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];

function parsePresetWorkflow(preset: TeamPreset): {
  workflowMode: TeamWorkflowMode;
  workflow: TeamWorkflowDefinition | null;
} {
  const rawMode = preset.workflow_mode;
  const workflowMode: TeamWorkflowMode =
    rawMode === "direct" || rawMode === "planner_hydrated"
      ? rawMode
      : "dynamic";
  let workflow: TeamWorkflowDefinition | null = null;
  if (preset.workflow_json) {
    try {
      const parsed = JSON.parse(preset.workflow_json);
      if (parsed && Array.isArray(parsed.nodes)) {
        workflow = parsed as TeamWorkflowDefinition;
      }
    } catch {
      workflow = null;
    }
  }
  return { workflowMode, workflow };
}

function formatWorkflowModeLabel(mode?: TeamWorkflowMode): string {
  switch (mode) {
    case "direct":
      return "Direct Run";
    case "planner_hydrated":
      return "Planner-Hydrated";
    default:
      return "Dynamic";
  }
}

function isLiveProbeableWorkerNode(
  node?: WorkerNode | null,
): node is WorkerNode {
  return Boolean(
    node && (node.kind === "remote_helix" || node.kind === "ssh_remote"),
  );
}

function clearModelAndThinkingConfigOptions(
  configOptions: Record<string, string> | undefined,
  modelKey?: string,
  thoughtKey?: string,
): Record<string, string> {
  const next = { ...(configOptions ?? {}) };
  const keysToRemove = new Set<string>([
    "model",
    "thought_level",
    "effort",
    "reasoning_effort",
    "thinking",
  ]);
  if (modelKey) keysToRemove.add(modelKey);
  if (thoughtKey) keysToRemove.add(thoughtKey);
  for (const k of keysToRemove) {
    delete next[k];
  }
  return next;
}

function resolveEffectiveRemoteAgentId(
  role: TeamRoleConfig,
  targetNode: WorkerNode | undefined,
  mapping: ProjectNodeMapping | undefined,
  probeResult: WorkerNodeProbeResult | undefined,
): string | null {
  const candidates = [
    role.agentConnectionId,
    mapping?.remoteAgentConnectionId,
    targetNode?.defaultAgentConnectionId,
    probeResult?.capabilities?.agents.find((a) => a.isDefault)?.id,
    probeResult?.capabilities?.agents[0]?.id,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

interface RoleVisualMeta {
  Icon: typeof Compass;
  dotClass: string;
  dotColorClass: string;
  iconBgClass: string;
  activeCardClass: string;
  activePillClass: string;
}

export function getRoleVisualMeta(roleKey: string): RoleVisualMeta {
  const key = roleKey.toLowerCase();
  const plannerStyle: RoleVisualMeta = {
    Icon: Compass,
    dotClass: "bg-violet-500 ring-violet-500/25",
    dotColorClass: "bg-violet-500",
    iconBgClass: "bg-violet-500/15 text-violet-400 border-violet-500/30",
    activeCardClass: "border-violet-500/50 bg-violet-500/5",
    activePillClass: "border-violet-500/60 bg-violet-500/15 text-violet-300",
  };
  const implementerStyle: RoleVisualMeta = {
    Icon: Code2,
    dotClass: "bg-sky-500 ring-sky-500/25",
    dotColorClass: "bg-sky-500",
    iconBgClass: "bg-sky-500/15 text-sky-400 border-sky-500/30",
    activeCardClass: "border-sky-500/50 bg-sky-500/5",
    activePillClass: "border-sky-500/60 bg-sky-500/15 text-sky-300",
  };
  const testerStyle: RoleVisualMeta = {
    Icon: ShieldCheck,
    dotClass: "bg-emerald-500 ring-emerald-500/25",
    dotColorClass: "bg-emerald-500",
    iconBgClass: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
    activeCardClass: "border-emerald-500/50 bg-emerald-500/5",
    activePillClass: "border-emerald-500/60 bg-emerald-500/15 text-emerald-300",
  };
  const reviewerStyle: RoleVisualMeta = {
    Icon: ScanSearch,
    dotClass: "bg-amber-500 ring-amber-500/25",
    dotColorClass: "bg-amber-500",
    iconBgClass: "bg-amber-500/15 text-amber-400 border-amber-500/30",
    activeCardClass: "border-amber-500/50 bg-amber-500/5",
    activePillClass: "border-amber-500/60 bg-amber-500/15 text-amber-300",
  };

  switch (key) {
    case "planner":
      return plannerStyle;
    case "implementer":
      return implementerStyle;
    case "tester":
      return testerStyle;
    case "reviewer":
      return reviewerStyle;
    default:
      if (/plan|architect|producer|design/.test(key)) return plannerStyle;
      if (/test|qa|playtest|verify/.test(key)) return testerStyle;
      if (/review|audit|critic/.test(key)) return reviewerStyle;
      if (/implement|engineer|dev|code|gameplay|system/.test(key)) {
        return implementerStyle;
      }
      return {
        Icon: Bot,
        dotClass: "bg-primary ring-primary/25",
        dotColorClass: "bg-primary",
        iconBgClass: "bg-primary/15 text-primary border-primary/30",
        activeCardClass: "border-primary/50 bg-primary/5",
        activePillClass: "border-primary/60 bg-primary/15 text-primary",
      };
  }
}

interface TeamworkSetupPanelProps {
  config: TeamworkDraftConfig;
  onChangeConfig: (next: TeamworkDraftConfig) => void;
  presets: TeamPreset[];
  agents: AgentConnection[];
  workerNodes?: WorkerNode[];
  projectId?: string | null;
  defaultAgentId?: string | null;
  defaultAgentConfigOptions?: SessionConfigOption[];
  expandedRoleIdx?: number | null;
  onExpandedRoleIdxChange?: (idx: number | null) => void;
  onSavePreset?: (
    input: TeamPresetInput,
    existingId?: string | null,
  ) => Promise<TeamPreset>;
  onDeletePreset?: (id: string) => Promise<void>;
  onClose: () => void;
  isOpen?: boolean;
  isVisible?: boolean;
}

export default function TeamworkSetupPanel({
  config,
  onChangeConfig,
  presets,
  agents,
  workerNodes = EMPTY_WORKER_NODES,
  projectId,
  defaultAgentId = null,
  defaultAgentConfigOptions = EMPTY_CONFIG_OPTIONS,
  expandedRoleIdx: controlledExpandedIdx,
  onExpandedRoleIdxChange,
  onSavePreset,
  onDeletePreset,
  onClose,
  isOpen = true,
  isVisible = true,
}: TeamworkSetupPanelProps) {
  const [internalExpandedIdx, setInternalExpandedIdx] = useState<number | null>(
    null,
  );
  const expandedRoleIdx =
    controlledExpandedIdx !== undefined
      ? controlledExpandedIdx
      : internalExpandedIdx;
  const setExpandedRoleIdx = (idx: number | null) => {
    if (onExpandedRoleIdxChange) onExpandedRoleIdxChange(idx);
    else setInternalExpandedIdx(idx);
  };

  const [presetName, setPresetName] = useState("");
  const [showPresetSave, setShowPresetSave] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);
  const [showAiBuilder, setShowAiBuilder] = useState(false);
  const [showWorkflowDesigner, setShowWorkflowDesigner] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [copiedExportJson, setCopiedExportJson] = useState(false);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [aiGoalPrompt, setAiGoalPrompt] = useState("");
  const [aiAgentId, setAiAgentId] = useState(
    () => defaultAgentId ?? agents[0]?.id ?? "",
  );
  const [generatingTeam, setGeneratingTeam] = useState(false);
  const [aiGenerateError, setAiGenerateError] = useState<string | null>(null);
  const [generatedMeta, setGeneratedMeta] = useState<{
    name: string;
    description: string;
  } | null>(null);
  const [draggedIdx, setDraggedIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [dragPointer, setDragPointer] = useState<{
    x: number;
    y: number;
    offsetX: number;
    offsetY: number;
    width: number;
  } | null>(null);
  const rosterRef = useRef<HTMLDivElement | null>(null);
  const dragOverIdxRef = useRef<number | null>(null);
  const [probedByAgent, setProbedByAgent] = useState<
    Record<string, SessionConfigOption[]>
  >({});
  const [probingAgents, setProbingAgents] = useState<Record<string, boolean>>(
    {},
  );
  const inFlightProbesRef = useRef<Set<string>>(new Set());
  const isMountedRef = useRef(true);

  const [projectNodeMappings, setProjectNodeMappings] = useState<
    Record<string, ProjectNodeMapping>
  >({});
  const [mappingsLoadedProjectId, setMappingsLoadedProjectId] = useState<
    string | null
  >(null);

  const [remoteNodeProbes, setRemoteNodeProbes] = useState<
    Record<string, WorkerNodeProbeResult>
  >({});
  const [probingNodes, setProbingNodes] = useState<Record<string, boolean>>({});
  const [remoteNodeErrors, setRemoteNodeErrors] = useState<
    Record<string, string>
  >({});
  const inFlightNodeProbesRef = useRef<Set<string>>(new Set());
  const attemptedNodeProbesRef = useRef<Set<string>>(new Set());

  const [remoteProbedByNodeAgent, setRemoteProbedByNodeAgent] = useState<
    Record<string, SessionConfigOption[]>
  >({});
  const [probingRemoteAgents, setProbingRemoteAgents] = useState<
    Record<string, boolean>
  >({});
  const [remoteAgentErrors, setRemoteAgentErrors] = useState<
    Record<string, string>
  >({});
  const inFlightRemoteAgentProbesRef = useRef<Set<string>>(new Set());
  const attemptedRemoteAgentProbesRef = useRef<Set<string>>(new Set());
  const [remoteProbeNonce, setRemoteProbeNonce] = useState(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyFeedbackTimerRef.current) {
        clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  const teamworkSupportedAgents = useMemo(
    () => agents.filter((a) => a.transport !== "hermes-gateway"),
    [agents],
  );
  const unsupportedRoleOrDefault = useMemo(() => {
    const isUnsupported = (id?: string | null) =>
      Boolean(
        id &&
          agents.some((a) => a.id === id && a.transport === "hermes-gateway"),
      );
    return (
      isUnsupported(defaultAgentId) ||
      config.roles.some(
        (r) => !r.targetNodeId && isUnsupported(r.agentConnectionId),
      )
    );
  }, [agents, config.roles, defaultAgentId]);

  const activePreset = presets.find((p) => p.id === config.presetId) ?? null;

  const isPresetDirty = useMemo(() => {
    if (!activePreset) return true;
    try {
      const savedRoles = JSON.stringify(JSON.parse(activePreset.roles_json));
      const currRoles = JSON.stringify(config.roles);
      if (savedRoles !== currRoles) return true;
    } catch {
      return true;
    }
    const { workflowMode: savedMode, workflow: savedWorkflow } =
      parsePresetWorkflow(activePreset);
    const currMode: TeamWorkflowMode = config.workflowMode ?? "dynamic";
    if (savedMode !== currMode) return true;
    if (
      JSON.stringify(savedWorkflow ?? null) !==
      JSON.stringify(config.workflow ?? null)
    ) {
      return true;
    }
    return (
      activePreset.max_parallel_workers !== config.maxParallelWorkers ||
      activePreset.max_retries !== config.maxRetries ||
      activePreset.auto_run_plan !== config.autoRunPlan ||
      activePreset.auto_approve_workers !== config.autoApproveWorkers
    );
  }, [activePreset, config]);

  const sessionModelOpt = resolveConfigOptionForCommand(
    "model",
    defaultAgentConfigOptions,
  );
  const sessionModelName =
    sessionModelOpt?.options.find(
      (o) => o.value === sessionModelOpt.currentValue,
    )?.name ??
    sessionModelOpt?.currentValue ??
    null;

  const sessionThoughtOpt = resolveConfigOptionForCommand(
    "effort",
    defaultAgentConfigOptions,
  );
  const sessionThinkingName =
    sessionThoughtOpt?.options.find(
      (o) => o.value === sessionThoughtOpt.currentValue,
    )?.name ??
    sessionThoughtOpt?.currentValue ??
    null;

  useEffect(() => {
    let cancelled = false;

    if (
      defaultAgentId &&
      defaultAgentConfigOptions.length > 0 &&
      !probedByAgent[defaultAgentId]
    ) {
      setProbedByAgent((prev) => ({
        ...prev,
        [defaultAgentId]: defaultAgentConfigOptions,
      }));
    }

    const neededIds = Array.from(
      new Set(
        config.roles
          .filter((r) => !r.targetNodeId)
          .map((r) => r.agentConnectionId || defaultAgentId)
          .filter((id): id is string => Boolean(id)),
      ),
    );

    for (const agentId of neededIds) {
      if (probedByAgent[agentId] || inFlightProbesRef.current.has(agentId)) {
        continue;
      }
      if (
        agentId === defaultAgentId &&
        defaultAgentConfigOptions.length > 0
      ) {
        continue;
      }
      inFlightProbesRef.current.add(agentId);
      setProbingAgents((prev) => ({ ...prev, [agentId]: true }));
      Promise.resolve(probeAgentConfigOptions?.(agentId))
        .then((opts) => {
          if (!cancelled && Array.isArray(opts)) {
            setProbedByAgent((prev) => ({ ...prev, [agentId]: opts }));
          }
        })
        .catch(() => {
          // ignore probe errors
        })
        .finally(() => {
          inFlightProbesRef.current.delete(agentId);
          if (!cancelled) {
            setProbingAgents((prev) => ({ ...prev, [agentId]: false }));
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [config.roles, defaultAgentId, defaultAgentConfigOptions]);

  useEffect(() => {
    if (!projectId || workerNodes.length === 0) {
      setProjectNodeMappings({});
      setMappingsLoadedProjectId(projectId ?? null);
      return;
    }
    if (typeof listProjectNodeMappings !== "function") {
      setProjectNodeMappings({});
      setMappingsLoadedProjectId(projectId);
      return;
    }
    let stale = false;
    Promise.resolve(listProjectNodeMappings(projectId))
      .then((list) => {
        if (stale || !isMountedRef.current) return;
        const next: Record<string, ProjectNodeMapping> = {};
        if (Array.isArray(list)) {
          for (const mapping of list) {
            if (mapping?.nodeId) {
              next[mapping.nodeId] = mapping;
            }
          }
        }
        setProjectNodeMappings(next);
        setMappingsLoadedProjectId(projectId);
      })
      .catch(() => {
        if (stale || !isMountedRef.current) return;
        setProjectNodeMappings({});
        setMappingsLoadedProjectId(projectId);
      });
    return () => {
      stale = true;
    };
  }, [projectId, workerNodes.length]);

  const mappingsReady =
    !projectId ||
    workerNodes.length === 0 ||
    mappingsLoadedProjectId === projectId;

  useEffect(() => {
    const neededNodeIds = Array.from(
      new Set(
        config.roles
          .map((r) => r.targetNodeId)
          .filter((id): id is string => {
            if (!id) return false;
            const node = workerNodes.find((n) => n.id === id);
            return isLiveProbeableWorkerNode(node);
          }),
      ),
    );
    if (neededNodeIds.length === 0) return;
    if (typeof probeWorkerNode !== "function") return;

    for (const nodeId of neededNodeIds) {
      if (
        remoteNodeProbes[nodeId] ||
        attemptedNodeProbesRef.current.has(nodeId) ||
        inFlightNodeProbesRef.current.has(nodeId)
      ) {
        continue;
      }
      inFlightNodeProbesRef.current.add(nodeId);
      attemptedNodeProbesRef.current.add(nodeId);
      setProbingNodes((prev) => ({ ...prev, [nodeId]: true }));
      setRemoteNodeErrors((prev) => {
        if (!prev[nodeId]) return prev;
        const next = { ...prev };
        delete next[nodeId];
        return next;
      });
      Promise.resolve(probeWorkerNode(nodeId))
        .then((result) => {
          if (!isMountedRef.current || !result) return;
          setRemoteNodeProbes((prev) => ({ ...prev, [nodeId]: result }));
          if (!result.online) {
            setRemoteNodeErrors((prev) => ({
              ...prev,
              [nodeId]: result.error?.trim() || "Worker node is offline",
            }));
          }
        })
        .catch((err) => {
          if (!isMountedRef.current) return;
          setRemoteNodeErrors((prev) => ({
            ...prev,
            [nodeId]:
              err instanceof Error
                ? err.message
                : String(err || "Failed to probe worker node"),
          }));
        })
        .finally(() => {
          inFlightNodeProbesRef.current.delete(nodeId);
          if (isMountedRef.current) {
            setProbingNodes((prev) => ({ ...prev, [nodeId]: false }));
          }
        });
    }
  }, [config.roles, workerNodes, remoteNodeProbes, remoteProbeNonce]);

  useEffect(() => {
    if (!mappingsReady) return;
    const remoteRoles = config.roles.filter((role) => Boolean(role.targetNodeId));
    if (remoteRoles.length === 0) return;
    if (typeof probeWorkerAgentConfigOptions !== "function") return;

    for (const role of remoteRoles) {
      if (!role.targetNodeId) continue;
      const targetNode = workerNodes.find((n) => n.id === role.targetNodeId);
      if (!isLiveProbeableWorkerNode(targetNode)) continue;

      const probeResult = remoteNodeProbes[targetNode.id];
      if (!probeResult || !probeResult.online) continue;

      const mapping = projectNodeMappings[targetNode.id];
      const effectiveRemoteAgentId = resolveEffectiveRemoteAgentId(
        role,
        targetNode,
        mapping,
        probeResult,
      );
      if (!effectiveRemoteAgentId) continue;

      const cacheKey = `${targetNode.id}::${effectiveRemoteAgentId}`;
      if (
        remoteProbedByNodeAgent[cacheKey] ||
        attemptedRemoteAgentProbesRef.current.has(cacheKey) ||
        inFlightRemoteAgentProbesRef.current.has(cacheKey)
      ) {
        continue;
      }

      inFlightRemoteAgentProbesRef.current.add(cacheKey);
      attemptedRemoteAgentProbesRef.current.add(cacheKey);
      setProbingRemoteAgents((prev) => ({ ...prev, [cacheKey]: true }));
      setRemoteAgentErrors((prev) => {
        if (!prev[cacheKey]) return prev;
        const next = { ...prev };
        delete next[cacheKey];
        return next;
      });

      const remoteWorkingDir = mapping?.remoteWorkingDir?.trim() || undefined;
      Promise.resolve(
        probeWorkerAgentConfigOptions(
          targetNode.id,
          effectiveRemoteAgentId,
          remoteWorkingDir,
        ),
      )
        .then((opts) => {
          if (!isMountedRef.current) return;
          if (Array.isArray(opts)) {
            setRemoteProbedByNodeAgent((prev) => ({
              ...prev,
              [cacheKey]: opts,
            }));
          }
        })
        .catch((err) => {
          if (!isMountedRef.current) return;
          setRemoteAgentErrors((prev) => ({
            ...prev,
            [cacheKey]:
              err instanceof Error
                ? err.message
                : String(err || "Failed to load remote agent options"),
          }));
        })
        .finally(() => {
          inFlightRemoteAgentProbesRef.current.delete(cacheKey);
          if (isMountedRef.current) {
            setProbingRemoteAgents((prev) => ({ ...prev, [cacheKey]: false }));
          }
        });
    }
  }, [
    config.roles,
    workerNodes,
    remoteNodeProbes,
    projectNodeMappings,
    mappingsReady,
    remoteProbedByNodeAgent,
    remoteProbeNonce,
  ]);

  const retryRemoteNodeProbe = (nodeId: string) => {
    attemptedNodeProbesRef.current.delete(nodeId);
    setRemoteNodeProbes((prev) => {
      if (!prev[nodeId]) return prev;
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
    setRemoteNodeErrors((prev) => {
      if (!prev[nodeId]) return prev;
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
    setRemoteProbeNonce((n) => n + 1);
  };

  const retryRemoteAgentProbe = (cacheKey: string) => {
    attemptedRemoteAgentProbesRef.current.delete(cacheKey);
    setRemoteProbedByNodeAgent((prev) => {
      if (!prev[cacheKey]) return prev;
      const next = { ...prev };
      delete next[cacheKey];
      return next;
    });
    setRemoteAgentErrors((prev) => {
      if (!prev[cacheKey]) return prev;
      const next = { ...prev };
      delete next[cacheKey];
      return next;
    });
    setRemoteProbeNonce((n) => n + 1);
  };

  const getOptionsForRole = (role: TeamRoleConfig) => {
    if (role.targetNodeId) {
      const targetNode = workerNodes.find((n) => n.id === role.targetNodeId);
      if (!isLiveProbeableWorkerNode(targetNode)) {
        return {
          modelOpt: undefined,
          thoughtOpt: undefined,
          isProbing: false,
          remoteAgentCacheKey: null as string | null,
        };
      }
      const probeResult = remoteNodeProbes[targetNode.id];
      const mapping = projectNodeMappings[targetNode.id];
      const effectiveRemoteAgentId = resolveEffectiveRemoteAgentId(
        role,
        targetNode,
        mapping,
        probeResult,
      );
      const cacheKey = effectiveRemoteAgentId
        ? `${targetNode.id}::${effectiveRemoteAgentId}`
        : null;
      const opts =
        (cacheKey ? remoteProbedByNodeAgent[cacheKey] : undefined) ??
        EMPTY_CONFIG_OPTIONS;
      const modelOpt = resolveConfigOptionForCommand("model", opts);
      const thoughtOpt = resolveConfigOptionForCommand("effort", opts);
      const isProbing = Boolean(
        probingNodes[targetNode.id] ||
          (cacheKey && probingRemoteAgents[cacheKey]),
      );
      return { modelOpt, thoughtOpt, isProbing, remoteAgentCacheKey: cacheKey };
    }

    const effectiveAgentId = role.agentConnectionId || defaultAgentId;
    const opts =
      (effectiveAgentId ? probedByAgent[effectiveAgentId] : undefined) ??
      (effectiveAgentId && effectiveAgentId === defaultAgentId
        ? defaultAgentConfigOptions
        : undefined) ??
      EMPTY_CONFIG_OPTIONS;
    const modelOpt = resolveConfigOptionForCommand("model", opts);
    const thoughtOpt = resolveConfigOptionForCommand("effort", opts);
    const isProbing = Boolean(
      effectiveAgentId && probingAgents[effectiveAgentId],
    );
    return {
      modelOpt,
      thoughtOpt,
      isProbing,
      remoteAgentCacheKey: null as string | null,
    };
  };

  const handleSelectPreset = (presetId: string) => {
    if (!presetId) {
      onChangeConfig({ ...config, presetId: null });
      return;
    }
    const found = presets.find((p) => p.id === presetId);
    if (!found) return;
    let parsedRoles: TeamRoleConfig[] = config.roles;
    try {
      const arr = JSON.parse(found.roles_json);
      if (Array.isArray(arr) && arr.length > 0) parsedRoles = arr;
    } catch {
      // keep existing
    }
    const { workflowMode, workflow } = parsePresetWorkflow(found);
    onChangeConfig({
      presetId: found.id,
      roles: parsedRoles,
      maxParallelWorkers: found.max_parallel_workers,
      maxRetries: found.max_retries,
      autoRunPlan: found.auto_run_plan,
      autoApproveWorkers: found.auto_approve_workers,
      workflowMode,
      workflow,
    });
  };

  const updateRole = (idx: number, patch: Partial<TeamRoleConfig>) => {
    const next = config.roles.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    onChangeConfig({ ...config, roles: next });
  };

  const addCustomRole = () => {
    const n = config.roles.length + 1;
    const nextIdx = config.roles.length;
    onChangeConfig({
      ...config,
      roles: [
        ...config.roles,
        {
          role: `specialist_${n}`,
          label: `Specialist ${n}`,
          agentConnectionId: defaultAgentId ?? agents[0]?.id ?? null,
          configOptions: {},
          instructions: "",
          enabled: true,
        },
      ],
    });
    setExpandedRoleIdx(nextIdx);
  };

  const removeRole = (idx: number) => {
    if (config.roles.length <= 1) return;
    onChangeConfig({
      ...config,
      roles: config.roles.filter((_, i) => i !== idx),
    });
    setExpandedRoleIdx(null);
  };

  const reorderRoles = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
    const next = [...config.roles];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    onChangeConfig({ ...config, roles: next });
    if (expandedRoleIdx === fromIdx) {
      setExpandedRoleIdx(toIdx);
    } else if (expandedRoleIdx !== null) {
      if (fromIdx < expandedRoleIdx && toIdx >= expandedRoleIdx) {
        setExpandedRoleIdx(expandedRoleIdx - 1);
      } else if (fromIdx > expandedRoleIdx && toIdx <= expandedRoleIdx) {
        setExpandedRoleIdx(expandedRoleIdx + 1);
      }
    }
  };

  useEffect(() => {
    if (draggedIdx === null) return;

    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "grabbing";
    document.body.style.userSelect = "none";

    const handlePointerMove = (e: PointerEvent) => {
      setDragPointer((prev) =>
        prev ? { ...prev, x: e.clientX, y: e.clientY } : prev,
      );
      const container = rosterRef.current;
      if (!container) return;
      const cards = Array.from(
        container.querySelectorAll<HTMLElement>("[data-role-idx]"),
      );
      if (cards.length === 0) return;

      let matchedIdx: number | null = null;
      let closestDist = Infinity;
      for (const el of cards) {
        const rect = el.getBoundingClientRect();
        const raw = el.getAttribute("data-role-idx");
        const candidateIdx = raw !== null ? Number(raw) : NaN;
        if (Number.isNaN(candidateIdx)) continue;

        if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
          matchedIdx = candidateIdx;
          break;
        }
        const mid = (rect.top + rect.bottom) / 2;
        const dist = Math.abs(e.clientY - mid);
        if (dist < closestDist) {
          closestDist = dist;
          matchedIdx = candidateIdx;
        }
      }

      if (matchedIdx !== null) {
        dragOverIdxRef.current = matchedIdx;
        setDragOverIdx(matchedIdx);
      }
    };

    const handlePointerEnd = () => {
      const targetIdx = dragOverIdxRef.current;
      if (targetIdx !== null && targetIdx !== draggedIdx) {
        reorderRoles(draggedIdx, targetIdx);
      }
      dragOverIdxRef.current = null;
      setDraggedIdx(null);
      setDragOverIdx(null);
      setDragPointer(null);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
    };
  }, [draggedIdx, config, expandedRoleIdx]);

  const handleSavePreset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSavePreset || savingPreset) return;
    const name = (presetName.trim() || activePreset?.name || "My Team").trim();
    setSavingPreset(true);
    try {
      const saved = await onSavePreset(
        {
          name,
          description: generatedMeta?.description ?? "",
          projectId: projectId ?? null,
          roles: config.roles,
          maxParallelWorkers: config.maxParallelWorkers,
          maxRetries: config.maxRetries,
          autoRunPlan: config.autoRunPlan,
          autoApproveWorkers: config.autoApproveWorkers,
          workflowMode: config.workflowMode ?? "dynamic",
          workflow: config.workflow ?? null,
          isDefault: false,
        },
        activePreset?.id ?? null,
      );
      onChangeConfig({ ...config, presetId: saved.id });
      setPresetName("");
      setGeneratedMeta(null);
      setShowPresetSave(false);
    } finally {
      setSavingPreset(false);
    }
  };

  const handleGenerateTeam = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const desc = aiGoalPrompt.trim();
    if (!desc || generatingTeam) return;
    setGeneratingTeam(true);
    setAiGenerateError(null);
    try {
      const generated = await generateTeamPreset({
        description: desc,
        projectId: projectId ?? null,
        agentConnectionId: aiAgentId || defaultAgentId || null,
        currentConfig: {
          roles: config.roles,
          maxParallelWorkers: config.maxParallelWorkers,
          maxRetries: config.maxRetries,
          autoRunPlan: config.autoRunPlan,
          autoApproveWorkers: config.autoApproveWorkers,
          workflowMode: config.workflowMode ?? "dynamic",
          workflow: config.workflow ?? null,
        },
        currentPresetName: activePreset?.name ?? null,
      });
      onChangeConfig({
        presetId: config.presetId ?? null,
        roles: generated.roles,
        maxParallelWorkers: generated.maxParallelWorkers,
        maxRetries: generated.maxRetries,
        autoRunPlan: generated.autoRunPlan,
        autoApproveWorkers: generated.autoApproveWorkers,
        workflowMode:
          generated.workflowMode ?? config.workflowMode ?? "dynamic",
        workflow:
          generated.workflow !== undefined
            ? generated.workflow
            : (config.workflow ?? null),
      });
      setExpandedRoleIdx(null);
      setPresetName(generated.name);
      setGeneratedMeta({
        name: generated.name,
        description: generated.description,
      });
      setShowAiBuilder(false);
    } catch (err) {
      setAiGenerateError(
        err instanceof Error ? err.message : String(err || "Failed to generate team"),
      );
    } finally {
      setGeneratingTeam(false);
    }
  };

  const handleQuickSaveGenerated = async () => {
    if (!onSavePreset || !generatedMeta || savingPreset) return;
    setSavingPreset(true);
    try {
      const saved = await onSavePreset(
        {
          name: generatedMeta.name || "AI Generated Team",
          description: generatedMeta.description,
          projectId: projectId ?? null,
          roles: config.roles,
          maxParallelWorkers: config.maxParallelWorkers,
          maxRetries: config.maxRetries,
          autoRunPlan: config.autoRunPlan,
          autoApproveWorkers: config.autoApproveWorkers,
          workflowMode: config.workflowMode ?? "dynamic",
          workflow: config.workflow ?? null,
          isDefault: false,
        },
        null,
      );
      onChangeConfig({ ...config, presetId: saved.id });
      setPresetName("");
      setGeneratedMeta(null);
      setShowPresetSave(false);
    } finally {
      setSavingPreset(false);
    }
  };

  const activeRolesCount = config.roles.filter((r) => r.enabled !== false).length;
  const minMult = activeRolesCount;
  const maxMult = activeRolesCount * (1 + Math.max(0, config.maxRetries));

  const currentWorkflowMode: TeamWorkflowMode =
    config.workflowMode ?? "dynamic";
  const workflowStepCount = config.workflow?.nodes?.length ?? 0;
  const workflowEdgeCount = config.workflow?.edges?.length ?? 0;

  const buildPortablePayload = () =>
    exportTeamToPortableJson(
      {
        name: activePreset?.name || generatedMeta?.name || "Custom Team",
        description:
          activePreset?.description || generatedMeta?.description || "",
        roles: config.roles,
        maxParallelWorkers: config.maxParallelWorkers,
        maxRetries: config.maxRetries,
        autoRunPlan: config.autoRunPlan,
        autoApproveWorkers: config.autoApproveWorkers,
        workflowMode: currentWorkflowMode,
        workflow: config.workflow ?? null,
      },
      agents,
      workerNodes,
    );

  const handleExportDownload = () => {
    downloadPortableTeamJson(buildPortablePayload());
  };

  const handleCopyExportJson = async () => {
    const json = serializePortableTeam(buildPortablePayload());
    try {
      await navigator.clipboard.writeText(json);
      setCopiedExportJson(true);
      if (copyFeedbackTimerRef.current) {
        clearTimeout(copyFeedbackTimerRef.current);
      }
      copyFeedbackTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) setCopiedExportJson(false);
      }, 2000);
    } catch {
      // clipboard API unavailable
    }
  };

  return (
    <aside
      aria-label="Team Setup & Guardrails"
      aria-hidden={!isOpen || undefined}
      data-state={isVisible ? "open" : "closed"}
      className={cn(
        "fixed inset-0 z-[45] h-dvh w-full max-w-none bg-card pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] flex flex-col min-h-0 min-w-0 shrink-0 md:absolute md:inset-y-0 md:left-0 md:right-auto md:z-20 md:h-auto md:p-0 md:w-[380px] md:max-w-[85vw] md:border-r md:border-border md:bg-card md:shadow-2xl xl:static xl:z-auto xl:max-w-[46vw] xl:bg-card/30 xl:shadow-none transition-[width,transform,opacity] duration-[380ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        isVisible
          ? "translate-x-0 opacity-100 xl:w-[400px]"
          : "-translate-x-full xl:translate-x-0 opacity-0 xl:w-0 xl:border-r-0 overflow-hidden pointer-events-none",
      )}
    >
      {/* Panel Header (40px height to align with workspace tab bar on desktop) */}
      <div className="shrink-0 h-12 md:h-10 flex items-center justify-between gap-2 px-2.5 md:px-3.5 border-b border-border bg-card/60">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            aria-label="Back to chat"
            onClick={onClose}
            className="md:hidden inline-flex items-center gap-1 h-9 px-2 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back</span>
          </button>
          <Users className="h-4 w-4 text-violet-400 shrink-0" />
          <span className="font-semibold text-xs truncate">
            Team Setup &amp; Guardrails
          </span>
        </div>
        <button
          type="button"
          aria-label="Close team setup"
          onClick={onClose}
          className="h-9 w-9 md:h-7 md:w-7 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50 shrink-0"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">

      {unsupportedRoleOrDefault && (
        <div
          role="alert"
          className="mx-3.5 mt-2.5 px-2.5 py-2 rounded-md border border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-200 leading-relaxed"
        >
          Hermes Remote HTTP Gateway does not support Teamwork MCP tools and
          cannot be used in a team. Select a local or SSH ACP agent for each
          role.
        </div>
      )}

      {/* Preset Bar */}
      <div className="px-3.5 py-2.5 border-b border-border/60 space-y-2">
        <div className="flex items-center gap-1.5">
          <SearchableConfigSelect
            ariaLabel="Team preset"
            optionName="Team preset"
            choices={presets.map((p) => ({
              value: p.id,
              name: `Preset: ${p.name}`,
            }))}
            value={config.presetId ?? ""}
            emptyOptionLabel="Preset: Custom Team Configuration"
            variant="compact"
            triggerClassName="flex-1 min-w-0 h-7 px-2 rounded-md text-xs"
            onChange={handleSelectPreset}
          />
          {activePreset && onDeletePreset && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-destructive shrink-0"
              aria-label="Delete team preset"
              onClick={() => {
                onDeletePreset(activePreset.id);
                onChangeConfig({ ...config, presetId: null });
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={showAiBuilder ? "secondary" : "outline"}
            aria-expanded={showAiBuilder}
            aria-label="Build team with AI"
            onClick={() => {
              setShowAiBuilder((v) => !v);
              setAiGenerateError(null);
            }}
            className="h-7 px-2 text-[11px] flex-1 min-w-0"
          >
            <Sparkles className="h-3 w-3 mr-1 text-violet-400" />
            Build with AI
          </Button>
          {onSavePreset && (
            <Button
              type="button"
              size="sm"
              variant={isPresetDirty ? "outline" : "ghost"}
              className={cn(
                "h-7 px-2 text-[11px] shrink-0",
                isPresetDirty &&
                  "border-violet-500/40 text-violet-600 dark:text-violet-300",
              )}
              disabled={!isPresetDirty && Boolean(activePreset)}
              onClick={() => setShowPresetSave((v) => !v)}
            >
              <Plus className="h-3 w-3 mr-1" />
              {!isPresetDirty && activePreset ? "Saved" : "Save Preset"}
            </Button>
          )}
        </div>

        {showPresetSave && onSavePreset && (
          <form onSubmit={handleSavePreset} className="flex items-center gap-1.5">
            <input
              type="text"
              placeholder={activePreset ? "Rename preset..." : "Preset name..."}
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              className="flex-1 min-w-0 h-7 px-2 rounded-md border border-input bg-background text-xs"
            />
            <Button
              type="submit"
              size="sm"
              className="h-7 px-2.5 text-[11px]"
              disabled={savingPreset}
            >
              <Save className="h-3 w-3 mr-1" />
              Save
            </Button>
          </form>
        )}

        {showAiBuilder && (
          <form
            onSubmit={handleGenerateTeam}
            className="rounded-lg border border-violet-500/30 bg-violet-500/5 p-2.5 space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                <Sparkles className="h-3 w-3 text-violet-400" />
                Describe your project or workflow
              </span>
              <button
                type="button"
                aria-label="Close AI team builder"
                onClick={() => setShowAiBuilder(false)}
                className="text-muted-foreground hover:text-foreground p-0.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
              >
                <X className="h-3 w-3" />
              </button>
            </div>

            <textarea
              rows={2}
              aria-label="Describe what you are building"
              placeholder="Describe what you're building or how to update this team (e.g. add a security reviewer, or design a 2D Godot team)..."
              value={aiGoalPrompt}
              onChange={(e) => setAiGoalPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleGenerateTeam();
                }
              }}
              className="w-full p-2 rounded border border-border/80 bg-background text-[11px] text-foreground resize-none focus:outline-none focus:ring-1 focus:ring-ring"
            />

            <div className="flex flex-wrap items-center gap-1">
              {[
                {
                  label: "Game Dev",
                  text: "I am building a game and want a pipeline covering game architecture, gameplay systems, UI/audio polish, and playtest QA.",
                },
                {
                  label: "Full-Stack Feature",
                  text: "I am building a full-stack web feature with backend API, frontend UI, automated tests, and code review.",
                },
                {
                  label: "Refactor & Audit",
                  text: "I want to refactor and audit an existing codebase for reliability, performance, test coverage, and edge cases.",
                },
              ].map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  onClick={() => setAiGoalPrompt(starter.text)}
                  className="px-2 py-0.5 rounded-full border border-border/80 bg-background/80 hover:bg-accent text-[10px] text-muted-foreground hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                >
                  {starter.label}
                </button>
              ))}
            </div>

            {aiGenerateError && (
              <div
                role="alert"
                className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
              >
                {aiGenerateError}
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              {agents.length > 1 ? (
                <SearchableConfigSelect
                  ariaLabel="Agent for AI team builder"
                  optionName="Agent"
                  choices={agents.map((a) => ({
                    value: a.id,
                    name: a.name,
                  }))}
                  value={aiAgentId}
                  variant="compact"
                  triggerClassName="min-w-0 flex-1 h-7 px-2 text-[11px]"
                  onChange={setAiAgentId}
                />
              ) : (
                <span className="text-[10px] text-muted-foreground">
                  Ctrl+Enter to generate
                </span>
              )}

              <Button
                type="submit"
                size="sm"
                className="h-7 px-2.5 text-[11px] shrink-0"
                disabled={generatingTeam || !aiGoalPrompt.trim()}
              >
                {generatingTeam ? (
                  <>
                    <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                    Designing team…
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3 w-3 mr-1" />
                    Generate Team
                  </>
                )}
              </Button>
            </div>
          </form>
        )}

        {generatedMeta && !activePreset && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="text-[11px] font-semibold text-emerald-300 truncate">
                Generated: {generatedMeta.name}
              </div>
              {generatedMeta.description && (
                <p className="text-[10px] text-muted-foreground line-clamp-2">
                  {generatedMeta.description}
                </p>
              )}
            </div>
            {onSavePreset && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-6 px-2 text-[10px] shrink-0"
                disabled={savingPreset}
                onClick={handleQuickSaveGenerated}
              >
                <Save className="h-3 w-3 mr-1" />
                Save as Preset
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Workflow DAG & Portable Import/Export Section */}
      <div className="px-3.5 py-2.5 border-b border-border/60 bg-card/25 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex items-center gap-1.5">
            <Workflow className="h-3.5 w-3.5 text-primary shrink-0" />
            <div
              data-testid="workflow-summary-badge"
              className="flex flex-wrap items-center gap-1 min-w-0"
            >
              <span
                className={cn(
                  "inline-flex items-center px-1.5 py-0.5 rounded-full border text-[10px] font-semibold",
                  currentWorkflowMode === "dynamic"
                    ? "border-border bg-muted/60 text-muted-foreground"
                    : "border-primary/40 bg-primary/15 text-primary",
                )}
              >
                {formatWorkflowModeLabel(currentWorkflowMode)}
              </span>
              {workflowStepCount > 0 ? (
                <span className="text-[10px] text-muted-foreground tabular-nums truncate">
                  {workflowStepCount} step{workflowStepCount === 1 ? "" : "s"} ·{" "}
                  {workflowEdgeCount} edge{workflowEdgeCount === 1 ? "" : "s"}
                </span>
              ) : (
                <span className="text-[10px] text-muted-foreground truncate">
                  Planner DAG
                </span>
              )}
            </div>
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setShowWorkflowDesigner(true)}
            className="h-7 px-2.5 text-[11px] gap-1 shrink-0 border-primary/40 text-primary hover:bg-primary/10"
          >
            <Workflow className="h-3 w-3" />
            <span>Design Workflow</span>
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={handleExportDownload}
            aria-label="Export team JSON file"
            className="h-6 px-2 text-[10px] gap-1 flex-1 min-w-0"
          >
            <Download className="h-3 w-3 shrink-0" />
            <span className="truncate">Export</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void handleCopyExportJson()}
            aria-label="Copy team JSON to clipboard"
            className="h-6 px-2 text-[10px] gap-1 flex-1 min-w-0"
          >
            {copiedExportJson ? (
              <>
                <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                <span className="truncate text-emerald-400">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3 shrink-0" />
                <span className="truncate">Copy JSON</span>
              </>
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setShowImportModal(true)}
            aria-label="Import team JSON"
            className="h-6 px-2 text-[10px] gap-1 flex-1 min-w-0"
          >
            <Upload className="h-3 w-3 shrink-0" />
            <span className="truncate">Import</span>
          </Button>
        </div>
      </div>

      {/* Connected Pipeline Role Roster */}
      <div className="px-3.5 py-3 space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground">
            Role Roster
          </span>
          <button
            type="button"
            onClick={addCustomRole}
            className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline font-medium rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50"
          >
            <Plus className="h-3 w-3" /> Add Role
          </button>
        </div>
        <p className="text-[10px] text-muted-foreground -mt-1">
          Order guides handoffs; Planner parallelizes independent tasks.
        </p>

        <div ref={rosterRef} className="relative pl-4 space-y-2.5">
          {/* Vertical pipeline rail */}
          <div
            aria-hidden="true"
            className="absolute left-[5px] top-5 bottom-5 w-px bg-border"
          />

          {config.roles.map((role, idx) => {
            const { Icon, dotClass, iconBgClass, activeCardClass } =
              getRoleVisualMeta(role.role);
            const {
              modelOpt,
              thoughtOpt,
              isProbing,
              remoteAgentCacheKey,
            } = getOptionsForRole(role);
            const modelKey = modelOpt?.id ?? "model";
            const thoughtKey = thoughtOpt?.id ?? "thought_level";
            const modelValue =
              role.configOptions?.[modelKey] ??
              role.configOptions?.model ??
              "";
            const thoughtValue =
              role.configOptions?.[thoughtKey] ??
              role.configOptions?.thought_level ??
              role.configOptions?.effort ??
              "";
            const thinkingChoices =
              thoughtOpt && thoughtOpt.options.length > 0
                ? thoughtOpt.options
                : FALLBACK_THINKING_LEVELS;

            const isExpanded = expandedRoleIdx === idx;
            const isRemoteTarget = Boolean(role.targetNodeId);
            const targetNode = role.targetNodeId
              ? workerNodes.find((n) => n.id === role.targetNodeId)
              : undefined;
            const isLiveRemoteNode = isLiveProbeableWorkerNode(targetNode);
            const isContainerProfile =
              isRemoteTarget && targetNode?.kind === "container_profile";
            const remoteProbeResult =
              targetNode && isLiveRemoteNode
                ? remoteNodeProbes[targetNode.id]
                : undefined;
            const remoteAgents =
              remoteProbeResult?.online && remoteProbeResult.capabilities
                ? remoteProbeResult.capabilities.agents
                : [];
            const isProbingNode = Boolean(
              targetNode && isLiveRemoteNode && probingNodes[targetNode.id],
            );
            const nodeProbeError =
              targetNode && isLiveRemoteNode
                ? remoteNodeErrors[targetNode.id] ?? null
                : null;
            const remoteAgentError = remoteAgentCacheKey
              ? remoteAgentErrors[remoteAgentCacheKey] ?? null
              : null;

            const agentName = isRemoteTarget
              ? role.agentConnectionId
                ? (remoteAgents.find((a) => a.id === role.agentConnectionId)
                    ?.name ?? role.agentConnectionId)
                : "Worker default agent"
              : (agents.find(
                  (a) => a.id === (role.agentConnectionId || defaultAgentId),
                )?.name ?? "Default agent");

            const remoteDefaultModelName =
              modelOpt?.options.find((o) => o.value === modelOpt.currentValue)
                ?.name ??
              modelOpt?.currentValue ??
              null;
            const remoteDefaultThoughtName =
              thoughtOpt?.options.find(
                (o) => o.value === thoughtOpt.currentValue,
              )?.name ??
              thoughtOpt?.currentValue ??
              null;

            const inheritModelLabel = isRemoteTarget
              ? remoteDefaultModelName
                ? `Worker default (${remoteDefaultModelName})`
                : "Worker default model"
              : sessionModelName
                ? `Inherits (${sessionModelName})`
                : "Inherits session model";
            const inheritThoughtLabel = isRemoteTarget
              ? remoteDefaultThoughtName
                ? `Worker default (${remoteDefaultThoughtName})`
                : "Worker default thinking"
              : sessionThinkingName
                ? `Inherits (${sessionThinkingName})`
                : "Inherits thinking";

            const modelLabel =
              modelOpt?.options.find((o) => o.value === modelValue)?.name ??
              (modelValue || inheritModelLabel);
            const thoughtLabel =
              thinkingChoices.find((o) => o.value === thoughtValue)?.name ??
              thoughtValue;

            const setConfigOpt = (key: string, val: string) => {
              const nextOpts = { ...role.configOptions };
              if (val.trim()) nextOpts[key] = val;
              else delete nextOpts[key];
              updateRole(idx, { configOptions: nextOpts });
            };

            const isRoleEnabled = role.enabled !== false;
            const isDraggingThis = draggedIdx === idx;
            const showDropBefore =
              draggedIdx !== null && dragOverIdx === idx && draggedIdx > idx;
            const showDropAfter =
              draggedIdx !== null && dragOverIdx === idx && draggedIdx < idx;

            return (
              <div
                key={`${role.role}-${idx}`}
                data-role-idx={idx}
                className="relative"
              >
                {showDropBefore && (
                  <div
                    aria-hidden="true"
                    data-testid="role-drop-indicator"
                    className="pointer-events-none absolute -top-1.5 left-0 right-0 z-20 flex items-center"
                  >
                    <span className="h-2 w-2 rounded-full bg-primary shadow-sm -ml-1" />
                    <span className="h-0.5 flex-1 rounded-full bg-primary shadow-sm" />
                  </div>
                )}

                {showDropAfter && (
                  <div
                    aria-hidden="true"
                    data-testid="role-drop-indicator"
                    className="pointer-events-none absolute -bottom-1.5 left-0 right-0 z-20 flex items-center"
                  >
                    <span className="h-2 w-2 rounded-full bg-primary shadow-sm -ml-1" />
                    <span className="h-0.5 flex-1 rounded-full bg-primary shadow-sm" />
                  </div>
                )}

                {/* Pipeline node dot */}
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute -left-4 top-4 h-2.5 w-2.5 rounded-full ring-4",
                    isRoleEnabled ? dotClass : "bg-muted-foreground/40 ring-muted/20",
                  )}
                />

                <div
                  className={cn(
                    "rounded-xl border border-border/80 bg-background/70 transition-all overflow-hidden",
                    isExpanded && !isDraggingThis && activeCardClass,
                    !isRoleEnabled && "opacity-60",
                    isDraggingThis &&
                      "opacity-35 border-dashed border-primary/50 bg-muted/20",
                    (showDropBefore || showDropAfter) && "border-primary/40",
                  )}
                >
                  {/* Summary Header (click to expand/collapse editor) */}
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    aria-label={`Configure ${role.label} role`}
                    onClick={() =>
                      setExpandedRoleIdx(isExpanded ? null : idx)
                    }
                    className="w-full text-left p-2.5 hover:bg-muted/30 transition-colors space-y-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500/50"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          role="button"
                          tabIndex={-1}
                          aria-label={`Drag to reorder ${role.label}`}
                          title="Drag to reorder"
                          onClick={(e) => e.stopPropagation()}
                          onPointerDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const cardEl = (
                              e.currentTarget as HTMLElement
                            ).closest("[data-role-idx]");
                            const rect = cardEl?.getBoundingClientRect();
                            const offsetX = rect ? e.clientX - rect.left : 16;
                            const offsetY = rect ? e.clientY - rect.top : 20;
                            const width =
                              rect && rect.width > 0 ? rect.width : 280;
                            setDragPointer({
                              x: e.clientX,
                              y: e.clientY,
                              offsetX,
                              offsetY,
                              width,
                            });
                            dragOverIdxRef.current = idx;
                            setDraggedIdx(idx);
                            setDragOverIdx(idx);
                          }}
                          className="p-0.5 text-muted-foreground/50 hover:text-foreground cursor-grab active:cursor-grabbing shrink-0 touch-none"
                        >
                          <GripVertical aria-hidden="true" className="h-3.5 w-3.5" />
                        </span>
                        <span
                          className={cn(
                            "h-7 w-7 rounded-lg border flex items-center justify-center shrink-0",
                            iconBgClass,
                          )}
                        >
                          <Icon className="h-3.5 w-3.5" />
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-foreground truncate">
                            {role.label}
                          </div>
                          <div className="text-[11px] text-muted-foreground truncate">
                            {modelLabel}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {thoughtValue ? (
                          <span className="px-2 py-0.5 rounded-full border border-border/80 bg-muted/60 text-[10px] text-muted-foreground font-medium truncate max-w-[110px]">
                            Thinking: {thoughtLabel}
                          </span>
                        ) : null}
                        {isExpanded ? (
                          <ChevronUp className="h-3.5 w-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                        )}
                      </div>
                    </div>

                    {/* Show read-only preview & tags ONLY when collapsed */}
                    {!isExpanded && (
                      <>
                        {role.instructions && (
                          <p className="text-[11px] text-muted-foreground line-clamp-2 leading-relaxed">
                            {role.instructions}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-1 pt-0.5">
                          {!isRoleEnabled && (
                            <span
                              title="Skipped on next run"
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-medium"
                            >
                              <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/60" />
                              Skipped
                            </span>
                          )}
                          <span className="px-1.5 py-0.5 rounded-full bg-muted/50 text-[10px] text-muted-foreground">
                            {agentName}
                          </span>
                          {role.targetNodeId && (() => {
                            const targetNode = workerNodes.find(
                              (n) => n.id === role.targetNodeId,
                            );
                            return (
                              <span
                                data-testid="role-target-badge"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-sky-500/30 bg-sky-500/10 text-[10px] text-sky-400 font-medium"
                              >
                                <Server className="h-2.5 w-2.5 shrink-0" />
                                {targetNode
                                  ? `${targetNode.name}${targetNode.os ? ` · ${targetNode.os}` : ""}`
                                  : "Remote Node"}
                              </span>
                            );
                          })()}
                          {(modelValue || thoughtValue) && (
                            <span className="px-1.5 py-0.5 rounded-full bg-muted/50 text-[10px] text-muted-foreground">
                              Custom
                            </span>
                          )}
                        </div>
                      </>
                    )}
                  </button>

                  {/* Expanded Inline Editor (replaces read-only body seamlessly) */}
                  {isExpanded && (() => {
                    const showExecutionTarget =
                      role.role !== "planner" && workerNodes.length > 0;
                    const agentChoices = isRemoteTarget
                      ? remoteAgents.map((a) => ({
                          value: a.id,
                          name: a.name,
                        }))
                      : teamworkSupportedAgents.map((a) => ({
                          value: a.id,
                          name: a.name,
                        }));
                    const agentSelectValue = isRemoteTarget
                      ? (role.agentConnectionId ?? "")
                      : teamworkSupportedAgents.some(
                            (a) => a.id === role.agentConnectionId,
                          )
                        ? (role.agentConnectionId ?? "")
                        : "";
                    const agentEmptyOptionLabel = isRemoteTarget
                      ? "Worker default agent"
                      : defaultAgentId &&
                          !teamworkSupportedAgents.some(
                            (a) => a.id === defaultAgentId,
                          )
                        ? "Select a supported agent…"
                        : "Session default agent";

                    const handleAgentChange = (val: string) => {
                      const nextAgentId = val || null;
                      if (isRemoteTarget) {
                        if (nextAgentId !== (role.agentConnectionId || null)) {
                          updateRole(idx, {
                            agentConnectionId: nextAgentId,
                            configOptions: clearModelAndThinkingConfigOptions(
                              role.configOptions,
                              modelKey,
                              thoughtKey,
                            ),
                          });
                        }
                      } else {
                        updateRole(idx, {
                          agentConnectionId: nextAgentId,
                        });
                      }
                    };

                    const handleExecutionTargetChange = (val: string) => {
                      const nextTargetNodeId = val || null;
                      const prevTargetNodeId = role.targetNodeId || null;
                      if (nextTargetNodeId !== prevTargetNodeId) {
                        updateRole(idx, {
                          targetNodeId: nextTargetNodeId,
                          agentConnectionId: null,
                          configOptions: clearModelAndThinkingConfigOptions(
                            role.configOptions,
                            modelKey,
                            thoughtKey,
                          ),
                        });
                      }
                    };

                    const agentSelectControl = (
                      <SearchableConfigSelect
                        ariaLabel={`Agent for ${role.label}`}
                        optionName="Agent"
                        choices={agentChoices}
                        value={agentSelectValue}
                        emptyOptionLabel={agentEmptyOptionLabel}
                        variant="compact"
                        triggerClassName="min-w-0 w-full h-7 px-2 text-xs"
                        onChange={handleAgentChange}
                      />
                    );

                    const roleNameInput = (
                      <input
                        type="text"
                        aria-label={`Role name ${idx + 1}`}
                        value={role.label}
                        onChange={(e) =>
                          updateRole(idx, {
                            label: e.target.value,
                            role: e.target.value
                              .toLowerCase()
                              .replace(/[^a-z0-9_]+/g, "_"),
                          })
                        }
                        className="min-w-0 w-full h-7 px-2 rounded border border-input bg-background text-xs font-medium"
                      />
                    );

                    return (
                    <div className="px-2.5 pb-2.5 pt-2 border-t border-border/60 space-y-2">
                      {showExecutionTarget ? (
                        <>
                          {roleNameInput}

                          <SearchableConfigSelect
                            ariaLabel={`Execution target for ${role.label}`}
                            optionName="Execution Target"
                            choices={workerNodes
                              .filter((n) => n.enabled)
                              .map((n) => ({
                                value: n.id,
                                name: n.os
                                  ? `${n.name} (${n.os}${n.arch ? `/${n.arch}` : ""})`
                                  : n.name,
                              }))}
                            value={role.targetNodeId ?? ""}
                            emptyOptionLabel="Execution Target: Local"
                            variant="compact"
                            triggerClassName="w-full h-7 px-2 text-[11px]"
                            onChange={handleExecutionTargetChange}
                          />

                          {agentSelectControl}

                          {isRemoteTarget && !targetNode && (
                            <div
                              data-testid="remote-node-probe-error"
                              className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300"
                            >
                              Selected worker node is no longer available.
                            </div>
                          )}

                          {isContainerProfile && (
                            <div
                              data-testid="remote-container-note"
                              className="text-[10px] text-muted-foreground"
                            >
                              Container worker uses its default agent; enter a
                              model override below if needed.
                            </div>
                          )}

                          {isProbingNode && (
                            <div
                              data-testid="remote-node-probing"
                              className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground"
                            >
                              <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                              <span>Probing worker node capabilities…</span>
                            </div>
                          )}

                          {!isProbingNode && nodeProbeError && targetNode && (
                            <div
                              data-testid="remote-node-probe-error"
                              role="status"
                              className="flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300"
                            >
                              <span className="min-w-0 break-words">
                                Worker unavailable: {nodeProbeError}
                              </span>
                              <button
                                type="button"
                                onClick={() => retryRemoteNodeProbe(targetNode.id)}
                                className="shrink-0 underline font-medium hover:text-amber-200"
                              >
                                Retry
                              </button>
                            </div>
                          )}

                          {!isProbingNode &&
                            !nodeProbeError &&
                            remoteAgentError &&
                            remoteAgentCacheKey && (
                              <div
                                data-testid="remote-agent-probe-error"
                                role="status"
                                className="flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300"
                              >
                                <span className="min-w-0 break-words">
                                  Could not load remote models: {remoteAgentError}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    retryRemoteAgentProbe(remoteAgentCacheKey)
                                  }
                                  className="shrink-0 underline font-medium hover:text-amber-200"
                                >
                                  Retry
                                </button>
                              </div>
                            )}
                        </>
                      ) : (
                        <div className="grid grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] items-center gap-1.5">
                          {roleNameInput}
                          {agentSelectControl}
                        </div>
                      )}

                      <div className="grid grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)] items-center gap-1.5">
                        {modelOpt && modelOpt.options.length > 0 ? (
                          <SearchableConfigSelect
                            ariaLabel={`Model for ${role.label}`}
                            optionName={modelOpt.name || "Model"}
                            optionId={modelOpt.id}
                            optionCategory={modelOpt.category ?? "model"}
                            choices={modelOpt.options}
                            value={modelValue}
                            emptyOptionLabel={inheritModelLabel}
                            alwaysShowSearch
                            variant="compact"
                            onChange={(val) => setConfigOpt(modelKey, val)}
                          />
                        ) : (
                          <input
                            type="text"
                            placeholder={
                              isProbing ? "Loading models…" : inheritModelLabel
                            }
                            aria-label={`Model for ${role.label}`}
                            value={modelValue}
                            onChange={(e) =>
                              setConfigOpt(modelKey, e.target.value)
                            }
                            className="min-w-0 w-full h-7 px-2 rounded border border-input bg-background text-[11px]"
                          />
                        )}

                        <SearchableConfigSelect
                          ariaLabel={`Thinking level for ${role.label}`}
                          optionName="Thinking level"
                          choices={thinkingChoices.map((choice) => ({
                            value: choice.value,
                            name: `Thinking: ${choice.name}`,
                          }))}
                          value={thoughtValue}
                          emptyOptionLabel={inheritThoughtLabel}
                          variant="compact"
                          onChange={(val) => setConfigOpt(thoughtKey, val)}
                        />
                      </div>

                      <textarea
                        rows={2}
                        placeholder="Role instructions..."
                        aria-label={`Instructions for ${role.label}`}
                        value={role.instructions}
                        onChange={(e) =>
                          updateRole(idx, { instructions: e.target.value })
                        }
                        className="w-full p-2 rounded border border-border/70 bg-background text-[11px] text-foreground resize-none focus:outline-none focus:ring-1 focus:ring-ring"
                      />

                      <div className="flex items-center justify-between pt-0.5 gap-2">
                        <label
                          title="Temporarily skip this role on the next run without deleting its instructions"
                          className="inline-flex items-center gap-1.5 cursor-pointer select-none text-[11px]"
                        >
                          <button
                            type="button"
                            role="switch"
                            aria-checked={isRoleEnabled}
                            aria-label={`Include ${role.label} role in team`}
                            onClick={() =>
                              updateRole(idx, { enabled: !isRoleEnabled })
                            }
                            className={cn(
                              "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                              isRoleEnabled
                                ? "bg-emerald-500"
                                : "bg-muted-foreground/30",
                            )}
                          >
                            <span
                              className={cn(
                                "inline-block h-3 w-3 transform rounded-full bg-white transition-transform",
                                isRoleEnabled
                                  ? "translate-x-3.5"
                                  : "translate-x-0.5",
                              )}
                            />
                          </button>
                          <span
                            className={cn(
                              "font-medium",
                              isRoleEnabled
                                ? "text-emerald-400"
                                : "text-muted-foreground",
                            )}
                          >
                            {isRoleEnabled ? "Include in team" : "Skipped"}
                          </span>
                        </label>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label={`Move ${role.label} up`}
                            title="Move up"
                            disabled={idx === 0}
                            onClick={() => reorderRoles(idx, idx - 1)}
                            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Move ${role.label} down`}
                            title="Move down"
                            disabled={idx === config.roles.length - 1}
                            onClick={() => reorderRoles(idx, idx + 1)}
                            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove ${role.label}`}
                            disabled={config.roles.length <= 1}
                            onClick={() => removeRole(idx)}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-muted-foreground hover:text-red-400 hover:bg-red-500/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-muted-foreground disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>Remove role</span>
                          </button>
                        </div>
                      </div>
                    </div>
                    );
                  })()}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Execution Guardrails Footer */}
      <div className="px-3.5 py-2.5 border-t border-border/60 bg-card/40 space-y-2 text-[11px]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground whitespace-nowrap">
            Execution Guardrails
          </span>
          <span className="px-2 py-0.5 rounded-full border border-border/70 bg-muted/50 text-[10px] text-muted-foreground whitespace-nowrap tabular-nums">
            ~{minMult}x–{maxMult}x token usage · Max {config.maxRetries} retries
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground whitespace-nowrap">
              Max parallel
            </span>
            <div className="inline-flex items-center justify-between rounded-md border border-input bg-background">
              <button
                type="button"
                aria-label="Decrease max parallel workers"
                onClick={() =>
                  onChangeConfig({
                    ...config,
                    maxParallelWorkers: Math.max(1, config.maxParallelWorkers - 1),
                  })
                }
                className="h-6 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
              >
                <Minus className="h-3 w-3" />
              </button>
              <span className="text-center font-mono text-xs tabular-nums">
                {config.maxParallelWorkers}
              </span>
              <button
                type="button"
                aria-label="Increase max parallel workers"
                onClick={() =>
                  onChangeConfig({
                    ...config,
                    maxParallelWorkers: Math.min(8, config.maxParallelWorkers + 1),
                  })
                }
                className="h-6 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-1">
              <span className="text-muted-foreground whitespace-nowrap">
                Max retries
              </span>
              <button
                type="button"
                aria-pressed={config.maxRetries < 0}
                aria-label="Toggle unlimited retries"
                onClick={() =>
                  onChangeConfig({
                    ...config,
                    maxRetries: config.maxRetries < 0 ? 10 : -1,
                  })
                }
                className={cn(
                  "px-1.5 py-0.5 rounded text-[10px] font-medium border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
                  config.maxRetries < 0
                    ? "bg-primary/15 text-primary border-primary/40"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
                title="Allow unlimited rework retries"
              >
                ∞ Unlimited
              </button>
            </div>
            <div className="inline-flex items-center justify-between rounded-md border border-input bg-background">
              <button
                type="button"
                aria-label="Decrease max rework retries"
                disabled={config.maxRetries < 0}
                onClick={() =>
                  onChangeConfig({
                    ...config,
                    maxRetries: Math.max(0, config.maxRetries - 1),
                  })
                }
                className="h-6 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
              >
                <Minus className="h-3 w-3" />
              </button>
              <span className="text-center font-mono text-xs tabular-nums">
                {config.maxRetries < 0 ? "∞" : config.maxRetries}
              </span>
              <button
                type="button"
                aria-label="Increase max rework retries"
                onClick={() =>
                  onChangeConfig({
                    ...config,
                    maxRetries:
                      config.maxRetries < 0
                        ? 10
                        : Math.min(50, config.maxRetries + 1),
                  })
                }
                className="h-6 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>
          </div>
        </div>

        <label className="flex items-center justify-between gap-2 cursor-pointer select-none">
          <span className="text-muted-foreground">
            Pause for Plan Approval before starting workers
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={!config.autoRunPlan}
            aria-label="Pause for Plan Approval before starting workers"
            onClick={() =>
              onChangeConfig({ ...config, autoRunPlan: !config.autoRunPlan })
            }
            className={cn(
              "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors",
              !config.autoRunPlan ? "bg-primary" : "bg-muted-foreground/30",
            )}
          >
            <span
              className={cn(
                "inline-block h-3 w-3 transform rounded-full bg-white transition-transform",
                !config.autoRunPlan ? "translate-x-3.5" : "translate-x-0.5",
              )}
            />
          </button>
        </label>

        <label className="flex items-center justify-between gap-2 cursor-pointer select-none">
          <span className="text-muted-foreground">
            Auto-approve worker tool calls after Plan Approval
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={config.autoApproveWorkers}
            aria-label="Auto-approve worker tool calls after Plan Approval"
            onClick={() =>
              onChangeConfig({
                ...config,
                autoApproveWorkers: !config.autoApproveWorkers,
              })
            }
            className={cn(
              "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60",
              config.autoApproveWorkers
                ? "bg-primary"
                : "bg-muted-foreground/30",
            )}
          >
            <span
              className={cn(
                "inline-block h-3 w-3 transform rounded-full bg-white transition-transform",
                config.autoApproveWorkers
                  ? "translate-x-3.5"
                  : "translate-x-0.5",
              )}
            />
          </button>
        </label>
      </div>
      </div>

      {draggedIdx !== null &&
        dragPointer !== null &&
        config.roles[draggedIdx] &&
        (() => {
          const draggedRole = config.roles[draggedIdx];
          const { Icon, iconBgClass } = getRoleVisualMeta(draggedRole.role);
          return (
            <div
              data-testid="role-drag-ghost"
              aria-hidden="true"
              style={{
                left: dragPointer.x - dragPointer.offsetX,
                top: dragPointer.y - dragPointer.offsetY,
                width: dragPointer.width,
              }}
              className="fixed pointer-events-none z-50 rounded-xl border border-primary/70 bg-card/95 backdrop-blur-sm shadow-2xl px-2.5 py-2 flex items-center gap-2 opacity-95 scale-[1.02]"
            >
              <GripVertical className="h-3.5 w-3.5 text-primary shrink-0" />
              <span
                className={cn(
                  "h-6 w-6 rounded-lg border flex items-center justify-center shrink-0",
                  iconBgClass,
                )}
              >
                <Icon className="h-3 w-3" />
              </span>
              <span className="text-xs font-semibold text-foreground truncate flex-1">
                {draggedRole.label}
              </span>
              <span className="text-[10px] font-medium text-primary/80 shrink-0">
                Reordering...
              </span>
            </div>
          );
        })()}
      <TeamWorkflowDesignerModal
        isOpen={showWorkflowDesigner}
        teamName={activePreset?.name || generatedMeta?.name || "Custom Team"}
        roles={config.roles}
        agents={agents}
        workerNodes={workerNodes}
        initialWorkflowMode={currentWorkflowMode}
        initialWorkflow={config.workflow ?? null}
        onClose={() => setShowWorkflowDesigner(false)}
        onSave={(nextMode, nextWorkflow) => {
          onChangeConfig({
            ...config,
            workflowMode: nextMode,
            workflow: nextWorkflow,
          });
          setShowWorkflowDesigner(false);
        }}
      />

      <TeamImportModal
        isOpen={showImportModal}
        agents={agents}
        workerNodes={workerNodes}
        projectId={projectId ?? null}
        onClose={() => setShowImportModal(false)}
        onLoadIntoDraft={(draft) => {
          onChangeConfig(draft);
          setExpandedRoleIdx(null);
        }}
        onSaveAsPreset={
          onSavePreset
            ? async (input) => {
                const saved = await onSavePreset(input, null);
                const { workflowMode, workflow } = parsePresetWorkflow(saved);
                onChangeConfig({
                  presetId: saved.id,
                  roles: input.roles,
                  maxParallelWorkers: input.maxParallelWorkers ?? 3,
                  maxRetries: input.maxRetries ?? 10,
                  autoRunPlan: input.autoRunPlan ?? false,
                  autoApproveWorkers: input.autoApproveWorkers ?? true,
                  autoRoles: false,
                  workflowMode,
                  workflow,
                });
              }
            : undefined
        }
      />
    </aside>
  );
}
