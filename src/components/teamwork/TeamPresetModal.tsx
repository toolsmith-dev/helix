import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  Save,
  Server,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Users,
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
import {
  buildDefaultTeamRoles,
  type TeamworkDraftConfig,
} from "./TeamworkComposerControl";
import { getRoleVisualMeta } from "./roleVisualMeta";

const EMPTY_CONFIG_OPTIONS: SessionConfigOption[] = [];
const EMPTY_WORKER_NODES: WorkerNode[] = [];

const FALLBACK_THINKING_LEVELS: ConfigOptionChoice[] = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];

export function isBuiltInTeamPreset(preset?: TeamPreset | null): boolean {
  if (!preset) return false;
  return Boolean(
    preset.is_default || preset.id.toLowerCase().startsWith("builtin:"),
  );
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

function parsePresetRoles(
  preset: TeamPreset | null | undefined,
  fallbackRoles: TeamRoleConfig[],
): TeamRoleConfig[] {
  if (!preset) return fallbackRoles;
  try {
    const arr = JSON.parse(preset.roles_json);
    if (Array.isArray(arr) && arr.length > 0) {
      return arr.map((r: TeamRoleConfig) => ({
        role: r.role || "specialist",
        label: r.label || r.role || "Specialist",
        agentConnectionId: r.agentConnectionId ?? null,
        configOptions: { ...(r.configOptions ?? {}) },
        instructions: r.instructions ?? "",
        enabled: r.enabled !== false,
        targetNodeId: r.targetNodeId ?? null,
      }));
    }
  } catch {
    // ignore invalid JSON
  }
  return fallbackRoles;
}

interface DraftSnapshot {
  name: string;
  description: string;
  roles: TeamRoleConfig[];
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  autoMergeWorktrees: boolean;
}

export interface TeamPresetModalProps {
  open: boolean;
  mode: "create" | "edit";
  initialPreset?: TeamPreset | null;
  initialConfig?: TeamworkDraftConfig | null;
  initialExpandedRoleIdx?: number | null;
  /** Optional custom label for the primary save button in create mode (e.g. "Save & Select"). */
  createSubmitLabel?: string;
  agents: AgentConnection[];
  workerNodes?: WorkerNode[];
  projectId?: string | null;
  defaultAgentId?: string | null;
  defaultAgentConfigOptions?: SessionConfigOption[];
  onSave: (
    input: TeamPresetInput,
    existingId?: string | null,
  ) => Promise<TeamPreset>;
  onDelete?: (id: string) => Promise<void>;
  onClose: () => void;
}

export default function TeamPresetModal({
  open,
  mode,
  initialPreset = null,
  initialConfig = null,
  initialExpandedRoleIdx = null,
  createSubmitLabel,
  agents,
  workerNodes = EMPTY_WORKER_NODES,
  projectId = null,
  defaultAgentId = null,
  defaultAgentConfigOptions = EMPTY_CONFIG_OPTIONS,
  onSave,
  onDelete,
  onClose,
}: TeamPresetModalProps) {
  const { t } = useTranslation(["teamwork", "common"]);
  const titleId = useId();
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const isMountedRef = useRef(true);

  const isBuiltIn = mode === "edit" && isBuiltInTeamPreset(initialPreset);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [roles, setRoles] = useState<TeamRoleConfig[]>([]);
  const [maxParallelWorkers, setMaxParallelWorkers] = useState(3);
  const [maxRetries, setMaxRetries] = useState(10);
  const [autoRunPlan, setAutoRunPlan] = useState(false);
  const [autoApproveWorkers, setAutoApproveWorkers] = useState(true);
  const [autoMergeWorktrees, setAutoMergeWorktrees] = useState(true);
  const [expandedRoleIdx, setExpandedRoleIdx] = useState<number | null>(null);
  const [showGuardrails, setShowGuardrails] = useState(false);

  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Build with AI state
  const [aiGoalPrompt, setAiGoalPrompt] = useState("");
  const [aiAgentId, setAiAgentId] = useState(
    () => defaultAgentId ?? agents[0]?.id ?? "",
  );
  const [generatingTeam, setGeneratingTeam] = useState(false);
  const [aiGenerateError, setAiGenerateError] = useState<string | null>(null);
  const [aiDraftApplied, setAiDraftApplied] = useState(false);
  const [preAiSnapshot, setPreAiSnapshot] = useState<DraftSnapshot | null>(
    null,
  );

  const [probedByAgent, setProbedByAgent] = useState<
    Record<string, SessionConfigOption[]>
  >({});
  const [probingAgents, setProbingAgents] = useState<Record<string, boolean>>(
    {},
  );
  const inFlightProbesRef = useRef<Set<string>>(new Set());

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
    };
  }, []);

  // Re-initialize form state whenever the modal opens or target preset/mode changes.
  useEffect(() => {
    if (!open) return;
    const fallbackRoles =
      initialConfig?.roles && initialConfig.roles.length > 0
        ? initialConfig.roles.map((r) => ({
            ...r,
            configOptions: { ...(r.configOptions ?? {}) },
          }))
        : buildDefaultTeamRoles(defaultAgentId ?? agents[0]?.id ?? null);

    if (initialPreset) {
      const copySuffix =
        mode === "create" && !initialPreset.name.endsWith("(Copy)")
          ? " (Copy)"
          : "";
      setName(`${initialPreset.name}${copySuffix}`);
      setDescription(initialPreset.description ?? "");
      setRoles(parsePresetRoles(initialPreset, fallbackRoles));
      setMaxParallelWorkers(initialPreset.max_parallel_workers ?? 3);
      setMaxRetries(initialPreset.max_retries ?? 10);
      setAutoRunPlan(Boolean(initialPreset.auto_run_plan));
      setAutoApproveWorkers(
        typeof initialPreset.auto_approve_workers === "boolean"
          ? initialPreset.auto_approve_workers
          : true,
      );
      setAutoMergeWorktrees(initialPreset.auto_merge_worktrees ?? true);
    } else {
      setName("");
      setDescription("");
      setRoles(fallbackRoles);
      setMaxParallelWorkers(initialConfig?.maxParallelWorkers ?? 3);
      setMaxRetries(initialConfig?.maxRetries ?? 10);
      setAutoRunPlan(initialConfig?.autoRunPlan ?? false);
      setAutoApproveWorkers(initialConfig?.autoApproveWorkers ?? true);
      setAutoMergeWorktrees(initialConfig?.autoMergeWorktrees ?? true);
    }

    setExpandedRoleIdx(initialExpandedRoleIdx ?? null);
    setShowGuardrails(false);
    setNameError(null);
    setFormError(null);
    setSaving(false);
    setConfirmingDelete(false);
    setDeleting(false);
    setAiGoalPrompt("");
    setAiGenerateError(null);
    setAiDraftApplied(false);
    setPreAiSnapshot(null);
    setAiAgentId(defaultAgentId ?? agents[0]?.id ?? "");
  }, [open, mode, initialPreset?.id]);

  // Escape key handler
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (saving || deleting) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, saving, deleting, onClose]);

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
      roles.some((r) => !r.targetNodeId && isUnsupported(r.agentConnectionId))
    );
  }, [agents, roles, defaultAgentId]);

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

  // Probe local agent config options when modal is open
  useEffect(() => {
    if (!open) return;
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
        roles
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
  }, [open, roles, defaultAgentId, defaultAgentConfigOptions]);

  // Load project node mappings when modal is open and workerNodes exist
  useEffect(() => {
    if (!open) return;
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
  }, [open, projectId, workerNodes.length]);

  const mappingsReady =
    !projectId ||
    workerNodes.length === 0 ||
    mappingsLoadedProjectId === projectId;

  // Probe remote worker nodes
  useEffect(() => {
    if (!open) return;
    const neededNodeIds = Array.from(
      new Set(
        roles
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
  }, [open, roles, workerNodes, remoteNodeProbes, remoteProbeNonce]);

  // Probe remote worker agent config options
  useEffect(() => {
    if (!open || !mappingsReady) return;
    const remoteRoles = roles.filter((role) => Boolean(role.targetNodeId));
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
    open,
    roles,
    workerNodes,
    remoteNodeProbes,
    projectNodeMappings,
    mappingsReady,
    remoteProbedByNodeAgent,
    remoteProbeNonce,
  ]);

  if (!open) return null;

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

  const updateRole = (idx: number, patch: Partial<TeamRoleConfig>) => {
    setRoles((prev) =>
      prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
    );
    setFormError(null);
  };

  const addMember = () => {
    const n = roles.length + 1;
    const nextIdx = roles.length;
    setRoles((prev) => [
      ...prev,
      {
        role: `specialist_${n}`,
        label: `Specialist ${n}`,
        agentConnectionId: defaultAgentId ?? agents[0]?.id ?? null,
        configOptions: {},
        instructions: "",
        enabled: true,
      },
    ]);
    setExpandedRoleIdx(nextIdx);
    setFormError(null);
  };

  const removeMember = (idx: number) => {
    if (roles.length <= 1) return;
    setRoles((prev) => prev.filter((_, i) => i !== idx));
    if (expandedRoleIdx === idx) {
      setExpandedRoleIdx(null);
    } else if (expandedRoleIdx !== null && idx < expandedRoleIdx) {
      setExpandedRoleIdx(expandedRoleIdx - 1);
    }
  };

  const reorderRoles = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
    if (fromIdx >= roles.length || toIdx >= roles.length) return;
    setRoles((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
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

  const handleGenerateTeam = async () => {
    const desc = aiGoalPrompt.trim();
    if (!desc || generatingTeam) return;
    setGeneratingTeam(true);
    setAiGenerateError(null);

    const snapshot: DraftSnapshot = {
      name,
      description,
      roles: roles.map((r) => ({
        ...r,
        configOptions: { ...(r.configOptions ?? {}) },
      })),
      maxParallelWorkers,
      maxRetries,
      autoRunPlan,
      autoApproveWorkers,
      autoMergeWorktrees,
    };

    try {
      const generated = await generateTeamPreset({
        description: desc,
        projectId: projectId ?? null,
        agentConnectionId: aiAgentId || defaultAgentId || null,
        currentConfig: {
          roles,
          maxParallelWorkers,
          maxRetries,
          autoRunPlan,
          autoApproveWorkers,
          autoMergeWorktrees,
        },
        currentPresetName: name.trim() || initialPreset?.name || null,
      });
      setPreAiSnapshot(snapshot);
      if (generated.name?.trim()) {
        setName(generated.name.trim());
        setNameError(null);
      }
      if (generated.description !== undefined) {
        setDescription(generated.description);
      }
      if (Array.isArray(generated.roles) && generated.roles.length > 0) {
        setRoles(generated.roles);
      }
      setMaxParallelWorkers(generated.maxParallelWorkers);
      setMaxRetries(generated.maxRetries);
      setAutoRunPlan(generated.autoRunPlan);
      setAutoApproveWorkers(generated.autoApproveWorkers);
      setAutoMergeWorktrees(generated.autoMergeWorktrees ?? true);
      setExpandedRoleIdx(null);
      setAiDraftApplied(true);
    } catch (err) {
      setAiGenerateError(
        err instanceof Error
          ? err.message
          : String(err || "Failed to generate team"),
      );
    } finally {
      setGeneratingTeam(false);
    }
  };

  const handleUndoAiDraft = () => {
    if (!preAiSnapshot) return;
    setName(preAiSnapshot.name);
    setDescription(preAiSnapshot.description);
    setRoles(preAiSnapshot.roles);
    setMaxParallelWorkers(preAiSnapshot.maxParallelWorkers);
    setMaxRetries(preAiSnapshot.maxRetries);
    setAutoRunPlan(preAiSnapshot.autoRunPlan);
    setAutoApproveWorkers(preAiSnapshot.autoApproveWorkers);
    setAutoMergeWorktrees(preAiSnapshot.autoMergeWorktrees);
    setAiDraftApplied(false);
    setPreAiSnapshot(null);
  };

  const savePreset = async (saveAsCopy: boolean) => {
    if (saving || deleting) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError(t("teamwork:presetModal.validation.nameRequired"));
      nameInputRef.current?.focus();
      return;
    }

    const activeCount = roles.filter((r) => r.enabled !== false).length;
    if (activeCount === 0) {
      setFormError(t("teamwork:presetModal.validation.atLeastOneMember"));
      return;
    }

    const emptyLabelIdx = roles.findIndex((r) => !r.label.trim());
    if (emptyLabelIdx >= 0) {
      setFormError(t("teamwork:presetModal.validation.roleNameRequired"));
      setExpandedRoleIdx(emptyLabelIdx);
      return;
    }

    setNameError(null);
    setFormError(null);
    setSaving(true);
    try {
      const sanitizedRoles: TeamRoleConfig[] = roles.map((r, idx) => {
        const cleanLabel = r.label.trim();
        const cleanRoleKey =
          r.role.trim() ||
          cleanLabel.toLowerCase().replace(/[^a-z0-9_]+/g, "_") ||
          `specialist_${idx + 1}`;
        return {
          ...r,
          label: cleanLabel,
          role: cleanRoleKey,
        };
      });

      const targetExistingId =
        mode === "edit" && !saveAsCopy && !isBuiltIn
          ? (initialPreset?.id ?? null)
          : null;

      await onSave(
        {
          name: trimmedName,
          description: description.trim(),
          projectId: projectId ?? null,
          roles: sanitizedRoles,
          maxParallelWorkers,
          maxRetries,
          autoRunPlan,
          autoApproveWorkers,
          autoMergeWorktrees,
          isDefault: false,
        },
        targetExistingId,
      );
      onClose();
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : String(err || t("teamwork:presetModal.validation.saveFailed")),
      );
    } finally {
      if (isMountedRef.current) {
        setSaving(false);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await savePreset(isBuiltIn);
  };

  const handleDelete = async () => {
    if (!onDelete || !initialPreset || isBuiltIn || deleting || saving) return;
    setDeleting(true);
    setFormError(null);
    try {
      await onDelete(initialPreset.id);
      onClose();
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : String(err || t("teamwork:presetModal.validation.deleteFailed")),
      );
      setConfirmingDelete(false);
    } finally {
      if (isMountedRef.current) {
        setDeleting(false);
      }
    }
  };

  const activeRolesCount = roles.filter((r) => r.enabled !== false).length;
  const minMult = activeRolesCount;
  const maxMult =
    maxRetries < 0
      ? activeRolesCount
      : activeRolesCount * (1 + Math.max(0, maxRetries));

  const primarySaveLabel = isBuiltIn
    ? t("teamwork:presetModal.actions.saveAsCustomCopy")
    : mode === "edit"
      ? t("teamwork:presetModal.actions.saveChanges")
      : (createSubmitLabel ?? t("teamwork:presetModal.actions.saveTeam"));

  const modalContent = (
    <div
      data-testid="team-preset-modal-backdrop"
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-[2px] p-0 sm:p-4"
      onClick={() => {
        if (!saving && !deleting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="w-full h-[100dvh] sm:h-auto sm:max-w-2xl sm:max-h-[88dvh] flex flex-col rounded-none sm:rounded-xl border-0 sm:border sm:border-border bg-background text-foreground shadow-2xl overflow-hidden pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:pt-0 sm:pb-0"
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-border bg-card/60">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg border border-violet-500/30 bg-violet-500/15 text-violet-600 dark:text-violet-300 flex items-center justify-center shrink-0">
              <Users className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2
                  id={titleId}
                  className="text-sm font-semibold text-foreground truncate"
                >
                  {isBuiltIn
                    ? t("teamwork:presetModal.titleCustomizeBuiltIn")
                    : mode === "edit"
                      ? t("teamwork:presetModal.titleEdit")
                      : t("teamwork:presetModal.titleCreate")}
                </h2>
                {mode === "edit" && (
                  <span
                    className={cn(
                      "px-1.5 py-0.5 rounded text-[10px] font-medium border shrink-0",
                      isBuiltIn
                        ? "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300"
                        : "border-border bg-muted/60 text-muted-foreground",
                    )}
                  >
                    {isBuiltIn
                      ? t("teamwork:presetModal.badgeBuiltIn")
                      : t("teamwork:presetModal.badgeCustom")}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-muted-foreground truncate">
                {isBuiltIn
                  ? t("teamwork:presetModal.subtitleBuiltIn")
                  : mode === "edit"
                    ? t("teamwork:presetModal.subtitleEdit")
                    : t("teamwork:presetModal.subtitleCreate")}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label={t("teamwork:presetModal.closeAria")}
            disabled={saving || deleting}
            onClick={onClose}
            className="shrink-0 h-9 w-9 sm:h-8 sm:w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <form
          id="team-preset-modal-form"
          onSubmit={handleSubmit}
          className="flex-1 min-h-0 flex flex-col overflow-hidden"
        >
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 sm:px-5 py-4 space-y-5">
            {formError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span className="min-w-0 break-words">{formError}</span>
              </div>
            )}

            {unsupportedRoleOrDefault && (
              <div
                role="alert"
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200 leading-relaxed"
              >
                {t("teamwork:presetModal.hermesWarning")}
              </div>
            )}

            {/* 1. Prominent Build with AI Prompt Bar */}
            <section
              aria-label={t("teamwork:presetModal.buildWithAi.title")}
              className="rounded-xl border border-violet-500/30 bg-violet-500/[0.06] dark:bg-violet-500/[0.08] p-3.5 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Sparkles className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400 shrink-0" />
                  <span className="text-xs font-semibold text-foreground">
                    {t("teamwork:presetModal.buildWithAi.title")}
                  </span>
                  <span className="text-[11px] text-muted-foreground hidden sm:inline">
                    {t("teamwork:presetModal.buildWithAi.subtitle")}
                  </span>
                </div>
                {agents.length > 1 && (
                  <SearchableConfigSelect
                    ariaLabel={t("teamwork:presetModal.buildWithAi.agentAria")}
                    optionName={t(
                      "teamwork:presetModal.buildWithAi.agentOptionName",
                    )}
                    choices={agents.map((a) => ({
                      value: a.id,
                      name: a.name,
                    }))}
                    value={aiAgentId}
                    variant="compact"
                    triggerClassName="h-7 px-2 text-[11px] max-w-[160px]"
                    onChange={setAiAgentId}
                  />
                )}
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <input
                  type="text"
                  aria-label={t("teamwork:presetModal.buildWithAi.inputAria")}
                  placeholder={
                    mode === "edit"
                      ? t("teamwork:presetModal.buildWithAi.placeholderEdit")
                      : t("teamwork:presetModal.buildWithAi.placeholderCreate")
                  }
                  value={aiGoalPrompt}
                  onChange={(e) => {
                    setAiGoalPrompt(e.target.value);
                    if (aiGenerateError) setAiGenerateError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleGenerateTeam();
                    }
                  }}
                  className="w-full sm:flex-1 min-w-0 h-9 shrink-0 px-3 rounded-lg border border-border bg-background text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-violet-500/40"
                />
                <Button
                  type="button"
                  size="sm"
                  disabled={generatingTeam || !aiGoalPrompt.trim()}
                  onClick={() => void handleGenerateTeam()}
                  className="h-9 px-3.5 text-xs shrink-0"
                >
                  {generatingTeam ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                      {t("teamwork:presetModal.buildWithAi.generating")}
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5 mr-1.5" />
                      {t("teamwork:presetModal.buildWithAi.generate")}
                    </>
                  )}
                </Button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] text-muted-foreground mr-0.5">
                  {t("teamwork:presetModal.buildWithAi.tryLabel")}
                </span>
                {[
                  {
                    key: "fullStack",
                    label: t(
                      "teamwork:presetModal.buildWithAi.starters.fullStackLabel",
                    ),
                    text: t(
                      "teamwork:presetModal.buildWithAi.starters.fullStackText",
                    ),
                  },
                  {
                    key: "refactor",
                    label: t(
                      "teamwork:presetModal.buildWithAi.starters.refactorLabel",
                    ),
                    text: t(
                      "teamwork:presetModal.buildWithAi.starters.refactorText",
                    ),
                  },
                  {
                    key: "uiAccessibility",
                    label: t(
                      "teamwork:presetModal.buildWithAi.starters.uiAccessibilityLabel",
                    ),
                    text: t(
                      "teamwork:presetModal.buildWithAi.starters.uiAccessibilityText",
                    ),
                  },
                ].map((starter) => (
                  <button
                    key={starter.key}
                    type="button"
                    onClick={() => setAiGoalPrompt(starter.text)}
                    className="px-2 py-0.5 rounded-full border border-border/80 bg-background/80 hover:bg-accent text-[10px] text-muted-foreground hover:text-foreground transition-colors"
                  >
                    {starter.label}
                  </button>
                ))}
              </div>

              {aiGenerateError && (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
                >
                  {aiGenerateError}
                </div>
              )}

              {aiDraftApplied && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300"
                >
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {t("teamwork:presetModal.buildWithAi.draftAppliedPrefix")}{" "}
                      <strong>{primarySaveLabel}</strong>.
                    </span>
                  </span>
                  {preAiSnapshot && (
                    <button
                      type="button"
                      onClick={handleUndoAiDraft}
                      className="inline-flex items-center gap-1 text-[11px] font-medium underline hover:opacity-80 shrink-0"
                    >
                      <RotateCcw className="h-3 w-3" />
                      {t("teamwork:presetModal.buildWithAi.undoDraft")}
                    </button>
                  )}
                </div>
              )}
            </section>

            {/* 2. Team Details */}
            <section
              aria-label={t("teamwork:presetModal.details.title")}
              className="space-y-3"
            >
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("teamwork:presetModal.details.title")}
              </h3>

              <div className="rounded-xl border border-border bg-card/30 p-3.5 space-y-3">
                <div className="space-y-1">
                  <label
                    htmlFor="team-preset-name"
                    className="text-xs font-medium text-foreground"
                  >
                    {t("teamwork:presetModal.details.nameLabel")}{" "}
                    <span className="text-destructive">*</span>
                  </label>
                  <input
                    ref={nameInputRef}
                    id="team-preset-name"
                    type="text"
                    placeholder={t("teamwork:presetModal.details.namePlaceholder")}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (nameError) setNameError(null);
                    }}
                    aria-invalid={Boolean(nameError)}
                    className={cn(
                      "w-full h-9 px-3 rounded-lg border bg-background text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-violet-500/40",
                      nameError ? "border-destructive" : "border-input",
                    )}
                  />
                  {nameError && (
                    <p role="alert" className="text-[11px] text-destructive">
                      {nameError}
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="team-preset-description"
                    className="text-xs font-medium text-foreground"
                  >
                    {t("teamwork:presetModal.details.descriptionLabel")}{" "}
                    <span className="font-normal text-muted-foreground">
                      {t("teamwork:presetModal.details.optional")}
                    </span>
                  </label>
                  <textarea
                    id="team-preset-description"
                    rows={2}
                    placeholder={t(
                      "teamwork:presetModal.details.descriptionPlaceholder",
                    )}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-input bg-background text-xs text-foreground placeholder:text-muted-foreground resize-none focus:outline-none focus:ring-2 focus:ring-violet-500/40"
                  />
                </div>
              </div>
            </section>

            {/* 3. Members */}
            <section
              aria-label={t("teamwork:presetModal.members.sectionAria")}
              className="space-y-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("teamwork:presetModal.members.title")}
                  </h3>
                  <span className="px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-medium tabular-nums">
                    {t("teamwork:presetModal.members.activeCount", {
                      count: activeRolesCount,
                    })}
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={addMember}
                  className="h-7 px-2.5 text-[11px]"
                >
                  <Plus className="h-3 w-3 mr-1" />
                  {t("teamwork:presetModal.members.addMember")}
                </Button>
              </div>

              <div className="relative pl-4 space-y-2">
                <div
                  aria-hidden="true"
                  className="absolute left-[5px] top-5 bottom-5 w-px bg-border"
                />

                {roles.map((role, idx) => {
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
                    targetNode &&
                      isLiveRemoteNode &&
                      probingNodes[targetNode.id],
                  );
                  const nodeProbeError =
                    targetNode && isLiveRemoteNode
                      ? (remoteNodeErrors[targetNode.id] ?? null)
                      : null;
                  const remoteAgentError = remoteAgentCacheKey
                    ? (remoteAgentErrors[remoteAgentCacheKey] ?? null)
                    : null;

                  const agentName = isRemoteTarget
                    ? role.agentConnectionId
                      ? (remoteAgents.find(
                          (a) => a.id === role.agentConnectionId,
                        )?.name ?? role.agentConnectionId)
                      : t("teamwork:presetModal.members.workerDefaultAgent")
                    : (agents.find(
                        (a) =>
                          a.id === (role.agentConnectionId || defaultAgentId),
                      )?.name ?? t("teamwork:presetModal.members.defaultAgent"));

                  const remoteDefaultModelName =
                    modelOpt?.options.find(
                      (o) => o.value === modelOpt.currentValue,
                    )?.name ??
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
                      ? t(
                          "teamwork:presetModal.members.workerDefaultModelWithName",
                          { name: remoteDefaultModelName },
                        )
                      : t("teamwork:presetModal.members.workerDefaultModel")
                    : sessionModelName
                      ? t("teamwork:presetModal.members.inheritsModelWithName", {
                          name: sessionModelName,
                        })
                      : t("teamwork:presetModal.members.inheritsSessionModel");
                  const inheritThoughtLabel = isRemoteTarget
                    ? remoteDefaultThoughtName
                      ? t(
                          "teamwork:presetModal.members.workerDefaultModelWithName",
                          { name: remoteDefaultThoughtName },
                        )
                      : t("teamwork:presetModal.members.workerDefaultThinking")
                    : sessionThinkingName
                      ? t("teamwork:presetModal.members.inheritsModelWithName", {
                          name: sessionThinkingName,
                        })
                      : t("teamwork:presetModal.members.inheritsThinking");

                  const modelLabel =
                    modelOpt?.options.find((o) => o.value === modelValue)
                      ?.name ??
                    (modelValue || inheritModelLabel);
                  const thoughtLabel =
                    thinkingChoices.find((o) => o.value === thoughtValue)
                      ?.name ?? thoughtValue;

                  const setConfigOpt = (key: string, val: string) => {
                    const nextOpts = { ...role.configOptions };
                    if (val.trim()) nextOpts[key] = val;
                    else delete nextOpts[key];
                    updateRole(idx, { configOptions: nextOpts });
                  };

                  const isRoleEnabled = role.enabled !== false;

                  return (
                    <div key={idx} className="relative">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "absolute -left-4 top-4 h-2.5 w-2.5 rounded-full ring-4",
                          isRoleEnabled
                            ? dotClass
                            : "bg-muted-foreground/40 ring-muted/20",
                        )}
                      />

                      <div
                        className={cn(
                          "rounded-xl border border-border bg-card/50 transition-colors overflow-hidden",
                          isExpanded && activeCardClass,
                          !isRoleEnabled && "opacity-60",
                        )}
                      >
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          aria-label={t(
                            "teamwork:presetModal.members.configureRoleAria",
                            {
                              role:
                                role.label ||
                                t("teamwork:presetModal.members.roleFallback", {
                                  index: idx + 1,
                                }),
                            },
                          )}
                          onClick={() =>
                            setExpandedRoleIdx(isExpanded ? null : idx)
                          }
                          className="w-full text-left p-3 hover:bg-muted/30 transition-colors space-y-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500/50"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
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
                                  {role.label ||
                                    t(
                                      "teamwork:presetModal.members.roleFallback",
                                      { index: idx + 1 },
                                    )}
                                </div>
                                <div className="text-[11px] text-muted-foreground truncate">
                                  {agentName} · {modelLabel}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {thoughtValue ? (
                                <span className="hidden sm:inline-flex px-2 py-0.5 rounded-full border border-border bg-muted/60 text-[10px] text-muted-foreground font-medium truncate max-w-[110px]">
                                  {t(
                                    "teamwork:presetModal.members.thinkingBadge",
                                    { level: thoughtLabel },
                                  )}
                                </span>
                              ) : null}
                              {isExpanded ? (
                                <ChevronUp className="h-4 w-4 text-muted-foreground" />
                              ) : (
                                <ChevronDown className="h-4 w-4 text-muted-foreground" />
                              )}
                            </div>
                          </div>

                          {!isExpanded && (
                            <>
                              {role.instructions && (
                                <p className="text-[11px] text-muted-foreground line-clamp-2 leading-relaxed">
                                  {role.instructions}
                                </p>
                              )}
                              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                {!isRoleEnabled && (
                                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground text-[10px] font-medium">
                                    {t("teamwork:presetModal.members.skipped")}
                                  </span>
                                )}
                                {role.targetNodeId && (() => {
                                  const node = workerNodes.find(
                                    (n) => n.id === role.targetNodeId,
                                  );
                                  return (
                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border border-sky-500/30 bg-sky-500/10 text-[10px] text-sky-600 dark:text-sky-400 font-medium">
                                      <Server className="h-2.5 w-2.5 shrink-0" />
                                      {node
                                        ? `${node.name}${node.os ? ` · ${node.os}` : ""}`
                                        : t(
                                            "teamwork:presetModal.members.remoteNode",
                                          )}
                                    </span>
                                  );
                                })()}
                              </div>
                            </>
                          )}
                        </button>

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
                            ? t("teamwork:presetModal.members.workerDefaultAgent")
                            : defaultAgentId &&
                                !teamworkSupportedAgents.some(
                                  (a) => a.id === defaultAgentId,
                                )
                              ? t(
                                  "teamwork:presetModal.members.selectSupportedAgent",
                                )
                              : t(
                                  "teamwork:presetModal.members.sessionDefaultAgent",
                                );

                          const handleAgentChange = (val: string) => {
                            const nextAgentId = val || null;
                            if (isRemoteTarget) {
                              if (
                                nextAgentId !== (role.agentConnectionId || null)
                              ) {
                                updateRole(idx, {
                                  agentConnectionId: nextAgentId,
                                  configOptions:
                                    clearModelAndThinkingConfigOptions(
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
                                configOptions:
                                  clearModelAndThinkingConfigOptions(
                                    role.configOptions,
                                    modelKey,
                                    thoughtKey,
                                  ),
                              });
                            }
                          };

                          return (
                            <div className="px-3 pb-3 pt-2.5 border-t border-border/60 space-y-2.5 bg-background/60">
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <div className="space-y-1">
                                  <label className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                                    {t(
                                      "teamwork:presetModal.members.roleNameLabel",
                                    )}
                                  </label>
                                  <input
                                    type="text"
                                    aria-label={t(
                                      "teamwork:presetModal.members.roleNameAria",
                                      { index: idx + 1 },
                                    )}
                                    value={role.label}
                                    onChange={(e) =>
                                      updateRole(idx, {
                                        label: e.target.value,
                                        role: e.target.value
                                          .toLowerCase()
                                          .replace(/[^a-z0-9_]+/g, "_"),
                                      })
                                    }
                                    className="min-w-0 w-full h-8 px-2.5 rounded-md border border-input bg-background text-xs font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-violet-500/40"
                                  />
                                </div>

                                <div className="space-y-1">
                                  <label className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                                    {t("teamwork:presetModal.members.agentLabel")}
                                  </label>
                                  <SearchableConfigSelect
                                    ariaLabel={t(
                                      "teamwork:presetModal.members.agentAria",
                                      { role: role.label },
                                    )}
                                    optionName={t(
                                      "teamwork:presetModal.members.agentLabel",
                                    )}
                                    choices={agentChoices}
                                    value={agentSelectValue}
                                    emptyOptionLabel={agentEmptyOptionLabel}
                                    variant="compact"
                                    triggerClassName="min-w-0 w-full h-8 px-2.5 text-xs"
                                    onChange={handleAgentChange}
                                  />
                                </div>
                              </div>

                              {showExecutionTarget && (
                                <div className="space-y-1.5">
                                  <label className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                                    {t(
                                      "teamwork:presetModal.members.executionTargetLabel",
                                    )}
                                  </label>
                                  <SearchableConfigSelect
                                    ariaLabel={t(
                                      "teamwork:presetModal.members.executionTargetAria",
                                      { role: role.label },
                                    )}
                                    optionName={t(
                                      "teamwork:presetModal.members.executionTargetLabel",
                                    )}
                                    choices={workerNodes
                                      .filter((n) => n.enabled)
                                      .map((n) => ({
                                        value: n.id,
                                        name: n.os
                                          ? `${n.name} (${n.os}${n.arch ? `/${n.arch}` : ""})`
                                          : n.name,
                                      }))}
                                    value={role.targetNodeId ?? ""}
                                    emptyOptionLabel={t(
                                      "teamwork:presetModal.members.executionTargetLocal",
                                    )}
                                    variant="compact"
                                    triggerClassName="w-full h-8 px-2.5 text-xs"
                                    onChange={handleExecutionTargetChange}
                                  />

                                  {isRemoteTarget && !targetNode && (
                                    <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300">
                                      {t(
                                        "teamwork:presetModal.members.workerUnavailableNode",
                                      )}
                                    </div>
                                  )}
                                  {isContainerProfile && (
                                    <div className="text-[10px] text-muted-foreground">
                                      {t(
                                        "teamwork:presetModal.members.containerWorkerHint",
                                      )}
                                    </div>
                                  )}
                                  {isProbingNode && (
                                    <div className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground">
                                      <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                                      <span>
                                        {t(
                                          "teamwork:presetModal.members.probingWorker",
                                        )}
                                      </span>
                                    </div>
                                  )}
                                  {!isProbingNode &&
                                    nodeProbeError &&
                                    targetNode && (
                                      <div
                                        role="status"
                                        className="flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300"
                                      >
                                        <span className="min-w-0 break-words">
                                          {t(
                                            "teamwork:presetModal.members.workerUnavailableError",
                                            { error: nodeProbeError },
                                          )}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            retryRemoteNodeProbe(targetNode.id)
                                          }
                                          className="shrink-0 underline font-medium"
                                        >
                                          {t("common:actions.retry")}
                                        </button>
                                      </div>
                                    )}
                                  {!isProbingNode &&
                                    !nodeProbeError &&
                                    remoteAgentError &&
                                    remoteAgentCacheKey && (
                                      <div
                                        role="status"
                                        className="flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300"
                                      >
                                        <span className="min-w-0 break-words">
                                          {t(
                                            "teamwork:presetModal.members.remoteModelsError",
                                            { error: remoteAgentError },
                                          )}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            retryRemoteAgentProbe(
                                              remoteAgentCacheKey,
                                            )
                                          }
                                          className="shrink-0 underline font-medium"
                                        >
                                          {t("common:actions.retry")}
                                        </button>
                                      </div>
                                    )}
                                </div>
                              )}

                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <div className="space-y-1">
                                  <label className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                                    {t("teamwork:presetModal.members.modelLabel")}
                                  </label>
                                  {modelOpt && modelOpt.options.length > 0 ? (
                                    <SearchableConfigSelect
                                      ariaLabel={t(
                                        "teamwork:presetModal.members.modelAria",
                                        { role: role.label },
                                      )}
                                      optionName={
                                        modelOpt.name ||
                                        t("teamwork:presetModal.members.modelLabel")
                                      }
                                      optionId={modelOpt.id}
                                      optionCategory={
                                        modelOpt.category ?? "model"
                                      }
                                      choices={modelOpt.options}
                                      value={modelValue}
                                      emptyOptionLabel={inheritModelLabel}
                                      alwaysShowSearch
                                      variant="compact"
                                      triggerClassName="min-w-0 w-full h-8 px-2.5 text-xs"
                                      onChange={(val) =>
                                        setConfigOpt(modelKey, val)
                                      }
                                    />
                                  ) : (
                                    <input
                                      type="text"
                                      placeholder={
                                        isProbing
                                          ? t(
                                              "teamwork:presetModal.members.loadingModels",
                                            )
                                          : inheritModelLabel
                                      }
                                      aria-label={t(
                                        "teamwork:presetModal.members.modelAria",
                                        { role: role.label },
                                      )}
                                      value={modelValue}
                                      onChange={(e) =>
                                        setConfigOpt(modelKey, e.target.value)
                                      }
                                      className="min-w-0 w-full h-8 px-2.5 rounded-md border border-input bg-background text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-violet-500/40"
                                    />
                                  )}
                                </div>

                                <div className="space-y-1">
                                  <label className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                                    {t(
                                      "teamwork:presetModal.members.thinkingLevelLabel",
                                    )}
                                  </label>
                                  <SearchableConfigSelect
                                    ariaLabel={t(
                                      "teamwork:presetModal.members.thinkingLevelAria",
                                      { role: role.label },
                                    )}
                                    optionName={t(
                                      "teamwork:presetModal.members.thinkingLevelOptionName",
                                    )}
                                    choices={thinkingChoices.map((choice) => ({
                                      value: choice.value,
                                      name: t(
                                        "teamwork:presetModal.members.thinkingBadge",
                                        { level: choice.name },
                                      ),
                                    }))}
                                    value={thoughtValue}
                                    emptyOptionLabel={inheritThoughtLabel}
                                    variant="compact"
                                    triggerClassName="min-w-0 w-full h-8 px-2.5 text-xs"
                                    onChange={(val) =>
                                      setConfigOpt(thoughtKey, val)
                                    }
                                  />
                                </div>
                              </div>

                              <div className="space-y-1">
                                <label className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                                  {t(
                                    "teamwork:presetModal.members.instructionsLabel",
                                  )}
                                </label>
                                <textarea
                                  rows={2}
                                  placeholder={t(
                                    "teamwork:presetModal.members.instructionsPlaceholder",
                                  )}
                                  aria-label={t(
                                    "teamwork:presetModal.members.instructionsAria",
                                    { role: role.label },
                                  )}
                                  value={role.instructions}
                                  onChange={(e) =>
                                    updateRole(idx, {
                                      instructions: e.target.value,
                                    })
                                  }
                                  className="w-full p-2.5 rounded-md border border-input bg-background text-xs text-foreground resize-none focus:outline-none focus:ring-2 focus:ring-violet-500/40"
                                />
                              </div>

                              <div className="flex flex-wrap items-center justify-between pt-1 gap-2">
                                <label className="inline-flex items-center gap-2 cursor-pointer select-none text-xs">
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={isRoleEnabled}
                                    aria-label={t(
                                      "teamwork:presetModal.members.includeRoleAria",
                                      { role: role.label },
                                    )}
                                    onClick={() =>
                                      updateRole(idx, {
                                        enabled: !isRoleEnabled,
                                      })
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
                                      "text-[11px] font-medium",
                                      isRoleEnabled
                                        ? "text-emerald-600 dark:text-emerald-400"
                                        : "text-muted-foreground",
                                    )}
                                  >
                                    {isRoleEnabled
                                      ? t(
                                          "teamwork:presetModal.members.includeInTeam",
                                        )
                                      : t("teamwork:presetModal.members.skipped")}
                                  </span>
                                </label>

                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    aria-label={t(
                                      "teamwork:presetModal.members.moveUpAria",
                                      { role: role.label },
                                    )}
                                    title={t(
                                      "teamwork:presetModal.members.moveUp",
                                    )}
                                    disabled={idx === 0}
                                    onClick={() => reorderRoles(idx, idx - 1)}
                                    className="p-1.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                                  >
                                    <ArrowUp className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={t(
                                      "teamwork:presetModal.members.moveDownAria",
                                      { role: role.label },
                                    )}
                                    title={t(
                                      "teamwork:presetModal.members.moveDown",
                                    )}
                                    disabled={idx === roles.length - 1}
                                    onClick={() => reorderRoles(idx, idx + 1)}
                                    className="p-1.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                                  >
                                    <ArrowDown className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={t(
                                      "teamwork:presetModal.members.removeAria",
                                      { role: role.label },
                                    )}
                                    disabled={roles.length <= 1}
                                    onClick={() => removeMember(idx)}
                                    className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                    <span>
                                      {t("teamwork:presetModal.members.remove")}
                                    </span>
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
            </section>

            {/* 4. Collapsible Execution Guardrails */}
            <section
              aria-label={t("teamwork:presetModal.guardrails.title")}
              className="rounded-xl border border-border bg-card/30 overflow-hidden"
            >
              <button
                type="button"
                aria-expanded={showGuardrails}
                onClick={() => setShowGuardrails((v) => !v)}
                className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-muted/30 transition-colors"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span className="text-xs font-semibold text-foreground shrink-0">
                    {t("teamwork:presetModal.guardrails.title")}
                  </span>
                  <span className="text-[11px] text-muted-foreground truncate tabular-nums">
                    {t("teamwork:presetModal.guardrails.summary", {
                      parallel: maxParallelWorkers,
                      retries: maxRetries < 0 ? "∞" : maxRetries,
                      mode: !autoRunPlan
                        ? t("teamwork:presetModal.guardrails.modePlanApproval")
                        : t("teamwork:presetModal.guardrails.modeAutoRun"),
                    })}
                  </span>
                </div>
                {showGuardrails ? (
                  <ChevronUp className="h-4 w-4 text-muted-foreground shrink-0" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
                )}
              </button>

              {showGuardrails && (
                <div className="px-3.5 pb-3.5 pt-2.5 border-t border-border/60 space-y-3 text-xs">
                  <div className="flex justify-end">
                    <span className="px-2 py-0.5 rounded-full border border-border bg-muted/50 text-[10px] text-muted-foreground tabular-nums">
                      {maxRetries < 0
                        ? t(
                            "teamwork:presetModal.guardrails.tokenUsageUnlimited",
                            { min: minMult },
                          )
                        : t(
                            "teamwork:presetModal.guardrails.tokenUsageBounded",
                            {
                              min: minMult,
                              max: maxMult,
                              retries: maxRetries,
                            },
                          )}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] text-muted-foreground">
                        {t("teamwork:presetModal.guardrails.maxParallelWorkers")}
                      </span>
                      <div className="inline-flex items-center justify-between rounded-md border border-input bg-background h-8">
                        <button
                          type="button"
                          aria-label={t(
                            "teamwork:presetModal.guardrails.decreaseParallelAria",
                          )}
                          onClick={() =>
                            setMaxParallelWorkers((v) => Math.max(1, v - 1))
                          }
                          className="h-full w-8 flex items-center justify-center text-muted-foreground hover:text-foreground"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="text-center font-mono text-xs tabular-nums">
                          {maxParallelWorkers}
                        </span>
                        <button
                          type="button"
                          aria-label={t(
                            "teamwork:presetModal.guardrails.increaseParallelAria",
                          )}
                          onClick={() =>
                            setMaxParallelWorkers((v) => Math.min(8, v + 1))
                          }
                          className="h-full w-8 flex items-center justify-center text-muted-foreground hover:text-foreground"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-muted-foreground">
                          {t("teamwork:presetModal.guardrails.maxReworkRetries")}
                        </span>
                        <button
                          type="button"
                          aria-pressed={maxRetries < 0}
                          aria-label={t(
                            "teamwork:presetModal.guardrails.toggleUnlimitedAria",
                          )}
                          onClick={() => setMaxRetries((v) => (v < 0 ? 10 : -1))}
                          className={cn(
                            "px-1.5 py-0.5 rounded text-[10px] font-medium border transition-colors",
                            maxRetries < 0
                              ? "bg-primary/15 text-primary border-primary/40"
                              : "border-border text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {t("teamwork:presetModal.guardrails.unlimited")}
                        </button>
                      </div>
                      <div className="inline-flex items-center justify-between rounded-md border border-input bg-background h-8">
                        <button
                          type="button"
                          aria-label={t(
                            "teamwork:presetModal.guardrails.decreaseRetriesAria",
                          )}
                          disabled={maxRetries < 0}
                          onClick={() =>
                            setMaxRetries((v) => Math.max(0, v - 1))
                          }
                          className="h-full w-8 flex items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-40"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <span className="text-center font-mono text-xs tabular-nums">
                          {maxRetries < 0 ? "∞" : maxRetries}
                        </span>
                        <button
                          type="button"
                          aria-label={t(
                            "teamwork:presetModal.guardrails.increaseRetriesAria",
                          )}
                          onClick={() =>
                            setMaxRetries((v) =>
                              v < 0 ? 10 : Math.min(50, v + 1),
                            )
                          }
                          className="h-full w-8 flex items-center justify-center text-muted-foreground hover:text-foreground"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-2 pt-1">
                    <label className="flex items-center justify-between gap-3 cursor-pointer select-none">
                      <span className="text-[11px] text-muted-foreground">
                        {t(
                          "teamwork:presetModal.guardrails.pauseForPlanApproval",
                        )}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={!autoRunPlan}
                        aria-label={t(
                          "teamwork:presetModal.guardrails.pauseForPlanApproval",
                        )}
                        onClick={() => setAutoRunPlan((v) => !v)}
                        className={cn(
                          "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors",
                          !autoRunPlan ? "bg-primary" : "bg-muted-foreground/30",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block h-3 w-3 transform rounded-full bg-white transition-transform",
                            !autoRunPlan ? "translate-x-3.5" : "translate-x-0.5",
                          )}
                        />
                      </button>
                    </label>

                    <label className="flex items-center justify-between gap-3 cursor-pointer select-none">
                      <span className="text-[11px] text-muted-foreground">
                        {t("teamwork:presetModal.guardrails.autoApproveWorkers")}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={autoApproveWorkers}
                        aria-label={t(
                          "teamwork:presetModal.guardrails.autoApproveWorkers",
                        )}
                        onClick={() => setAutoApproveWorkers((v) => !v)}
                        className={cn(
                          "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors",
                          autoApproveWorkers
                            ? "bg-primary"
                            : "bg-muted-foreground/30",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block h-3 w-3 transform rounded-full bg-white transition-transform",
                            autoApproveWorkers
                              ? "translate-x-3.5"
                              : "translate-x-0.5",
                          )}
                        />
                      </button>
                    </label>

                    <label className="flex items-center justify-between gap-3 cursor-pointer select-none">
                      <span className="text-[11px] text-muted-foreground">
                        {t("teamwork:presetModal.guardrails.autoMergeWorktrees")}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={autoMergeWorktrees}
                        aria-label={t(
                          "teamwork:presetModal.guardrails.autoMergeWorktrees",
                        )}
                        onClick={() => setAutoMergeWorktrees((v) => !v)}
                        className={cn(
                          "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors",
                          autoMergeWorktrees
                            ? "bg-primary"
                            : "bg-muted-foreground/30",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block h-3 w-3 transform rounded-full bg-white transition-transform",
                            autoMergeWorktrees
                              ? "translate-x-3.5"
                              : "translate-x-0.5",
                          )}
                        />
                      </button>
                    </label>
                  </div>
                </div>
              )}
            </section>
          </div>

          {/* Sticky Footer */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5 py-3 border-t border-border bg-card/60">
            <div className="flex items-center gap-2">
              {mode === "edit" && initialPreset && !isBuiltIn && onDelete && (
                confirmingDelete ? (
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={deleting || saving}
                      onClick={() => void handleDelete()}
                      className="h-8 px-2.5 text-xs"
                    >
                      {deleting ? (
                        <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5 mr-1" />
                      )}
                      {t("teamwork:presetModal.actions.confirmDelete")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={deleting}
                      onClick={() => setConfirmingDelete(false)}
                      className="h-8 px-2 text-xs"
                    >
                      {t("teamwork:presetModal.actions.keep")}
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={saving || deleting}
                    onClick={() => setConfirmingDelete(true)}
                    className="h-8 px-2.5 text-xs text-destructive hover:text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="h-3.5 w-3.5 mr-1" />
                    {t("teamwork:presetModal.actions.delete")}
                  </Button>
                )
              )}
            </div>

            <div className="flex items-center gap-2 ml-auto">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving || deleting}
                onClick={onClose}
                className="h-9 sm:h-8 px-3 text-xs"
              >
                {t("teamwork:presetModal.actions.cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={saving || deleting}
                className="h-9 sm:h-8 px-3.5 text-xs"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                    {t("teamwork:presetModal.actions.saving")}
                  </>
                ) : (
                  <>
                    {isBuiltIn ? (
                      <Copy className="h-3.5 w-3.5 mr-1.5" />
                    ) : (
                      <Save className="h-3.5 w-3.5 mr-1.5" />
                    )}
                    {primarySaveLabel}
                  </>
                )}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
