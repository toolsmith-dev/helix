import { useTranslation } from "react-i18next";
import { X, Zap } from "lucide-react";
import type { WorkflowSummary } from "../../types";
import { cn } from "../../lib/utils";

export interface WorkflowActiveChipProps {
  workflow: WorkflowSummary;
  menuOpen?: boolean;
  disabled?: boolean;
  onConfigure: () => void;
  onClear: () => void;
  compact?: boolean;
}

export function WorkflowActiveChip({
  workflow,
  menuOpen = false,
  disabled = false,
  onConfigure,
  onClear,
  compact = false,
}: WorkflowActiveChipProps) {
  const { t } = useTranslation("workflows");

  // Compact (mobile) chips omit the stage count so the workflow name has room
  // and drop the native title tooltip that would duplicate the chip caption.
  const stagesText =
    !compact && workflow.stageCount > 0
      ? t("chip.stagesMeta", { count: workflow.stageCount })
      : null;

  const fullStagesText =
    workflow.stageCount > 0
      ? t("chip.stagesMeta", { count: workflow.stageCount })
      : null;

  const titleText = fullStagesText
    ? `${workflow.name} · ${fullStagesText}`
    : workflow.name;

  return (
    <div
      data-testid="composer-workflow-active-chip"
      data-workflow-chip="true"
      data-workflow-id={workflow.workflowId}
      className={cn(
        "inline-flex items-center h-6 rounded-lg border border-primary/40 bg-primary/12 text-primary text-[11px] font-semibold max-w-full min-w-0 overflow-hidden transition-colors",
        disabled && "opacity-50",
      )}
    >
      <button
        type="button"
        data-testid="composer-workflow-chip-edit"
        aria-label={t("chip.editAria", { name: workflow.name })}
        aria-expanded={menuOpen}
        disabled={disabled}
        title={compact ? undefined : titleText}
        onClick={(e) => {
          e.stopPropagation();
          onConfigure();
        }}
        className={cn(
          "inline-flex items-center h-full min-w-0 max-w-full hover:bg-primary/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50",
          compact ? "gap-1 pl-1.5 pr-1" : "gap-1.5 pl-2 pr-1.5",
        )}
      >
        <Zap
          className="h-3 w-3 shrink-0 text-primary"
          aria-hidden="true"
        />
        <span className="truncate min-w-0">
          <span className="font-semibold">{workflow.name}</span>
          {stagesText && (
            <span className="font-normal opacity-80"> · {stagesText}</span>
          )}
        </span>
      </button>
      <button
        type="button"
        data-testid="composer-workflow-clear"
        aria-label={t("chip.clearAria", { name: workflow.name })}
        title={t("chip.clearTitle")}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onClear();
        }}
        className={cn(
          "inline-flex items-center justify-center h-full border-l border-primary/30 text-current opacity-80 hover:opacity-100 hover:bg-primary/20 transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50",
          compact ? "w-5" : "w-[22px]",
        )}
      >
        <X className="h-2.5 w-2.5" aria-hidden="true" />
      </button>
    </div>
  );
}

export default WorkflowActiveChip;
