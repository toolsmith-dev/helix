import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Code2,
  Columns2,
  Copy,
  FolderGit2,
  Info,
  LayoutGrid,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  Play,
  Plus,
  Save,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentConnection,
  GeneratedWorkflowResult,
  Project,
  TeamPreset,
  WorkflowBindingPolicy,
  WorkflowDefinition,
  WorkflowFormat,
  WorkflowMode,
  WorkflowRecord,
  WorkflowRoleBinding,
  WorkflowStep,
  WorkflowTargetScope,
  WorkflowValidationDiagnostic,
  WorkerNode,
} from "../../types";
import {
  deleteWorkflow,
  saveWorkflow,
  validateWorkflow,
} from "../../api";
import { useHistoryOverlay } from "../../hooks/useBrowserNavigationHistory";
import {
  serializeWorkflowDefinitionToYaml,
  slugifyWorkflowId,
} from "../../utils/extractWorkflowFromRun";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import WorkflowEditorDagCanvas from "./WorkflowEditorDagCanvas";
import WorkflowStepInspector from "./WorkflowStepInspector";
import WorkflowEditorYamlPane from "./WorkflowEditorYamlPane";
import WorkflowRoleBindingsSection from "./WorkflowRoleBindingsSection";
import WorkflowAiBuilderPanel, {
  WorkflowAiCollapsedBanner,
} from "./WorkflowAiBuilderPanel";
import {
  addParallelStepToStage,
  addStageToDefinition,
  createStarterWorkflowDefinition,
  findStepById,
  getFirstStepId,
  makeWorkflowDefinitionPortable,
  moveStageInDefinition,
  removeStageFromDefinition,
  removeStepFromDefinition,
  updateRoleBindingInDefinition,
  updateStageNameInDefinition,
  updateStepInDefinition,
  updateWorkflowMeta,
} from "./WorkflowEditorHelpers";
import WorkflowAgentModelFields from "./WorkflowAgentModelFields";
import {
  agentKindOf,
  collectActorFieldDiagnostics,
  collectReferencedRoleKeys,
  findAgentConnectionByRef,
  isRemoteTargetRef,
  resolveDefaultAgentConnection,
  resolveLoopEffectiveBinding,
  resolveRoleEffectiveBinding,
  resolveStepEffectiveBinding,
  resolveTeamDefaultsEffectiveBinding,
  withAgentBindingPatch,
  withConfigOptionValue,
  type AgentBindingPatch,
  type EffectiveAgentModelBinding,
} from "./workflowAgentBinding";
import {
  useWorkflowAgentCatalogs,
  type CatalogProbeRequest,
} from "./useWorkflowAgentCatalogs";

const EMPTY_TEAM_PRESETS: TeamPreset[] = [];
const EMPTY_WORKER_NODES: WorkerNode[] = [];
const EMPTY_AGENT_CONNECTIONS: AgentConnection[] = [];
const EMPTY_PROJECTS: Project[] = [];

export interface WorkflowEditorModalProps {
  open: boolean;
  onClose: () => void;
  initialRecord?: WorkflowRecord | null;
  initialYaml?: string | null;
  initialSlug?: string | null;
  initialTitle?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  hasGitProject?: boolean;
  /** Active projects available for the create-flow project picker. */
  projects?: Project[];
  /** Called when the create-flow project picker selection changes. */
  onProjectChange?: (projectId: string | null) => void;
  teamPresets?: TeamPreset[];
  workerNodes?: WorkerNode[];
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
  initialAiBuilderOpen?: boolean;
  onSaved?: (record: WorkflowRecord) => void;
  onDeleted?: (workflowId: string) => void;
}

interface PreAiWorkflowSnapshot {
  rawYaml: string;
  definition: WorkflowDefinition | null;
  workflowFormat: WorkflowFormat;
  slug: string;
  selectedStepId: string | null;
  diagnostics: WorkflowValidationDiagnostic[];
  yamlOutOfSync: boolean;
  isDirty: boolean;
  hasValidatedOnce: boolean;
}

type DesktopViewMode = "visual" | "yaml" | "split";
type MobilePaneTab = "visual" | "inspector" | "yaml";

const VALIDATE_DEBOUNCE_MS = 300;

function detectWorkflowFormat(
  record: WorkflowRecord | null,
  rawContent?: string | null,
): WorkflowFormat {
  if (record?.summary.format === "markdown") return "markdown";
  const path = record?.summary.relativePath || record?.summary.filePath || "";
  if (/\.md$/i.test(path)) return "markdown";
  if (
    rawContent &&
    /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(rawContent.trimStart())
  ) {
    return "markdown";
  }
  return "yaml";
}

export function WorkflowEditorModal({
  open,
  onClose,
  initialRecord = null,
  initialYaml = null,
  initialSlug = null,
  initialTitle = null,
  projectId = null,
  projectName = null,
  hasGitProject = false,
  projects = EMPTY_PROJECTS,
  onProjectChange,
  teamPresets = EMPTY_TEAM_PRESETS,
  workerNodes = EMPTY_WORKER_NODES,
  agentConnections = EMPTY_AGENT_CONNECTIONS,
  defaultAgentConnectionId = null,
  initialAiBuilderOpen = false,
  onSaved,
  onDeleted,
}: WorkflowEditorModalProps) {
  const { t } = useTranslation("workflows");

  const isReadOnlyBlueprint = Boolean(
    initialRecord?.summary.isReadOnly ||
      initialRecord?.summary.sourceKind === "builtin",
  );
  const canDeleteExisting = Boolean(initialRecord && !isReadOnlyBlueprint);

  const [viewMode, setViewMode] = useState<DesktopViewMode>("visual");
  const [mobileTab, setMobileTab] = useState<MobilePaneTab>("visual");
  const [isMaximized, setIsMaximized] = useState(false);
  const [showMetaBar, setShowMetaBar] = useState(false);
  const [metaTab, setMetaTab] = useState<"defaults" | "roles">("defaults");
  const [aiBuilderOpen, setAiBuilderOpen] = useState(false);
  const [aiFocusToken, setAiFocusToken] = useState(0);
  const [preAiSnapshot, setPreAiSnapshot] =
    useState<PreAiWorkflowSnapshot | null>(null);
  const [lastAiResult, setLastAiResult] =
    useState<GeneratedWorkflowResult | null>(null);
  const [aiRevertedNotice, setAiRevertedNotice] = useState<string | null>(null);

  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [rawYaml, setRawYaml] = useState("");
  const [workflowFormat, setWorkflowFormat] = useState<WorkflowFormat>("yaml");
  const [slug, setSlug] = useState("new-workflow");
  const [targetScope, setTargetScope] = useState<WorkflowTargetScope>(
    hasGitProject ? "repo" : "workspace",
  );
  const [createProjectId, setCreateProjectId] = useState<string | null>(() =>
    initialRecord
      ? (initialRecord.summary.projectId?.trim() ||
        (initialRecord.summary.sourceKind === "builtin"
          ? projectId?.trim() || null
          : null))
      : projectId?.trim() || null,
  );
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [yamlOutOfSync, setYamlOutOfSync] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const [diagnostics, setDiagnostics] = useState<
    WorkflowValidationDiagnostic[]
  >([]);
  const [isValidating, setIsValidating] = useState(false);
  const [hasValidatedOnce, setHasValidatedOnce] = useState(false);
  const [validationStatusNote, setValidationStatusNote] = useState<
    string | null
  >(null);

  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [portableNotice, setPortableNotice] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const validationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const validationSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const workflowFormatRef = useRef<WorkflowFormat>("yaml");
  const targetScopeRef = useRef<WorkflowTargetScope>(
    hasGitProject ? "repo" : "workspace",
  );

  useEffect(() => {
    workflowFormatRef.current = workflowFormat;
  }, [workflowFormat]);

  useEffect(() => {
    targetScopeRef.current = targetScope;
  }, [targetScope]);

  const isEditingExisting = Boolean(initialRecord);
  const lockedProjectId = initialRecord
    ? initialRecord.summary.projectId?.trim() ||
      (initialRecord.summary.sourceKind === "builtin"
        ? projectId?.trim() || null
        : null)
    : null;
  const selectedProjectId = initialRecord ? lockedProjectId : createProjectId;
  const createProjectOptions = useMemo(
    () =>
      projects.filter(
        (project) =>
          project.lifecycle_status !== "archived" &&
          Boolean((project.working_dir ?? "").trim()),
      ),
    [projects],
  );
  const selectedProject = useMemo(
    () =>
      selectedProjectId
        ? (projects.find((project) => project.id === selectedProjectId) ??
          null)
        : null,
    [projects, selectedProjectId],
  );
  const effectiveHasGitProject = selectedProject
    ? Boolean((selectedProject.working_dir ?? "").trim())
    : hasGitProject;
  const effectiveProjectName = selectedProject?.name ?? projectName ?? null;
  const selectedProjectIdRef = useRef<string | null>(selectedProjectId);

  useEffect(() => {
    selectedProjectIdRef.current = selectedProjectId;
  }, [selectedProjectId]);

  // Keep the create-flow project selection in sync when App preselects or
  // changes the editor's project context externally (e.g. reopening the modal).
  useEffect(() => {
    if (initialRecord) return;
    const next = projectId?.trim() || null;
    setCreateProjectId((prev) => (prev === next ? prev : next));
  }, [initialRecord, projectId]);

  const probeRequests = useMemo<CatalogProbeRequest[]>(() => {
    if (!definition) return [];
    const context = {
      definition,
      teamPresets,
      agentConnections,
      defaultAgentConnectionId,
    };
    const requests: CatalogProbeRequest[] = [];
    const seen = new Set<string>();
    const pushRequest = (request: CatalogProbeRequest) => {
      const signature = JSON.stringify([
        request.targetNodeId ?? null,
        request.targetNodeName ?? null,
        request.agentConnectionId ?? null,
        request.agentKind ?? null,
        request.agentName ?? null,
      ]);
      if (seen.has(signature)) return;
      seen.add(signature);
      requests.push(request);
    };
    const addLocalAgent = (agentConnectionId: string | null | undefined) => {
      const agent = agentConnectionId?.trim();
      if (!agent) return;
      pushRequest({ agentConnectionId: agent });
    };
    const addRemoteRefs = (
      targetNodeId: string | null | undefined,
      targetNodeName: string | null | undefined,
      refs: {
        agentConnectionId?: string | null;
        agentKind?: string | null;
        agentName?: string | null;
      } | null,
    ) => {
      const nodeId = targetNodeId?.trim() || null;
      const nodeName = targetNodeName?.trim() || null;
      pushRequest({
        targetNodeId: nodeId,
        targetNodeName: nodeName,
        agentConnectionId: refs?.agentConnectionId ?? null,
        agentKind: refs?.agentKind ?? null,
        agentName: refs?.agentName ?? null,
      });
      // A coordinator-local pin on a remote-target actor is resolved on the worker
      // by logical kind/name, never by sending the coordinator-local id to the probe.
      const pin = refs?.agentConnectionId?.trim();
      if (pin) {
        const local = findAgentConnectionByRef(agentConnections, pin);
        if (local) {
          const kind = refs?.agentKind ?? agentKindOf(local);
          const name = refs?.agentName ?? (local.name.trim() || null);
          if (kind || name) {
            pushRequest({
              targetNodeId: nodeId,
              targetNodeName: nodeName,
              agentConnectionId: null,
              agentKind: kind,
              agentName: name,
            });
          }
        }
      }
    };
    const addActorRequest = (
      targetNodeId: string | null | undefined,
      targetNodeName: string | null | undefined,
      binding: EffectiveAgentModelBinding | null,
      ownRefs?: {
        agentConnectionId?: string | null;
        agentKind?: string | null;
        agentName?: string | null;
      } | null,
    ) => {
      const nodeId = targetNodeId?.trim() || null;
      const nodeName = targetNodeName?.trim() || null;
      if (isRemoteTargetRef(nodeId, nodeName)) {
        // Worker-side resolution: probe the worker's own agent list. Include
        // the actor's declared refs as well as the winning layer's refs so an
        // actor skipped under fallback policy still gets its catalog probed.
        addRemoteRefs(nodeId, nodeName, {
          agentConnectionId: binding?.declaredAgentConnectionId ?? null,
          agentKind: binding?.declaredAgentKind ?? null,
          agentName: binding?.declaredAgentName ?? null,
        });
        if (ownRefs) addRemoteRefs(nodeId, nodeName, ownRefs);
        // Baseline worker-default probe for inherited/empty bindings.
        addRemoteRefs(nodeId, nodeName, null);
        return;
      }
      addLocalAgent(binding?.agentConnectionId);
    };

    const defaultAgent = resolveDefaultAgentConnection(
      agentConnections,
      defaultAgentConnectionId,
    );
    addLocalAgent(defaultAgent?.id ?? defaultAgentConnectionId);

    addActorRequest(
      null,
      null,
      resolveTeamDefaultsEffectiveBinding(context),
    );
    addActorRequest(
      null,
      null,
      resolveTeamDefaultsEffectiveBinding(context, {
        ignoreAgent: true,
        ignoreModel: true,
      }),
    );

    for (const stage of definition.stages ?? []) {
      for (const step of stage.steps ?? []) {
        if (step.kind === "agent") {
          addActorRequest(
            step.targetNodeId,
            step.targetNodeName,
            resolveStepEffectiveBinding(context, step),
            {
              agentConnectionId: step.agentConnectionId ?? null,
              agentKind: step.agentKind ?? null,
              agentName: step.agentName ?? null,
            },
          );
          addActorRequest(
            step.targetNodeId,
            step.targetNodeName,
            resolveStepEffectiveBinding(context, step, {
              ignoreAgent: true,
              ignoreModel: true,
            }),
          );
        } else if (step.kind === "loop") {
          for (const actor of ["evaluator", "optimizer"] as const) {
            const spec = actor === "evaluator" ? step.evaluator : step.optimizer;
            const targetNodeId =
              spec?.targetNodeId ?? step.targetNodeId ?? null;
            const targetNodeName =
              spec?.targetNodeName ?? step.targetNodeName ?? null;
            addActorRequest(
              targetNodeId,
              targetNodeName,
              resolveLoopEffectiveBinding(context, step, actor),
              {
                agentConnectionId: spec?.agentConnectionId ?? null,
                agentKind: spec?.agentKind ?? null,
                agentName: spec?.agentName ?? null,
              },
            );
            addActorRequest(
              targetNodeId,
              targetNodeName,
              resolveLoopEffectiveBinding(context, step, actor, {
                ignoreAgent: true,
                ignoreModel: true,
              }),
              {
                agentConnectionId: step.agentConnectionId ?? null,
                agentKind: step.agentKind ?? null,
                agentName: step.agentName ?? null,
              },
            );
          }
        }
      }
    }

    const roleKeys = new Set<string>([
      ...collectReferencedRoleKeys(definition),
      ...Object.keys(definition.roles ?? {}),
    ]);
    for (const roleKey of roleKeys) {
      addActorRequest(
        null,
        null,
        resolveRoleEffectiveBinding(context, roleKey),
      );
      addActorRequest(
        null,
        null,
        resolveRoleEffectiveBinding(context, roleKey, {
          ignoreAgent: true,
          ignoreModel: true,
        }),
      );
    }
    return requests;
  }, [definition, teamPresets, agentConnections, defaultAgentConnectionId]);

  const {
    getProbe: getCatalogProbe,
    retry: retryCatalogProbe,
    getWorkerAgents,
    retryWorkerAgents,
  } = useWorkflowAgentCatalogs({
    enabled: open,
    requests: probeRequests,
    workerNodes,
    defaultAgentConnectionId,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (validationTimerRef.current) {
        clearTimeout(validationTimerRef.current);
      }
    };
  }, []);

  const handleClose = useCallback(() => {
    if (isSaving || isDeleting) return;
    if (isDirty) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }, [isDirty, isSaving, isDeleting, onClose]);

  const handleForceDiscardClose = useCallback(() => {
    if (isSaving || isDeleting) return;
    setConfirmingDiscard(false);
    setIsDirty(false);
    onClose();
  }, [isSaving, isDeleting, onClose]);

  useHistoryOverlay("workflow-editor", open, handleClose);

  // Escape key closes modal unless a SearchableConfigSelect popover is open
  // or an inner control (like the AI builder textarea) already handled Escape.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (document.querySelector('[data-searchable-select-popover="true"]')) {
        return;
      }
      e.preventDefault();
      handleClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, handleClose]);

  const runValidation = useCallback(
    async (
      yamlText: string,
      options?: {
        syncDefinitionFromYaml?: boolean;
        showToastNote?: boolean;
        format?: WorkflowFormat;
      },
    ) => {
      const seq = ++validationSeqRef.current;
      const effectiveFormat = options?.format ?? workflowFormatRef.current;
      if (!yamlText.trim()) {
        setDiagnostics([
          {
            path: "root",
            line: 1,
            severity: "error",
            code: "EMPTY_CONTENT",
            message: t("editor.validation.emptyDraft"),
          },
        ]);
        setIsValidating(false);
        setHasValidatedOnce(true);
        if (options?.syncDefinitionFromYaml) {
          setDefinition(null);
          setYamlOutOfSync(true);
        }
        return false;
      }

      setIsValidating(true);
      try {
        const result = await validateWorkflow(
          yamlText,
          effectiveFormat,
          selectedProjectIdRef.current ?? null,
          targetScopeRef.current,
        );
        if (!mountedRef.current || seq !== validationSeqRef.current) {
          return false;
        }
        const diags = Array.isArray(result?.diagnostics)
          ? result.diagnostics
          : [];
        const isValidResult =
          result?.valid ?? diags.every((d) => d.severity !== "error");
        setDiagnostics(diags);
        setHasValidatedOnce(true);
        setIsValidating(false);

        if (options?.syncDefinitionFromYaml) {
          if (result?.definition && isValidResult) {
            setDefinition(result.definition);
            setYamlOutOfSync(false);
            if (result.definition.id) {
              setSlug(slugifyWorkflowId(result.definition.id, "workflow"));
            }
            setSelectedStepId((prev) =>
              prev && findStepById(result.definition!, prev)
                ? prev
                : getFirstStepId(result.definition!),
            );
          } else {
            setYamlOutOfSync(true);
          }
        }

        if (options?.showToastNote) {
          const errs = diags.filter((d) => d.severity === "error").length;
          const stageCount =
            result?.definition?.stages?.length ??
            definition?.stages?.length ??
            0;
          if (errs === 0) {
            setValidationStatusNote(
              `${t("editor.validation.validBadge")} · ${t("editor.toolbar.stageCount", { count: stageCount })}`,
            );
          } else {
            setValidationStatusNote(
              t("editor.validation.errorsBadge", { count: errs }),
            );
          }
        }
        return isValidResult;
      } catch (err) {
        if (!mountedRef.current || seq !== validationSeqRef.current) {
          return false;
        }
        const msg = err instanceof Error ? err.message : String(err);
        setDiagnostics([
          {
            path: "root",
            line: 1,
            severity: "error",
            code: "VALIDATION_CALL_FAILED",
            message: msg,
          },
        ]);
        if (options?.syncDefinitionFromYaml) {
          setYamlOutOfSync(true);
        }
        setHasValidatedOnce(true);
        setIsValidating(false);
        return false;
      }
    },
    [definition?.stages?.length, selectedProjectId, t],
  );

  const scheduleValidation = useCallback(
    (
      yamlText: string,
      syncDefinitionFromYaml: boolean,
      format?: WorkflowFormat,
    ) => {
      if (validationTimerRef.current) {
        clearTimeout(validationTimerRef.current);
      }
      validationTimerRef.current = setTimeout(() => {
        validationTimerRef.current = null;
        void runValidation(yamlText, { syncDefinitionFromYaml, format });
      }, VALIDATE_DEBOUNCE_MS);
    },
    [runValidation],
  );

  const handleProjectSelectChange = useCallback(
    (rawNextId: string) => {
      const nextId = rawNextId.trim() || null;
      setCreateProjectId(nextId);
      setSaveError(null);
      setPortableNotice(null);
      const nextProject = nextId
        ? (projects.find((project) => project.id === nextId) ?? null)
        : null;
      const nextHasGit = nextProject
        ? Boolean((nextProject.working_dir ?? "").trim())
        : nextId
          ? hasGitProject
          : false;
      const nextScope: WorkflowTargetScope = nextHasGit ? "repo" : "workspace";
      targetScopeRef.current = nextScope;
      setTargetScope(nextScope);
      onProjectChange?.(nextId);
      if (rawYaml.trim()) {
        scheduleValidation(rawYaml, false);
      }
    },
    [
      hasGitProject,
      onProjectChange,
      projects,
      rawYaml,
      scheduleValidation,
    ],
  );

  // Initialize editor state whenever the modal opens or initial input changes.
  useEffect(() => {
    if (!open) return;

    if (validationTimerRef.current) {
      clearTimeout(validationTimerRef.current);
      validationTimerRef.current = null;
    }

    setSaveError(null);
    setPortableNotice(null);
    setValidationStatusNote(null);
    setConfirmingDelete(false);
    setConfirmingDiscard(false);
    setIsDirty(false);
    setYamlOutOfSync(false);
    setIsMaximized(false);
    setShowMetaBar(false);
    setMetaTab("defaults");
    setAiBuilderOpen(Boolean(initialAiBuilderOpen));
    if (initialAiBuilderOpen) {
      setAiFocusToken((n) => n + 1);
    }
    setPreAiSnapshot(null);
    setLastAiResult(null);
    setAiRevertedNotice(null);
    setViewMode("visual");
    setMobileTab("visual");

    const initialCreateId = initialRecord
      ? initialRecord.summary.projectId?.trim() ||
        (initialRecord.summary.sourceKind === "builtin"
          ? projectId?.trim() || null
          : null)
      : projectId?.trim() || null;
    setCreateProjectId(initialCreateId);
    const initialProject = initialCreateId
      ? (projects.find((project) => project.id === initialCreateId) ?? null)
      : null;
    const initialHasGit = initialProject
      ? Boolean((initialProject.working_dir ?? "").trim())
      : hasGitProject;
    const nextScope: WorkflowTargetScope = (() => {
      if (initialRecord) {
        if (initialRecord.summary.sourceKind === "repo" && initialHasGit) {
          return "repo";
        }
        if (initialRecord.summary.sourceKind === "workspace") {
          return "workspace";
        }
        return initialHasGit ? "repo" : "workspace";
      }
      if (initialCreateId) {
        return initialHasGit ? "repo" : "workspace";
      }
      return "repo";
    })();
    targetScopeRef.current = nextScope;
    setTargetScope(nextScope);

    if (initialRecord) {
      const def = initialRecord.definition ?? null;
      const yaml =
        initialRecord.rawContent?.trim().length > 0
          ? initialRecord.rawContent
          : def
            ? serializeWorkflowDefinitionToYaml(def)
            : "";
      const detectedFormat = detectWorkflowFormat(initialRecord, yaml);
      workflowFormatRef.current = detectedFormat;
      setWorkflowFormat(detectedFormat);
      const initSlug = slugifyWorkflowId(
        initialSlug || initialRecord.summary.slug || def?.id || "workflow",
        "workflow",
      );
      setDefinition(def);
      setRawYaml(yaml);
      setSlug(initSlug);
      setSelectedStepId(getFirstStepId(def));
      setDiagnostics(initialRecord.summary.diagnostics ?? []);
      setHasValidatedOnce(true);
      if (yaml.trim()) {
        void runValidation(yaml, {
          syncDefinitionFromYaml: !def,
          format: detectedFormat,
        });
      }
      return;
    }

    if (initialYaml && initialYaml.trim().length > 0) {
      const detectedFormat = detectWorkflowFormat(null, initialYaml);
      workflowFormatRef.current = detectedFormat;
      setWorkflowFormat(detectedFormat);
      setDefinition(null);
      setRawYaml(initialYaml);
      setSlug(
        slugifyWorkflowId(
          initialSlug || initialTitle || "imported-workflow",
          "imported-workflow",
        ),
      );
      setSelectedStepId(null);
      setDiagnostics([]);
      setHasValidatedOnce(false);
      void runValidation(initialYaml, {
        syncDefinitionFromYaml: true,
        format: detectedFormat,
      });
      return;
    }

    const starter = createStarterWorkflowDefinition({
      slug: initialSlug,
      title: initialTitle,
    });
    const starterYaml = serializeWorkflowDefinitionToYaml(starter);
    workflowFormatRef.current = "yaml";
    setWorkflowFormat("yaml");
    setDefinition(starter);
    setRawYaml(starterYaml);
    setSlug(starter.id);
    setSelectedStepId(getFirstStepId(starter));
    setDiagnostics([]);
    setHasValidatedOnce(false);
    void runValidation(starterYaml, {
      syncDefinitionFromYaml: false,
      format: "yaml",
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    initialRecord,
    initialYaml,
    initialSlug,
    initialTitle,
    initialAiBuilderOpen,
  ]);

  // Apply a visual mutation: update definition + serialize YAML + schedule validation.
  // Never overwrite user-edited invalid/unsynced YAML from a stale definition.
  const applyVisualDefinition = useCallback(
    (nextDef: WorkflowDefinition, nextSelectedStepId?: string | null) => {
      if (yamlOutOfSync) {
        setSaveError(t("editor.validation.yamlOutOfSync"));
        return;
      }
      const serialized = serializeWorkflowDefinitionToYaml(nextDef);
      if (workflowFormatRef.current !== "yaml") {
        workflowFormatRef.current = "yaml";
        setWorkflowFormat("yaml");
      }
      setDefinition(nextDef);
      setRawYaml(serialized);
      setIsDirty(true);
      setConfirmingDiscard(false);
      setSlug(slugifyWorkflowId(nextDef.id || slug, "workflow"));
      setSaveError(null);
      setValidationStatusNote(null);
      if (nextSelectedStepId !== undefined) {
        setSelectedStepId(nextSelectedStepId);
      } else {
        setSelectedStepId((prev) =>
          prev && findStepById(nextDef, prev) ? prev : getFirstStepId(nextDef),
        );
      }
      scheduleValidation(serialized, false, "yaml");
    },
    [scheduleValidation, slug, t, yamlOutOfSync],
  );

  const handleYamlChange = useCallback(
    (nextYaml: string) => {
      setRawYaml(nextYaml);
      setIsDirty(true);
      setConfirmingDiscard(false);
      setYamlOutOfSync(true);
      setSaveError(null);
      setValidationStatusNote(null);
      scheduleValidation(nextYaml, true);
    },
    [scheduleValidation],
  );

  const flushPendingYamlSync = useCallback(() => {
    if (validationTimerRef.current) {
      clearTimeout(validationTimerRef.current);
      validationTimerRef.current = null;
      void runValidation(rawYaml, { syncDefinitionFromYaml: true });
    }
  }, [rawYaml, runValidation]);

  const handleSwitchViewMode = useCallback(
    (nextMode: DesktopViewMode) => {
      setViewMode(nextMode);
      if (nextMode === "yaml") {
        setMobileTab("yaml");
      } else if (nextMode === "visual") {
        setMobileTab("visual");
      } else {
        setMobileTab((prev) => (prev === "inspector" ? "inspector" : "visual"));
      }
      if (nextMode === "visual" || nextMode === "split") {
        flushPendingYamlSync();
      }
    },
    [flushPendingYamlSync],
  );

  // Keep the mobile pane tab synchronized with the editor view mode across
  // viewport changes so a desktop YAML/Split view never falls back to Visual.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mq = window.matchMedia("(min-width: 1024px)");
    const syncMobileTabForViewport = (isDesktop: boolean) => {
      if (!isDesktop) {
        setMobileTab(viewMode === "yaml" ? "yaml" : "visual");
      }
    };
    syncMobileTabForViewport(mq.matches);
    const handleChange = (event: MediaQueryListEvent) => {
      if (!event.matches) {
        setMobileTab(viewMode === "yaml" ? "yaml" : "visual");
      }
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handleChange);
      return () => mq.removeEventListener("change", handleChange);
    }
    return undefined;
  }, [viewMode]);

  const handleFormatYaml = useCallback(() => {
    if (!definition || yamlOutOfSync) {
      if (yamlOutOfSync) {
        setSaveError(t("editor.validation.yamlOutOfSync"));
      }
      return;
    }
    const formatted = serializeWorkflowDefinitionToYaml(definition);
    if (workflowFormatRef.current !== "yaml") {
      workflowFormatRef.current = "yaml";
      setWorkflowFormat("yaml");
    }
    setRawYaml(formatted);
    setIsDirty(true);
    setConfirmingDiscard(false);
    void runValidation(formatted, {
      syncDefinitionFromYaml: false,
      format: "yaml",
    });
  }, [definition, runValidation, t, yamlOutOfSync]);

  const handleAddStage = useCallback(() => {
    const base =
      definition ??
      createStarterWorkflowDefinition({ slug, title: initialTitle });
    const { definition: nextDef, createdStepId } = addStageToDefinition(
      base,
      "agent",
    );
    applyVisualDefinition(nextDef, createdStepId);
  }, [applyVisualDefinition, definition, initialTitle, slug]);

  const handleAddParallelStep = useCallback(
    (stageIndex: number) => {
      if (!definition) return;
      const res = addParallelStepToStage(definition, stageIndex, "agent");
      if (!res) return;
      applyVisualDefinition(res.definition, res.createdStepId);
    },
    [applyVisualDefinition, definition],
  );

  const handleTeamAgentChange = useCallback(
    (patch: AgentBindingPatch | null) => {
      if (!definition) return;
      const team = withAgentBindingPatch(
        {
          agentConnectionId: definition.team?.defaultAgentConnectionId ?? null,
          agentKind: definition.team?.defaultAgentKind ?? null,
          agentName: definition.team?.defaultAgentName ?? null,
        },
        patch,
      );
      applyVisualDefinition(
        updateWorkflowMeta(definition, {
          defaultAgentConnectionId: team.agentConnectionId ?? null,
          defaultAgentKind: team.agentKind ?? null,
          defaultAgentName: team.agentName ?? null,
        }),
      );
    },
    [applyVisualDefinition, definition],
  );

  const handleMakePortableWorkflow = useCallback(() => {
    if (!definition) return;
    if (yamlOutOfSync) {
      setSaveError(t("editor.validation.yamlOutOfSync"));
      return;
    }
    const result = makeWorkflowDefinitionPortable(
      definition,
      agentConnections,
      workerNodes,
    );
    if (!result.changed) {
      setPortableNotice(t("editor.toolbar.makePortableNothing"));
      return;
    }
    applyVisualDefinition(result.definition);
    let message = t("editor.toolbar.makePortableResult", {
      agents: result.convertedAgents,
      nodes: result.convertedNodes,
    });
    if (result.skippedAgents > 0 || result.skippedNodes > 0) {
      message += ` ${t("editor.toolbar.makePortableSkipped", {
        agents: result.skippedAgents,
        nodes: result.skippedNodes,
      })}`;
    }
    if (result.presetWarning) {
      message += ` ${t("editor.toolbar.makePortablePresetWarning")}`;
    }
    setPortableNotice(message);
  }, [
    agentConnections,
    applyVisualDefinition,
    definition,
    t,
    workerNodes,
    yamlOutOfSync,
  ]);

  const handleUpdateStep = useCallback(
    (
      stageIndex: number,
      stepIndex: number,
      updater: (step: WorkflowStep) => WorkflowStep,
    ) => {
      if (!definition) return;
      const nextDef = updateStepInDefinition(
        definition,
        stageIndex,
        stepIndex,
        updater,
      );
      applyVisualDefinition(nextDef);
    },
    [applyVisualDefinition, definition],
  );

  const handleUpdateRoleBinding = useCallback(
    (roleKey: string, binding: WorkflowRoleBinding | null) => {
      if (!definition) return;
      const nextDef = updateRoleBindingInDefinition(definition, roleKey, binding);
      applyVisualDefinition(nextDef);
    },
    [applyVisualDefinition, definition],
  );

  const handleUpdateStageName = useCallback(
    (stageIndex: number, name: string) => {
      if (!definition) return;
      const nextDef = updateStageNameInDefinition(definition, stageIndex, name);
      applyVisualDefinition(nextDef);
    },
    [applyVisualDefinition, definition],
  );

  const handleRemoveStep = useCallback(
    (stageIndex: number, stepIndex: number) => {
      if (!definition) return;
      const nextDef = removeStepFromDefinition(
        definition,
        stageIndex,
        stepIndex,
      );
      applyVisualDefinition(nextDef, getFirstStepId(nextDef));
    },
    [applyVisualDefinition, definition],
  );

  const handleRemoveStage = useCallback(
    (stageIndex: number) => {
      if (!definition) return;
      const nextDef = removeStageFromDefinition(definition, stageIndex);
      applyVisualDefinition(nextDef, getFirstStepId(nextDef));
    },
    [applyVisualDefinition, definition],
  );

  const handleMoveStage = useCallback(
    (stageIndex: number, direction: -1 | 1) => {
      if (!definition) return;
      const nextDef = moveStageInDefinition(definition, stageIndex, direction);
      applyVisualDefinition(nextDef);
    },
    [applyVisualDefinition, definition],
  );

  const handleNameChange = useCallback(
    (nextName: string) => {
      if (!definition) return;
      const nextDef = updateWorkflowMeta(definition, { name: nextName });
      applyVisualDefinition(nextDef);
    },
    [applyVisualDefinition, definition],
  );

  const handleSlugChange = useCallback(
    (rawSlug: string) => {
      const cleaned = rawSlug
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+/, "");
      setSlug(cleaned);
      setIsDirty(true);
      setConfirmingDiscard(false);
      if (
        definition &&
        !yamlOutOfSync &&
        cleaned.replace(/-+$/, "").length > 0
      ) {
        const nextDef = updateWorkflowMeta(definition, {
          id: slugifyWorkflowId(cleaned, definition.id || "workflow"),
        });
        const serialized = serializeWorkflowDefinitionToYaml(nextDef);
        if (workflowFormatRef.current !== "yaml") {
          workflowFormatRef.current = "yaml";
          setWorkflowFormat("yaml");
        }
        setDefinition(nextDef);
        setRawYaml(serialized);
        scheduleValidation(serialized, false, "yaml");
      }
    },
    [definition, scheduleValidation, yamlOutOfSync],
  );

  const handleToggleMode = useCallback(() => {
    if (!definition) return;
    const nextMode: WorkflowMode =
      definition.mode === "guided" ? "strict" : "guided";
    applyVisualDefinition(updateWorkflowMeta(definition, { mode: nextMode }));
  }, [applyVisualDefinition, definition]);

  const handleApplyAiGenerated = useCallback(
    (result: GeneratedWorkflowResult) => {
      if (validationTimerRef.current) {
        clearTimeout(validationTimerRef.current);
        validationTimerRef.current = null;
      }
      validationSeqRef.current += 1;

      setPreAiSnapshot({
        rawYaml,
        definition,
        workflowFormat: workflowFormatRef.current,
        slug,
        selectedStepId,
        diagnostics,
        yamlOutOfSync,
        isDirty,
        hasValidatedOnce,
      });

      const nextFormat: WorkflowFormat =
        result.format === "markdown" ? "markdown" : "yaml";
      workflowFormatRef.current = nextFormat;
      setWorkflowFormat(nextFormat);
      setRawYaml(result.rawContent);

      const nextDiagnostics = Array.isArray(result.diagnostics)
        ? result.diagnostics
        : [];
      setDiagnostics(nextDiagnostics);
      setHasValidatedOnce(true);
      setIsValidating(false);
      setSaveError(null);
      setValidationStatusNote(null);
      setAiRevertedNotice(null);
      setConfirmingDiscard(false);
      setIsDirty(true);
      setLastAiResult(result);

      if (result.definition) {
        setDefinition(result.definition);
        setYamlOutOfSync(!result.valid);
        if (result.definition.id) {
          setSlug(slugifyWorkflowId(result.definition.id, "workflow"));
        }
        setSelectedStepId(getFirstStepId(result.definition));
      } else if (result.valid && result.rawContent.trim()) {
        setYamlOutOfSync(false);
        void runValidation(result.rawContent, {
          syncDefinitionFromYaml: true,
          format: nextFormat,
        });
      } else {
        setYamlOutOfSync(true);
      }
    },
    [
      definition,
      diagnostics,
      hasValidatedOnce,
      isDirty,
      rawYaml,
      runValidation,
      selectedStepId,
      slug,
      yamlOutOfSync,
    ],
  );

  const handleUndoAiGenerated = useCallback(() => {
    if (!preAiSnapshot) return;
    if (validationTimerRef.current) {
      clearTimeout(validationTimerRef.current);
      validationTimerRef.current = null;
    }
    validationSeqRef.current += 1;

    workflowFormatRef.current = preAiSnapshot.workflowFormat;
    setWorkflowFormat(preAiSnapshot.workflowFormat);
    setRawYaml(preAiSnapshot.rawYaml);
    setDefinition(preAiSnapshot.definition);
    setSlug(preAiSnapshot.slug);
    setSelectedStepId(preAiSnapshot.selectedStepId);
    setDiagnostics(preAiSnapshot.diagnostics);
    setYamlOutOfSync(preAiSnapshot.yamlOutOfSync);
    setIsDirty(preAiSnapshot.isDirty);
    setHasValidatedOnce(preAiSnapshot.hasValidatedOnce);
    setIsValidating(false);
    setSaveError(null);
    setValidationStatusNote(null);
    setConfirmingDiscard(false);
    setPreAiSnapshot(null);
    setLastAiResult(null);
    setAiRevertedNotice(t("editor.aiBuilder.revertedNotice"));
  }, [preAiSnapshot, t]);

  const errorCount = useMemo(
    () => diagnostics.filter((d) => d.severity === "error").length,
    [diagnostics],
  );
  const warningCount = useMemo(
    () => diagnostics.filter((d) => d.severity === "warning").length,
    [diagnostics],
  );
  const hasValidationErrors = errorCount > 0;

  const handleSave = useCallback(async () => {
    if (isSaving || isDeleting) return;
    setSaveError(null);

    if (!rawYaml.trim()) {
      setSaveError(t("editor.validation.emptyDraft"));
      return;
    }

    if (targetScope === "repo" && !selectedProjectId) {
      setSaveError(t("editor.project.selectRequiredHint"));
      return;
    }

    if (validationTimerRef.current) {
      clearTimeout(validationTimerRef.current);
      validationTimerRef.current = null;
    }

    const isValidNow = await runValidation(rawYaml, {
      syncDefinitionFromYaml:
        viewMode === "yaml" || yamlOutOfSync || !definition,
      format: workflowFormatRef.current,
    });
    if (!isValidNow) {
      setSaveError(t("editor.validation.fixErrorsBeforeSave"));
      return;
    }

    const normalizedSlug = slugifyWorkflowId(
      slug || definition?.id || "workflow",
      "workflow",
    );

    // Only pass existing workflowId when overwriting the same non-readonly scope.
    const sameScopeExistingId =
      initialRecord &&
      !isReadOnlyBlueprint &&
      initialRecord.summary.sourceKind === targetScope
        ? initialRecord.summary.workflowId
        : undefined;

    setIsSaving(true);
    try {
      const saved = await saveWorkflow({
        targetScope,
        projectId: selectedProjectId ?? null,
        slug: normalizedSlug,
        workflowId: sameScopeExistingId ?? null,
        format: workflowFormatRef.current,
        rawContent: rawYaml,
      });
      if (!mountedRef.current) return;
      setIsDirty(false);
      setConfirmingDiscard(false);
      onSaved?.(saved);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      setSaveError(t("editor.destination.saveFailed", { error: message }));
    } finally {
      if (mountedRef.current) {
        setIsSaving(false);
      }
    }
  }, [
    definition,
    initialRecord,
    isDeleting,
    isReadOnlyBlueprint,
    isSaving,
    onClose,
    onSaved,
    rawYaml,
    runValidation,
    selectedProjectId,
    slug,
    t,
    targetScope,
    viewMode,
    yamlOutOfSync,
  ]);

  const handleDelete = useCallback(async () => {
    if (!initialRecord || isReadOnlyBlueprint || isDeleting) return;
    setIsDeleting(true);
    setSaveError(null);
    try {
      await deleteWorkflow(
        initialRecord.summary.workflowId,
        selectedProjectId ?? null,
      );
      if (!mountedRef.current) return;
      setIsDirty(false);
      setConfirmingDiscard(false);
      onDeleted?.(initialRecord.summary.workflowId);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      setSaveError(message);
      setConfirmingDelete(false);
    } finally {
      if (mountedRef.current) {
        setIsDeleting(false);
      }
    }
  }, [
    initialRecord,
    isDeleting,
    isReadOnlyBlueprint,
    onClose,
    onDeleted,
    selectedProjectId,
  ]);

  const destinationChoices: SelectChoice[] = useMemo(
    () => [
      {
        value: "repo",
        name: t("editor.destination.repo"),
        nameCompact: t("editor.destination.repoShort"),
        description: !selectedProjectId
          ? t("editor.project.selectRequiredHint")
          : effectiveHasGitProject
            ? t("editor.subtitleRepo")
            : t("editor.project.workspaceOnly"),
        disabled: !selectedProjectId || !effectiveHasGitProject,
      },
      {
        value: "workspace",
        name: t("editor.destination.workspace"),
        description: t("editor.subtitleWorkspace"),
      },
    ],
    [effectiveHasGitProject, selectedProjectId, t],
  );

  const presetChoices: SelectChoice[] = useMemo(
    () =>
      teamPresets.map((p) => ({
        value: p.id,
        name: p.name,
        description: p.description,
      })),
    [teamPresets],
  );

  const bindingPolicy: WorkflowBindingPolicy =
    definition?.bindingPolicy === "fallback" ? "fallback" : "strict";
  const policyChoices: SelectChoice[] = useMemo(
    () => [
      {
        value: "strict",
        name: t("editor.bindingPolicy.strict"),
        description: t("editor.bindingPolicy.strictHint"),
      },
      {
        value: "fallback",
        name: t("editor.bindingPolicy.fallback"),
        description: t("editor.bindingPolicy.fallbackHint"),
      },
    ],
    [t],
  );

  if (!open) return null;

  const teamDefaultsContext = definition
    ? { definition, teamPresets, agentConnections, defaultAgentConnectionId }
    : null;
  const teamDefaultsEffective = teamDefaultsContext
    ? resolveTeamDefaultsEffectiveBinding(teamDefaultsContext)
    : null;
  const teamDefaultsInheritedAgent = teamDefaultsContext
    ? resolveTeamDefaultsEffectiveBinding(teamDefaultsContext, {
        ignoreAgent: true,
        ignoreModel: true,
      })
    : null;
  const teamDefaultsInheritedModel = teamDefaultsContext
    ? resolveTeamDefaultsEffectiveBinding(teamDefaultsContext, {
        ignoreModel: true,
      })
    : null;
  const teamDefaultsDiagnostics = collectActorFieldDiagnostics(
    diagnostics,
    "team",
    { agent: "defaultAgentConnectionId", model: "defaultModel" },
  );

  const displayName =
    definition?.name ||
    initialRecord?.summary.name ||
    initialTitle ||
    t("editor.titleNew");
  const normalizedSlugPreview = slugifyWorkflowId(
    slug || definition?.id || "workflow",
    "workflow",
  );
  const pathExt = workflowFormat === "markdown" ? "md" : "yaml";
  const pathChipText =
    targetScope === "repo"
      ? `.helix/workflows/${normalizedSlugPreview}.${pathExt}`
      : `${t("editor.destination.workspace")} · ${normalizedSlugPreview}`;
  // The destination select already shows the root directory, so the header chip
  // only needs the file name (or workspace scope + slug) to stay untruncated.
  const headerPathChipText =
    targetScope === "repo"
      ? `${normalizedSlugPreview}.${pathExt}`
      : `${t("editor.destination.workspace")} · ${normalizedSlugPreview}`;
  const projectChipLabel =
    initialRecord?.summary.sourceKind === "builtin"
      ? t("editor.project.blueprint")
      : selectedProjectId
        ? (effectiveProjectName ?? selectedProjectId)
        : t("editor.project.workspaceOnly");
  const createProjectChoices: SelectChoice[] = [
    { value: "", name: t("editor.project.selectPlaceholder") },
    ...createProjectOptions.map((project) => ({
      value: project.id,
      name: project.name,
      description: project.working_dir || undefined,
    })),
  ];
  if (
    createProjectId &&
    !createProjectOptions.some((project) => project.id === createProjectId)
  ) {
    createProjectChoices.push({
      value: createProjectId,
      name: effectiveProjectName ?? createProjectId,
    });
  }
  const saveTargetProjectLabel =
    effectiveProjectName ??
    selectedProjectId ??
    t("editor.project.selectPlaceholder");
  const saveTargetText =
    targetScope === "repo"
      ? `${saveTargetProjectLabel} · .helix/workflows/${normalizedSlugPreview}.${pathExt}`
      : `${t("editor.destination.workspace")} · ${normalizedSlugPreview}`;
  const modeLabel =
    definition?.mode === "guided"
      ? t("editor.toolbar.guidedDag")
      : t("editor.toolbar.strictDag");

  const primarySaveLabel = isSaving
    ? t("editor.destination.saving")
    : isReadOnlyBlueprint
      ? t("editor.destination.saveAsCopy")
      : t("editor.destination.save");

  const modalContent = (
    <div
      data-testid="workflow-editor-backdrop"
      className={cn(
        "fixed inset-0 z-[60] flex items-center justify-center bg-black/65 backdrop-blur-sm overflow-hidden",
        isMaximized ? "p-0" : "p-0 sm:p-3 md:p-5",
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          handleClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={
          initialRecord ? t("editor.titleEdit") : t("editor.titleNew")
        }
        data-testid="workflow-editor-modal"
        data-maximized={isMaximized ? "true" : "false"}
        className={cn(
          "relative flex flex-col bg-background text-foreground shadow-2xl overflow-hidden min-w-0",
          isMaximized
            ? "w-screen h-screen max-w-none max-h-none rounded-none border-0"
            : "w-full h-full sm:h-[min(92vh,860px)] sm:max-w-[1380px] sm:rounded-2xl border-0 sm:border border-border",
        )}
      >
        {/* TOP BUILDER HEADER BAR (Screen 2) */}
        <header className="flex flex-wrap xl:flex-nowrap items-center justify-between gap-1 px-3 py-2 border-b border-border bg-card shrink-0 min-w-0">
          {/* Left Cluster: Back + Name + Path Chip + Mode Chip */}
          <div className="flex items-center gap-1 min-w-0 w-full sm:w-auto sm:flex-1">
            <button
              type="button"
              data-testid="workflow-editor-back-btn"
              onClick={handleClose}
              aria-label={t("editor.backToLibrary")}
              title={t("editor.backToLibrary")}
              className="inline-flex items-center justify-center gap-1 h-7 w-7 2xl:w-auto 2xl:px-2 rounded-lg border border-border bg-muted/50 hover:bg-accent text-muted-foreground hover:text-foreground text-xs font-semibold transition-colors shrink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span className="hidden 2xl:inline">
                {t("editor.backToLibrary")}
              </span>
            </button>

            <div className="flex items-center gap-0.5 min-w-0 flex-1">
              <Zap
                className="h-4 w-4 text-primary shrink-0"
                aria-hidden="true"
              />
              {definition ? (
                <input
                  type="text"
                  data-testid="workflow-editor-name-input"
                  aria-label="Workflow name"
                  value={definition.name}
                  disabled={yamlOutOfSync}
                  onChange={(e) => handleNameChange(e.target.value)}
                  className="bg-transparent text-sm font-bold tracking-tight text-foreground focus:outline-none focus:bg-background/80 focus:ring-1 focus:ring-ring rounded px-1 -mx-1 w-full sm:w-auto sm:min-w-[100px] sm:max-w-[170px] xl:max-w-[280px] [field-sizing:content] truncate disabled:opacity-60"
                />
              ) : (
                <h2 className="text-sm font-bold tracking-tight truncate min-w-0 sm:max-w-[170px] xl:max-w-[280px]">
                  {displayName}
                </h2>
              )}

              {isEditingExisting ? (
                <span
                  data-testid="workflow-editor-project-chip"
                  data-project-id={selectedProjectId ?? ""}
                  title={pathChipText}
                  className={cn(
                    "inline-flex items-center gap-1 h-6 px-1.5 rounded-full border text-[10.5px] font-semibold whitespace-nowrap shrink-0 max-w-[160px]",
                    selectedProjectId
                      ? "border-success/40 bg-success/10 text-success"
                      : isReadOnlyBlueprint
                        ? "border-loop/40 bg-loop/10 text-loop"
                        : "border-agent/40 bg-agent/10 text-agent",
                  )}
                >
                  <FolderGit2
                    className="h-3 w-3 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">{projectChipLabel}</span>
                </span>
              ) : (
                <div className="w-[126px] sm:w-[150px] shrink-0 min-w-0">
                  <SearchableConfigSelect
                    dataTestId="workflow-editor-project-select"
                    ariaLabel={t("editor.project.label")}
                    optionName={t("editor.project.label")}
                    choices={createProjectChoices}
                    value={createProjectId ?? ""}
                    variant="compact"
                    popoverMinWidth={260}
                    triggerClassName="h-6 rounded-full border-border bg-background text-[10.5px] font-semibold"
                    onChange={handleProjectSelectChange}
                  />
                </div>
              )}

              <button
                type="button"
                data-testid="workflow-editor-path-chip"
                onClick={() => {
                  setMetaTab("defaults");
                  setShowMetaBar((v) => !v);
                }}
                title={pathChipText}
                className={cn(
                  "hidden md:inline-flex items-center gap-1 h-6 px-1 rounded-full border text-[11px] font-mono font-semibold transition-colors max-w-[210px] truncate",
                  targetScope === "repo"
                    ? "border-success/40 bg-success/12 text-success hover:bg-success/20"
                    : "border-agent/40 bg-agent/12 text-agent hover:bg-agent/20",
                )}
              >
                <span className="truncate">{headerPathChipText}</span>
              </button>

              <button
                type="button"
                data-testid="workflow-editor-mode-chip"
                onClick={handleToggleMode}
                disabled={!definition || yamlOutOfSync}
                className="hidden 2xl:inline-flex items-center h-6 px-2 rounded-full border border-border bg-muted/60 hover:bg-accent text-[11px] font-semibold text-foreground/85 transition-colors shrink-0 disabled:opacity-50"
              >
                {modeLabel}
              </button>
              {definition && (
                <span
                  data-testid="workflow-editor-policy-badge"
                  data-policy={bindingPolicy}
                  title={t("editor.bindingPolicy.badgeAria", {
                    policy:
                      bindingPolicy === "fallback"
                        ? t("editor.bindingPolicy.fallback")
                        : t("editor.bindingPolicy.strict"),
                  })}
                  className={cn(
                    "inline-flex items-center h-6 px-1 rounded-full border text-[10.5px] font-semibold transition-colors shrink-0",
                    bindingPolicy === "fallback"
                      ? "border-warning/45 bg-warning/12 text-warning"
                      : "border-success/40 bg-success/10 text-success",
                  )}
                >
                  {t("editor.bindingPolicy.badgeLabel", {
                    policy:
                      bindingPolicy === "fallback"
                        ? t("editor.bindingPolicy.fallback")
                        : t("editor.bindingPolicy.strict"),
                  })}
                </span>
              )}
            </div>
          </div>

          {/* Center Cluster: Segmented Visual | YAML (| Split on xl) Toggle */}
          <div
            role="tablist"
            aria-label={t("editor.modeToggle.ariaLabel")}
            className="hidden lg:inline-flex items-center p-0.5 rounded-lg border border-border bg-muted/60 shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "visual"}
              data-testid="workflow-mode-visual-btn"
              onClick={() => handleSwitchViewMode("visual")}
              className={cn(
                "inline-flex items-center gap-1 h-7 px-1.5 rounded-md text-xs font-semibold transition-colors",
                viewMode === "visual"
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              {t("editor.modeToggle.visual")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "yaml"}
              data-testid="workflow-mode-yaml-btn"
              onClick={() => handleSwitchViewMode("yaml")}
              className={cn(
                "inline-flex items-center gap-1 h-7 px-1.5 rounded-md text-xs font-semibold transition-colors",
                viewMode === "yaml"
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Code2 className="h-3.5 w-3.5" />
              {t("editor.modeToggle.yaml")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "split"}
              data-testid="workflow-mode-split-btn"
              onClick={() => handleSwitchViewMode("split")}
              className={cn(
                "hidden xl:inline-flex items-center gap-1 h-7 px-1.5 rounded-md text-xs font-semibold transition-colors",
                viewMode === "split"
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Columns2 className="h-3.5 w-3.5" />
              {t("editor.modeToggle.split")}
            </button>
          </div>

          {/* Right Cluster: AI Builder, Settings, Validate, Destination Split-Control, Save, Delete, Close */}
          <div className="flex flex-wrap xl:flex-nowrap items-center justify-between sm:justify-end gap-1 w-full sm:w-auto shrink-0 max-w-full">
            <button
              type="button"
              data-testid="workflow-ai-builder-toggle"
              aria-expanded={aiBuilderOpen}
              aria-label={t("editor.aiBuilder.toggleButtonAria")}
              title={t("editor.aiBuilder.toggleButtonAria")}
              onClick={() => {
                setAiBuilderOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    setAiFocusToken((n) => n + 1);
                  }
                  return next;
                });
              }}
              className={cn(
                "inline-flex items-center gap-1.5 h-8 px-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer shrink-0",
                aiBuilderOpen
                  ? "border-loop/60 bg-loop/18 text-loop"
                  : "border-loop/35 bg-loop/10 hover:bg-loop/18 text-loop",
              )}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">
                {t("editor.aiBuilder.toggleButton")}
              </span>
            </button>

            <button
              type="button"
              data-testid="workflow-editor-settings-toggle"
              onClick={() => setShowMetaBar((v) => !v)}
              aria-label={t("editor.toolbar.workflowDefaultsLabel")}
              title={t("editor.toolbar.workflowDefaultsLabel")}
              aria-pressed={showMetaBar}
              className={cn(
                "inline-flex items-center justify-center gap-1.5 h-8 px-2 rounded-lg border border-border bg-background hover:bg-accent text-muted-foreground hover:text-foreground transition-colors shrink-0",
                showMetaBar && "border-primary text-primary",
              )}
            >
              <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline text-xs font-semibold">
                {t("editor.toolbar.defaultsLabel")}
              </span>
            </button>

            <button
              type="button"
              data-testid="workflow-validate-btn"
              disabled={isValidating}
              onClick={() => {
                if (validationTimerRef.current) {
                  clearTimeout(validationTimerRef.current);
                  validationTimerRef.current = null;
                }
                void runValidation(rawYaml, {
                  syncDefinitionFromYaml: viewMode === "yaml" || !definition,
                  showToastNote: true,
                });
              }}
              className="inline-flex items-center gap-1.5 h-8 px-2 rounded-lg border border-border bg-background hover:bg-accent text-xs font-semibold text-foreground transition-colors disabled:opacity-50"
            >
              {isValidating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3 w-3" />
              )}
              <span className="hidden sm:inline">
                {isValidating
                  ? t("editor.toolbar.validating")
                  : t("editor.toolbar.validate")}
              </span>
            </button>

            {/* Save Destination Split-Control */}
            <div className="inline-flex items-center gap-1 min-w-0">
              <div className="w-[96px] sm:w-[184px]">
                <SearchableConfigSelect
                  dataTestId="workflow-destination-select"
                  ariaLabel={t("editor.destination.label")}
                  optionName={t("editor.destination.label")}
                  choices={destinationChoices}
                  value={targetScope}
                  variant="compact"
                  popoverMinWidth={300}
                  triggerClassName="h-8 rounded-lg border-border bg-background text-xs font-semibold"
                  onChange={(val) => {
                    const nextScope = val as WorkflowTargetScope;
                    if (
                      nextScope === "repo" &&
                      (!selectedProjectId || !effectiveHasGitProject)
                    ) {
                      return;
                    }
                    if (nextScope !== targetScope) {
                      setIsDirty(true);
                      setConfirmingDiscard(false);
                      targetScopeRef.current = nextScope;
                      setTargetScope(nextScope);
                      if (definition && !yamlOutOfSync && rawYaml.trim()) {
                        scheduleValidation(rawYaml, false);
                      }
                    }
                  }}
                />
              </div>

              <button
                type="button"
                data-testid="workflow-save-btn"
                disabled={
                  isSaving ||
                  hasValidationErrors ||
                  !rawYaml.trim() ||
                  (targetScope === "repo" && !selectedProjectId)
                }
                onClick={() => void handleSave()}
                title={
                  hasValidationErrors
                    ? t("editor.validation.fixErrorsBeforeSave")
                    : targetScope === "repo" && !selectedProjectId
                      ? t("editor.project.selectRequiredHint")
                      : primarySaveLabel
                }
                className={cn(
                  "inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg font-bold text-xs shadow-sm transition-colors disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap",
                  isReadOnlyBlueprint
                    ? "border border-warning/50 bg-warning/15 text-warning hover:bg-warning/25"
                    : "bg-primary text-primary-foreground hover:bg-primary/90",
                )}
              >
                {isSaving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                ) : isReadOnlyBlueprint ? (
                  <Copy className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Save className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="hidden sm:inline">{primarySaveLabel}</span>
                <span className="sm:hidden">
                  {isReadOnlyBlueprint
                    ? t("editor.destination.saveAsCopy")
                    : t("editor.destination.save")}
                </span>
              </button>
            </div>

            {/* Delete Button (existing non-readonly workflows only) */}
            {canDeleteExisting && !confirmingDelete && (
              <button
                type="button"
                data-testid="workflow-delete-btn"
                disabled={isDeleting || isSaving}
                onClick={() => setConfirmingDelete(true)}
                aria-label={t("editor.destination.delete")}
                title={t("editor.destination.delete")}
                className="inline-flex items-center justify-center h-8 w-8 rounded-lg border border-danger/35 bg-danger/10 hover:bg-danger/20 text-danger transition-colors disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}


            <button
              type="button"
              data-testid="workflow-editor-maximize-btn"
              aria-pressed={isMaximized}
              aria-label={
                isMaximized ? t("editor.restoreAria") : t("editor.maximizeAria")
              }
              title={
                isMaximized ? t("editor.restoreAria") : t("editor.maximizeAria")
              }
              onClick={() => setIsMaximized((prev) => !prev)}
              className="hidden sm:inline-flex items-center justify-center h-8 w-8 rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
            >
              {isMaximized ? (
                <Minimize2 className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Maximize2 className="h-4 w-4" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              data-testid="workflow-editor-close-btn"
              aria-label={t("editor.closeAria")}
              onClick={handleClose}
              className="hidden sm:inline-flex items-center justify-center h-8 w-8 rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* SAVE TARGET STRIP: always shows the owning project and destination path */}
        <div
          data-testid="workflow-editor-save-target-bar"
          className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-1 border-b border-border/70 bg-muted/30 text-[10.5px] text-muted-foreground shrink-0 min-w-0"
        >
          <span
            data-testid="workflow-editor-save-target"
            title={saveTargetText}
            className={cn(
              "inline-flex items-center gap-1.5 min-w-0 max-w-full font-medium",
              targetScope === "repo" ? "text-success" : "text-agent",
            )}
          >
            <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="break-all">{saveTargetText}</span>
          </span>
          {!selectedProjectId && targetScope === "repo" && (
            <span
              role="status"
              data-testid="workflow-editor-project-required-hint"
              className="inline-flex items-center gap-1 rounded-md border border-warning/35 bg-warning/10 px-2 py-0.5 text-[10px] font-medium text-warning"
            >
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t("editor.project.selectRequiredHint")}</span>
            </span>
          )}
        </div>

        {/* COLLAPSED AI BUILDER RESULT STRIP */}
        {!aiBuilderOpen && (
          <WorkflowAiCollapsedBanner
            lastResult={lastAiResult}
            canUndo={Boolean(preAiSnapshot)}
            onUndo={handleUndoAiGenerated}
            onDismissLastResult={() => setLastAiResult(null)}
            revertedNotice={aiRevertedNotice}
            onDismissRevertedNotice={() => setAiRevertedNotice(null)}
          />
        )}

        {/* UNSAVED CHANGES DISCARD CONFIRMATION BANNER */}
        {confirmingDiscard && (
          <div
            role="alert"
            data-testid="workflow-editor-unsaved-banner"
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-warning/45 bg-warning/15 text-warning text-xs shrink-0"
          >
            <div className="inline-flex items-center gap-2 min-w-0 font-semibold">
              <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
              <span>{t("editor.unsaved.prompt")}</span>
            </div>
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="workflow-cancel-discard-btn"
                onClick={() => setConfirmingDiscard(false)}
                className="inline-flex items-center h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-xs font-semibold text-foreground"
              >
                {t("editor.unsaved.keepEditing")}
              </button>
              <button
                type="button"
                data-testid="workflow-confirm-discard-btn"
                onClick={handleForceDiscardClose}
                className="inline-flex items-center h-7 px-2.5 rounded-md bg-destructive hover:bg-destructive/90 text-destructive-foreground text-xs font-semibold"
              >
                {t("editor.unsaved.discard")}
              </button>
            </div>
          </div>
        )}

        {/* DELETE CONFIRMATION BANNER */}
        {canDeleteExisting && confirmingDelete && (
          <div
            role="alert"
            data-testid="workflow-editor-delete-banner"
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-danger/45 bg-danger/10 text-danger text-xs shrink-0"
          >
            <div className="inline-flex items-center gap-2 min-w-0 font-semibold">
              <Trash2
                className="h-4 w-4 shrink-0 text-danger"
                aria-hidden="true"
              />
              <span className="min-w-0 break-words">
                {t("library.feedback.deleteConfirmMessage", {
                  name: displayName,
                })}
              </span>
            </div>
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="workflow-cancel-delete-btn"
                disabled={isDeleting}
                onClick={() => setConfirmingDelete(false)}
                className="inline-flex items-center h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-xs font-semibold text-foreground disabled:opacity-50"
              >
                {t("editor.destination.cancel")}
              </button>
              <button
                type="button"
                data-testid="workflow-confirm-delete-btn"
                disabled={isDeleting}
                onClick={() => void handleDelete()}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-destructive hover:bg-destructive/90 text-destructive-foreground text-xs font-semibold disabled:opacity-50"
              >
                {isDeleting ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                )}
                {t("editor.destination.confirmDelete")}
              </button>
            </div>
          </div>
        )}

        {/* YAML OUT-OF-SYNC BANNER (prevents clobbering edited YAML from stale visual state) */}
        {yamlOutOfSync && (
          <div
            role="status"
            data-testid="workflow-editor-yaml-out-of-sync-banner"
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-danger/35 bg-danger/10 text-danger text-xs shrink-0"
          >
            <div className="inline-flex items-center gap-2 min-w-0">
              <AlertCircle className="h-4 w-4 shrink-0 text-danger" />
              <span>{t("editor.validation.yamlOutOfSync")}</span>
            </div>
            {viewMode !== "yaml" && (
              <button
                type="button"
                data-testid="workflow-jump-to-yaml-btn"
                onClick={() => {
                  setViewMode("yaml");
                  setMobileTab("yaml");
                }}
                className="inline-flex items-center h-6 px-2 rounded-md border border-danger/40 bg-background/80 hover:bg-background text-[11px] font-semibold text-danger shrink-0"
              >
                {t("editor.modeToggle.yaml")}
              </button>
            )}
          </div>
        )}

        {/* READ-ONLY BLUEPRINT BANNER */}
        {isReadOnlyBlueprint && (
          <div
            data-testid="workflow-editor-readonly-notice"
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-warning/35 bg-warning/10 text-warning text-xs shrink-0"
          >
            <div className="inline-flex items-center gap-2 min-w-0">
              <Info className="h-4 w-4 shrink-0 text-warning" />
              <span>{t("editor.destination.forkNotice")}</span>
            </div>
            <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded bg-warning/15 border border-warning/30">
              {pathChipText}
            </span>
          </div>
        )}

        {/* COLLAPSIBLE WORKFLOW DEFAULTS DRAWER */}
        {showMetaBar && (
          <div
            data-testid="workflow-editor-meta-bar"
            className="flex flex-col gap-2.5 px-4 py-2.5 border-b border-border bg-muted/40 text-xs shrink-0 min-w-0"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <div className="inline-flex items-center gap-1.5 min-w-0">
                <SlidersHorizontal
                  className="h-3.5 w-3.5 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <span className="text-[11px] font-bold uppercase tracking-wider text-foreground">
                  {t("editor.toolbar.workflowDefaultsLabel")}
                </span>
              </div>
              <div className="inline-flex items-center gap-1.5 shrink-0">
                <div
                  role="tablist"
                  aria-label={t("editor.toolbar.workflowDefaultsLabel")}
                  className="inline-flex items-center p-0.5 rounded-lg border border-border bg-background/70"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={metaTab === "defaults"}
                    data-testid="workflow-meta-tab-defaults"
                    onClick={() => setMetaTab("defaults")}
                    className={cn(
                      "inline-flex items-center h-6 px-2.5 rounded-md text-[11px] font-semibold transition-colors cursor-pointer",
                      metaTab === "defaults"
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t("editor.toolbar.defaultsLabel")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={metaTab === "roles"}
                    data-testid="workflow-meta-tab-roles"
                    onClick={() => setMetaTab("roles")}
                    className={cn(
                      "inline-flex items-center h-6 px-2.5 rounded-md text-[11px] font-semibold transition-colors cursor-pointer",
                      metaTab === "roles"
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t("editor.toolbar.roleBindingsTab")}
                  </button>
                </div>
                <button
                  type="button"
                  data-testid="workflow-meta-close-btn"
                  aria-label={t("editor.toolbar.closeDefaultsAria")}
                  title={t("editor.toolbar.closeDefaultsAria")}
                  onClick={() => {
                    setShowMetaBar(false);
                    setMetaTab("defaults");
                  }}
                  className="inline-flex items-center justify-center h-7 w-7 rounded-md border border-border bg-background hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {metaTab === "defaults" ? (
              <>
                <div className="flex flex-wrap items-start gap-3 min-w-0">
                  <label className="flex flex-col gap-1 min-w-[160px] flex-1 max-w-[260px]">
                    <span className="text-[10.5px] font-bold uppercase tracking-wider text-muted-foreground">
                      {t("editor.toolbar.slugLabel" as never, {
                        defaultValue: "Workflow Slug",
                      })}
                    </span>
                    <input
                      type="text"
                      data-testid="workflow-editor-slug-input"
                      aria-label="Workflow slug"
                      value={slug}
                      onChange={(e) => handleSlugChange(e.target.value)}
                      className="h-8 px-2.5 rounded-lg border border-input bg-background font-mono text-xs"
                    />
                  </label>

                  {presetChoices.length > 0 && definition && (
                    <div className="flex flex-col gap-1 min-w-[170px] max-w-[240px]">
                      <span className="text-[10.5px] font-bold uppercase tracking-wider text-muted-foreground">
                        {t("editor.toolbar.teamPresetLabel" as never, {
                          defaultValue: "Team Preset",
                        })}
                      </span>
                      <SearchableConfigSelect
                        dataTestId="workflow-meta-preset-select"
                        ariaLabel="Team preset"
                        optionName="Team Preset"
                        choices={presetChoices}
                        emptyOptionLabel={t("editor.inspector.noneOption")}
                        value={definition.team?.preset ?? ""}
                        variant="compact"
                        popoverMinWidth={300}
                        triggerClassName="h-8 rounded-lg"
                        onChange={(val) =>
                          applyVisualDefinition(
                            updateWorkflowMeta(definition, {
                              preset: val || null,
                            }),
                          )
                        }
                      />
                    </div>
                  )}

                  {definition && teamDefaultsEffective && (
                    <div className="min-w-[260px] flex-1 max-w-[420px]">
                      <WorkflowAgentModelFields
                        idPrefix="workflow-meta-default"
                        actorKey="team-defaults"
                        selectAffordance
                        resetKey={`${definition.id}:${definition.version}:team`}
                        agentConnections={agentConnections}
                        explicitAgentConnectionId={
                          definition.team?.defaultAgentConnectionId ?? null
                        }
                        explicitAgentKind={
                          definition.team?.defaultAgentKind ?? null
                        }
                        explicitAgentName={
                          definition.team?.defaultAgentName ?? null
                        }
                        bindingScope={targetScope}
                        explicitModel={definition.team?.defaultModel ?? null}
                        explicitConfigOptions={
                          definition.team?.defaultConfigOptions ?? null
                        }
                        targetNodeId={null}
                        effectiveBinding={teamDefaultsEffective}
                        inheritedAgentName={
                          teamDefaultsInheritedAgent?.agentName ??
                          teamDefaultsInheritedAgent?.agentConnectionId ??
                          null
                        }
                        inheritedAgentSource={
                          teamDefaultsInheritedAgent?.agentSource ?? "default"
                        }
                        inheritedModelBinding={teamDefaultsInheritedModel}
                        getCatalogProbe={getCatalogProbe}
                        retryCatalogProbe={retryCatalogProbe}
                        onChangeAgent={handleTeamAgentChange}
                        onChangeModel={(value) =>
                          applyVisualDefinition(
                            updateWorkflowMeta(definition, {
                              defaultModel: value,
                            }),
                          )
                        }
                        onChangeConfigOption={(configId, value) =>
                          applyVisualDefinition(
                            updateWorkflowMeta(definition, {
                              defaultConfigOptions:
                                withConfigOptionValue(
                                  {
                                    configOptions:
                                      definition.team
                                        ?.defaultConfigOptions ?? {},
                                  },
                                  configId,
                                  value,
                                ).configOptions ?? null,
                            }),
                          )
                        }
                        diagnostics={teamDefaultsDiagnostics}
                        isReadOnly={yamlOutOfSync}
                      />
                    </div>
                  )}

                  {definition && (
                    <div className="flex flex-col gap-1 min-w-[160px] max-w-[220px]">
                      <span className="text-[10.5px] font-bold uppercase tracking-wider text-muted-foreground">
                        {t("editor.bindingPolicy.label")}
                      </span>
                      <SearchableConfigSelect
                        dataTestId="workflow-binding-policy-select"
                        ariaLabel={t("editor.bindingPolicy.label")}
                        optionName={t("editor.bindingPolicy.label")}
                        choices={policyChoices}
                        value={bindingPolicy}
                        variant="compact"
                        popoverMinWidth={300}
                        triggerClassName={cn(
                          "h-8 rounded-lg",
                          bindingPolicy === "fallback" &&
                            "border-warning/45 bg-warning/10 text-warning",
                        )}
                        onChange={(val) =>
                          applyVisualDefinition(
                            updateWorkflowMeta(definition, {
                              bindingPolicy:
                                val === "fallback" ? "fallback" : "strict",
                            }),
                          )
                        }
                      />
                    </div>
                  )}

                  {definition && (
                    <div className="flex flex-col gap-1 min-w-[120px]">
                      <span className="text-[10.5px] font-bold uppercase tracking-wider text-muted-foreground">
                        {t("editor.toolbar.portableLabel")}
                      </span>
                      <button
                        type="button"
                        data-testid="workflow-make-portable-btn"
                        disabled={yamlOutOfSync}
                        onClick={handleMakePortableWorkflow}
                        title={t("editor.toolbar.makePortableAria")}
                        className="inline-flex items-center gap-1 h-8 px-2 rounded-lg border border-success/40 bg-success/10 hover:bg-success/20 text-xs font-semibold text-success disabled:opacity-50 shrink-0"
                      >
                        <CheckCircle2
                          className="h-3.5 w-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        {t("editor.toolbar.makePortable")}
                      </button>
                    </div>
                  )}

                  {definition && (
                    <div className="flex flex-col gap-1">
                      <span className="text-[10.5px] font-bold uppercase tracking-wider text-muted-foreground">
                        {t("editor.canvas.maxParallelLabel", {
                          count: definition.team?.maxParallelWorkers ?? 2,
                        })}
                      </span>
                      <div className="inline-flex items-center gap-2 h-8 px-2 rounded-lg border border-input bg-background font-mono font-bold">
                        <button
                          type="button"
                          aria-label="Decrease max parallel workers"
                          disabled={
                            (definition.team?.maxParallelWorkers ?? 2) <= 1
                          }
                          onClick={() =>
                            applyVisualDefinition(
                              updateWorkflowMeta(definition, {
                                maxParallelWorkers:
                                  (definition.team?.maxParallelWorkers ?? 2) -
                                  1,
                              }),
                            )
                          }
                          className="p-0.5 hover:text-foreground disabled:opacity-40"
                        >
                          <Minus className="h-3 w-3" />
                        </button>
                        <span>{definition.team?.maxParallelWorkers ?? 2}</span>
                        <button
                          type="button"
                          aria-label="Increase max parallel workers"
                          disabled={
                            (definition.team?.maxParallelWorkers ?? 2) >= 8
                          }
                          onClick={() =>
                            applyVisualDefinition(
                              updateWorkflowMeta(definition, {
                                maxParallelWorkers:
                                  (definition.team?.maxParallelWorkers ?? 2) +
                                  1,
                              }),
                            )
                          }
                          className="p-0.5 hover:text-foreground disabled:opacity-40"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {portableNotice && (
                  <div
                    data-testid="workflow-make-portable-result"
                    role="status"
                    className="w-full rounded-md border border-success/35 bg-success/10 px-2 py-1 text-[10.5px] text-success"
                  >
                    {portableNotice}
                  </div>
                )}
              </>
            ) : (
              <WorkflowRoleBindingsSection
                definition={definition}
                diagnostics={diagnostics}
                teamPresets={teamPresets}
                agentConnections={agentConnections}
                defaultAgentConnectionId={defaultAgentConnectionId}
                bindingScope={targetScope}
                getCatalogProbe={getCatalogProbe}
                retryCatalogProbe={retryCatalogProbe}
                isReadOnly={yamlOutOfSync}
                onUpdateRoleBinding={handleUpdateRoleBinding}
              />
            )}
          </div>
        )}

        {/* MOBILE TAB BAR (< lg, 0px horizontal overflow at 375px) */}
        <div
          role="tablist"
          aria-label="Mobile editor panels"
          className="flex lg:hidden items-center gap-1 px-3 py-2 border-b border-border bg-muted/40 shrink-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === "visual"}
            data-testid="workflow-mobile-tab-visual"
            onClick={() => {
              setMobileTab("visual");
              if (viewMode === "yaml") setViewMode("visual");
              flushPendingYamlSync();
            }}
            className={cn(
              "flex-1 h-7 rounded-md text-xs font-semibold transition-colors",
              mobileTab === "visual"
                ? "bg-card text-foreground shadow-sm border border-border"
                : "text-muted-foreground",
            )}
          >
            {t("editor.modeToggle.visual")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === "inspector"}
            data-testid="workflow-mobile-tab-inspector"
            onClick={() => {
              setMobileTab("inspector");
              flushPendingYamlSync();
            }}
            className={cn(
              "flex-1 h-7 rounded-md text-xs font-semibold transition-colors",
              mobileTab === "inspector"
                ? "bg-card text-foreground shadow-sm border border-border"
                : "text-muted-foreground",
            )}
          >
            {t("editor.inspector.title")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === "yaml"}
            data-testid="workflow-mobile-tab-yaml"
            onClick={() => {
              setMobileTab("yaml");
              setViewMode("yaml");
            }}
            className={cn(
              "flex-1 h-7 rounded-md text-xs font-semibold transition-colors inline-flex items-center justify-center gap-1",
              mobileTab === "yaml"
                ? "bg-card text-foreground shadow-sm border border-border"
                : "text-muted-foreground",
            )}
          >
            <span>{t("editor.modeToggle.yaml")}</span>
            {errorCount > 0 && (
              <span className="inline-flex items-center justify-center h-4 min-w-[16px] px-1 rounded-full bg-destructive text-destructive-foreground text-[10px] font-bold">
                {errorCount}
              </span>
            )}
          </button>
        </div>

        {/* MAIN AREA: SPLIT BODY + AI BUILDER CHAT PANEL */}
        <div className="flex-1 min-h-0 flex min-w-0 overflow-hidden">
        {/* MAIN SPLIT BODY */}
        <div
          data-testid="workflow-editor-main-body"
          className={cn(
            "flex-1 min-h-0 overflow-hidden flex flex-col",
            viewMode === "split"
              ? "lg:grid lg:grid-cols-[minmax(0,1fr)_372px] xl:grid-cols-[minmax(520px,1.5fr)_minmax(300px,1fr)_356px]"
              : "lg:grid lg:grid-cols-[minmax(0,1fr)_372px]",
          )}
        >
          {/* VISUAL DAG CANVAS PANE */}
          <div
            className={cn(
              "h-full min-h-0 min-w-0 overflow-hidden",
              mobileTab === "visual" ? "flex-1 block" : "hidden",
              viewMode === "yaml" ? "lg:hidden" : "lg:block",
            )}
          >
            <WorkflowEditorDagCanvas
              definition={definition}
              selectedStepId={selectedStepId}
              onSelectStep={(stepId) => {
                setSelectedStepId(stepId);
              }}
              stageColumns={viewMode === "split" || aiBuilderOpen ? 2 : 3}
              onAddStage={handleAddStage}
              onAddParallelStep={handleAddParallelStep}
              teamPresets={teamPresets}
              workerNodes={workerNodes}
              agentConnections={agentConnections}
              defaultAgentConnectionId={defaultAgentConnectionId}
              getCatalogProbe={getCatalogProbe}
              getWorkerAgents={getWorkerAgents}
              isReadOnly={yamlOutOfSync}
              onFixInYaml={() => {
                setViewMode("yaml");
                setMobileTab("yaml");
              }}
            />
          </div>

          {/* YAML EDITOR PANE */}
          <div
            className={cn(
              "h-full min-h-0 min-w-0 overflow-hidden",
              mobileTab === "yaml" ? "flex-1 block" : "hidden",
              viewMode === "yaml" && "lg:block",
              viewMode === "visual" && "lg:hidden",
              viewMode === "split" &&
                "lg:hidden xl:block xl:border-l xl:border-border",
            )}
          >
            <WorkflowEditorYamlPane
              rawYaml={rawYaml}
              onChangeYaml={handleYamlChange}
              diagnostics={diagnostics}
              isValidating={isValidating}
              canFormat={Boolean(definition) && !yamlOutOfSync && !hasValidationErrors}
              onFormatYaml={handleFormatYaml}
            />
          </div>

          {/* RIGHT-SIDE STEP INSPECTOR */}
          <div
            className={cn(
              "h-full min-h-0 min-w-0 overflow-hidden",
              mobileTab === "inspector" ? "flex-1 block" : "hidden",
              "lg:block",
            )}
          >
            <WorkflowStepInspector
              definition={definition}
              selectedStepId={selectedStepId}
              hasValidationErrors={hasValidationErrors}
              teamPresets={teamPresets}
              workerNodes={workerNodes}
              agentConnections={agentConnections}
              defaultAgentConnectionId={defaultAgentConnectionId}
              bindingScope={targetScope}
              diagnostics={diagnostics}
              getCatalogProbe={getCatalogProbe}
              retryCatalogProbe={retryCatalogProbe}
              getWorkerAgents={getWorkerAgents}
              retryWorkerAgents={retryWorkerAgents}
              isReadOnly={yamlOutOfSync}
              onUpdateStep={handleUpdateStep}
              onUpdateStageName={handleUpdateStageName}
              onRemoveStep={handleRemoveStep}
              onRemoveStage={handleRemoveStage}
              onMoveStage={handleMoveStage}
              onSelectStepId={setSelectedStepId}
            />
          </div>
        </div>

        <WorkflowAiBuilderPanel
          open={aiBuilderOpen}
          onCollapse={() => setAiBuilderOpen(false)}
          projectId={selectedProjectId ?? null}
          projectName={effectiveProjectName}
          currentYaml={rawYaml}
          workflowFormat={workflowFormat}
          isRefineMode={Boolean(
            initialRecord || initialYaml || isDirty || lastAiResult,
          )}
          agentConnections={agentConnections}
          defaultAgentConnectionId={defaultAgentConnectionId}
          focusToken={aiFocusToken}
          onApplyGenerated={handleApplyAiGenerated}
          canUndo={Boolean(preAiSnapshot)}
          onUndo={handleUndoAiGenerated}
          revertedNotice={aiRevertedNotice}
          onDismissRevertedNotice={() => setAiRevertedNotice(null)}
        />
        </div>

        {/* BOTTOM STATUS & DIAGNOSTICS SUMMARY BAR */}
        <footer
          data-testid="workflow-editor-status-bar"
          className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2 border-t border-border bg-card text-xs shrink-0"
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {saveError ? (
              <span
                role="alert"
                data-testid="workflow-editor-save-error"
                className="inline-flex items-center gap-1.5 text-danger font-medium"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{saveError}</span>
              </span>
            ) : hasValidationErrors ? (
              <button
                type="button"
                data-testid="workflow-editor-errors-summary"
                onClick={() => {
                  setViewMode("yaml");
                  setMobileTab("yaml");
                }}
                className="inline-flex items-center gap-1.5 text-danger font-semibold hover:underline text-left"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {t("editor.validation.errorsBadge", { count: errorCount })} —{" "}
                  {diagnostics.find((d) => d.severity === "error")?.message ??
                    t("editor.validation.fixErrorsBeforeSave")}
                </span>
              </button>
            ) : hasValidatedOnce ? (
              <div className="inline-flex flex-wrap items-center gap-2 min-w-0">
                <span
                  data-testid="workflow-editor-valid-summary"
                  className="inline-flex items-center gap-1.5 text-success font-medium"
                >
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {validationStatusNote || t("editor.validation.validBadge")}
                  </span>
                </span>
                {warningCount > 0 && (
                  <button
                    type="button"
                    data-testid="workflow-editor-warnings-summary"
                    title={t("editor.validation.diagnosticsTitle")}
                    onClick={() => {
                      setViewMode("yaml");
                      setMobileTab("yaml");
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-warning/45 bg-warning/10 px-2 py-0.5 text-[11px] font-semibold text-warning hover:bg-warning/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <AlertTriangle
                      className="h-3 w-3 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {t("editor.validation.warningsBadge", {
                        count: warningCount,
                      })}
                    </span>
                  </button>
                )}
              </div>
            ) : (
              <span className="text-muted-foreground">
                {t("editor.canvas.selectStepHint")}
              </span>
            )}
          </div>

          <div className="hidden sm:flex items-center gap-2 text-[11px] text-muted-foreground shrink-0">
            {definition && (
              <span className="inline-flex items-center rounded-full border border-primary/35 bg-primary/10 px-2 py-0.5 font-semibold text-primary">
                {t("editor.toolbar.stageCount", {
                  count: definition.stages.length,
                })}{" "}
                · {t("editor.toolbar.losslessYaml")}
              </span>
            )}
          </div>
        </footer>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}

export default WorkflowEditorModal;
