import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  Check,
  Cpu,
  Plus,
  RefreshCw,
  Shield,
  Terminal,
} from "lucide-react";
import type {
  AgentConnection,
  TeamPreset,
  WorkflowDefinition,
  WorkflowStage,
  WorkflowStep,
  WorkerNode,
} from "../../types";
import { cn } from "../../lib/utils";
import {
  formatExpectBadge,
  humanizeRoleLabel,
  resolveWorkerLabel,
} from "./WorkflowEditorHelpers";
import {
  BINDING_SOURCE_KEYS,
  displayModelName,
  findModelConfigOption,
  isRemoteTargetRef,
  resolveLoopEffectiveBinding,
  resolveStepEffectiveBinding,
  workerAgentToConnection,
  type EffectiveAgentModelBinding,
} from "./workflowAgentBinding";
import type {
  CatalogProbeRequest,
  CatalogProbeView,
  WorkerAgentListView,
} from "./useWorkflowAgentCatalogs";

const NO_CATALOG_PROBE = (_request: CatalogProbeRequest): CatalogProbeView => ({
  key: "unavailable",
  status: "unavailable",
  options: [],
  error: null,
  reason: "agent",
});
const NO_WORKER_AGENTS = (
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

export interface WorkflowEditorDagCanvasProps {
  definition: WorkflowDefinition | null;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
  onAddStage: () => void;
  onAddParallelStep: (stageIndex: number) => void;
  teamPresets?: TeamPreset[];
  workerNodes?: WorkerNode[];
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
  getCatalogProbe?: (request: CatalogProbeRequest) => CatalogProbeView;
  getWorkerAgents?: (
    targetNodeId?: string | null,
    targetNodeName?: string | null,
  ) => WorkerAgentListView;
  isReadOnly?: boolean;
}

const STAGES_PER_ROW = 3;

function chunkStages(
  stages: WorkflowStage[],
  perRow: number,
): Array<{ startIndex: number; stages: WorkflowStage[] }> {
  const rows: Array<{ startIndex: number; stages: WorkflowStage[] }> = [];
  for (let i = 0; i < stages.length; i += perRow) {
    rows.push({
      startIndex: i,
      stages: stages.slice(i, i + perRow),
    });
  }
  return rows;
}

function summarizePromptSnippet(text?: string | null): string {
  if (!text) return "";
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= 96) return singleLine;
  return `${singleLine.slice(0, 93).trimEnd()}…`;
}

export function WorkflowEditorDagCanvas({
  definition,
  selectedStepId,
  onSelectStep,
  onAddStage,
  onAddParallelStep,
  teamPresets,
  workerNodes,
  agentConnections = [],
  defaultAgentConnectionId = null,
  getCatalogProbe = NO_CATALOG_PROBE,
  getWorkerAgents = NO_WORKER_AGENTS,
  isReadOnly = false,
}: WorkflowEditorDagCanvasProps) {
  const { t } = useTranslation("workflows");

  const buildEffectiveContext = (
    targetNodeId: string | null | undefined,
    targetNodeName: string | null | undefined,
  ) => {
    if (!definition) return null;
    if (!isRemoteTargetRef(targetNodeId, targetNodeName)) {
      return { definition, teamPresets, agentConnections, defaultAgentConnectionId };
    }
    const view = getWorkerAgents(targetNodeId, targetNodeName);
    return {
      definition,
      teamPresets,
      agentConnections:
        view.status === "ready"
          ? view.agents.map(workerAgentToConnection)
          : [],
      defaultAgentConnectionId:
        view.status === "ready" ? view.defaultAgentId : null,
    };
  };

  const describeEffectiveModel = (
    binding: EffectiveAgentModelBinding,
    targetNodeId: string | null | undefined,
    targetNodeName: string | null | undefined,
  ) => {
    const probe = getCatalogProbe({
      targetNodeId: targetNodeId ?? null,
      targetNodeName: targetNodeName ?? null,
      agentConnectionId: binding.agentConnectionId,
    });
    const modelOption =
      probe.status === "ready"
        ? findModelConfigOption(probe.options)
        : null;
    const label = binding.model
      ? (displayModelName(binding.model, modelOption) ?? binding.model)
      : t("editor.canvas.defaultModelBadge");
    return {
      label,
      modelSource: binding.modelSource,
      title: t("editor.canvas.effectiveModelTitle", {
        model: label,
        agent:
          binding.agentName ??
          binding.agentConnectionId ??
          t("editor.inspector.effectiveDefaultAgent"),
        source: t(BINDING_SOURCE_KEYS[binding.modelSource] as never),
      }),
    };
  };

  const stageRows = useMemo(
    () => chunkStages(definition?.stages ?? [], STAGES_PER_ROW),
    [definition?.stages],
  );

  const presetLabel = useMemo(() => {
    const presetRef = definition?.team?.preset;
    if (!presetRef) return null;
    const matched = (teamPresets ?? []).find(
      (p) => p.id === presetRef || p.name === presetRef,
    );
    return matched?.name ?? presetRef;
  }, [definition?.team?.preset, teamPresets]);

  const maxParallel = definition?.team?.maxParallelWorkers ?? 2;

  const renderStepCard = (
    step: WorkflowStep,
    stageIndex: number,
    isParallelLane: boolean,
  ) => {
    const isSelected = step.id === selectedStepId;
    const isLastStageShip =
      step.kind === "agent" &&
      !isParallelLane &&
      definition &&
      stageIndex === definition.stages.length - 1 &&
      /\b(pr|ship|release|publish|merge)\b/i.test(`${step.id} ${step.title}`);

    const loopTargetNodeId = step.optimizer?.targetNodeId ?? step.evaluator?.targetNodeId ?? step.targetNodeId ?? null;
    const loopTargetNodeName = step.optimizer?.targetNodeName ?? step.evaluator?.targetNodeName ?? step.targetNodeName ?? null;
    const worker = resolveWorkerLabel(
      step.kind === "loop"
        ? loopTargetNodeId ?? loopTargetNodeName
        : step.targetNodeId ?? step.targetNodeName,
      workerNodes,
      t("editor.canvas.localBadge"),
    );

    const agentContext =
      step.kind === "agent"
        ? buildEffectiveContext(step.targetNodeId, step.targetNodeName)
        : null;
    const evaluatorTargetId =
      step.evaluator?.targetNodeId ?? step.targetNodeId ?? null;
    const evaluatorTargetName =
      step.evaluator?.targetNodeName ?? step.targetNodeName ?? null;
    const optimizerTargetId =
      step.optimizer?.targetNodeId ?? step.targetNodeId ?? null;
    const optimizerTargetName =
      step.optimizer?.targetNodeName ?? step.targetNodeName ?? null;
    const evaluatorContext =
      step.kind === "loop"
        ? buildEffectiveContext(evaluatorTargetId, evaluatorTargetName)
        : null;
    const optimizerContext =
      step.kind === "loop"
        ? buildEffectiveContext(optimizerTargetId, optimizerTargetName)
        : null;

    const agentModelChip =
      agentContext && step.kind === "agent"
        ? describeEffectiveModel(
            resolveStepEffectiveBinding(agentContext, step),
            step.targetNodeId,
            step.targetNodeName,
          )
        : null;
    const evaluatorModelChip =
      evaluatorContext && step.kind === "loop"
        ? describeEffectiveModel(
            resolveLoopEffectiveBinding(evaluatorContext, step, "evaluator"),
            evaluatorTargetId,
            evaluatorTargetName,
          )
        : null;
    const optimizerModelChip =
      optimizerContext && step.kind === "loop"
        ? describeEffectiveModel(
            resolveLoopEffectiveBinding(optimizerContext, step, "optimizer"),
            optimizerTargetId,
            optimizerTargetName,
          )
        : null;

    const outputKeys = Object.keys(step.outputs ?? {});
    const promptSnippet = summarizePromptSnippet(step.prompt);

    const cardToneClasses = (() => {
      if (step.kind === "human_gate") {
        return cn(
          "border-l-[3px] border-l-amber-500",
          "bg-gradient-to-br from-amber-500/[0.08] via-card to-card dark:from-amber-500/[0.10] dark:via-[#0f182c] dark:to-[#0f182c]",
          isSelected
            ? "border-amber-500 ring-2 ring-amber-500/25 shadow-md"
            : "border-border/90 dark:border-[#223656] hover:border-amber-500/60",
        );
      }
      if (step.kind === "check") {
        return cn(
          "border-l-[3px] border-l-emerald-500",
          "bg-gradient-to-br from-emerald-500/[0.08] via-card to-card dark:from-emerald-500/[0.10] dark:via-[#0f182c] dark:to-[#0f182c]",
          isSelected
            ? "border-emerald-500 ring-2 ring-emerald-500/25 shadow-md"
            : "border-border/90 dark:border-[#223656] hover:border-emerald-500/60",
        );
      }
      if (step.kind === "loop") {
        return cn(
          "border-[1.5px] border-l-[3px] border-l-violet-500",
          "bg-gradient-to-br from-violet-500/[0.10] via-card to-card dark:from-violet-500/[0.14] dark:via-[#10182d] dark:to-[#10182d]",
          isSelected
            ? "border-solid border-violet-500 ring-2 ring-violet-500/30 shadow-lg shadow-violet-500/15"
            : "border-dashed border-violet-500/50 hover:border-violet-500/80",
        );
      }
      if (isParallelLane || isLastStageShip) {
        return cn(
          "border-l-[3px] border-l-cyan-500 dark:border-l-cyan-400",
          "bg-card dark:bg-[#0f182c]",
          isSelected
            ? "border-cyan-500 ring-2 ring-cyan-500/25 shadow-md"
            : "border-border/90 dark:border-[#223656] hover:border-cyan-500/60",
        );
      }
      return cn(
        "border-l-[3px] border-l-indigo-500",
        "bg-card dark:bg-[#0f182c]",
        isSelected
          ? "border-indigo-500 ring-2 ring-indigo-500/25 shadow-md"
          : "border-border/90 dark:border-[#223656] hover:border-indigo-500/60",
      );
    })();

    return (
      <button
        key={step.id}
        type="button"
        data-testid={`dag-step-card-${step.id}`}
        data-step-kind={step.kind}
        data-selected={isSelected ? "true" : "false"}
        onClick={() => onSelectStep(step.id)}
        className={cn(
          "w-full text-left rounded-xl border transition-all duration-150 flex flex-col gap-1.5 min-w-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          isParallelLane ? "px-2.5 py-2" : "px-3 py-2.5",
          cardToneClasses,
        )}
      >
        {/* Top Row: Kind Pill + Secondary Chip */}
        <div
          data-testid={`dag-step-header-${step.id}`}
          className="flex items-start justify-between gap-2 min-w-0 w-full"
        >
          <div className="min-w-0 flex-1 flex">
            <span
              title={
                isParallelLane && step.kind === "agent"
                  ? step.title || t("editor.stepKinds.agent")
                  : undefined
              }
              className={cn(
                "inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider min-w-0 max-w-full overflow-hidden",
                step.kind === "human_gate" &&
                  "bg-amber-500/15 text-amber-800 dark:text-amber-300",
                step.kind === "check" &&
                  "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 font-mono",
                step.kind === "loop" &&
                  "bg-violet-500/15 text-violet-800 dark:text-violet-300",
                step.kind === "agent" &&
                  (isLastStageShip
                    ? "bg-cyan-500/15 text-cyan-800 dark:text-cyan-300"
                    : "bg-indigo-500/15 text-indigo-800 dark:text-indigo-300"),
              )}
            >
              {step.kind === "human_gate" && (
                <Shield className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              )}
              {step.kind === "check" && (
                <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              )}
              {step.kind === "loop" && (
                <RefreshCw
                  className="h-2.5 w-2.5 shrink-0"
                  aria-hidden="true"
                />
              )}
              <span className="truncate">
                {isParallelLane && step.kind === "agent"
                  ? step.title || t("editor.stepKinds.agent")
                  : step.kind === "agent" && isLastStageShip
                    ? `${t("editor.stepKinds.agent")} · PR`
                    : t(`editor.stepKinds.${step.kind}`)}
              </span>
            </span>
          </div>

          {/* Right Badge per Step Kind */}
          {step.kind === "agent" && step.role && (
            <span
              data-testid={`dag-step-role-${step.id}`}
              title={humanizeRoleLabel(step.role)}
              className="inline-flex items-center rounded-[5px] border border-border/80 bg-muted/70 dark:border-[#385c8a]/50 dark:bg-[#192642]/90 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/85 shrink-0 max-w-[45%] overflow-hidden"
            >
              <span className="truncate">{humanizeRoleLabel(step.role)}</span>
            </span>
          )}
          {step.kind === "human_gate" && (
            <span className="inline-flex items-center rounded-[5px] border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300 shrink-0">
              {t("editor.canvas.pausesRunBadge")}
            </span>
          )}
          {step.kind === "check" && (
            <span className="inline-flex items-center rounded-[5px] border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold font-mono text-emerald-800 dark:text-emerald-300 shrink-0">
              {formatExpectBadge(step.expect)}
            </span>
          )}
          {step.kind === "loop" && (
            <span className="inline-flex items-center rounded-[5px] border border-violet-500/35 bg-violet-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800 dark:text-violet-300 shrink-0">
              {t("editor.canvas.maxPasses", {
                count: step.maxIterations ?? 3,
              })}
            </span>
          )}
        </div>

        {/* Title (for parallel agent cards, title is already in the top pill unless distinct) */}
        {!(isParallelLane && step.kind === "agent") && (
          <div className="text-[12.5px] font-bold text-foreground leading-snug truncate">
            {step.title || step.id}
          </div>
        )}

        {/* Kind-specific Body */}
        {step.kind === "check" && step.command && (
          <div className="font-mono text-[10px] text-emerald-800 dark:text-emerald-300 bg-emerald-950/[0.06] dark:bg-[#050b16]/85 border border-emerald-500/25 rounded-md px-2 py-1 truncate">
            {step.command}
          </div>
        )}

        {step.kind === "loop" && (
          <div className="flex items-center justify-between gap-1 rounded-md border border-violet-500/30 bg-violet-500/[0.06] dark:bg-[#090e1a]/75 px-2 py-1 text-[10.5px] font-semibold text-violet-800 dark:text-violet-200 min-w-0">
            <span className="truncate">
              {humanizeRoleLabel(step.evaluator?.role ?? "reviewer")}
            </span>
            <span className="opacity-70 shrink-0" aria-hidden="true">
              ⇄
            </span>
            <span className="truncate">
              {humanizeRoleLabel(step.optimizer?.role ?? "implementer")}
            </span>
            <Check
              className="h-3 w-3 text-emerald-600 dark:text-emerald-400 shrink-0"
              aria-hidden="true"
            />
          </div>
        )}

        {(step.kind === "agent" || step.kind === "human_gate") &&
          !isParallelLane &&
          promptSnippet && (
            <div className="text-[11px] text-muted-foreground leading-snug line-clamp-2 break-words">
              {promptSnippet}
            </div>
          )}

        {/* Metadata Chips Row */}
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {step.kind === "agent" && (
            <>
              <span
                className={cn(
                  "inline-flex items-center rounded-[5px] border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap",
                  worker.isRemote
                    ? "border-cyan-500/35 bg-cyan-500/12 text-cyan-800 dark:text-cyan-300"
                    : "border-border/80 bg-muted/60 dark:border-[#385c8a]/45 dark:bg-[#192642]/80 text-foreground/80",
                )}
              >
                {worker.label}
              </span>
              {agentModelChip && (
                <span
                  data-testid={`dag-step-model-${step.id}`}
                  data-model-source={agentModelChip.modelSource}
                  title={agentModelChip.title}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800 dark:text-emerald-200 whitespace-nowrap max-w-[150px]"
                >
                  <Cpu
                    className="h-2.5 w-2.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">{agentModelChip.label}</span>
                </span>
              )}
              {step.useWorktree && (
                <span className="inline-flex items-center rounded-[5px] border border-border/80 bg-muted/60 dark:border-[#385c8a]/45 dark:bg-[#192642]/80 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/80 whitespace-nowrap">
                  {t("editor.canvas.worktreeBadge")}
                </span>
              )}
              {outputKeys.slice(0, 1).map((key) => (
                <span
                  key={key}
                  className={cn(
                    "inline-flex items-center rounded-[5px] border px-1.5 py-0.5 text-[10px] font-semibold font-mono whitespace-nowrap",
                    isLastStageShip
                      ? "border-cyan-500/35 bg-cyan-500/12 text-cyan-800 dark:text-cyan-300"
                      : "border-emerald-500/35 bg-emerald-500/12 text-emerald-800 dark:text-emerald-300",
                  )}
                >
                  out: {key}
                </span>
              ))}
            </>
          )}

          {step.kind === "human_gate" && (
            <>
              <span className="inline-flex items-center rounded-[5px] border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300 whitespace-nowrap">
                {t("editor.canvas.inboxSyncBadge")}
              </span>
              {step.actions?.rework?.routeTo && (
                <span className="inline-flex items-center rounded-[5px] border border-border/80 bg-muted/60 dark:border-[#385c8a]/45 dark:bg-[#192642]/80 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/80 whitespace-nowrap">
                  Revise → {step.actions.rework.routeTo}
                </span>
              )}
            </>
          )}

          {step.kind === "check" && (
            <>
              <span className="inline-flex items-center rounded-[5px] border border-emerald-500/35 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800 dark:text-emerald-300 whitespace-nowrap">
                {t("editor.canvas.deterministicCheckBadge")}
              </span>
              {step.onFail?.routeTo && (
                <span className="inline-flex items-center rounded-[5px] border border-border/80 bg-muted/60 dark:border-[#385c8a]/45 dark:bg-[#192642]/80 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/80 whitespace-nowrap">
                  {t("editor.canvas.failRoute", {
                    target: step.onFail.routeTo,
                  })}
                </span>
              )}
            </>
          )}

          {step.kind === "loop" && (
            <>
              <span
                className={cn(
                  "inline-flex items-center rounded-[5px] border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap",
                  step.onExhausted === "fail"
                    ? "border-rose-500/35 bg-rose-500/12 text-rose-800 dark:text-rose-300"
                    : "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300",
                )}
              >
                {step.onExhausted === "fail"
                  ? t("editor.canvas.escalateFail")
                  : t("editor.canvas.escalateGate")}
              </span>
              {evaluatorModelChip && (
                <span
                  data-testid={`dag-step-evaluator-model-${step.id}`}
                  data-model-source={evaluatorModelChip.modelSource}
                  title={evaluatorModelChip.title}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800 dark:text-violet-200 whitespace-nowrap max-w-[140px]"
                >
                  <Cpu
                    className="h-2.5 w-2.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">{evaluatorModelChip.label}</span>
                </span>
              )}
              {optimizerModelChip && (
                <span
                  data-testid={`dag-step-optimizer-model-${step.id}`}
                  data-model-source={optimizerModelChip.modelSource}
                  title={optimizerModelChip.title}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800 dark:text-violet-200 whitespace-nowrap max-w-[140px]"
                >
                  <Cpu
                    className="h-2.5 w-2.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">{optimizerModelChip.label}</span>
                </span>
              )}
            </>
          )}

          {step.when && (
            <span
              data-testid={`dag-step-when-${step.id}`}
              className="inline-flex items-center rounded-[5px] border border-sky-500/35 bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-sky-800 dark:text-sky-300 max-w-full truncate"
            >
              {t("editor.canvas.whenCondition", { expr: step.when })}
            </span>
          )}
        </div>
      </button>
    );
  };

  return (
    <div
      data-testid="workflow-editor-dag-canvas"
      className="flex flex-col justify-between gap-3.5 h-full min-h-0 overflow-y-auto overflow-x-hidden p-4 sm:p-5 bg-muted/20 dark:bg-[#080f1e]"
      style={{
        backgroundImage:
          "radial-gradient(circle at 1px 1px, rgba(127, 155, 184, 0.14) 1px, transparent 0)",
        backgroundSize: "20px 20px",
      }}
    >
      {/* Top Toolbar: Legend + Add Stage */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground"
          aria-label="Step kind legend"
        >
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-indigo-500" />
            {t("editor.legend.agent")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-amber-500" />
            {t("editor.legend.humanGate")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-emerald-500" />
            {t("editor.legend.shellCheck")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-violet-500" />
            {t("editor.legend.boundedLoop")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-cyan-400" />
            {t("editor.legend.parallelWorktrees")}
          </span>
        </div>

        <button
          type="button"
          data-testid="workflow-add-stage-btn"
          onClick={onAddStage}
          disabled={isReadOnly}
          className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg border border-border bg-card hover:bg-accent text-foreground text-xs font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
        >
          <span>{t("editor.toolbar.addStage")}</span>
        </button>
      </div>

      {/* Stage Grid or Empty State */}
      {!definition || definition.stages.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-4 py-10 rounded-xl border border-dashed border-border bg-card/60">
          <p className="text-sm font-semibold text-foreground">
            {t("editor.canvas.noStagesTitle")}
          </p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">
            {t("editor.canvas.noStagesDescription")}
          </p>
          <button
            type="button"
            onClick={onAddStage}
            className="mt-3 inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90"
          >
            {t("editor.toolbar.addStage")}
          </button>
        </div>
      ) : (
        <div className="flex-1 flex flex-col justify-center gap-3 min-w-0">
          {stageRows.map((row, rowIdx) => {
            const hasParallelBeforeBridge = row.stages.some(
              (s) => s.steps.length > 1,
            );
            return (
              <div key={`row-${row.startIndex}`} className="flex flex-col gap-3 min-w-0">
                <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_22px_minmax(0,1fr)_22px_minmax(0,1fr)] items-start gap-y-3 md:gap-y-0">
                  {row.stages.map((stage, colIdx) => {
                    const globalStageIdx = row.startIndex + colIdx;
                    const stageNumLabel = String(globalStageIdx + 1).padStart(
                      2,
                      "0",
                    );
                    const isParallel = stage.steps.length > 1;
                    const hasSelectedStep = stage.steps.some(
                      (s) => s.id === selectedStepId,
                    );
                    const stageHeading = isParallel
                      ? `${stage.name} (${stage.steps.length}∥)`
                      : stage.name;

                    return (
                      <div
                        key={`${stage.id}-${globalStageIdx}`}
                        className="contents"
                      >
                        <div
                          data-testid={`dag-stage-col-${stage.id}`}
                          className="flex flex-col gap-1.5 min-w-0"
                        >
                          <div className="flex items-center justify-between gap-1 px-1">
                            <span
                              className={cn(
                                "text-[10.5px] font-bold uppercase tracking-[0.06em] truncate",
                                hasSelectedStep
                                  ? "text-violet-600 dark:text-violet-300"
                                  : "text-muted-foreground",
                              )}
                            >
                              {t("editor.canvas.stageLabel", {
                                index: globalStageIdx + 1,
                                name: stageHeading,
                              })}
                            </span>
                            <div className="inline-flex items-center gap-1 shrink-0">
                              {!isReadOnly && (
                                <button
                                  type="button"
                                  data-testid={`dag-add-parallel-${stage.id}`}
                                  onClick={() =>
                                    onAddParallelStep(globalStageIdx)
                                  }
                                  title={t("editor.toolbar.addStep")}
                                  aria-label={`${t("editor.toolbar.addStep")} (${stage.name})`}
                                  className="h-4 w-4 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              )}
                              <span
                                className={cn(
                                  "font-mono text-[10.5px] font-bold",
                                  hasSelectedStep
                                    ? "text-violet-600 dark:text-violet-300"
                                    : "text-muted-foreground/60",
                                )}
                              >
                                {stageNumLabel}
                              </span>
                            </div>
                          </div>

                          {isParallel ? (
                            <div
                              data-testid={`dag-parallel-stack-${stage.id}`}
                              className="flex flex-col gap-1.5 p-2 rounded-[13px] border border-dashed border-cyan-500/40 bg-cyan-500/[0.04] dark:bg-[#0f182c]/60 min-w-0"
                            >
                              {stage.steps.map((step, sIdx) => (
                                <div
                                  key={step.id}
                                  className="flex flex-col gap-1.5 min-w-0"
                                >
                                  {sIdx > 0 && (
                                    <div className="flex items-center gap-1.5 px-1 text-[9.5px] font-bold uppercase tracking-[0.06em] text-cyan-700 dark:text-cyan-300">
                                      <span className="h-px flex-1 bg-cyan-500/25" />
                                      <span>
                                        ∥ {t("editor.canvas.parallelLanes")}
                                      </span>
                                      <span className="h-px flex-1 bg-cyan-500/25" />
                                    </div>
                                  )}
                                  {renderStepCard(step, globalStageIdx, true)}
                                </div>
                              ))}
                            </div>
                          ) : (
                            stage.steps.map((step) =>
                              renderStepCard(step, globalStageIdx, false),
                            )
                          )}
                        </div>

                        {/* Horizontal connector arrow between columns on desktop */}
                        {colIdx < row.stages.length - 1 && (
                          <div
                            aria-hidden="true"
                            className="hidden md:flex items-center justify-center pt-16 text-muted-foreground/60 dark:text-[#3b5984]"
                          >
                            <ArrowRight className="h-4 w-4" />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Inter-row S-curve bridge connector */}
                {rowIdx < stageRows.length - 1 && (
                  <div
                    aria-hidden="true"
                    className="hidden md:flex relative h-7 items-center justify-center"
                  >
                    <svg
                      viewBox="0 0 820 28"
                      preserveAspectRatio="none"
                      className="w-full h-7 overflow-visible"
                    >
                      <path
                        d="M 690 0 L 690 10 Q 690 15 680 15 L 140 15 Q 130 15 130 20 L 130 27"
                        fill="none"
                        className="stroke-border dark:stroke-[#2f4c76]"
                        strokeWidth="1.8"
                        strokeDasharray="4 3"
                      />
                      <polygon
                        points="126,23 134,23 130,28"
                        className="fill-sky-500 dark:fill-sky-400"
                      />
                    </svg>
                    {hasParallelBeforeBridge && (
                      <span className="absolute inline-flex items-center h-5 px-2.5 rounded-full border border-cyan-500/40 bg-card dark:bg-[#0b1528] text-[10px] font-semibold text-cyan-700 dark:text-cyan-300 shadow-sm">
                        {t("editor.canvas.autoMergeBridge")}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Canvas Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60 dark:border-[#1e2e4a]/70 text-[11px] text-muted-foreground shrink-0">
        <span>{t("editor.canvas.footerHint")}</span>
        <span className="font-mono text-foreground/80">
          {presetLabel ? `Team Preset: ${presetLabel} · ` : ""}
          {t("editor.canvas.maxParallelLabel", { count: maxParallel })}
        </span>
      </div>
    </div>
  );
}

export default WorkflowEditorDagCanvas;
