import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Minus,
  Plus,
  RefreshCw,
  Server,
  Shield,
  Terminal,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  CheckExpectation,
  LoopExhaustedPolicy,
  TeamPreset,
  WorkflowDefinition,
  WorkflowOutputField,
  WorkflowRoleBinding,
  WorkflowStep,
  WorkflowStepKind,
  WorkflowValidationDiagnostic,
  WorkerNode,
} from "../../types";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import WorkflowAgentModelFields from "./WorkflowAgentModelFields";
import {
  buildStepContractRows,
  collectStepIds,
  convertStepKind,
  extractRoleChoices,
  findStepById,
  humanizeRoleLabel,
  resolveWorkerLabel,
} from "./WorkflowEditorHelpers";
import {
  BINDING_SOURCE_KEYS,
  collectActorFieldDiagnostics,
  collectReferencedRoleKeys,
  diagnosticsForPathPrefix,
  diagnosticsForRoleBinding,
  displayModelName,
  explicitModelFromBinding,
  findModelConfigOption,
  findWorkflowRoleBindingKey,
  isRemoteTargetRef,
  normalizeRoleKey,
  resolveLoopEffectiveBinding,
  resolveLoopParentEffectiveBinding,
  resolveRoleEffectiveBinding,
  resolveStepEffectiveBinding,
  withAgentBindingPatch,
  withModelAssignment,
  workerAgentToConnection,
  type AgentBindingPatch,
  type EffectiveAgentModelBinding,
} from "./workflowAgentBinding";
import type {
  CatalogProbeRequest,
  CatalogProbeView,
  WorkerAgentListView,
} from "./useWorkflowAgentCatalogs";
import { isModelConfigOptionKey } from "../../utils/workflowConfigOptions";

const UNAVAILABLE_CATALOG_PROBE = (_request: CatalogProbeRequest): CatalogProbeView => ({
  key: "unavailable",
  status: "unavailable",
  options: [],
  error: null,
  reason: "agent",
});
function ignoreCatalogProbeRetry(_request: CatalogProbeRequest): void {
  // no-op fallback when the inspector is rendered without live catalog probing
}
const UNAVAILABLE_WORKER_AGENTS = (
  _targetNodeId?: string | null,
  _targetNodeName?: string | null,
): WorkerAgentListView => ({
  status: "unavailable",
  nodeId: null,
  nodeName: null,
  agents: [],
  defaultAgentId: null,
  error: null,
  reason: "node",
});
function ignoreWorkerAgentsRetry(
  _targetNodeId?: string | null,
  _targetNodeName?: string | null,
): void {
  // no-op fallback when the inspector is rendered without live worker agent listing
}

export interface WorkflowStepInspectorProps {
  definition: WorkflowDefinition | null;
  selectedStepId: string | null;
  hasValidationErrors: boolean;
  teamPresets?: TeamPreset[];
  workerNodes?: WorkerNode[];
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
  bindingScope?: "repo" | "workspace";
  diagnostics?: WorkflowValidationDiagnostic[];
  getCatalogProbe?: (request: CatalogProbeRequest) => CatalogProbeView;
  retryCatalogProbe?: (request: CatalogProbeRequest) => void;
  getWorkerAgents?: (
    targetNodeId?: string | null,
    targetNodeName?: string | null,
  ) => WorkerAgentListView;
  retryWorkerAgents?: (
    targetNodeId?: string | null,
    targetNodeName?: string | null,
  ) => void;
  isReadOnly?: boolean;
  onUpdateStep: (
    stageIndex: number,
    stepIndex: number,
    updater: (step: WorkflowStep) => WorkflowStep,
  ) => void;
  onUpdateStageName: (stageIndex: number, name: string) => void;
  onRemoveStep: (stageIndex: number, stepIndex: number) => void;
  onRemoveStage: (stageIndex: number) => void;
  onMoveStage: (stageIndex: number, direction: -1 | 1) => void;
  onSelectStepId?: (stepId: string) => void;
  onUpdateRoleBinding?: (
    roleKey: string,
    binding: WorkflowRoleBinding | null,
  ) => void;
}

const STEP_KIND_CHOICES: Array<{ value: WorkflowStepKind; labelKey: string }> = [
  { value: "agent", labelKey: "editor.stepKinds.agent" },
  { value: "human_gate", labelKey: "editor.stepKinds.human_gate" },
  { value: "check", labelKey: "editor.stepKinds.check" },
  { value: "loop", labelKey: "editor.stepKinds.loop" },
];

export function WorkflowStepInspector({
  definition,
  selectedStepId,
  hasValidationErrors,
  teamPresets,
  workerNodes,
  agentConnections = [],
  defaultAgentConnectionId = null,
  bindingScope = "workspace",
  diagnostics = [],
  getCatalogProbe = UNAVAILABLE_CATALOG_PROBE,
  retryCatalogProbe = ignoreCatalogProbeRetry,
  getWorkerAgents = UNAVAILABLE_WORKER_AGENTS,
  retryWorkerAgents = ignoreWorkerAgentsRetry,
  isReadOnly = false,
  onUpdateStep,
  onUpdateStageName,
  onRemoveStep,
  onRemoveStage,
  onMoveStage,
  onSelectStepId,
  onUpdateRoleBinding,
}: WorkflowStepInspectorProps) {
  const { t } = useTranslation("workflows");
  const [skillDraft, setSkillDraft] = useState("");
  const [showAddSkill, setShowAddSkill] = useState(false);
  const [loopAgentTab, setLoopAgentTab] = useState<"evaluator" | "optimizer">(
    "evaluator",
  );
  const [newOutputName, setNewOutputName] = useState("");
  const [showAddOutput, setShowAddOutput] = useState(false);
  const [roleBindingsOpen, setRoleBindingsOpen] = useState(true);
  const [expandedRoleKey, setExpandedRoleKey] = useState<string | null>(null);
  const [optionDraftKey, setOptionDraftKey] = useState("");
  const [optionDraftValue, setOptionDraftValue] = useState("");

  const location = useMemo(
    () => findStepById(definition, selectedStepId),
    [definition, selectedStepId],
  );

  const roleBindingEntries = useMemo(() => {
    if (!definition) return [];
    const entries: Array<{
      key: string;
      bindingKey: string | null;
      referenced: boolean;
    }> = [];
    const seen = new Set<string>();
    for (const roleKey of collectReferencedRoleKeys(definition)) {
      if (seen.has(roleKey)) continue;
      seen.add(roleKey);
      entries.push({
        key: roleKey,
        bindingKey: findWorkflowRoleBindingKey(definition.roles, roleKey),
        referenced: true,
      });
    }
    for (const rawKey of Object.keys(definition.roles ?? {})) {
      const normalized = normalizeRoleKey(rawKey);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      entries.push({
        key: normalized,
        bindingKey: rawKey,
        referenced: false,
      });
    }
    return entries;
  }, [definition]);

  const [stepIdDraft, setStepIdDraft] = useState(location?.step.id ?? "");

  useEffect(() => {
    setStepIdDraft(location?.step.id ?? "");
  }, [location?.stageIndex, location?.stepIndex, location?.step.id]);

  const allStepIds = useMemo(() => collectStepIds(definition), [definition]);

  const roleChoices: SelectChoice[] = useMemo(() => {
    const activeRole =
      location?.step.kind === "loop"
        ? loopAgentTab === "evaluator"
          ? location.step.evaluator?.role
          : location.step.optimizer?.role
        : location?.step.role;
    return extractRoleChoices(teamPresets, activeRole);
  }, [location, loopAgentTab, teamPresets]);

  const workerChoices: SelectChoice[] = useMemo(() => {
    const list: SelectChoice[] = [
      {
        value: "",
        name: t("editor.inspector.workerLocal"),
        description: "Run on local host machine",
      },
    ];
    for (const node of workerNodes ?? []) {
      list.push({
        value: bindingScope === "repo" ? node.name : node.id,
        name: `Remote · ${node.name}`,
        description: [node.os, node.arch].filter(Boolean).join(" / ") || node.url,
        group: "Remote Worker Nodes",
      });
    }
    return list;
  }, [bindingScope, t, workerNodes]);

  const routeTargetChoices: SelectChoice[] = useMemo(() => {
    return allStepIds
      .filter((id) => id !== location?.step.id)
      .map((id) => ({
        value: id,
        name: id,
      }));
  }, [allStepIds, location?.step.id]);

  const expectChoices: SelectChoice[] = useMemo(
    () => [
      { value: "exit_0", name: t("editor.inspector.expectExit0") },
      { value: "exit_nonzero", name: t("editor.inspector.expectExitNonzero") },
      {
        value: "output_matches",
        name: t("editor.inspector.expectOutputMatches"),
      },
    ],
    [t],
  );

  const exhaustedChoices: SelectChoice[] = useMemo(
    () => [
      {
        value: "human_gate",
        name: t("editor.inspector.onExhaustedHumanGate"),
      },
      {
        value: "fail",
        name: t("editor.inspector.onExhaustedFail"),
      },
    ],
    [t],
  );

  const stepKindChoices: SelectChoice[] = useMemo(
    () =>
      STEP_KIND_CHOICES.map((item) => ({
        value: item.value,
        name: t(item.labelKey as never),
      })),
    [t],
  );

  if (!definition || !location) {
    return (
      <aside
        data-testid="workflow-step-inspector"
        className="flex flex-col items-center justify-center text-center p-6 h-full bg-card text-muted-foreground"
      >
        <p className="text-sm font-semibold text-foreground">
          {t("editor.inspector.emptyTitle")}
        </p>
        <p className="text-xs mt-1 max-w-[260px]">
          {t("editor.inspector.emptyDescription")}
        </p>
      </aside>
    );
  }

  const { stageIndex, stepIndex, stage, step } = location;
  const contractRows = buildStepContractRows(step);

  const commit = (updater: (prev: WorkflowStep) => WorkflowStep) => {
    if (isReadOnly) return;
    onUpdateStep(stageIndex, stepIndex, updater);
  };

  const stepPath = `stages[${stageIndex}].steps[${stepIndex}]`;
  const activeLoopSpec =
    step.kind === "loop"
      ? loopAgentTab === "evaluator"
        ? step.evaluator
        : step.optimizer
      : null;
  const actorPath =
    step.kind === "loop" ? `${stepPath}.${loopAgentTab}` : stepPath;
  // Workflow roles/team defaults resolve against coordinator-local connections;
  // remote-target step actors resolve against the worker's agent list instead.
  const effectiveContext = {
    definition,
    teamPresets,
    agentConnections,
    defaultAgentConnectionId,
  };
  const activeTargetNodeId =
    step.kind === "loop"
      ? activeLoopSpec?.targetNodeId ?? step.targetNodeId ?? null
      : step.targetNodeId ?? null;
  const activeTargetNodeName =
    step.kind === "loop"
      ? activeLoopSpec?.targetNodeName ?? step.targetNodeName ?? null
      : step.targetNodeName ?? null;
  const activeTargetRef = activeTargetNodeId ?? activeTargetNodeName ?? "";
  const activeIsRemote = isRemoteTargetRef(
    activeTargetNodeId,
    activeTargetNodeName,
  );
  const activeWorkerAgents = activeIsRemote
    ? getWorkerAgents(activeTargetNodeId, activeTargetNodeName)
    : null;
  const activeRemoteConnections =
    activeIsRemote && activeWorkerAgents?.status === "ready"
      ? activeWorkerAgents.agents.map(workerAgentToConnection)
      : [];
  const activeRemoteDefaultAgentId =
    activeIsRemote && activeWorkerAgents?.status === "ready"
      ? activeWorkerAgents.defaultAgentId
      : null;
  const activeBindingContext = activeIsRemote
    ? {
        definition,
        teamPresets,
        agentConnections: activeRemoteConnections,
        defaultAgentConnectionId: activeRemoteDefaultAgentId,
      }
    : effectiveContext;
  const activeEffectiveBinding: EffectiveAgentModelBinding | null =
    step.kind === "agent"
      ? resolveStepEffectiveBinding(activeBindingContext, step)
      : step.kind === "loop"
        ? resolveLoopEffectiveBinding(
            activeBindingContext,
            step,
            loopAgentTab,
          )
        : null;
  const inheritedAgentBinding: EffectiveAgentModelBinding | null =
    step.kind === "agent"
      ? resolveStepEffectiveBinding(activeBindingContext, step, {
          ignoreAgent: true,
          ignoreModel: true,
        })
      : step.kind === "loop"
        ? resolveLoopEffectiveBinding(
            activeBindingContext,
            step,
            loopAgentTab,
            {
              ignoreAgent: true,
              ignoreModel: true,
            },
          )
        : null;
  const inheritedModelBinding: EffectiveAgentModelBinding | null =
    step.kind === "agent"
      ? resolveStepEffectiveBinding(activeBindingContext, step, {
          ignoreModel: true,
        })
      : step.kind === "loop"
        ? resolveLoopEffectiveBinding(
            activeBindingContext,
            step,
            loopAgentTab,
            {
              ignoreModel: true,
            },
          )
        : null;
  const explicitAgentConnectionId =
    step.kind === "loop"
      ? activeLoopSpec?.agentConnectionId ?? null
      : step.agentConnectionId ?? null;
  const explicitAgentKind =
    step.kind === "loop"
      ? activeLoopSpec?.agentKind ?? step.agentKind ?? null
      : step.agentKind ?? null;
  const explicitAgentName =
    step.kind === "loop"
      ? activeLoopSpec?.agentName ?? step.agentName ?? null
      : step.agentName ?? null;
  const activeProbe = activeEffectiveBinding
    ? getCatalogProbe({
        targetNodeId: activeTargetNodeId,
        targetNodeName: activeTargetNodeName,
        agentConnectionId: activeEffectiveBinding.agentConnectionId,
      })
    : null;
  const activeModelOption =
    activeProbe?.status === "ready"
      ? findModelConfigOption(activeProbe.options)
      : null;
  const explicitModel =
    step.kind === "loop"
      ? explicitModelFromBinding(activeLoopSpec, activeModelOption?.id)
      : explicitModelFromBinding(step, activeModelOption?.id);
  const fieldDiagnostics = collectActorFieldDiagnostics(
    diagnostics,
    actorPath,
    undefined,
    activeModelOption?.id,
  );
  const loopParentTargetNodeId =
    step.kind === "loop" ? step.targetNodeId ?? null : null;
  const loopParentTargetNodeName =
    step.kind === "loop" ? step.targetNodeName ?? null : null;
  const loopParentIsRemote = isRemoteTargetRef(
    loopParentTargetNodeId,
    loopParentTargetNodeName,
  );
  const loopParentWorkerAgents = loopParentIsRemote
    ? getWorkerAgents(loopParentTargetNodeId, loopParentTargetNodeName)
    : null;
  const loopParentRemoteConnections =
    loopParentIsRemote && loopParentWorkerAgents?.status === "ready"
      ? loopParentWorkerAgents.agents.map(workerAgentToConnection)
      : [];
  const loopParentRemoteDefaultAgentId =
    loopParentIsRemote && loopParentWorkerAgents?.status === "ready"
      ? loopParentWorkerAgents.defaultAgentId
      : null;
  const loopParentBindingContext = loopParentIsRemote
    ? {
        definition,
        teamPresets,
        agentConnections: loopParentRemoteConnections,
        defaultAgentConnectionId: loopParentRemoteDefaultAgentId,
      }
    : effectiveContext;
  const loopParentEffectiveBinding =
    step.kind === "loop"
      ? resolveLoopParentEffectiveBinding(loopParentBindingContext, step)
      : null;
  const loopParentInheritedAgent =
    step.kind === "loop"
      ? resolveLoopParentEffectiveBinding(loopParentBindingContext, step, {
          ignoreAgent: true,
          ignoreModel: true,
        })
      : null;
  const loopParentInheritedModel =
    step.kind === "loop"
      ? resolveLoopParentEffectiveBinding(loopParentBindingContext, step, {
          ignoreModel: true,
        })
      : null;
  const loopParentProbe = loopParentEffectiveBinding
    ? getCatalogProbe({
        targetNodeId: step.targetNodeId ?? null,
        targetNodeName: step.targetNodeName ?? null,
        agentConnectionId: loopParentEffectiveBinding.agentConnectionId,
      })
    : null;
  const loopParentModelOption =
    loopParentProbe?.status === "ready"
      ? findModelConfigOption(loopParentProbe.options)
      : null;
  const loopParentExplicitModel = explicitModelFromBinding(
    step,
    loopParentModelOption?.id,
  );
  const loopParentDiagnostics = collectActorFieldDiagnostics(
    diagnostics,
    stepPath,
    undefined,
    loopParentModelOption?.id,
  );
  const activeAgentLabel = activeEffectiveBinding
    ? (activeEffectiveBinding.agentName ??
      activeEffectiveBinding.agentConnectionId ??
      t("editor.inspector.effectiveDefaultAgent"))
    : "";
  const activeModelLabel = activeEffectiveBinding
    ? activeEffectiveBinding.model
      ? (displayModelName(
          activeEffectiveBinding.model,
          activeModelOption,
        ) ?? activeEffectiveBinding.model)
      : t("editor.inspector.effectiveRuntimeDefault")
    : "";

  const stepScopeDiagnostics: WorkflowValidationDiagnostic[] = [];
  if (activeEffectiveBinding) {
    const seen = new Set<string>();
    const addDiagnostic = (diagnostic: WorkflowValidationDiagnostic) => {
      const key = `${diagnostic.path}|${diagnostic.code}|${diagnostic.message}`;
      if (seen.has(key)) return;
      seen.add(key);
      stepScopeDiagnostics.push(diagnostic);
    };
    diagnosticsForPathPrefix(diagnostics, stepPath).forEach(addDiagnostic);
    const roleDiagnosticPathKey =
      findWorkflowRoleBindingKey(
        definition.roles,
        activeEffectiveBinding.roleKey,
      ) ?? activeEffectiveBinding.roleKey;
    diagnosticsForRoleBinding(diagnostics, roleDiagnosticPathKey).forEach(
      addDiagnostic,
    );
    const teamSourced =
      activeEffectiveBinding.agentSource === "preset" ||
      activeEffectiveBinding.agentSource === "team" ||
      activeEffectiveBinding.modelSource === "preset" ||
      activeEffectiveBinding.modelSource === "team";
    if (teamSourced) {
      diagnostics
        .filter(
          (diagnostic) =>
            diagnostic.path === "team.preset" ||
            diagnostic.path.startsWith("team."),
        )
        .forEach(addDiagnostic);
    }
  }

  const handleAgentChange = (patch: AgentBindingPatch | null) => {
    if (step.kind === "loop") {
      commit((prev) => {
        const key = loopAgentTab;
        const target = prev[key] ?? {
          kind: "agent",
          role: key === "evaluator" ? "reviewer" : "implementer",
          prompt: "",
        };
        return {
          ...prev,
          [key]: withAgentBindingPatch(target, patch),
        };
      });
    } else {
      commit((prev) => withAgentBindingPatch(prev, patch));
    }
  };

  const handleModelChange = (
    value: string | null,
    modelOptionId?: string | null,
  ) => {
    if (step.kind === "loop") {
      commit((prev) => {
        const key = loopAgentTab;
        const target = prev[key] ?? {
          kind: "agent",
          role: key === "evaluator" ? "reviewer" : "implementer",
          prompt: "",
        };
        return {
          ...prev,
          [key]: withModelAssignment(target, value, modelOptionId),
        };
      });
    } else {
      commit((prev) => withModelAssignment(prev, value, modelOptionId));
    }
  };

  const currentRoleBinding = (roleKey: string): WorkflowRoleBinding => {
    const existingKey = findWorkflowRoleBindingKey(definition.roles, roleKey);
    return existingKey && definition.roles
      ? { ...definition.roles[existingKey] }
      : {};
  };

  const updateRoleBinding = (
    roleKey: string,
    updater: (current: WorkflowRoleBinding) => WorkflowRoleBinding | null,
  ) => {
    if (!onUpdateRoleBinding || isReadOnly) return;
    onUpdateRoleBinding(roleKey, updater(currentRoleBinding(roleKey)));
  };

  const handleRoleAgentChange = (
    roleKey: string,
    patch: AgentBindingPatch | null,
  ) => {
    updateRoleBinding(roleKey, (current) =>
      withAgentBindingPatch(current, patch),
    );
  };

  const handleRoleModelChange = (
    roleKey: string,
    value: string | null,
    modelOptionId?: string | null,
  ) => {
    updateRoleBinding(roleKey, (current) =>
      withModelAssignment(current, value, modelOptionId),
    );
  };

  const handleRoleOptionChange = (
    roleKey: string,
    optionKey: string,
    value: string,
  ) => {
    updateRoleBinding(roleKey, (current) => {
      const nextOptions = { ...(current.configOptions ?? {}) };
      if (value.trim()) nextOptions[optionKey] = value;
      else delete nextOptions[optionKey];
      const next: WorkflowRoleBinding = { ...current };
      if (Object.keys(nextOptions).length > 0) {
        next.configOptions = nextOptions;
      } else {
        delete next.configOptions;
      }
      return next;
    });
  };

  const handleRoleOptionAdd = (roleKey: string) => {
    const key = optionDraftKey.trim();
    const value = optionDraftValue.trim();
    if (!key || !value || isModelConfigOptionKey(key)) return;
    updateRoleBinding(roleKey, (current) => ({
      ...current,
      configOptions: { ...(current.configOptions ?? {}), [key]: value },
    }));
    setOptionDraftKey("");
    setOptionDraftValue("");
  };

  const handleRoleClear = (roleKey: string) => {
    if (!onUpdateRoleBinding || isReadOnly) return;
    onUpdateRoleBinding(roleKey, null);
    if (expandedRoleKey === roleKey) setExpandedRoleKey(null);
  };

  const workerResolved = resolveWorkerLabel(
    activeTargetRef || null,
    workerNodes,
    t("editor.inspector.workerLocal"),
  );
  const workerSelectValue = (() => {
    if (!activeTargetRef) return "";
    if (bindingScope !== "repo") return activeTargetRef;
    const node = ((workerNodes ?? []).find(
      (candidate) =>
        candidate.id === activeTargetRef ||
        candidate.name === activeTargetRef ||
        candidate.name.toLowerCase() === activeTargetRef.toLowerCase(),
    ) ?? null);
    if (node) return node.name;
    if (activeTargetNodeId) return activeTargetNodeId;
    return activeTargetRef;
  })();
  const portableWorkerNode = activeTargetNodeId
    ? ((workerNodes ?? []).find(
        (candidate) => candidate.id === activeTargetNodeId.trim(),
      ) ?? null)
    : null;
  const commitTargetPatch = (nextPatch: {
    targetNodeId?: string;
    targetNodeName?: string;
  }) => {
    if (step.kind === "loop") {
      commit((prev) => {
        const target = prev[loopAgentTab] ?? { kind: "agent", prompt: "" };
        return {
          ...prev,
          [loopAgentTab]: { ...target, ...nextPatch },
        };
      });
    } else {
      commit((prev) => ({ ...prev, ...nextPatch }));
    }
  };
  const makeTargetPortable = (val: string) => {
    const node = (workerNodes ?? []).find(
      (candidate) => candidate.id === val || candidate.name === val,
    );
    commitTargetPatch(
      node
        ? { targetNodeId: undefined, targetNodeName: node.name }
        : val
          ? { targetNodeId: undefined, targetNodeName: val }
          : { targetNodeId: undefined, targetNodeName: undefined },
    );
  };
  // Workspace scope keeps local targetNodeId pins; repo scope writes portable
  // targetNodeName values so the select value always matches the written field.
  const handleWorkerTargetChange = (val: string) => {
    if (!val) {
      commitTargetPatch({ targetNodeId: undefined, targetNodeName: undefined });
      return;
    }
    const node = (workerNodes ?? []).find(
      (candidate) => candidate.id === val || candidate.name === val,
    );
    if (bindingScope === "repo") {
      commitTargetPatch({
        targetNodeId: undefined,
        targetNodeName: node ? node.name : val,
      });
    } else {
      commitTargetPatch({
        targetNodeId: node ? node.id : val,
        targetNodeName: undefined,
      });
    }
  };

  const activeSkills =
    step.kind === "loop"
      ? (loopAgentTab === "evaluator"
          ? step.evaluator?.skills
          : step.optimizer?.skills) ?? []
      : step.skills ?? [];

  const handleAddSkill = () => {
    const cleaned = skillDraft.trim();
    if (!cleaned) return;
    const normalized = cleaned.startsWith("@") ? cleaned : `@${cleaned}`;
    if (step.kind === "loop") {
      commit((prev) => {
        const key = loopAgentTab;
        const target = prev[key] ?? {
          kind: "agent",
          role: key === "evaluator" ? "reviewer" : "implementer",
          prompt: "",
        };
        const current = target.skills ?? [];
        if (current.includes(normalized)) return prev;
        return {
          ...prev,
          [key]: { ...target, skills: [...current, normalized] },
        };
      });
    } else {
      commit((prev) => {
        const current = prev.skills ?? [];
        if (current.includes(normalized)) return prev;
        return { ...prev, skills: [...current, normalized] };
      });
    }
    setSkillDraft("");
    setShowAddSkill(false);
  };

  const handleRemoveSkill = (skill: string) => {
    if (step.kind === "loop") {
      commit((prev) => {
        const key = loopAgentTab;
        const target = prev[key];
        if (!target) return prev;
        return {
          ...prev,
          [key]: {
            ...target,
            skills: (target.skills ?? []).filter((s) => s !== skill),
          },
        };
      });
    } else {
      commit((prev) => ({
        ...prev,
        skills: (prev.skills ?? []).filter((s) => s !== skill),
      }));
    }
  };

  const handleAddOutput = () => {
    const cleaned = newOutputName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_");
    if (!cleaned) return;
    const newField: WorkflowOutputField = {
      type: "string",
      required: false,
    };
    if (step.kind === "agent") {
      commit((prev) => ({
        ...prev,
        outputs: { ...(prev.outputs ?? {}), [cleaned]: newField },
      }));
    } else if (step.kind === "loop") {
      commit((prev) => ({
        ...prev,
        evaluator: {
          ...(prev.evaluator ?? {
            kind: "agent",
            role: "reviewer",
            prompt: "",
          }),
          outputs: {
            ...(prev.evaluator?.outputs ?? {}),
            [cleaned]: newField,
          },
        },
      }));
    }
    setNewOutputName("");
    setShowAddOutput(false);
  };

  const kindBadgeClass =
    step.kind === "human_gate"
      ? "border-warning/40 bg-warning/12 text-warning"
      : step.kind === "check"
        ? "border-success/40 bg-success/12 text-success"
        : step.kind === "loop"
          ? "border-loop/40 bg-loop/12 text-loop"
          : "border-agent/40 bg-agent/12 text-agent";

  const canDeleteStage = definition.stages.length > 1;
  const canDeleteStep = stage.steps.length > 1 || definition.stages.length > 1;

  return (
    <aside
      data-testid="workflow-step-inspector"
      aria-label={t("editor.inspector.title")}
      className="flex flex-col gap-3 p-4 h-full min-h-0 overflow-y-auto overflow-x-hidden bg-card border-t lg:border-t-0 lg:border-l border-border"
    >
      {/* Inspector Header */}
      <div className="flex items-start justify-between gap-2 pb-2.5 border-b border-border/80">
        <div className="min-w-0 flex-1">
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold",
              kindBadgeClass,
            )}
          >
            {step.kind === "human_gate" && (
              <Shield className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            {step.kind === "check" && (
              <Terminal className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            {step.kind === "loop" && (
              <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            {t("editor.inspector.stageHeader", {
              kind: t(`editor.stepKinds.${step.kind}`),
              index: stageIndex + 1,
            })}
          </span>
          <h3 className="mt-1.5 text-sm font-bold text-foreground truncate">
            {step.title || step.id}
          </h3>
        </div>
        <span
          data-testid="inspector-step-id-badge"
          className="inline-flex items-center rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[10.5px] font-mono font-semibold text-foreground/85 shrink-0"
        >
          {step.id}
        </span>
      </div>

      {/* Effective Agent + Model Preview */}
      {activeEffectiveBinding && (
        <div
          data-testid="inspector-effective-binding"
          className="rounded-xl border border-info/35 bg-info/[0.06] px-2.5 py-2 flex flex-col gap-1.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[10px] font-bold uppercase tracking-[0.055em] text-info">
              {t("editor.inspector.effectiveTitle")}
            </span>
            <span className="text-[10px] text-muted-foreground">
              {t("editor.inspector.effectiveForActor", {
                actor:
                  step.kind === "loop"
                    ? t(`editor.inspector.${loopAgentTab}`)
                    : t("editor.stepKinds.agent"),
              })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] min-w-0">
            <span className="text-muted-foreground">
              {t("editor.inspector.effectiveAgentLabel")}:
            </span>
            <span
              data-testid="inspector-effective-agent"
              className="font-semibold text-foreground truncate max-w-full"
            >
              {activeAgentLabel}
            </span>
            <span
              data-testid="inspector-effective-agent-source"
              data-source={activeEffectiveBinding.agentSource}
              className="inline-flex items-center rounded-full border border-info/35 bg-info/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-info"
            >
              {t(BINDING_SOURCE_KEYS[activeEffectiveBinding.agentSource] as never)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] min-w-0">
            <span className="text-muted-foreground">
              {t("editor.inspector.effectiveModelLabel")}:
            </span>
            <span
              data-testid="inspector-effective-model"
              className="font-semibold text-foreground font-mono truncate max-w-full"
            >
              {activeModelLabel}
            </span>
            <span
              data-testid="inspector-effective-model-source"
              data-source={activeEffectiveBinding.modelSource}
              className="inline-flex items-center rounded-full border border-success/35 bg-success/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-success"
            >
              {t(BINDING_SOURCE_KEYS[activeEffectiveBinding.modelSource] as never)}
            </span>
          </div>
          <p
            data-testid="inspector-effective-note"
            className="text-[10px] leading-snug text-muted-foreground"
          >
            {t("editor.inspector.effectiveRuntimeNote")}
          </p>
        </div>
      )}

      {/* Field-level Validation Diagnostics for the Selected Step */}
      {stepScopeDiagnostics.length > 0 && (
        <div
          data-testid="inspector-step-diagnostics"
          className="flex flex-col gap-1"
        >
          <span className="text-[10px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.stepDiagnosticsTitle")}
          </span>
          {stepScopeDiagnostics.map((diagnostic, idx) => {
            const isError = diagnostic.severity === "error";
            return (
              <div
                key={`${diagnostic.path}-${diagnostic.code}-${idx}`}
                data-testid={`inspector-step-diagnostic-${idx}`}
                data-severity={diagnostic.severity}
                role={isError ? "alert" : "status"}
                className={cn(
                  "flex items-start gap-1.5 rounded-md border px-2 py-1 text-[10.5px] leading-snug",
                  isError
                    ? "border-danger/35 bg-danger/10 text-danger"
                    : "border-warning/35 bg-warning/10 text-warning",
                )}
              >
                {isError ? (
                  <AlertCircle
                    className="h-3 w-3 mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <AlertTriangle
                    className="h-3 w-3 mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <p className="break-words">{diagnostic.message}</p>
                  <p className="mt-0.5 font-mono text-[9.5px] opacity-70 break-all">
                    {diagnostic.path}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Title & Step Kind */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.stepTitle")}
          </span>
          <input
            type="text"
            data-testid="inspector-step-title-input"
            aria-label={t("editor.inspector.stepTitle")}
            value={step.title}
            disabled={isReadOnly}
            onChange={(e) => {
              const value = e.target.value;
              commit((prev) => ({ ...prev, title: value }));
            }}
            className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
        </label>

        <div className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.stepKind")}
          </span>
          <SearchableConfigSelect
            dataTestId="inspector-step-kind-select"
            ariaLabel={t("editor.inspector.stepKind")}
            optionName={t("editor.inspector.stepKind")}
            choices={stepKindChoices}
            value={step.kind}
            disabled={isReadOnly}
            variant="form"
            triggerClassName="h-8 rounded-lg"
            onChange={(val) => {
              const nextKind = val as WorkflowStepKind;
              commit((prev) => convertStepKind(prev, nextKind));
            }}
          />
        </div>
      </div>

      {/* Stage Name & Step ID */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.stageName")}
          </span>
          <input
            type="text"
            data-testid="inspector-stage-name-input"
            aria-label={t("editor.inspector.stageName")}
            value={stage.name}
            disabled={isReadOnly}
            onChange={(e) => onUpdateStageName(stageIndex, e.target.value)}
            className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
        </label>

        <label className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.stepId")}
          </span>
          <input
            type="text"
            data-testid="inspector-step-id-input"
            aria-label={t("editor.inspector.stepId")}
            value={stepIdDraft}
            disabled={isReadOnly}
            onChange={(e) => {
              const nextId = e.target.value.replace(/\s+/g, "_");
              setStepIdDraft(nextId);
              if (nextId.length > 0) {
                commit((prev) => ({ ...prev, id: nextId }));
                onSelectStepId?.(nextId);
              }
            }}
            onBlur={() => {
              if (!stepIdDraft.trim()) {
                setStepIdDraft(step.id);
              }
            }}
            className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
          />
        </label>
      </div>

      {/* AGENT & LOOP ROLE / WORKER / SKILLS / PROMPT */}
      {(step.kind === "agent" || step.kind === "loop") && (
        <>
          {step.kind === "loop" && loopParentEffectiveBinding && (
            <div
              data-testid="inspector-loop-parent-binding"
              className="rounded-xl border border-loop/30 bg-loop/[0.05] px-2.5 py-2 flex flex-col gap-2 min-w-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-[10px] font-bold uppercase tracking-[0.055em] text-loop">
                  {t("editor.inspector.loopParentBindingTitle")}
                </span>
                <span className="inline-flex items-center rounded-full border border-loop/35 bg-loop/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-loop">
                  {t("editor.inspector.loopParentBindingBadge")}
                </span>
              </div>
              <p className="text-[10px] leading-snug text-muted-foreground">
                {t("editor.inspector.loopParentBindingSubtitle")}
              </p>
              <WorkflowAgentModelFields
                idPrefix="inspector-loop-parent"
                actorKey={`${stepPath}:loop-parent`}
                resetKey={`${definition.id}:${definition.version}`}
                agentConnections={agentConnections}
                explicitAgentConnectionId={step.agentConnectionId ?? null}
                explicitAgentKind={step.agentKind ?? null}
                explicitAgentName={step.agentName ?? null}
                bindingScope={bindingScope}
                explicitModel={loopParentExplicitModel}
                targetNodeId={step.targetNodeId ?? null}
                targetNodeName={step.targetNodeName ?? null}
                workerAgents={loopParentWorkerAgents}
                onRetryWorkerAgents={
                  loopParentIsRemote
                    ? () =>
                        retryWorkerAgents(
                          loopParentTargetNodeId,
                          loopParentTargetNodeName,
                        )
                    : undefined
                }
                effectiveBinding={loopParentEffectiveBinding}
                inheritedAgentName={
                  loopParentInheritedAgent?.agentName ??
                  loopParentInheritedAgent?.agentConnectionId ??
                  null
                }
                inheritedAgentSource={
                  loopParentInheritedAgent?.agentSource ?? "default"
                }
                inheritedModelBinding={loopParentInheritedModel}
                getCatalogProbe={getCatalogProbe}
                retryCatalogProbe={retryCatalogProbe}
                onChangeAgent={(patch) =>
                  commit((prev) => withAgentBindingPatch(prev, patch))
                }
                onChangeModel={(value) =>
                  commit((prev) =>
                    withModelAssignment(
                      prev,
                      value,
                      loopParentModelOption?.id,
                    ),
                  )
                }
                diagnostics={loopParentDiagnostics}
                isReadOnly={isReadOnly}
                compact
                stacked
              />
            </div>
          )}
          {step.kind === "loop" && (
            <div className="inline-flex items-center p-0.5 rounded-lg border border-border bg-muted/50 self-start">
              <button
                type="button"
                data-testid="inspector-loop-tab-evaluator"
                onClick={() => setLoopAgentTab("evaluator")}
                className={cn(
                  "px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors",
                  loopAgentTab === "evaluator"
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("editor.inspector.evaluator")}
              </button>
              <button
                type="button"
                data-testid="inspector-loop-tab-optimizer"
                onClick={() => setLoopAgentTab("optimizer")}
                className={cn(
                  "px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors",
                  loopAgentTab === "optimizer"
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("editor.inspector.optimizer")}
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="flex flex-col gap-1 min-w-0">
              <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                {t("editor.inspector.role")}
              </span>
              <SearchableConfigSelect
                dataTestId="inspector-role-select"
                ariaLabel={t("editor.inspector.role")}
                optionName={t("editor.inspector.role")}
                choices={roleChoices}
                value={
                  step.kind === "loop"
                    ? (loopAgentTab === "evaluator"
                        ? step.evaluator?.role
                        : step.optimizer?.role) ?? ""
                    : step.role ?? ""
                }
                disabled={isReadOnly}
                variant="form"
                triggerClassName="h-8 rounded-lg"
                onChange={(val) => {
                  if (step.kind === "loop") {
                    commit((prev) => {
                      const target = prev[loopAgentTab] ?? {
                        kind: "agent",
                        prompt: "",
                      };
                      return {
                        ...prev,
                        [loopAgentTab]: { ...target, role: val },
                      };
                    });
                  } else {
                    commit((prev) => ({ ...prev, role: val }));
                  }
                }}
              />
            </div>

            <div className="flex flex-col gap-1 min-w-0">
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground inline-flex items-center gap-1">
                  <Server className="h-2.5 w-2.5" aria-hidden="true" />
                  {t("editor.inspector.workerTarget")}
                </span>
                {bindingScope === "repo" && portableWorkerNode && (
                  <button
                    type="button"
                    data-testid="inspector-make-portable-node"
                    disabled={isReadOnly}
                    onClick={() => makeTargetPortable(portableWorkerNode.name)}
                    title={t("editor.inspector.makePortableNodeAria", {
                      name: portableWorkerNode.name,
                    })}
                    className="inline-flex items-center gap-1 rounded border border-success/40 bg-success/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-success hover:bg-success/20 disabled:opacity-50"
                  >
                    {t("editor.inspector.makePortableNode")}
                  </button>
                )}
              </div>
              <SearchableConfigSelect
                dataTestId="inspector-worker-select"
                ariaLabel={t("editor.inspector.workerTarget")}
                optionName={t("editor.inspector.workerTarget")}
                choices={workerChoices}
                value={workerSelectValue}
                disabled={isReadOnly}
                variant="form"
                triggerClassName={cn(
                  "h-8 rounded-lg",
                  workerResolved.isRemote
                    ? "border-info/45 bg-info/12 text-info"
                    : "",
                )}
                onChange={(val) => handleWorkerTargetChange(val)}
              />
              {fieldDiagnostics.targetNode.map((diagnostic, idx) => (
                <div
                  key={`${diagnostic.code}-${diagnostic.path}-${idx}`}
                  data-testid={`inspector-target-node-diagnostic-${idx}`}
                  data-severity={diagnostic.severity}
                  className={cn(
                    "flex items-start gap-1.5 rounded-md border px-2 py-1 text-[10px] leading-snug",
                    diagnostic.severity === "error"
                      ? "border-danger/35 bg-danger/10 text-danger"
                      : "border-warning/35 bg-warning/10 text-warning",
                  )}
                >
                  <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{diagnostic.message}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Per-step / per-substep Agent + Model Selection */}
          {activeEffectiveBinding && (
            <WorkflowAgentModelFields
              idPrefix="inspector"
              actorKey={`${stepPath}:${step.kind === "loop" ? loopAgentTab : "agent"}`}
              resetKey={`${definition.id}:${definition.version}`}
              agentConnections={agentConnections}
              explicitAgentConnectionId={explicitAgentConnectionId}
              explicitAgentKind={explicitAgentKind}
              explicitAgentName={explicitAgentName}
              bindingScope={bindingScope}
              explicitModel={explicitModel}
              targetNodeId={activeTargetNodeId}
              targetNodeName={activeTargetNodeName}
              workerAgents={activeWorkerAgents}
              onRetryWorkerAgents={
                activeIsRemote
                  ? () =>
                      retryWorkerAgents(
                        activeTargetNodeId,
                        activeTargetNodeName,
                      )
                  : undefined
              }
              effectiveBinding={activeEffectiveBinding}
              inheritedAgentName={
                inheritedAgentBinding?.agentName ??
                inheritedAgentBinding?.agentConnectionId ??
                null
              }
              inheritedAgentSource={
                inheritedAgentBinding?.agentSource ?? "default"
              }
              inheritedModelBinding={inheritedModelBinding}
              getCatalogProbe={getCatalogProbe}
              retryCatalogProbe={retryCatalogProbe}
              onChangeAgent={handleAgentChange}
              onChangeModel={(value) =>
                handleModelChange(value, activeModelOption?.id)
              }
              diagnostics={fieldDiagnostics}
              isReadOnly={isReadOnly}
            />
          )}

          {/* Isolated Git Worktree Toggle */}
          <label className="inline-flex items-center gap-2 text-xs text-foreground cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="inspector-worktree-checkbox"
              disabled={isReadOnly}
              checked={Boolean(
                step.kind === "loop"
                  ? loopAgentTab === "evaluator"
                    ? step.evaluator?.useWorktree
                    : step.optimizer?.useWorktree
                  : step.useWorktree,
              )}
              onChange={(e) => {
                const checked = e.target.checked;
                if (step.kind === "loop") {
                  commit((prev) => {
                    const target = prev[loopAgentTab] ?? {
                      kind: "agent",
                      prompt: "",
                    };
                    return {
                      ...prev,
                      [loopAgentTab]: { ...target, useWorktree: checked },
                    };
                  });
                } else {
                  commit((prev) => ({ ...prev, useWorktree: checked }));
                }
              }}
              className="rounded border-input accent-primary"
            />
            <span>{t("editor.inspector.useWorktree")}</span>
          </label>

          {/* Prompt & Linked Skills */}
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                {t("editor.inspector.prompt")} &amp; {t("editor.inspector.skills")}
              </span>
              <div className="flex flex-wrap items-center gap-1">
                {activeSkills.map((skill) => (
                  <span
                    key={skill}
                    className="inline-flex items-center gap-1 rounded-md border border-agent/35 bg-agent/12 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-agent"
                  >
                    {skill}
                    {!isReadOnly && (
                      <button
                        type="button"
                        aria-label={`Remove ${skill}`}
                        onClick={() => handleRemoveSkill(skill)}
                        className="hover:text-foreground"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </span>
                ))}
                {!isReadOnly && !showAddSkill && (
                  <button
                    type="button"
                    data-testid="inspector-add-skill-btn"
                    onClick={() => setShowAddSkill(true)}
                    className="inline-flex items-center gap-0.5 rounded-md border border-border bg-muted/60 hover:bg-accent px-1.5 py-0.5 text-[10px] font-mono font-semibold text-muted-foreground hover:text-foreground"
                  >
                    <Plus className="h-2.5 w-2.5" />
                    {t("editor.inspector.addSkill" as never, {
                      defaultValue: "Skill",
                    })}
                  </button>
                )}
              </div>
            </div>

            {showAddSkill && !isReadOnly && (
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={skillDraft}
                  onChange={(e) => setSkillDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddSkill();
                    } else if (e.key === "Escape") {
                      setShowAddSkill(false);
                    }
                  }}
                  placeholder="@code-review"
                  className="flex-1 h-7 px-2 rounded-md border border-input bg-background text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={handleAddSkill}
                  className="h-7 px-2 rounded-md bg-primary text-primary-foreground text-xs font-semibold"
                >
                  Add
                </button>
              </div>
            )}

            <textarea
              data-testid="inspector-prompt-textarea"
              aria-label={t("editor.inspector.prompt")}
              rows={4}
              disabled={isReadOnly}
              value={
                step.kind === "loop"
                  ? (loopAgentTab === "evaluator"
                      ? step.evaluator?.prompt
                      : step.optimizer?.prompt) ?? ""
                  : step.prompt ?? ""
              }
              onChange={(e) => {
                const value = e.target.value;
                if (step.kind === "loop") {
                  commit((prev) => {
                    const target = prev[loopAgentTab] ?? {
                      kind: "agent",
                      role:
                        loopAgentTab === "evaluator" ? "reviewer" : "implementer",
                      prompt: "",
                    };
                    return {
                      ...prev,
                      [loopAgentTab]: { ...target, prompt: value },
                    };
                  });
                } else {
                  commit((prev) => ({ ...prev, prompt: value }));
                }
              }}
              className="w-full rounded-lg border border-input bg-background p-2.5 text-xs leading-relaxed text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60 resize-y"
            />
          </div>
        </>
      )}

      {/* SHELL CHECK INSPECTOR FIELDS */}
      {step.kind === "check" && (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
              {t("editor.inspector.command")}
            </span>
            <textarea
              data-testid="inspector-check-command-input"
              aria-label={t("editor.inspector.command")}
              rows={2}
              disabled={isReadOnly}
              value={step.command ?? ""}
              onChange={(e) => {
                const value = e.target.value;
                commit((prev) => ({ ...prev, command: value }));
              }}
              className="w-full rounded-lg border border-success/35 bg-background p-2 text-xs font-mono text-success focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60 resize-y"
            />
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="flex flex-col gap-1 min-w-0">
              <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                {t("editor.inspector.expect")}
              </span>
              <SearchableConfigSelect
                dataTestId="inspector-check-expect-select"
                ariaLabel={t("editor.inspector.expect")}
                optionName={t("editor.inspector.expect")}
                choices={expectChoices}
                value={step.expect ?? "exit_0"}
                disabled={isReadOnly}
                variant="form"
                triggerClassName="h-8 rounded-lg"
                onChange={(val) => {
                  const expectVal = val as CheckExpectation;
                  commit((prev) => ({
                    ...prev,
                    expect: expectVal,
                    ...(expectVal === "output_matches" && !prev.pattern
                      ? { pattern: "PASS" }
                      : {}),
                  }));
                }}
              />
            </div>

            <label className="flex flex-col gap-1 min-w-0">
              <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                {t("editor.inspector.timeoutSeconds")}
              </span>
              <input
                type="number"
                min={5}
                max={3600}
                disabled={isReadOnly}
                value={step.timeoutSeconds ?? 300}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  commit((prev) => ({
                    ...prev,
                    timeoutSeconds: Number.isFinite(n) && n > 0 ? n : 300,
                  }));
                }}
                className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
              />
            </label>
          </div>

          {step.expect === "output_matches" && (
            <label className="flex flex-col gap-1">
              <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                {t("editor.inspector.pattern")}
              </span>
              <input
                type="text"
                data-testid="inspector-check-pattern-input"
                aria-label={t("editor.inspector.pattern")}
                disabled={isReadOnly}
                value={step.pattern ?? ""}
                onChange={(e) => {
                  const value = e.target.value;
                  commit((prev) => ({ ...prev, pattern: value }));
                }}
                className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
              />
            </label>
          )}

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-1.5 min-w-0">
              <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                {t("editor.inspector.workerTarget")}
              </span>
              {bindingScope === "repo" && portableWorkerNode && (
                <button
                  type="button"
                  data-testid="inspector-check-make-portable-node"
                  disabled={isReadOnly}
                  onClick={() => makeTargetPortable(portableWorkerNode.name)}
                  title={t("editor.inspector.makePortableNodeAria", {
                    name: portableWorkerNode.name,
                  })}
                  className="inline-flex items-center gap-1 rounded border border-success/40 bg-success/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-success hover:bg-success/20 disabled:opacity-50"
                >
                  {t("editor.inspector.makePortableNode")}
                </button>
              )}
            </div>
            <SearchableConfigSelect
              dataTestId="inspector-check-worker-select"
              ariaLabel={t("editor.inspector.workerTarget")}
              optionName={t("editor.inspector.workerTarget")}
              choices={workerChoices}
              value={workerSelectValue}
              disabled={isReadOnly}
              variant="form"
              triggerClassName="h-8 rounded-lg"
              onChange={(val) => handleWorkerTargetChange(val)}
            />
            {fieldDiagnostics.targetNode.map((diagnostic, idx) => (
              <div
                key={`${diagnostic.code}-${diagnostic.path}-${idx}`}
                data-testid={`inspector-check-target-node-diagnostic-${idx}`}
                data-severity={diagnostic.severity}
                className={cn(
                  "flex items-start gap-1.5 rounded-md border px-2 py-1 text-[10px] leading-snug",
                  diagnostic.severity === "error"
                    ? "border-danger/35 bg-danger/10 text-danger"
                    : "border-warning/35 bg-warning/10 text-warning",
                )}
              >
                <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{diagnostic.message}</span>
              </div>
            ))}
          </div>

          {/* Check Failure Routing Rule Card */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
              {t("editor.inspector.failureEscalation")}
            </span>
            <div className="rounded-xl border border-warning/35 bg-warning/[0.07] p-2.5 flex flex-col gap-2">
              <div className="flex flex-col gap-1">
                <span className="text-[11px] font-semibold text-foreground/85">
                  {t("editor.inspector.onFailRouteTo")}
                </span>
                <SearchableConfigSelect
                  dataTestId="inspector-check-route-select"
                  ariaLabel={t("editor.inspector.onFailRouteTo")}
                  optionName={t("editor.inspector.onFailRouteTo")}
                  choices={routeTargetChoices}
                  emptyOptionLabel={t("editor.inspector.noneOption")}
                  value={step.onFail?.routeTo ?? ""}
                  disabled={isReadOnly}
                  variant="compact"
                  triggerClassName="h-7 rounded-md"
                  onChange={(val) =>
                    commit((prev) => ({
                      ...prev,
                      onFail: val
                        ? {
                            ...(prev.onFail ?? {}),
                            routeTo: val,
                            maxIterations: prev.onFail?.maxIterations ?? 2,
                          }
                        : undefined,
                    }))
                  }
                />
              </div>
              {step.onFail?.routeTo && (
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-foreground/85">
                    {t("editor.inspector.onFailMaxIterations")}
                  </span>
                  <div className="inline-flex items-center gap-2 rounded-md border border-border bg-card px-1.5 py-0.5 font-mono font-bold text-loop">
                    <button
                      type="button"
                      disabled={
                        isReadOnly || (step.onFail?.maxIterations ?? 2) <= 1
                      }
                      onClick={() =>
                        commit((prev) => ({
                          ...prev,
                          onFail: {
                            ...(prev.onFail ?? {}),
                            maxIterations: Math.max(
                              1,
                              (prev.onFail?.maxIterations ?? 2) - 1,
                            ),
                          },
                        }))
                      }
                      className="p-0.5 hover:text-foreground disabled:opacity-40"
                    >
                      <Minus className="h-3 w-3" />
                    </button>
                    <span>{step.onFail?.maxIterations ?? 2}</span>
                    <button
                      type="button"
                      disabled={
                        isReadOnly || (step.onFail?.maxIterations ?? 2) >= 10
                      }
                      onClick={() =>
                        commit((prev) => ({
                          ...prev,
                          onFail: {
                            ...(prev.onFail ?? {}),
                            maxIterations: Math.min(
                              10,
                              (prev.onFail?.maxIterations ?? 2) + 1,
                            ),
                          },
                        }))
                      }
                      className="p-0.5 hover:text-foreground disabled:opacity-40"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* HUMAN GATE INSPECTOR FIELDS */}
      {step.kind === "human_gate" && (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
              {t("editor.inspector.prompt")}
            </span>
            <textarea
              data-testid="inspector-gate-prompt-textarea"
              aria-label={t("editor.inspector.prompt")}
              rows={3}
              disabled={isReadOnly}
              value={step.prompt ?? ""}
              onChange={(e) => {
                const value = e.target.value;
                commit((prev) => ({ ...prev, prompt: value }));
              }}
              className="w-full rounded-lg border border-warning/35 bg-background p-2.5 text-xs leading-relaxed text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60 resize-y"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
              {t("editor.inspector.previewArtifacts")}
            </span>
            <input
              type="text"
              disabled={isReadOnly}
              placeholder="${{ steps.spec.outputs.plan_path }}"
              value={(step.previewArtifacts ?? []).join(", ")}
              onChange={(e) => {
                const items = e.target.value
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                commit((prev) => ({
                  ...prev,
                  previewArtifacts: items.length > 0 ? items : undefined,
                }));
              }}
              className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
            />
          </label>

          <div className="rounded-xl border border-warning/35 bg-warning/[0.07] p-2.5 flex flex-col gap-2">
            <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-warning">
              {t("editor.inspector.gateActions")}
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="flex flex-col gap-1 min-w-0">
                <span className="text-[11px] text-foreground/80">
                  {t("editor.inspector.approveLabel")}
                </span>
                <input
                  type="text"
                  disabled={isReadOnly}
                  value={step.actions?.approve?.label ?? "Approve & Continue"}
                  onChange={(e) => {
                    const label = e.target.value;
                    commit((prev) => ({
                      ...prev,
                      actions: {
                        ...(prev.actions ?? {}),
                        approve: {
                          ...(prev.actions?.approve ?? { next: "continue" }),
                          label,
                        },
                      },
                    }));
                  }}
                  className="h-7 px-2 rounded-md border border-input bg-background text-xs"
                />
              </label>

              <label className="flex flex-col gap-1 min-w-0">
                <span className="text-[11px] text-foreground/80">
                  {t("editor.inspector.rejectLabel")}
                </span>
                <input
                  type="text"
                  disabled={isReadOnly}
                  value={step.actions?.reject?.label ?? "Abort Run"}
                  onChange={(e) => {
                    const label = e.target.value;
                    commit((prev) => ({
                      ...prev,
                      actions: {
                        ...(prev.actions ?? {}),
                        reject: {
                          ...(prev.actions?.reject ?? { next: "cancel" }),
                          label,
                        },
                      },
                    }));
                  }}
                  className="h-7 px-2 rounded-md border border-input bg-background text-xs"
                />
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="flex flex-col gap-1 min-w-0">
                <span className="text-[11px] text-foreground/80">
                  {t("editor.inspector.reworkRouteTo")}
                </span>
                <SearchableConfigSelect
                  dataTestId="inspector-gate-rework-select"
                  ariaLabel={t("editor.inspector.reworkRouteTo")}
                  optionName={t("editor.inspector.reworkRouteTo")}
                  choices={routeTargetChoices}
                  emptyOptionLabel={t("editor.inspector.noneOption")}
                  value={step.actions?.rework?.routeTo ?? ""}
                  disabled={isReadOnly}
                  variant="compact"
                  triggerClassName="h-7 rounded-md"
                  onChange={(val) =>
                    commit((prev) => ({
                      ...prev,
                      actions: {
                        ...(prev.actions ?? {}),
                        rework: val
                          ? {
                              label:
                                prev.actions?.rework?.label ??
                                "Request Changes",
                              routeTo: val,
                            }
                          : undefined,
                      },
                    }))
                  }
                />
              </div>

              <label className="flex flex-col gap-1 min-w-0">
                <span className="text-[11px] text-foreground/80">
                  {t("editor.inspector.timeoutHours")}
                </span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  disabled={isReadOnly}
                  value={step.timeoutHours ?? 48}
                  onChange={(e) => {
                    const h = Number(e.target.value);
                    commit((prev) => ({
                      ...prev,
                      timeoutHours: Number.isFinite(h) && h > 0 ? h : 48,
                    }));
                  }}
                  className="h-7 px-2 rounded-md border border-input bg-background text-xs font-mono"
                />
              </label>
            </div>
          </div>
        </>
      )}

      {/* LOOP POST-FIX CHECK & BOUNDED ESCALATION RULE */}
      {step.kind === "loop" && (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
              {t("editor.inspector.postFixCheck")}
            </span>
            <input
              type="text"
              data-testid="inspector-loop-postfix-input"
              aria-label={t("editor.inspector.postFixCheck")}
              placeholder="pnpm test"
              disabled={isReadOnly}
              value={step.postFixCheck?.command ?? ""}
              onChange={(e) => {
                const cmd = e.target.value;
                commit((prev) => ({
                  ...prev,
                  postFixCheck: cmd.trim()
                    ? {
                        ...prev.postFixCheck,
                        kind: "check",
                        title: prev.postFixCheck?.title || "Post-Fix Check",
                        command: cmd,
                        expect: prev.postFixCheck?.expect || "exit_0",
                        timeoutSeconds: prev.postFixCheck?.timeoutSeconds ?? 300,
                      }
                    : undefined,
                }));
              }}
              className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
            />
          </label>

          {/* Failure & Escalation Rule Card (matching Screen 2!) */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
              {t("editor.inspector.failureEscalation")}
            </span>
            <div className="rounded-xl border border-warning/35 bg-warning/[0.08] p-2.5 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground/90">
                  {t("editor.inspector.maxIterations")}
                </span>
                <div className="inline-flex items-center gap-2 rounded-md border border-border bg-card px-2 py-0.5 font-mono font-bold text-loop">
                  <button
                    type="button"
                    data-testid="inspector-loop-max-dec"
                    aria-label="Decrease max passes"
                    disabled={isReadOnly || (step.maxIterations ?? 3) <= 1}
                    onClick={() =>
                      commit((prev) => ({
                        ...prev,
                        maxIterations: Math.max(
                          1,
                          (prev.maxIterations ?? 3) - 1,
                        ),
                      }))
                    }
                    className="p-0.5 hover:text-foreground disabled:opacity-40"
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                  <span data-testid="inspector-loop-max-value">
                    {step.maxIterations ?? 3}
                  </span>
                  <button
                    type="button"
                    data-testid="inspector-loop-max-inc"
                    aria-label="Increase max passes"
                    disabled={isReadOnly || (step.maxIterations ?? 3) >= 10}
                    onClick={() =>
                      commit((prev) => ({
                        ...prev,
                        maxIterations: Math.min(
                          10,
                          (prev.maxIterations ?? 3) + 1,
                        ),
                      }))
                    }
                    className="p-0.5 hover:text-foreground disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground/90 shrink-0">
                  {t("editor.inspector.onExhausted")}
                </span>
                <div className="w-[180px] max-w-full">
                  <SearchableConfigSelect
                    dataTestId="inspector-loop-exhausted-select"
                    ariaLabel={t("editor.inspector.onExhausted")}
                    optionName={t("editor.inspector.onExhausted")}
                    choices={exhaustedChoices}
                    value={step.onExhausted ?? "human_gate"}
                    disabled={isReadOnly}
                    variant="compact"
                    triggerClassName="h-7 rounded-md border-warning/40 bg-warning/12 text-warning font-semibold"
                    onChange={(val) =>
                      commit((prev) => ({
                        ...prev,
                        onExhausted: val as LoopExhaustedPolicy,
                      }))
                    }
                  />
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Workflow-level Role Bindings */}
      {roleBindingEntries.length > 0 && (
        <section
          data-testid="workflow-role-bindings"
          aria-label={t("editor.inspector.roleBindingsTitle")}
          className="flex flex-col gap-1.5 rounded-xl border border-loop/30 bg-loop/[0.05] p-2.5"
        >
          <button
            type="button"
            data-testid="role-bindings-toggle"
            aria-expanded={roleBindingsOpen}
            onClick={() => setRoleBindingsOpen((open) => !open)}
            className="flex items-center justify-between gap-2 w-full text-left rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="inline-flex items-center gap-1.5 min-w-0">
              {roleBindingsOpen ? (
                <ChevronDown
                  className="h-3 w-3 shrink-0 text-loop"
                  aria-hidden="true"
                />
              ) : (
                <ChevronRight
                  className="h-3 w-3 shrink-0 text-loop"
                  aria-hidden="true"
                />
              )}
              <Users
                className="h-3 w-3 shrink-0 text-loop"
                aria-hidden="true"
              />
              <span className="text-[11px] font-bold uppercase tracking-[0.055em] text-loop truncate">
                {t("editor.inspector.roleBindingsTitle")}
              </span>
            </span>
            <span className="inline-flex items-center rounded-full border border-loop/35 bg-loop/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-loop shrink-0">
              {t("editor.inspector.roleBindingsCount", {
                count: roleBindingEntries.length,
              })}
            </span>
          </button>

          {roleBindingsOpen && (
            <>
              <p className="text-[10px] text-muted-foreground leading-snug">
                {t("editor.inspector.roleBindingsSubtitle")}
              </p>
              <div className="flex flex-col gap-1.5">
                {roleBindingEntries.map((entry) => {
                  const binding =
                    entry.bindingKey && definition.roles
                      ? definition.roles[entry.bindingKey]
                      : undefined;
                  const rolePathKey = entry.bindingKey ?? entry.key;
                  const rolePath = `roles.${rolePathKey}`;
                  const roleDiagnostics = diagnosticsForRoleBinding(
                    diagnostics,
                    rolePathKey,
                  );
                  const roleEffective = resolveRoleEffectiveBinding(
                    effectiveContext,
                    entry.key,
                  );
                  const roleInheritedAgent = resolveRoleEffectiveBinding(
                    effectiveContext,
                    entry.key,
                    { ignoreAgent: true, ignoreModel: true },
                  );
                  const roleInheritedModel = resolveRoleEffectiveBinding(
                    effectiveContext,
                    entry.key,
                    { ignoreModel: true },
                  );
                  const roleProbe = getCatalogProbe({
                    agentConnectionId: roleEffective.agentConnectionId,
                  });
                  const roleModelOption =
                    roleProbe.status === "ready"
                      ? findModelConfigOption(roleProbe.options)
                      : null;
                  const roleFieldDiagnostics = collectActorFieldDiagnostics(
                    diagnostics,
                    rolePath,
                    undefined,
                    roleModelOption?.id,
                  );
                  const roleAgentLabel =
                    roleEffective.agentName ??
                    roleEffective.agentConnectionId ??
                    t("editor.inspector.effectiveDefaultAgent");
                  const roleModelLabel = roleEffective.model
                    ? (displayModelName(
                        roleEffective.model,
                        roleModelOption,
                      ) ?? roleEffective.model)
                    : t("editor.inspector.effectiveRuntimeDefault");
                  const roleSafeId = entry.key.replace(/[^a-zA-Z0-9_-]/g, "_");
                  const isExpanded = expandedRoleKey === entry.key;
                  const hasBinding = Boolean(binding);
                  const extraOptions = Object.entries(
                    binding?.configOptions ?? {},
                  ).filter(
                    ([key]) =>
                      !isModelConfigOptionKey(key, roleModelOption?.id),
                  );
                  const otherRoleDiagnostics = roleDiagnostics.filter(
                    (diagnostic) =>
                      diagnostic.path !== `${rolePath}.agentConnectionId` &&
                      diagnostic.path !== `${rolePath}.agentKind` &&
                      diagnostic.path !== `${rolePath}.agentName` &&
                      diagnostic.path !== `${rolePath}.model` &&
                      !diagnostic.path.startsWith(`${rolePath}.configOptions.`),
                  );

                  return (
                    <div
                      key={entry.key}
                      data-testid={`role-binding-row-${roleSafeId}`}
                      className="rounded-lg border border-border/70 bg-card/70 overflow-hidden"
                    >
                      <div className="flex items-center gap-1 px-2 py-1.5 min-w-0">
                        <button
                          type="button"
                          data-testid={`role-binding-expand-${roleSafeId}`}
                          aria-expanded={isExpanded}
                          aria-label={t(
                            "editor.inspector.roleBindingExpandAria",
                            { role: humanizeRoleLabel(entry.key) },
                          )}
                          onClick={() => {
                            setExpandedRoleKey(isExpanded ? null : entry.key);
                            setOptionDraftKey("");
                            setOptionDraftValue("");
                          }}
                          className="min-w-0 flex-1 inline-flex items-center gap-1.5 text-left rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {isExpanded ? (
                            <ChevronDown
                              className="h-3 w-3 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronRight
                              className="h-3 w-3 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                          <span className="text-[11.5px] font-semibold text-foreground truncate">
                            {humanizeRoleLabel(entry.key)}
                          </span>
                          {hasBinding && (
                            <span className="inline-flex items-center rounded border border-success/35 bg-success/10 px-1 py-0.5 text-[9px] font-semibold text-success shrink-0">
                              {t("editor.inspector.roleBindingConfigured")}
                            </span>
                          )}
                          {roleDiagnostics.length > 0 && (
                            <span
                              data-testid={`role-binding-diagnostic-count-${roleSafeId}`}
                              className="inline-flex items-center gap-0.5 rounded-full border border-warning/40 bg-warning/10 px-1 py-0.5 text-[9px] font-bold text-warning shrink-0"
                            >
                              <AlertTriangle
                                className="h-2.5 w-2.5"
                                aria-hidden="true"
                              />
                              {roleDiagnostics.length}
                            </span>
                          )}
                        </button>
                        {hasBinding &&
                          !isReadOnly &&
                          onUpdateRoleBinding && (
                            <button
                              type="button"
                              data-testid={`role-binding-clear-${roleSafeId}`}
                              aria-label={t(
                                "editor.inspector.roleBindingClearAria",
                                { role: humanizeRoleLabel(entry.key) },
                              )}
                              title={t(
                                "editor.inspector.roleBindingClearAria",
                                { role: humanizeRoleLabel(entry.key) },
                              )}
                              onClick={() => handleRoleClear(entry.key)}
                              className="inline-flex items-center gap-1 h-5 px-1.5 rounded border border-danger/35 bg-danger/10 hover:bg-danger/20 text-danger text-[9.5px] font-semibold shrink-0"
                            >
                              <X className="h-2.5 w-2.5" aria-hidden="true" />
                              {t("editor.inspector.roleBindingClear")}
                            </button>
                          )}
                      </div>

                      {isExpanded && (
                        <div className="px-2 pb-2 pt-1.5 border-t border-border/60 flex flex-col gap-2">
                          <div
                            data-testid={`role-binding-effective-${roleSafeId}`}
                            className="flex flex-wrap items-center gap-1.5 text-[10.5px] min-w-0"
                          >
                            <span className="text-muted-foreground">
                              {t("editor.inspector.roleBindingEffective", {
                                agent: roleAgentLabel,
                                model: roleModelLabel,
                              })}
                            </span>
                            <span
                              data-testid={`role-binding-effective-agent-source-${roleSafeId}`}
                              data-source={roleEffective.agentSource}
                              className="inline-flex items-center rounded-full border border-info/35 bg-info/10 px-1.5 py-0.5 text-[9px] font-semibold text-info"
                            >
                              {t(
                                BINDING_SOURCE_KEYS[
                                  roleEffective.agentSource
                                ] as never,
                              )}
                            </span>
                            <span
                              data-testid={`role-binding-effective-model-source-${roleSafeId}`}
                              data-source={roleEffective.modelSource}
                              className="inline-flex items-center rounded-full border border-success/35 bg-success/10 px-1.5 py-0.5 text-[9px] font-semibold text-success"
                            >
                              {t(
                                BINDING_SOURCE_KEYS[
                                  roleEffective.modelSource
                                ] as never,
                              )}
                            </span>
                          </div>

                          {otherRoleDiagnostics.length > 0 && (
                            <div
                              data-testid={`role-binding-other-diagnostics-${roleSafeId}`}
                              className="flex flex-col gap-1"
                            >
                              {otherRoleDiagnostics.map(
                                (diagnostic, idx) => (
                                  <div
                                    key={`${diagnostic.path}-${diagnostic.code}-${idx}`}
                                    data-severity={diagnostic.severity}
                                    className={cn(
                                      "flex items-start gap-1.5 rounded-md border px-2 py-1 text-[10px] leading-snug",
                                      diagnostic.severity === "error"
                                        ? "border-danger/35 bg-danger/10 text-danger"
                                        : "border-warning/35 bg-warning/10 text-warning",
                                    )}
                                  >
                                    {diagnostic.severity === "error" ? (
                                      <AlertCircle
                                        className="h-3 w-3 mt-0.5 shrink-0"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <AlertTriangle
                                        className="h-3 w-3 mt-0.5 shrink-0"
                                        aria-hidden="true"
                                      />
                                    )}
                                    <span className="min-w-0 break-words">
                                      {diagnostic.message}
                                    </span>
                                  </div>
                                ),
                              )}
                            </div>
                          )}

                          <WorkflowAgentModelFields
                            idPrefix={`role-binding-${roleSafeId}`}
                            actorKey={`role:${entry.key}`}
                            resetKey={`${definition.id}:${definition.version}:roles`}
                            agentConnections={agentConnections}
                            explicitAgentConnectionId={
                              binding?.agentConnectionId ?? null
                            }
                            explicitAgentKind={binding?.agentKind ?? null}
                            explicitAgentName={binding?.agentName ?? null}
                            bindingScope={bindingScope}
                            explicitModel={explicitModelFromBinding(
                              binding,
                              roleModelOption?.id,
                            )}
                            targetNodeId={null}
                            effectiveBinding={roleEffective}
                            inheritedAgentName={
                              roleInheritedAgent.agentName ??
                              roleInheritedAgent.agentConnectionId ??
                              null
                            }
                            inheritedAgentSource={
                              roleInheritedAgent.agentSource
                            }
                            inheritedModelBinding={roleInheritedModel}
                            getCatalogProbe={getCatalogProbe}
                            retryCatalogProbe={retryCatalogProbe}
                            onChangeAgent={(value) =>
                              handleRoleAgentChange(entry.key, value)
                            }
                            onChangeModel={(value) =>
                              handleRoleModelChange(
                                entry.key,
                                value,
                                roleModelOption?.id,
                              )
                            }
                            diagnostics={roleFieldDiagnostics}
                            isReadOnly={
                              isReadOnly || !onUpdateRoleBinding
                            }
                            compact
                            stacked
                          />

                          <div className="flex flex-col gap-1">
                            <span className="text-[10px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                              {t(
                                "editor.inspector.roleBindingConfigOptions",
                              )}
                            </span>
                            {extraOptions.length === 0 && (
                              <div className="text-[10px] text-muted-foreground">
                                {t("editor.inspector.roleBindingNoOptions")}
                              </div>
                            )}
                            {extraOptions.map(([optionKey, optionValue]) => (
                              <div
                                key={optionKey}
                                className="flex items-center gap-1 min-w-0"
                              >
                                <span
                                  className="font-mono text-[10px] text-foreground/80 truncate w-[72px] shrink-0"
                                  title={optionKey}
                                >
                                  {optionKey}
                                </span>
                                <input
                                  type="text"
                                  data-testid={`role-binding-option-value-${roleSafeId}-${optionKey}`}
                                  aria-label={t(
                                    "editor.inspector.roleBindingOptionValueAria",
                                    { key: optionKey },
                                  )}
                                  value={optionValue}
                                  disabled={
                                    isReadOnly || !onUpdateRoleBinding
                                  }
                                  onChange={(e) =>
                                    handleRoleOptionChange(
                                      entry.key,
                                      optionKey,
                                      e.target.value,
                                    )
                                  }
                                  className="flex-1 min-w-0 h-6 px-1.5 rounded border border-input bg-background text-[10.5px] font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                                />
                                {!isReadOnly && onUpdateRoleBinding && (
                                  <button
                                    type="button"
                                    data-testid={`role-binding-option-remove-${roleSafeId}-${optionKey}`}
                                    aria-label={t(
                                      "editor.inspector.roleBindingRemoveOptionAria",
                                      { key: optionKey },
                                    )}
                                    onClick={() =>
                                      handleRoleOptionChange(
                                        entry.key,
                                        optionKey,
                                        "",
                                      )
                                    }
                                    className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-danger shrink-0"
                                  >
                                    <X
                                      className="h-2.5 w-2.5"
                                      aria-hidden="true"
                                    />
                                  </button>
                                )}
                              </div>
                            ))}

                            {!isReadOnly && onUpdateRoleBinding && (
                              <div className="flex items-center gap-1 min-w-0">
                                <input
                                  type="text"
                                  data-testid={`role-binding-option-key-input-${roleSafeId}`}
                                  aria-label={t(
                                    "editor.inspector.roleBindingOptionKey",
                                  )}
                                  placeholder={t(
                                    "editor.inspector.roleBindingOptionKeyPlaceholder",
                                  )}
                                  value={optionDraftKey}
                                  onChange={(e) =>
                                    setOptionDraftKey(e.target.value)
                                  }
                                  className="w-[86px] shrink-0 h-6 px-1.5 rounded border border-input bg-background text-[10.5px] font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                                />
                                <input
                                  type="text"
                                  data-testid={`role-binding-option-value-input-${roleSafeId}`}
                                  aria-label={t(
                                    "editor.inspector.roleBindingOptionValue",
                                  )}
                                  placeholder={t(
                                    "editor.inspector.roleBindingOptionValuePlaceholder",
                                  )}
                                  value={optionDraftValue}
                                  onChange={(e) =>
                                    setOptionDraftValue(e.target.value)
                                  }
                                  className="flex-1 min-w-0 h-6 px-1.5 rounded border border-input bg-background text-[10.5px] font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                                />
                                <button
                                  type="button"
                                  data-testid={`role-binding-option-add-${roleSafeId}`}
                                  disabled={
                                    !optionDraftKey.trim() ||
                                    !optionDraftValue.trim() ||
                                    isModelConfigOptionKey(
                                      optionDraftKey.trim(),
                                      roleModelOption?.id,
                                    )
                                  }
                                  onClick={() => handleRoleOptionAdd(entry.key)}
                                  className="h-6 px-2 rounded bg-primary text-primary-foreground text-[10px] font-semibold disabled:opacity-40 shrink-0"
                                >
                                  {t(
                                    "editor.inspector.roleBindingAddOption",
                                  )}
                                </button>
                              </div>
                            )}

                            {roleFieldDiagnostics.config.length > 0 && (
                              <div
                                data-testid={`role-binding-config-diagnostics-${roleSafeId}`}
                                className="flex flex-col gap-1"
                              >
                                {roleFieldDiagnostics.config.map(
                                  (diagnostic, idx) => (
                                    <div
                                      key={`${diagnostic.path}-${diagnostic.code}-${idx}`}
                                      data-severity={diagnostic.severity}
                                      className={cn(
                                        "flex items-start gap-1.5 rounded-md border px-2 py-1 text-[10px] leading-snug",
                                        diagnostic.severity === "error"
                                          ? "border-danger/35 bg-danger/10 text-danger"
                                          : "border-warning/35 bg-warning/10 text-warning",
                                      )}
                                    >
                                      {diagnostic.severity === "error" ? (
                                        <AlertCircle
                                          className="h-3 w-3 mt-0.5 shrink-0"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <AlertTriangle
                                          className="h-3 w-3 mt-0.5 shrink-0"
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span className="min-w-0 break-words">
                                        {diagnostic.message}
                                      </span>
                                    </div>
                                  ),
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>
      )}

      {/* Optional Condition (when:) */}
      <label className="flex flex-col gap-1">
        <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
          {t("editor.inspector.when")}
        </span>
        <input
          type="text"
          data-testid="inspector-when-input"
          aria-label={t("editor.inspector.when")}
          disabled={isReadOnly}
          placeholder="inputs.include_ui == true"
          value={step.when ?? ""}
          onChange={(e) => {
            const val = e.target.value;
            commit((prev) => ({
              ...prev,
              when: val.trim() ? val : undefined,
            }));
          }}
          className="h-8 px-2.5 rounded-lg border border-input bg-background text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
        />
      </label>

      {/* Inputs / Outputs Contract Preview */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.inputsOutputs")}
          </span>
          <div className="inline-flex items-center gap-1.5">
            {!hasValidationErrors && (
              <span className="text-[10.5px] font-semibold text-success">
                {t("editor.inspector.schemaValidated")}
              </span>
            )}
            {!isReadOnly && (step.kind === "agent" || step.kind === "loop") && (
              <button
                type="button"
                onClick={() => setShowAddOutput((v) => !v)}
                className="inline-flex items-center gap-0.5 rounded border border-border bg-muted/60 hover:bg-accent px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground hover:text-foreground"
              >
                <Plus className="h-2.5 w-2.5" />
                out
              </button>
            )}
          </div>
        </div>

        {showAddOutput && !isReadOnly && (
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={newOutputName}
              onChange={(e) => setNewOutputName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddOutput();
                }
              }}
              placeholder="plan_path"
              className="flex-1 h-7 px-2 rounded-md border border-input bg-background text-xs font-mono"
            />
            <button
              type="button"
              onClick={handleAddOutput}
              className="h-7 px-2 rounded-md bg-primary text-primary-foreground text-xs font-semibold"
            >
              Add
            </button>
          </div>
        )}

        {contractRows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-2.5 py-2 text-[11px] text-muted-foreground">
            {t("editor.inspector.noOutputs")}
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            {contractRows.map((row, idx) => (
              <div
                key={`${row.direction}-${row.name}-${idx}`}
                className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/40 px-2 py-1 text-[11px] min-w-0"
              >
                <code className="font-mono text-[10.5px] text-foreground shrink-0">
                  {row.direction} · {row.name}
                </code>
                <span className="font-mono text-[10px] text-agent truncate">
                  {row.detail}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Stage & Step Structural Actions */}
      {!isReadOnly && (
        <div className="mt-auto pt-2.5 border-t border-border/80 flex flex-wrap items-center justify-between gap-1.5">
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              data-testid="inspector-move-stage-left"
              title={t("editor.inspector.moveStageLeft")}
              aria-label={t("editor.inspector.moveStageLeft")}
              disabled={stageIndex === 0}
              onClick={() => onMoveStage(stageIndex, -1)}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-border bg-background hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="inspector-move-stage-right"
              title={t("editor.inspector.moveStageRight")}
              aria-label={t("editor.inspector.moveStageRight")}
              disabled={stageIndex >= definition.stages.length - 1}
              onClick={() => onMoveStage(stageIndex, 1)}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-border bg-background hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="inline-flex items-center gap-1.5">
            {canDeleteStep && (
              <button
                type="button"
                data-testid="inspector-remove-step-btn"
                onClick={() => onRemoveStep(stageIndex, stepIndex)}
                className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-danger/35 bg-danger/10 hover:bg-danger/20 text-danger text-[11px] font-semibold transition-colors"
              >
                <Trash2 className="h-3 w-3" />
                {t("editor.inspector.removeStep")}
              </button>
            )}
            {canDeleteStage && stage.steps.length > 1 && (
              <button
                type="button"
                data-testid="inspector-remove-stage-btn"
                onClick={() => onRemoveStage(stageIndex)}
                className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-border hover:border-danger/40 hover:text-danger text-[11px] font-semibold text-muted-foreground transition-colors"
              >
                {t("editor.inspector.removeStage")}
              </button>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}

export default WorkflowStepInspector;
