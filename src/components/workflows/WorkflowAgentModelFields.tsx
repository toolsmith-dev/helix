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
  WorkflowValidationDiagnostic,
} from "../../types";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import {
  displayModelName,
  findModelConfigOption,
  resolveCatalogModelChoice,
  type ActorFieldDiagnostics,
  type EffectiveAgentModelBinding,
  type WorkflowBindingSource,
} from "./workflowAgentBinding";
import type { CatalogProbeView } from "./useWorkflowAgentCatalogs";

export interface WorkflowAgentModelFieldsProps {
  idPrefix: string;
  actorKey: string;
  resetKey?: string;
  agentConnections?: AgentConnection[];
  explicitAgentConnectionId?: string | null;
  explicitModel?: string | null;
  targetNodeId?: string | null;
  effectiveBinding: EffectiveAgentModelBinding;
  inheritedAgentName?: string | null;
  inheritedAgentSource?: WorkflowBindingSource;
  inheritedModelBinding?: EffectiveAgentModelBinding | null;
  getCatalogProbe: (
    targetNodeId?: string | null,
    agentConnectionId?: string | null,
  ) => CatalogProbeView;
  retryCatalogProbe: (
    targetNodeId?: string | null,
    agentConnectionId?: string | null,
  ) => void;
  onChangeAgent: (agentConnectionId: string | null) => void;
  onChangeModel: (model: string | null) => void;
  diagnostics?: ActorFieldDiagnostics;
  isReadOnly?: boolean;
  compact?: boolean;
  stacked?: boolean;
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
          ? "border-rose-500/35 bg-rose-500/10 text-rose-800 dark:text-rose-200"
          : "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200",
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
  explicitModel = null,
  targetNodeId = null,
  effectiveBinding,
  inheritedAgentName = null,
  inheritedAgentSource = "default",
  inheritedModelBinding = null,
  getCatalogProbe,
  retryCatalogProbe,
  onChangeAgent,
  onChangeModel,
  diagnostics,
  isReadOnly = false,
  compact = false,
  stacked = false,
}: WorkflowAgentModelFieldsProps) {
  const { t } = useTranslation("workflows");

  const explicitAgent = (explicitAgentConnectionId ?? "").trim();
  const explicitModelValue = (explicitModel ?? "").trim();

  const probe = getCatalogProbe(targetNodeId, effectiveBinding.agentConnectionId);
  const modelOption =
    probe.status === "ready" ? findModelConfigOption(probe.options) : null;
  const canonicalModelValue = explicitModelValue
    ? (resolveCatalogModelChoice(modelOption, explicitModelValue) ??
      explicitModelValue)
    : "";

  const modelChoices: SelectChoice[] = useMemo(() => {
    if (!modelOption) return [];
    return modelOption.options.map((choice) => ({
      value: choice.value,
      name: choice.name,
      description: choice.description,
      group: choice.group,
    }));
  }, [modelOption]);

  const agentChoices: SelectChoice[] = useMemo(
    () =>
      agentConnections.map((agent) => ({
        value: agent.id,
        name: agent.name,
        description: [
          agent.transport,
          agent.is_default ? t("editor.inspector.sourceDefault") : null,
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    [agentConnections, t],
  );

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
      ? getCatalogProbe(
          targetNodeId,
          inheritedModelBinding.agentConnectionId,
        )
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
    onChangeAgent(value || null);
  };

  const handleModelChange = (value: string) => {
    setNotice((existing) =>
      existing?.actorKey === actorKey ? null : existing,
    );
    onChangeModel(value || null);
  };

  const agentDiagnostics = diagnostics?.agent ?? [];
  const modelDiagnostics = diagnostics?.model ?? [];
  const activeNotice = notice?.actorKey === actorKey ? notice.message : null;

  const triggerHeightClass = compact
    ? "h-7 rounded-md dark:bg-[#0b1324]"
    : "h-8 rounded-lg dark:bg-[#111c33]";

  return (
    <div
      data-testid={`${idPrefix}-binding-fields`}
      className="flex flex-col gap-2 min-w-0"
    >
      <div
        className={cn(
          "grid gap-2",
          stacked ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2",
        )}
      >
        <div className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.agentConnection")}
          </span>
          <SearchableConfigSelect
            dataTestId={`${idPrefix}-agent-select`}
            ariaLabel={t("editor.inspector.agentConnection")}
            optionName={t("editor.inspector.agentConnection")}
            choices={agentChoices}
            value={explicitAgent}
            emptyOptionLabel={inheritAgentLabel}
            disabled={isReadOnly}
            variant="form"
            triggerClassName={cn(
              triggerHeightClass,
              explicitAgent && "border-indigo-500/45 bg-indigo-500/[0.06]",
            )}
            onChange={handleAgentChange}
          />
          {agentDiagnostics.map((diagnostic, idx) => (
            <DiagnosticRow
              key={`${diagnostic.code}-${diagnostic.path}-${idx}`}
              diagnostic={diagnostic}
              testId={`${idPrefix}-agent-diagnostic-${idx}`}
            />
          ))}
        </div>

        <div className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {t("editor.inspector.model")}
          </span>
          <SearchableConfigSelect
            dataTestId={`${idPrefix}-model-select`}
            ariaLabel={t("editor.inspector.model")}
            optionName={t("editor.inspector.model")}
            optionId="model"
            optionCategory="model"
            choices={modelChoices}
            value={canonicalModelValue}
            emptyOptionLabel={inheritModelLabel}
            disabled={isReadOnly}
            variant="form"
            triggerClassName={cn(
              triggerHeightClass,
              explicitModelValue && "border-emerald-500/45 bg-emerald-500/[0.06]",
            )}
            onChange={handleModelChange}
          />
          {modelDiagnostics.map((diagnostic, idx) => (
            <DiagnosticRow
              key={`${diagnostic.code}-${diagnostic.path}-${idx}`}
              diagnostic={diagnostic}
              testId={`${idPrefix}-model-diagnostic-${idx}`}
            />
          ))}
        </div>
      </div>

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
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10.5px] text-amber-800 dark:text-amber-200"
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
              onClick={() =>
                retryCatalogProbe(
                  targetNodeId,
                  effectiveBinding.agentConnectionId,
                )
              }
              className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-background/70 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200 hover:bg-background"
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
          className="rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10.5px] text-amber-800 dark:text-amber-200"
        >
          {activeNotice}
        </div>
      )}
    </div>
  );
}

export default WorkflowAgentModelFields;
