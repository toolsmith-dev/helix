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

  const stagesText =
    workflow.stageCount > 0
      ? compact
        ? t("chip.stagesCompact", { count: workflow.stageCount })
        : t("chip.stagesMeta", { count: workflow.stageCount })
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
        "inline-flex items-center h-6 rounded-lg border border-emerald-500/45 bg-gradient-to-r from-emerald-500/15 to-indigo-500/18 dark:from-emerald-500/16 dark:to-indigo-500/20 text-emerald-800 dark:text-emerald-200 text-[11px] font-semibold max-w-full min-w-0 overflow-hidden transition-colors",
        disabled && "opacity-50",
      )}
    >
      <button
        type="button"
        data-testid="composer-workflow-chip-edit"
        aria-label={t("chip.editAria", { name: workflow.name })}
        aria-expanded={menuOpen}
        disabled={disabled}
        title={titleText}
        onClick={(e) => {
          e.stopPropagation();
          onConfigure();
        }}
        className={cn(
          "inline-flex items-center h-full min-w-0 max-w-full hover:bg-emerald-500/15 dark:hover:bg-emerald-500/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500/50",
          compact ? "gap-1 pl-1.5 pr-1" : "gap-1.5 pl-2 pr-1.5",
        )}
      >
        <Zap
          className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-300"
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
          "inline-flex items-center justify-center h-full border-l border-emerald-500/30 text-current opacity-80 hover:opacity-100 hover:bg-emerald-500/20 transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500/50",
          compact ? "w-5" : "w-[22px]",
        )}
      >
        <X className="h-2.5 w-2.5" aria-hidden="true" />
      </button>
    </div>
  );
}

export default WorkflowActiveChip;
