import { RefreshCw, Shield, Terminal } from "lucide-react";
import type {
  WorkflowDefinition,
  WorkflowStage,
  WorkflowStagePreview,
  WorkflowStepKind,
  WorkflowSummary,
} from "../../types";
import { cn } from "../../lib/utils";

export type MiniPipelineNodeTone =
  | "agent"
  | "parallel"
  | "gate"
  | "check"
  | "loop";

export interface MiniPipelineNode {
  id: string;
  label: string;
  tone: MiniPipelineNodeTone;
  stepCount: number;
  maxIterations?: number | null;
}

export interface WorkflowMiniPipelineStripProps {
  stages?: WorkflowStagePreview[] | null;
  definition?: WorkflowDefinition | null;
  workflow?: Pick<
    WorkflowSummary,
    "stages" | "stageCount" | "agentCount" | "checkCount" | "gateCount" | "loopCount"
  > | null;
  size?: "sm" | "md";
  /** Omit the outer rounded surface container (useful inside tight rows/popovers). */
  bare?: boolean;
  /** Allow wrapping across lines on narrow mobile screens (default: true). */
  wrap?: boolean;
  className?: string;
}

function classifyStagePreviewTone(
  stage: WorkflowStagePreview,
): MiniPipelineNodeTone {
  const kinds = stage.stepKinds ?? [];
  if (stage.stepCount > 1 && kinds.includes("agent")) {
    return "parallel";
  }
  if (kinds.includes("human_gate")) return "gate";
  if (kinds.includes("loop")) return "loop";
  if (kinds.includes("check")) return "check";
  if (stage.stepCount > 1) return "parallel";
  return "agent";
}

function compactStageLabel(
  rawName: string,
  tone: MiniPipelineNodeTone,
  stepCount: number,
  maxIterations?: number | null,
): string {
  const trimmed = rawName.trim();
  const base =
    trimmed ||
    (tone === "gate"
      ? "Gate"
      : tone === "check"
        ? "Check"
        : tone === "loop"
          ? "Loop"
          : "Stage");

  if (tone === "parallel" && stepCount > 1) {
    if (/^\d/.test(base)) return base;
    const stripped = base.replace(/^parallel\s+/i, "").trim();
    return `${stepCount}∥ ${stripped || base}`;
  }

  if (tone === "loop") {
    const iterMatch = base.match(/\((\d+)\)\s*$/);
    if (iterMatch) {
      const clean = base.replace(/\s*\(\d+\)\s*$/, "").trim();
      return `${iterMatch[1]} ${clean || "Loop"}`;
    }
    if (maxIterations && maxIterations > 0 && !/^\d/.test(base)) {
      return `${maxIterations} ${base}`;
    }
  }

  return base;
}

function buildNodesFromDefinition(
  stages: WorkflowStage[],
): MiniPipelineNode[] {
  return stages.map((stage) => {
    const stepKinds: WorkflowStepKind[] = stage.steps.map((s) => s.kind);
    const preview: WorkflowStagePreview = {
      id: stage.id,
      name: stage.name,
      stepCount: stage.steps.length,
      stepKinds,
    };
    const tone = classifyStagePreviewTone(preview);
    const loopStep = stage.steps.find((s) => s.kind === "loop");
    const invertedCheck =
      tone === "check" &&
      stage.steps.length === 1 &&
      stage.steps[0].expect === "exit_nonzero";
    const displayName = invertedCheck && !stage.name.includes("!")
      ? `${stage.name}!`
      : stage.name;
    return {
      id: stage.id,
      label: compactStageLabel(
        displayName,
        tone,
        stage.steps.length,
        loopStep?.maxIterations,
      ),
      tone,
      stepCount: stage.steps.length,
      maxIterations: loopStep?.maxIterations ?? null,
    };
  });
}

function buildNodesFromPreviews(
  previews: WorkflowStagePreview[],
): MiniPipelineNode[] {
  return previews.map((stage) => {
    const tone = classifyStagePreviewTone(stage);
    return {
      id: stage.id,
      label: compactStageLabel(stage.name || stage.id, tone, stage.stepCount),
      tone,
      stepCount: stage.stepCount,
    };
  });
}

function buildFallbackNodes(
  workflow: Pick<
    WorkflowSummary,
    "stageCount" | "agentCount" | "checkCount" | "gateCount" | "loopCount"
  >,
): MiniPipelineNode[] {
  const nodes: MiniPipelineNode[] = [];
  if (workflow.agentCount > 0) {
    nodes.push({
      id: "agents",
      label:
        workflow.agentCount > 1
          ? `${workflow.agentCount}∥ Agents`
          : "Agent",
      tone: workflow.agentCount > 1 ? "parallel" : "agent",
      stepCount: workflow.agentCount,
    });
  }
  if (workflow.gateCount > 0) {
    nodes.push({
      id: "gates",
      label: workflow.gateCount > 1 ? `${workflow.gateCount} Gates` : "Gate",
      tone: "gate",
      stepCount: workflow.gateCount,
    });
  }
  if (workflow.checkCount > 0) {
    nodes.push({
      id: "checks",
      label: workflow.checkCount > 1 ? `${workflow.checkCount} Checks` : "Check",
      tone: "check",
      stepCount: workflow.checkCount,
    });
  }
  if (workflow.loopCount > 0) {
    nodes.push({
      id: "loops",
      label: workflow.loopCount > 1 ? `${workflow.loopCount} Loops` : "Loop",
      tone: "loop",
      stepCount: workflow.loopCount,
    });
  }
  return nodes;
}

const NODE_TONE_CLASSES: Record<MiniPipelineNodeTone, string> = {
  agent:
    "border-slate-300/90 bg-slate-100/95 text-slate-800 dark:border-slate-600/55 dark:bg-[#192642]/90 dark:text-slate-100",
  parallel:
    "border-cyan-500/45 bg-cyan-500/12 text-cyan-900 dark:border-cyan-400/40 dark:bg-cyan-500/15 dark:text-cyan-200",
  gate:
    "border-amber-500/45 bg-amber-500/12 text-amber-900 dark:border-amber-400/45 dark:bg-amber-500/15 dark:text-amber-200",
  check:
    "border-emerald-500/45 bg-emerald-500/12 text-emerald-900 dark:border-emerald-400/45 dark:bg-emerald-500/15 dark:text-emerald-200 font-mono",
  loop:
    "border-violet-500/45 bg-violet-500/12 text-violet-900 dark:border-violet-400/45 dark:bg-violet-500/15 dark:text-violet-200",
};

/**
 * Color-coded inline stage pipeline strip matching `screen-3-workflow-library.png`
 * (`Spec → Gate → 2∥ Impl → Check → 3 Loop → PR`).
 */
export function WorkflowMiniPipelineStrip({
  stages,
  definition,
  workflow,
  size = "md",
  bare = false,
  wrap = true,
  className,
}: WorkflowMiniPipelineStripProps) {
  const nodes: MiniPipelineNode[] = (() => {
    if (definition?.stages && definition.stages.length > 0) {
      return buildNodesFromDefinition(definition.stages);
    }
    const effectiveStages = stages ?? workflow?.stages ?? null;
    if (effectiveStages && effectiveStages.length > 0) {
      return buildNodesFromPreviews(effectiveStages);
    }
    if (workflow) {
      return buildFallbackNodes(workflow);
    }
    return [];
  })();

  if (nodes.length === 0) return null;

  const isSmall = size === "sm";

  return (
    <div
      data-testid="workflow-mini-pipeline-strip"
      className={cn(
        "flex items-center max-w-full min-w-0",
        wrap ? "flex-wrap" : "flex-nowrap overflow-x-auto",
        isSmall ? "gap-1" : "gap-1.5",
        !bare &&
          "rounded-[10px] border border-border/80 bg-muted/45 dark:border-[#1e2e4a] dark:bg-[#09101f] px-2.5 py-1.5",
        className,
      )}
    >
      {nodes.map((node, index) => (
        <span
          key={`${node.id}-${index}`}
          className="inline-flex items-center gap-1 min-w-0"
        >
          <span
            data-pipeline-node-tone={node.tone}
            className={cn(
              "inline-flex items-center gap-1 rounded-[6px] border font-semibold whitespace-nowrap shrink-0 leading-none transition-colors",
              isSmall
                ? "h-[19px] px-1.5 text-[10px]"
                : "h-[22px] px-[7px] text-[10.5px]",
              NODE_TONE_CLASSES[node.tone],
            )}
          >
            {node.tone === "gate" && (
              <Shield
                className={cn(isSmall ? "h-2.5 w-2.5" : "h-3 w-3", "shrink-0")}
                aria-hidden="true"
              />
            )}
            {node.tone === "check" && (
              <Terminal
                className={cn(isSmall ? "h-2.5 w-2.5" : "h-3 w-3", "shrink-0")}
                aria-hidden="true"
              />
            )}
            {node.tone === "loop" && (
              <RefreshCw
                className={cn(isSmall ? "h-2.5 w-2.5" : "h-3 w-3", "shrink-0")}
                aria-hidden="true"
              />
            )}
            <span>{node.label}</span>
          </span>
          {index < nodes.length - 1 && (
            <span
              aria-hidden="true"
              className={cn(
                "text-muted-foreground/70 dark:text-[#45638d] font-bold select-none shrink-0",
                isSmall ? "text-[10px]" : "text-[11px]",
              )}
            >
              →
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

export default WorkflowMiniPipelineStrip;
