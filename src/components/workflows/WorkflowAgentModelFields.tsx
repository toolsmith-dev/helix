import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  AlertTriangle,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type {
  AgentConnection,
  SessionConfigOption,
  WorkflowValidationDiagnostic,
} from "../../types";
import { cn } from "../../lib/utils";
import {
  findReasoningConfigOption,
  isModelConfigOptionKey,
} from "../../utils/workflowConfigOptions";
import UnifiedModelPicker from "../UnifiedModelPicker";
import {
  agentKindOf,
  buildPortableAgentRef,
  displayModelName,
  findAgentConnectionByRef,
  findModelConfigOption,
  isRemoteTargetRef,
  normalizeAgentKind,
  normalizeAgentName,
  resolveCatalogModelChoice,
  workerAgentToConnection,
  type ActorFieldDiagnostics,
  type AgentBindingPatch,
  type EffectiveAgentModelBinding,
  type WorkflowBindingSource,
} from "./workflowAgentBinding";
import type {
  CatalogProbeRequest,
  CatalogProbeView,
  WorkerAgentListView,
} from "./useWorkflowAgentCatalogs";

export interface WorkflowAgentModelFieldsProps {
  idPrefix: string;
  actorKey: string;
  resetKey?: string;
  agentConnections?: AgentConnection[];
  explicitAgentConnectionId?: string | null;
  explicitAgentKind?: string | null;
  explicitAgentName?: string | null;
  explicitModel?: string | null;
  /** Explicit config options declared on this actor layer (model/thinking keys). */
  explicitConfigOptions?: Record<string, string> | null;
  targetNodeId?: string | null;
  targetNodeName?: string | null;
  /** Repo scope writes portable kind/name refs; workspace scope may keep local pins. */
  bindingScope?: "repo" | "workspace";
  effectiveBinding: EffectiveAgentModelBinding;
  inheritedAgentName?: string | null;
  inheritedAgentSource?: WorkflowBindingSource;
  inheritedModelBinding?: EffectiveAgentModelBinding | null;
  /** Worker-host agent list for remote-target actors (`list_worker_agent_connections`). */
  workerAgents?: WorkerAgentListView | null;
  onRetryWorkerAgents?: () => void;
  getCatalogProbe: (request: CatalogProbeRequest) => CatalogProbeView;
  retryCatalogProbe: (request: CatalogProbeRequest) => void;
  onChangeAgent: (selection: AgentBindingPatch | null) => void;
  onChangeModel: (model: string | null) => void;
  /** Persists a non-model config option (e.g. thinking/effort) on this actor layer. */
  onChangeConfigOption?: (configId: string, value: string) => void;
  /** Explicit one-click conversion of a local agent pin to kind/name. */
  onMakePortableAgent?: () => void;
  diagnostics?: ActorFieldDiagnostics;
  isReadOnly?: boolean;
  stacked?: boolean;
  /** Render the AGENT & MODEL picker trigger with a bordered select affordance + chevron. */
  selectAffordance?: boolean;
}

function trimmedValue(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  return value.length > 0 ? value : null;
}

function DiagnosticRow({
  diagnostic,
  testId,
}: {
  diagnostic: WorkflowValidationDiagnostic;
  testId: string;
}) {
  const isError = diagnostic.severity === "error";
  return (
    <div
      data-testid={testId}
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
        <AlertCircle className="h-3 w-3 mt-0.5 shrink-0" aria-hidden="true" />
      ) : (
        <AlertTriangle
          className="h-3 w-3 mt-0.5 shrink-0"
          aria-hidden="true"
        />
      )}
      <span className="min-w-0 break-words">{diagnostic.message}</span>
    </div>
  );
}

export function WorkflowAgentModelFields({
  idPrefix,
  actorKey,
  resetKey = "",
  agentConnections = [],
  explicitAgentConnectionId = null,
  explicitAgentKind = null,
  explicitAgentName = null,
  explicitModel = null,
  explicitConfigOptions = null,
  targetNodeId = null,
  targetNodeName = null,
  bindingScope = "workspace",
  effectiveBinding,
  inheritedAgentName = null,
  inheritedAgentSource = "default",
  inheritedModelBinding = null,
  workerAgents = null,
  onRetryWorkerAgents,
  getCatalogProbe,
  retryCatalogProbe,
  onChangeAgent,
  onChangeModel,
  onChangeConfigOption,
  onMakePortableAgent,
  diagnostics,
  isReadOnly = false,
  stacked = false,
  selectAffordance = false,
}: WorkflowAgentModelFieldsProps) {
  const { t } = useTranslation("workflows");

  const scope = bindingScope;
  const isRemoteTarget = isRemoteTargetRef(targetNodeId, targetNodeName);
  // Remote-target actors default to logical refs in every scope: worker-side
  // connection ids are not portable across machines/workers.
  const logicalByDefault = isRemoteTarget || scope === "repo";
  const availableAgents = useMemo(
    () =>
      isRemoteTarget
        ? workerAgents?.status === "ready"
          ? workerAgents.agents.map(workerAgentToConnection)
          : []
        : agentConnections,
    [isRemoteTarget, workerAgents, agentConnections],
  );
  const explicitAgent = (explicitAgentConnectionId ?? "").trim();
  const explicitAgentKindValue = (explicitAgentKind ?? "").trim();
  const explicitAgentNameValue = (explicitAgentName ?? "").trim();
  const isPinned = explicitAgent.length > 0;
  const explicitModelValue = (explicitModel ?? "").trim();

  const logicalSelectedAgent = useMemo(() => {
    if (!logicalByDefault || isPinned) return null;
    const kind = normalizeAgentKind(explicitAgentKindValue);
    const name = normalizeAgentName(explicitAgentNameValue);
    if (!kind && !name) return null;
    let candidates = availableAgents;
    if (kind) {
      candidates = candidates.filter((agent) => agentKindOf(agent) === kind);
    }
    if (name) {
      candidates = candidates.filter(
        (agent) => normalizeAgentName(agent.name) === name,
      );
    }
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1 && !name) {
      const resolvedDefault = findAgentConnectionByRef(
        availableAgents,
        effectiveBinding.agentConnectionId,
      );
      if (
        resolvedDefault &&
        candidates.some((a) => a.id === resolvedDefault.id)
      ) {
        return resolvedDefault;
      }
      const defaults = candidates.filter((agent) => agent.is_default);
      if (defaults.length === 1) return defaults[0];
    }
    return candidates.length > 0 ? candidates[0] : null;
  }, [
    logicalByDefault,
    isPinned,
    explicitAgentKindValue,
    explicitAgentNameValue,
    availableAgents,
    effectiveBinding.agentConnectionId,
  ]);

  const agentSelectValue =
    logicalByDefault && !isPinned
      ? (logicalSelectedAgent?.id ?? "")
      : explicitAgent;
  const pinnedAgent = isPinned
    ? (findAgentConnectionByRef(availableAgents, explicitAgent) ??
      (isRemoteTarget
        ? findAgentConnectionByRef(agentConnections, explicitAgent)
        : null))
    : null;
  const portablePinnedAgent = pinnedAgent
    ? buildPortableAgentRef(pinnedAgent)
    : null;

  // A legacy coordinator-local pin on a remote-target actor is not in the worker's
  // agent list; keep its resolved connection visible in the picker.
  const pickerAgents = useMemo<AgentConnection[]>(() => {
    if (
      !isPinned ||
      !pinnedAgent ||
      availableAgents.some((agent) => agent.id === explicitAgent)
    ) {
      return availableAgents;
    }
    return [pinnedAgent, ...availableAgents];
  }, [availableAgents, explicitAgent, isPinned, pinnedAgent]);

  const buildProbeRequest = (
    binding: EffectiveAgentModelBinding | null,
  ): CatalogProbeRequest => {
    if (!isRemoteTarget) {
      return { agentConnectionId: binding?.agentConnectionId ?? null };
    }
    const resolvedId = binding?.agentConnectionId ?? null;
    if (resolvedId && availableAgents.some((agent) => agent.id === resolvedId)) {
      return {
        targetNodeId,
        targetNodeName,
        agentConnectionId: resolvedId,
        agentKind: null,
        agentName: null,
      };
    }
    // A legacy coordinator-local pin is never sent to the worker: translate it to
    // logical kind/name refs the worker can resolve against its own agent list.
    const pinnedLocal =
      resolvedId !== null
        ? findAgentConnectionByRef(agentConnections, resolvedId)
        : null;
    const kind = pinnedLocal
      ? agentKindOf(pinnedLocal)
      : (binding?.declaredAgentKind ?? null);
    const name = pinnedLocal
      ? pinnedLocal.name.trim() || null
      : (binding?.declaredAgentName ?? null);
    return {
      targetNodeId,
      targetNodeName,
      agentConnectionId: resolvedId && !pinnedLocal ? resolvedId : null,
      agentKind: kind,
      agentName: name,
    };
  };
  const probeRequest = buildProbeRequest(effectiveBinding);
  const probe = getCatalogProbe(probeRequest);
  const modelOption =
    probe.status === "ready" ? findModelConfigOption(probe.options) : null;
  const reasoningOption =
    probe.status === "ready"
      ? findReasoningConfigOption(probe.options, modelOption)
      : null;
  const canonicalModelValue = explicitModelValue
    ? (resolveCatalogModelChoice(modelOption, explicitModelValue) ??
      explicitModelValue)
    : "";

  const inheritedAgentDisplay =
    inheritedAgentName?.trim() ||
    (inheritedAgentSource === "default"
      ? t("editor.inspector.effectiveDefaultAgent")
      : "");
  const inheritAgentLabel = inheritedAgentDisplay
    ? t("editor.inspector.inheritAgentOptionWithName", {
        name: inheritedAgentDisplay,
      })
    : t("editor.inspector.inheritAgentOption");

  const inheritedModelValue = inheritedModelBinding?.model ?? null;
  let inheritedModelDisplay: string | null = null;
  if (inheritedModelValue) {
    const inheritedProbe = inheritedModelBinding
      ? getCatalogProbe(buildProbeRequest(inheritedModelBinding))
      : null;
    const inheritedModelOption =
      inheritedProbe?.status === "ready"
        ? findModelConfigOption(inheritedProbe.options)
        : null;
    inheritedModelDisplay =
      displayModelName(inheritedModelValue, inheritedModelOption) ??
      inheritedModelValue;
  }
  const inheritModelLabel = inheritedModelDisplay
    ? t("editor.inspector.inheritModelOptionWithName", {
        name: inheritedModelDisplay,
      })
    : t("editor.inspector.inheritModelOption");

  const inheritedConfigOptions =
    inheritedModelBinding?.configOptions ??
    effectiveBinding.configOptions ??
    null;
  const effectiveDisplayModelValue = (() => {
    if (canonicalModelValue) return canonicalModelValue;
    const inheritedRaw =
      trimmedValue(inheritedModelBinding?.model) ??
      trimmedValue(effectiveBinding.model);
    if (!inheritedRaw) return "";
    return resolveCatalogModelChoice(modelOption, inheritedRaw) ?? inheritedRaw;
  })();

  const pickerConfigOptions = useMemo<SessionConfigOption[]>(() => {
    if (probe.status !== "ready") return [];
    return probe.options.map((option) => {
      if (option === modelOption) {
        return { ...option, currentValue: effectiveDisplayModelValue };
      }
      const explicit = trimmedValue(explicitConfigOptions?.[option.id]);
      if (explicit) return { ...option, currentValue: explicit };
      if (option === reasoningOption) {
        const inherited = trimmedValue(inheritedConfigOptions?.[option.id]);
        if (inherited) return { ...option, currentValue: inherited };
      }
      return option;
    });
  }, [
    probe.status,
    probe.options,
    modelOption,
    reasoningOption,
    effectiveDisplayModelValue,
    explicitConfigOptions,
    inheritedConfigOptions,
  ]);

  const emptyAgentDescription = [
    inheritedAgentDisplay || t("editor.inspector.effectiveDefaultAgent"),
    inheritedModelDisplay ?? inheritedModelValue ?? null,
  ]
    .filter(Boolean)
    .join(" · ");

  const pendingReconcileRef = useRef<Record<string, boolean>>({});
  const previousBindingRef = useRef<
    Record<string, { agent: string; target: string }>
  >({});
  const lastResetKeyRef = useRef(resetKey);
  const onChangeModelRef = useRef(onChangeModel);
  onChangeModelRef.current = onChangeModel;
  const [notice, setNotice] = useState<{
    actorKey: string;
    message: string;
  } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    setPickerOpen(false);
  }, [resetKey, actorKey, isReadOnly]);

  useEffect(() => {
    if (lastResetKeyRef.current !== resetKey) {
      lastResetKeyRef.current = resetKey;
      previousBindingRef.current = {};
      pendingReconcileRef.current = {};
      setNotice(null);
    }
    const currentAgent = (explicitAgentConnectionId ?? "").trim();
    const currentTarget = (targetNodeId ?? "").trim();
    const previous = previousBindingRef.current[actorKey];
    if (
      previous &&
      (previous.agent !== currentAgent || previous.target !== currentTarget)
    ) {
      pendingReconcileRef.current[actorKey] = true;
      setNotice((existing) =>
        existing?.actorKey === actorKey ? null : existing,
      );
    }
    previousBindingRef.current[actorKey] = {
      agent: currentAgent,
      target: currentTarget,
    };
  }, [resetKey, actorKey, explicitAgentConnectionId, targetNodeId]);

  useEffect(() => {
    if (!pendingReconcileRef.current[actorKey]) return;
    if (probe.status === "loading" || probe.status === "error") return;
    if (probe.status === "unavailable") {
      if (probe.reason === "agent") {
        delete pendingReconcileRef.current[actorKey];
      }
      return;
    }
    delete pendingReconcileRef.current[actorKey];
    const currentModel = (explicitModel ?? "").trim();
    if (!currentModel) return;
    const agentLabel =
      effectiveBinding.agentName ??
      effectiveBinding.agentConnectionId ??
      t("editor.inspector.effectiveDefaultAgent");
    if (!modelOption) {
      onChangeModelRef.current(null);
      setNotice({
        actorKey,
        message: t("editor.inspector.modelClearedForAgent", {
          model: currentModel,
          agent: agentLabel,
        }),
      });
      return;
    }
    if (modelOption.options.length === 0) return;
    if (!resolveCatalogModelChoice(modelOption, currentModel)) {
      onChangeModelRef.current(null);
      setNotice({
        actorKey,
        message: t("editor.inspector.modelClearedForAgent", {
          model: currentModel,
          agent: agentLabel,
        }),
      });
    }
  }, [
    actorKey,
    explicitModel,
    effectiveBinding.agentConnectionId,
    effectiveBinding.agentName,
    targetNodeId,
    probe.status,
    probe.reason,
    probe.options,
    modelOption,
    t,
  ]);

  const handleAgentChange = (value: string) => {
    setNotice((existing) =>
      existing?.actorKey === actorKey ? null : existing,
    );
    if (!value) {
      onChangeAgent(null);
      return;
    }
    const agent = availableAgents.find((candidate) => candidate.id === value);
    if (!agent) {
      onChangeAgent({ agentConnectionId: value, agentKind: null, agentName: null });
      return;
    }
    if (logicalByDefault && !isPinned) {
      onChangeAgent({
        agentConnectionId: null,
        agentKind: agentKindOf(agent),
        agentName: agent.name.trim() || null,
      });
      return;
    }
    onChangeAgent({
      agentConnectionId: agent.id,
      agentKind: null,
      agentName: null,
    });
  };

  const handlePinToggle = (checked: boolean) => {
    setNotice((existing) =>
      existing?.actorKey === actorKey ? null : existing,
    );
    if (checked) {
      const agent =
        logicalSelectedAgent ??
        findAgentConnectionByRef(availableAgents, effectiveBinding.agentConnectionId);
      if (agent) {
        onChangeAgent({
          agentConnectionId: agent.id,
          agentKind: null,
          agentName: null,
        });
      }
      return;
    }
    if (!pinnedAgent) return;
    const portable = buildPortableAgentRef(pinnedAgent);
    if (portable) {
      onChangeAgent({
        agentConnectionId: null,
        agentKind: portable.agentKind,
        agentName: portable.agentName,
      });
    } else {
      onChangeAgent({
        agentConnectionId: null,
        agentKind: null,
        agentName: pinnedAgent.name.trim() || null,
      });
    }
  };

  const handleMakePortableAgent = () => {
    if (!pinnedAgent || !portablePinnedAgent) return;
    setNotice((existing) =>
      existing?.actorKey === actorKey ? null : existing,
    );
    if (onMakePortableAgent) {
      onMakePortableAgent();
      return;
    }
    onChangeAgent({
      agentConnectionId: null,
      agentKind: portablePinnedAgent.agentKind,
      agentName: portablePinnedAgent.agentName,
    });
  };

  const handleModelChange = (value: string) => {
    setNotice((existing) =>
      existing?.actorKey === actorKey ? null : existing,
    );
    onChangeModel(value || null);
  };

  const handlePickerConfigOptionChange = (configId: string, value: string) => {
    setNotice((existing) =>
      existing?.actorKey === actorKey ? null : existing,
    );
    if (isModelConfigOptionKey(configId, modelOption?.id ?? null)) {
      handleModelChange(value);
      return;
    }
    onChangeConfigOption?.(configId, value);
  };

  const agentDiagnostics = diagnostics?.agent ?? [];
  const modelDiagnostics = diagnostics?.model ?? [];
  const activeNotice = notice?.actorKey === actorKey ? notice.message : null;

  return (
    <div
      data-testid={`${idPrefix}-binding-fields`}
      className="flex flex-col gap-2 min-w-0"
    >
      <div className="flex items-center justify-between gap-1.5 min-w-0">
        <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
          {t("editor.inspector.actorBinding")}
        </span>
        {logicalByDefault && isPinned && portablePinnedAgent && (
          <button
            type="button"
            data-testid={`${idPrefix}-make-portable-agent`}
            disabled={isReadOnly}
            onClick={handleMakePortableAgent}
            title={t("editor.inspector.makePortableAgentAria", {
              name: portablePinnedAgent.agentName,
            })}
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-success/40 bg-success/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-success hover:bg-success/20 disabled:opacity-50"
          >
            {t("editor.inspector.makePortableAgent")}
          </button>
        )}
      </div>

      <div
        data-testid={`${idPrefix}-binding-picker`}
        className={cn("min-w-0", stacked && "w-full")}
      >
        <UnifiedModelPicker
          selectAffordance={selectAffordance}
          agents={pickerAgents}
          selectedAgentId={agentSelectValue}
          isConnectingAgent={
            probe.status === "loading" && Boolean(agentSelectValue)
          }
          configOptions={pickerConfigOptions}
          disabled={isReadOnly}
          align="left"
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          onSelectAgent={handleAgentChange}
          onChangeConfigOption={handlePickerConfigOptionChange}
          onManageAgents={() => {}}
          hideManageAgents
          emptyAgentLabel={inheritAgentLabel}
          emptyAgentDescription={emptyAgentDescription}
          emptyModelLabel={inheritModelLabel}
        />
      </div>

      {logicalByDefault && (
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
          <label className="inline-flex items-center gap-1 cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid={`${idPrefix}-pin-toggle`}
              checked={isPinned}
              disabled={isReadOnly}
              onChange={(e) => handlePinToggle(e.target.checked)}
              className="rounded border-input accent-primary"
            />
            <span>
              {isRemoteTarget
                ? t("editor.inspector.workerAgentPinLabel")
                : t("editor.inspector.agentPinLabel")}
            </span>
          </label>
          <span
            data-testid={`${idPrefix}-agent-ref-mode`}
            data-mode={isPinned ? "pin" : "logical"}
            className="inline-flex items-center rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 font-semibold"
          >
            {isRemoteTarget
              ? isPinned
                ? t("editor.inspector.workerAgentPinHint")
                : t("editor.inspector.workerAgentLogicalHint")
              : isPinned
                ? t("editor.inspector.agentPinHint")
                : t("editor.inspector.agentLogicalHint")}
          </span>
        </div>
      )}

      {isRemoteTarget && workerAgents?.status === "loading" && (
        <div
          data-testid={`${idPrefix}-worker-agents-loading`}
          className="inline-flex items-center gap-1.5 text-[10.5px] text-muted-foreground"
        >
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>{t("editor.inspector.workerAgentsLoading")}</span>
        </div>
      )}
      {isRemoteTarget && workerAgents?.status === "error" && (
        <div
          data-testid={`${idPrefix}-worker-agents-error`}
          role="status"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-warning/35 bg-warning/10 px-2 py-1 text-[10.5px] text-warning"
        >
          <span className="min-w-0 break-words">
            {t("editor.inspector.workerAgentsError", {
              error: workerAgents.error ?? "",
            })}
          </span>
          {!isReadOnly && onRetryWorkerAgents && (
            <button
              type="button"
              data-testid={`${idPrefix}-worker-agents-retry`}
              onClick={onRetryWorkerAgents}
              className="inline-flex items-center gap-1 rounded border border-warning/40 bg-background/70 px-1.5 py-0.5 text-[10px] font-semibold text-warning hover:bg-background"
            >
              <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
              {t("editor.inspector.workerAgentsRetry")}
            </button>
          )}
        </div>
      )}
      {isRemoteTarget &&
        workerAgents?.status === "ready" &&
        workerAgents.agents.length === 0 && (
          <div
            data-testid={`${idPrefix}-worker-agents-empty`}
            className="text-[10.5px] text-muted-foreground"
          >
            {t("editor.inspector.workerAgentsEmpty")}
          </div>
        )}

      {agentDiagnostics.map((diagnostic, idx) => (
        <DiagnosticRow
          key={`${diagnostic.code}-${diagnostic.path}-${idx}`}
          diagnostic={diagnostic}
          testId={`${idPrefix}-agent-diagnostic-${idx}`}
        />
      ))}
      {modelDiagnostics.map((diagnostic, idx) => (
        <DiagnosticRow
          key={`${diagnostic.code}-${diagnostic.path}-${idx}`}
          diagnostic={diagnostic}
          testId={`${idPrefix}-model-diagnostic-${idx}`}
        />
      ))}

      {probe.status === "loading" && (
        <div
          data-testid={`${idPrefix}-model-loading`}
          className="inline-flex items-center gap-1.5 text-[10.5px] text-muted-foreground"
        >
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>{t("editor.inspector.modelLoading")}</span>
        </div>
      )}

      {probe.status === "unavailable" && (
        <div
          data-testid={
            probe.reason === "node"
              ? `${idPrefix}-model-no-worker`
              : `${idPrefix}-model-no-agent`
          }
          className="text-[10.5px] text-muted-foreground"
        >
          {probe.reason === "node"
            ? t("editor.inspector.modelNoWorker")
            : t("editor.inspector.modelNoAgent")}
        </div>
      )}

      {probe.status === "error" && (
        <div
          data-testid={`${idPrefix}-model-error`}
          role="status"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-warning/35 bg-warning/10 px-2 py-1 text-[10.5px] text-warning"
        >
          <span className="min-w-0 break-words">
            {t("editor.inspector.modelProbeError", {
              error: probe.error ?? "",
            })}
          </span>
          {!isReadOnly && (
            <button
              type="button"
              data-testid={`${idPrefix}-model-retry`}
              onClick={() => retryCatalogProbe(probeRequest)}
              className="inline-flex items-center gap-1 rounded border border-warning/40 bg-background/70 px-1.5 py-0.5 text-[10px] font-semibold text-warning hover:bg-background"
            >
              <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
              {t("editor.inspector.modelRetry")}
            </button>
          )}
        </div>
      )}

      {probe.status === "ready" && !modelOption && (
        <div
          data-testid={`${idPrefix}-model-empty`}
          className="text-[10.5px] text-muted-foreground"
        >
          {t("editor.inspector.modelCatalogEmpty")}
        </div>
      )}

      {probe.status === "ready" &&
        modelOption &&
        modelOption.options.length === 0 && (
          <div
            data-testid={`${idPrefix}-model-empty`}
            className="text-[10.5px] text-muted-foreground"
          >
            {t("editor.inspector.modelCatalogNoChoice")}
          </div>
        )}

      {activeNotice && (
        <div
          data-testid={`${idPrefix}-model-reconciled`}
          role="status"
          className="rounded-md border border-warning/35 bg-warning/10 px-2 py-1 text-[10.5px] text-warning"
        >
          {activeNotice}
        </div>
      )}
    </div>
  );
}

export default WorkflowAgentModelFields;
