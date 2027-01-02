import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  Check,
  Code2,
  Cpu,
  GitFork,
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
  findSelectedPreset,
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

export type StageColumnCount = 2 | 3;

export interface WorkflowEditorDagCanvasProps {
  definition: WorkflowDefinition | null;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
  stageColumns?: StageColumnCount;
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
  /** Switch the editor to YAML mode (used by the empty state when YAML is unsynced). */
  onFixInYaml?: () => void;
}

export const DEFAULT_STAGE_COLUMNS: StageColumnCount = 3;
export const STAGE_GRID_CONNECTOR_WIDTH = 22;
export const STAGE_BRIDGE_VIEWBOX_WIDTH = 820;
export const STAGE_BRIDGE_VIEWBOX_HEIGHT = 28;

const STAGE_GRID_COLUMNS_CLASS: Record<StageColumnCount, string> = {
  2: "grid-cols-1 md:grid-cols-[minmax(0,1fr)_22px_minmax(0,1fr)]",
  3: "grid-cols-1 md:grid-cols-[minmax(0,1fr)_22px_minmax(0,1fr)_22px_minmax(0,1fr)]",
};

export interface StageBridgeGeometry {
  leftX: number;
  rightX: number;
  pathD: string;
  arrowPoints: string;
}

export function computeStageBridgeGeometry(
  stageColumns: StageColumnCount,
  viewBoxWidth = STAGE_BRIDGE_VIEWBOX_WIDTH,
): StageBridgeGeometry {
  const stageWidth =
    (viewBoxWidth - (stageColumns - 1) * STAGE_GRID_CONNECTOR_WIDTH) /
    stageColumns;
  const leftX = Math.round((stageWidth / 2) * 100) / 100;
  const rightX = Math.round((viewBoxWidth - stageWidth / 2) * 100) / 100;
  const rightCurveX = Math.round((rightX - 10) * 100) / 100;
  const leftCurveX = Math.round((leftX + 10) * 100) / 100;
  const arrowLeftX = Math.round((leftX - 4) * 100) / 100;
  const arrowRightX = Math.round((leftX + 4) * 100) / 100;
  return {
    leftX,
    rightX,
    pathD: `M ${rightX} 0 L ${rightX} 10 Q ${rightX} 15 ${rightCurveX} 15 L ${leftCurveX} 15 Q ${leftX} 15 ${leftX} 20 L ${leftX} 27`,
    arrowPoints: `${arrowLeftX},23 ${arrowRightX},23 ${leftX},28`,
  };
}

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
  stageColumns = DEFAULT_STAGE_COLUMNS,
  onAddStage,
  onAddParallelStep,
  teamPresets,
  workerNodes,
  agentConnections = [],
  defaultAgentConnectionId = null,
  getCatalogProbe = NO_CATALOG_PROBE,
  getWorkerAgents = NO_WORKER_AGENTS,
  isReadOnly = false,
  onFixInYaml,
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
    () => chunkStages(definition?.stages ?? [], stageColumns),
    [definition?.stages, stageColumns],
  );

  const hasStageRows = Boolean(definition && definition.stages.length > 0);
  const stageGridRef = useRef<HTMLDivElement | null>(null);
  const [stageGridWidth, setStageGridWidth] = useState(0);

  // Bridge anchors must track the actual stage column centers: the 22px
  // connector tracks are fixed pixels while the SVG stretches across the grid.
  useEffect(() => {
    const el = stageGridRef.current;
    if (!el) return;
    const syncWidth = (rawWidth: number) => {
      if (rawWidth <= 0) return;
      const nextWidth = Math.round(rawWidth * 100) / 100;
      setStageGridWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    };
    syncWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      syncWidth(
        entries[0]?.contentRect.width ?? el.getBoundingClientRect().width,
      );
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasStageRows]);

  const stageGridColumnsClass = STAGE_GRID_COLUMNS_CLASS[stageColumns];
  const stageBridgeViewBoxWidth =
    stageGridWidth > 0 ? stageGridWidth : STAGE_BRIDGE_VIEWBOX_WIDTH;
  const stageBridgeGeometry = computeStageBridgeGeometry(
    stageColumns,
    stageBridgeViewBoxWidth,
  );

  const presetLabel = useMemo(() => {
    const presetRef = definition?.team?.preset;
    if (!presetRef || !definition) return null;
    const matched = findSelectedPreset(definition, teamPresets);
    return matched?.name ?? presetRef;
  }, [definition, definition?.team?.preset, teamPresets]);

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
          "border-l-[3px] border-l-warning",
          "bg-card",
          isSelected
            ? "border-warning ring-2 ring-warning/25 shadow-md"
            : "border-border/90 hover:border-warning/60",
        );
      }
      if (step.kind === "check") {
        return cn(
          "border-l-[3px] border-l-success",
          "bg-card",
          isSelected
            ? "border-success ring-2 ring-success/25 shadow-md"
            : "border-border/90 hover:border-success/60",
        );
      }
      if (step.kind === "loop") {
        return cn(
          "border border-l-[3px] border-l-loop",
          "bg-card",
          isSelected
            ? "border-solid border-loop ring-2 ring-loop/30 shadow-lg shadow-loop/15"
            : "border-dashed border-loop/50 hover:border-loop/80",
        );
      }
      if (isParallelLane || isLastStageShip) {
        return cn(
          "border-l-[3px] border-l-info",
          "bg-card",
          isSelected
            ? "border-info ring-2 ring-info/25 shadow-md"
            : "border-border/90 hover:border-info/60",
        );
      }
      return cn(
        "border-l-[3px] border-l-agent",
        "bg-card",
        isSelected
          ? "border-agent ring-2 ring-agent/25 shadow-md"
          : "border-border/90 hover:border-agent/60",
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
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider min-w-0 max-w-full overflow-hidden",
                step.kind === "human_gate" &&
                  "bg-warning/15 text-warning",
                step.kind === "check" &&
                  "bg-success/15 text-success font-mono",
                step.kind === "loop" &&
                  "bg-loop/15 text-loop",
                step.kind === "agent" &&
                  (isLastStageShip
                    ? "bg-info/15 text-info"
                    : "bg-agent/15 text-agent"),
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
                {step.kind === "agent" && isLastStageShip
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
              className="inline-flex items-center rounded-md border border-border/80 bg-muted/70 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/85 shrink-0 max-w-[45%] overflow-hidden"
            >
              <span className="truncate">{humanizeRoleLabel(step.role)}</span>
            </span>
          )}
          {step.kind === "human_gate" && (
            <span className="inline-flex items-center rounded-md border border-warning/35 bg-warning/12 px-1.5 py-0.5 text-[10px] font-semibold text-warning shrink-0">
              {t("editor.canvas.pausesRunBadge")}
            </span>
          )}
          {step.kind === "check" && (
            <span className="inline-flex items-center rounded-md border border-success/35 bg-success/12 px-1.5 py-0.5 text-[10px] font-semibold font-mono text-success shrink-0">
              {formatExpectBadge(step.expect)}
            </span>
          )}
          {step.kind === "loop" && (
            <span className="inline-flex items-center rounded-md border border-loop/35 bg-loop/12 px-1.5 py-0.5 text-[10px] font-semibold text-loop shrink-0">
              {t("editor.canvas.maxPasses", {
                count: step.maxIterations ?? 3,
              })}
            </span>
          )}
        </div>

        {/* Title */}
        <div className="text-[12.5px] font-bold text-foreground leading-snug break-words">
          {step.title || step.id}
        </div>

        {/* Kind-specific Body */}
        {step.kind === "check" && step.command && (
          <div
            title={step.command}
            className="font-mono text-[10px] text-success bg-success/[0.06] border border-success/25 rounded-md px-2 py-1 line-clamp-2 break-words"
          >
            {step.command}
          </div>
        )}

        {step.kind === "loop" && (
          <div className="flex items-center justify-between gap-1 rounded-md border border-loop/30 bg-loop/[0.06] px-2 py-1 text-[10.5px] font-semibold text-loop min-w-0">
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
              className="h-3 w-3 text-success shrink-0"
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
                  "inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap",
                  worker.isRemote
                    ? "border-info/35 bg-info/12 text-info"
                    : "border-border/80 bg-muted/60 text-foreground/80",
                )}
              >
                {worker.label}
              </span>
              {agentModelChip && (
                <span
                  data-testid={`dag-step-model-${step.id}`}
                  data-model-source={agentModelChip.modelSource}
                  title={agentModelChip.title}
                  className="inline-flex items-center gap-1 rounded-md border border-success/35 bg-success/10 px-1.5 py-0.5 text-[10px] font-semibold text-success whitespace-nowrap max-w-[150px]"
                >
                  <Cpu
                    className="h-2.5 w-2.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">{agentModelChip.label}</span>
                </span>
              )}
              {step.useWorktree && (
                <span className="inline-flex items-center rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/80 whitespace-nowrap">
                  {t("editor.canvas.worktreeBadge")}
                </span>
              )}
              {outputKeys.slice(0, 1).map((key) => (
                <span
                  key={key}
                  className={cn(
                    "inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold font-mono whitespace-nowrap",
                    isLastStageShip
                      ? "border-info/35 bg-info/12 text-info"
                      : "border-success/35 bg-success/12 text-success",
                  )}
                >
                  out: {key}
                </span>
              ))}
            </>
          )}

          {step.kind === "human_gate" && (
            <>
              <span className="inline-flex items-center rounded-md border border-warning/35 bg-warning/12 px-1.5 py-0.5 text-[10px] font-semibold text-warning whitespace-nowrap">
                {t("editor.canvas.inboxSyncBadge")}
              </span>
              {step.actions?.rework?.routeTo && (
                <span className="inline-flex items-center rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/80 whitespace-nowrap">
                  Revise → {step.actions.rework.routeTo}
                </span>
              )}
            </>
          )}

          {step.kind === "check" && (
            <>
              <span className="inline-flex items-center rounded-md border border-success/35 bg-success/12 px-1.5 py-0.5 text-[10px] font-semibold text-success whitespace-nowrap">
                {t("editor.canvas.deterministicCheckBadge")}
              </span>
              {step.onFail?.routeTo && (
                <span className="inline-flex items-center rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/80 whitespace-nowrap">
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
                  "inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap",
                  step.onExhausted === "fail"
                    ? "border-danger/35 bg-danger/12 text-danger"
                    : "border-warning/35 bg-warning/12 text-warning",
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
                  className="inline-flex items-center gap-1 rounded-md border border-loop/35 bg-loop/10 px-1.5 py-0.5 text-[10px] font-semibold text-loop whitespace-nowrap max-w-[140px]"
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
                  className="inline-flex items-center gap-1 rounded-md border border-loop/35 bg-loop/10 px-1.5 py-0.5 text-[10px] font-semibold text-loop whitespace-nowrap max-w-[140px]"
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
              className="inline-flex items-center rounded-md border border-info/35 bg-info/12 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-info max-w-full truncate"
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
      data-stage-columns={stageColumns}
      className="helix-dag-canvas-grid flex flex-col justify-between gap-3.5 h-full min-h-0 overflow-y-auto overflow-x-hidden p-4 sm:p-5 bg-muted/20"
    >
      {/* Top Toolbar: Legend + Add Stage */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground"
          aria-label="Step kind legend"
        >
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-agent" />
            {t("editor.legend.agent")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-warning" />
            {t("editor.legend.humanGate")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-success" />
            {t("editor.legend.shellCheck")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-loop" />
            {t("editor.legend.boundedLoop")}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <i className="h-2 w-2 rounded-full bg-info" />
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
          {isReadOnly && onFixInYaml ? (
            <button
              type="button"
              data-testid="workflow-empty-fix-in-yaml-btn"
              onClick={onFixInYaml}
              className="mt-3 inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-danger/45 bg-background hover:bg-danger/10 text-danger text-xs font-semibold transition-colors cursor-pointer"
            >
              <Code2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t("editor.canvas.fixInYaml")}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onAddStage}
              disabled={isReadOnly}
              className="mt-3 inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t("editor.toolbar.addStage")}
            </button>
          )}
        </div>
      ) : (
        <div
          ref={stageGridRef}
          className="flex-1 flex flex-col justify-center gap-3 min-w-0"
        >
          {stageRows.map((row, rowIdx) => {
            const hasParallelBeforeBridge = row.stages.some(
              (s) => s.steps.length > 1,
            );
            return (
              <div
                key={`row-${row.startIndex}`}
                data-testid={`dag-stage-row-${rowIdx}`}
                className="flex flex-col gap-3 min-w-0"
              >
                <div
                  className={cn(
                    "grid items-start gap-y-3 md:gap-y-0",
                    stageGridColumnsClass,
                  )}
                >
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
                      ? `${stage.name} (${t("editor.canvas.lanesCount", {
                          count: stage.steps.length,
                        })})`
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
                                  ? "text-loop"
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
                                    ? "text-loop"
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
                              className="flex flex-col gap-1.5 p-2 rounded-xl border border-dashed border-info/40 bg-info/[0.04] min-w-0"
                            >
                              {stage.steps.map((step, sIdx) => (
                                <div
                                  key={step.id}
                                  className="flex flex-col gap-1.5 min-w-0"
                                >
                                  {sIdx > 0 && (
                                    <div className="flex items-center gap-1.5 px-1 text-[9.5px] font-bold uppercase tracking-[0.06em] text-info">
                                      <span className="h-px flex-1 bg-info/25" />
                                      <span className="inline-flex items-center gap-1 whitespace-nowrap shrink-0">
                                        <GitFork
                                          className="h-2.5 w-2.5 shrink-0"
                                          aria-hidden="true"
                                        />
                                        <span>
                                          {t("editor.canvas.parallelLanes")}
                                        </span>
                                      </span>
                                      <span className="h-px flex-1 bg-info/25" />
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
                            className="hidden md:flex items-center justify-center pt-16 text-muted-foreground/60"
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
                      data-testid={`dag-stage-bridge-${rowIdx}`}
                      viewBox={`0 0 ${stageBridgeViewBoxWidth} ${STAGE_BRIDGE_VIEWBOX_HEIGHT}`}
                      preserveAspectRatio="none"
                      className="w-full h-7 overflow-visible"
                    >
                      <path
                        d={stageBridgeGeometry.pathD}
                        fill="none"
                        className="stroke-border"
                        strokeWidth="1.8"
                        strokeDasharray="4 3"
                      />
                      <polygon
                        points={stageBridgeGeometry.arrowPoints}
                        className="fill-info"
                      />
                    </svg>
                    {hasParallelBeforeBridge && (
                      <span className="absolute inline-flex items-center h-5 px-2.5 rounded-full border border-info/40 bg-card text-[10px] font-semibold text-info shadow-sm">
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
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60 text-[11px] text-muted-foreground shrink-0">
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
