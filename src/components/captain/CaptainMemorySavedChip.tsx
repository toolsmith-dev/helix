import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Brain, ChevronDown, ChevronRight, RotateCcw, Check } from "lucide-react";
import type { CaptainMemorySavedEvent } from "../../types";

export interface CaptainMemorySavedGroup {
  id: string;
  items: CaptainMemorySavedEvent[];
}

interface CaptainMemorySavedChipProps {
  group: CaptainMemorySavedGroup;
  onUndo: (item: CaptainMemorySavedEvent) => Promise<void> | void;
  undoneIds: Set<string>;
  undoingIds?: Set<string>;
  failedIds?: Set<string>;
}

function summarizeMemoryText(content: string, maxLen = 110): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

export function CaptainMemorySavedChip({
  group,
  onUndo,
  undoneIds,
  undoingIds,
  failedIds,
}: CaptainMemorySavedChipProps) {
  const { t } = useTranslation("captain");
  const [expanded, setExpanded] = useState(false);

  if (group.items.length === 0) return null;

  // Single-item muted one-liner
  if (group.items.length === 1) {
    const item = group.items[0];
    const isUndone = undoneIds.has(item.memoryId);
    const isUndoing = undoingIds?.has(item.memoryId) ?? false;
    const isFailed = failedIds?.has(item.memoryId) ?? false;

    return (
      <div
        className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground py-0.5 select-none"
        data-testid="captain-memory-saved-chip"
      >
        <Brain className="w-3 h-3 shrink-0 opacity-70" />
        {isUndone ? (
          <span className="italic opacity-75">
            {t("memorySaved.removedFromMemory")}
          </span>
        ) : (
          <>
            <span className="truncate max-w-[540px]" title={item.content}>
              <span className="text-foreground/80">
                {t("memorySaved.savedToMemoryLabel")}
              </span>{" "}
              {summarizeMemoryText(item.content)}
            </span>
            <span aria-hidden="true" className="opacity-50">
              ·
            </span>
            <button
              type="button"
              disabled={isUndoing}
              onClick={() => void onUndo(item)}
              className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground underline underline-offset-2 decoration-border hover:decoration-foreground transition-colors disabled:opacity-50 shrink-0"
              data-testid={`captain-memory-undo-${item.memoryId}`}
            >
              <RotateCcw className="w-2.5 h-2.5" />
              {isUndoing ? t("memorySaved.removing") : t("memorySaved.undo")}
            </button>
            {isFailed && (
              <span
                role="alert"
                className="text-[10.5px] text-danger shrink-0"
                data-testid={`captain-memory-undo-error-${item.memoryId}`}
              >
                {t("memorySaved.removeFailed")}
              </span>
            )}
          </>
        )}
      </div>
    );
  }

  // Grouped 2+ items chip with expandable per-item Undo
  const remainingCount = group.items.filter(
    (item) => !undoneIds.has(item.memoryId),
  ).length;
  const totalCount = group.items.length;

  return (
    <div
      className="flex flex-col gap-1.5 py-0.5 text-[11.5px] text-muted-foreground"
      data-testid="captain-memory-saved-chip"
    >
      <div className="flex items-center gap-1.5 select-none">
        <Brain className="w-3 h-3 shrink-0 opacity-70" />
        {remainingCount === 0 ? (
          <span className="italic opacity-75">
            {t("memorySaved.removedItemsCount", { count: totalCount })}
          </span>
        ) : (
          <>
            <span className="text-foreground/80">
              {remainingCount === totalCount
                ? t("memorySaved.savedItemsCount", { count: totalCount })
                : t("memorySaved.savedRemainingOfTotal", {
                    remaining: remainingCount,
                    total: totalCount,
                  })}
            </span>
            <span aria-hidden="true" className="opacity-50">
              ·
            </span>
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground underline underline-offset-2 decoration-border hover:decoration-foreground transition-colors shrink-0"
              aria-expanded={expanded}
              data-testid="captain-memory-toggle-view"
            >
              {expanded ? (
                <>
                  <ChevronDown className="w-3 h-3" />
                  {t("memorySaved.hide")}
                </>
              ) : (
                <>
                  <ChevronRight className="w-3 h-3" />
                  {t("memorySaved.view")}
                </>
              )}
            </button>
          </>
        )}
      </div>

      {expanded && (
        <div
          className="ml-4 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 space-y-1 max-w-[600px]"
          data-testid="captain-memory-group-list"
        >
          {group.items.map((item) => {
            const isUndone = undoneIds.has(item.memoryId);
            const isUndoing = undoingIds?.has(item.memoryId) ?? false;
            const isFailed = failedIds?.has(item.memoryId) ?? false;
            return (
              <div
                key={item.memoryId}
                className="flex items-start justify-between gap-2 text-[11.5px] leading-snug"
              >
                <span
                  className={
                    isUndone
                      ? "line-through opacity-55 break-words"
                      : "text-foreground/85 break-words"
                  }
                >
                  {item.content}
                </span>
                {isUndone ? (
                  <span className="inline-flex items-center gap-0.5 text-[10.5px] text-muted-foreground opacity-70 shrink-0">
                    <Check className="w-2.5 h-2.5" />
                    {t("memorySaved.removed")}
                  </span>
                ) : (
                  <div className="flex flex-col items-end gap-0.5 shrink-0">
                    <button
                      type="button"
                      disabled={isUndoing}
                      onClick={() => void onUndo(item)}
                      className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground underline underline-offset-2 decoration-border hover:decoration-foreground transition-colors disabled:opacity-50 shrink-0"
                      data-testid={`captain-memory-undo-${item.memoryId}`}
                    >
                      {isUndoing
                        ? t("memorySaved.removing")
                        : t("memorySaved.undo")}
                    </button>
                    {isFailed && (
                      <span
                        role="alert"
                        className="text-[10.5px] text-danger"
                        data-testid={`captain-memory-undo-error-${item.memoryId}`}
                      >
                        {t("memorySaved.removeFailed")}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
