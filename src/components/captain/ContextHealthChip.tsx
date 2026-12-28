import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import type { SessionStats } from "../../utils/sessionStats";
import {
  computeDerivedStats,
  formatCompactTokens,
} from "../../utils/sessionStats";
import { cn } from "../../lib/utils";

export type ContextHealthState = "ok" | "amber" | "red";

export const CONTEXT_AMBER_THRESHOLD = 60;
export const CONTEXT_RED_THRESHOLD = 80;

export function getContextHealthState(
  contextPercent: number | null,
): ContextHealthState {
  if (contextPercent === null) return "ok";
  if (contextPercent >= CONTEXT_RED_THRESHOLD) return "red";
  if (contextPercent >= CONTEXT_AMBER_THRESHOLD) return "amber";
  return "ok";
}

function formatLastCompacted(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  try {
    return new Date(parsed).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export interface ContextHealthChipProps {
  sessionStats: SessionStats;
  messageCount?: number;
  isCaptainSession?: boolean;
  className?: string;
}

/**
 * Compact context-health chip shown in the Captain chat composer area.
 *
 * States (of the session's context/compaction window):
 *   - ok    : subtle muted chip ("575 turns · context OK")
 *   - amber : >= 60% of window (amber emphasis)
 *   - red   : >= 80% of window (red emphasis)
 *
 * Returns null when not a Captain session or when no usable data exists,
 * causing zero layout shift when hidden.
 */
export default function ContextHealthChip({
  sessionStats,
  messageCount,
  isCaptainSession = false,
  className,
}: ContextHealthChipProps) {
  const { t } = useTranslation(["captain", "chat", "common"]);
  const [open, setOpen] = useState(false);
  const tooltipId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const turns =
    typeof sessionStats.turns === "number" && Number.isFinite(sessionStats.turns)
      ? Math.max(0, Math.floor(sessionStats.turns))
      : 0;
  const derived = computeDerivedStats(sessionStats);
  const contextPercent = derived.contextPercent;
  const contextSize =
    typeof sessionStats.contextSize === "number" &&
    Number.isFinite(sessionStats.contextSize) &&
    sessionStats.contextSize > 0
      ? sessionStats.contextSize
      : null;

  if (!isCaptainSession) return null;
  if (turns === 0 && contextSize === null) return null;

  const health = getContextHealthState(contextPercent);
  const healthLabel = t(`contextHealth.health.${health}`);
  const turnsText = t("chat:telemetry.turns", { count: turns });

  const estimatedInputTokens =
    typeof sessionStats.contextUsed === "number" &&
    Number.isFinite(sessionStats.contextUsed) &&
    sessionStats.contextUsed > 0
      ? sessionStats.contextUsed
      : typeof sessionStats.inputTokens === "number" &&
          Number.isFinite(sessionStats.inputTokens) &&
          sessionStats.inputTokens > 0
        ? sessionStats.inputTokens
        : null;

  const effectiveLastCompacted = sessionStats.lastCompactedAt ?? null;

  const ariaLabel =
    contextPercent !== null
      ? t("contextHealth.ariaLabel", {
          turns,
          health: healthLabel,
          pct: contextPercent,
        })
      : t("contextHealth.ariaLabelNoPct", {
          turns,
          health: healthLabel,
        });

  return (
    <div
      ref={containerRef}
      className={cn("relative inline-flex items-center", className)}
      onPointerEnter={(e) => {
        if (e.pointerType !== "touch") setOpen(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== "touch") setOpen(false);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        data-testid="context-health-chip"
        data-health={health}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? tooltipId : undefined}
        onFocus={() => setOpen(true)}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] sm:text-[11px] leading-tight transition-colors shrink-0 max-w-full cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
          healthVariantClass(health),
        )}
      >
        <span className={cn("shrink-0", healthIconClass(health))} aria-hidden="true">
          {health === "ok" ? (
            <CheckCircle2 className="h-3 w-3" />
          ) : (
            <AlertTriangle className="h-3 w-3" />
          )}
        </span>
        <span className="whitespace-nowrap font-normal">{turnsText}</span>
        <span aria-hidden="true" className="opacity-60">
          ·
        </span>
        <span
          className={cn(
            "whitespace-nowrap truncate",
            health === "ok" ? "font-normal opacity-85" : "font-semibold",
          )}
        >
          {healthLabel}
          {health !== "ok" && contextPercent !== null ? ` (${contextPercent}%)` : ""}
        </span>
      </button>

      {open && (
        <div
          id={tooltipId}
          role="dialog"
          aria-label={t("contextHealth.tooltip.title")}
          data-testid="context-health-tooltip"
          className="absolute bottom-full left-0 mb-2 w-64 sm:w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl p-3 z-50 space-y-2 text-xs"
        >
          <div className="flex items-center justify-between pb-1.5 border-b border-border/70">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              {health === "ok" ? (
                <CheckCircle2 className={cn("h-3.5 w-3.5", healthIconClass(health))} />
              ) : (
                <AlertTriangle className={cn("h-3.5 w-3.5", healthIconClass(health))} />
              )}
              {t("contextHealth.tooltip.title")}
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-md px-1 py-0.5 hover:bg-accent text-muted-foreground leading-none"
              aria-label={t("contextHealth.close")}
            >
              ×
            </button>
          </div>
          <div className="space-y-1.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">
                {t("contextHealth.tooltip.turns")}
              </span>
              <span className="font-mono">{turns}</span>
            </div>
            {typeof messageCount === "number" && Number.isFinite(messageCount) && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {t("contextHealth.tooltip.messages")}
                </span>
                <span className="font-mono">{messageCount}</span>
              </div>
            )}
            {estimatedInputTokens !== null && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {t("contextHealth.tooltip.estimatedInputTokens")}
                </span>
                <span className="font-mono text-foreground/90">
                  ~{formatCompactTokens(estimatedInputTokens)}{" "}
                  <span className="text-muted-foreground">
                    {t("contextHealth.tooltip.estimateLabel")}
                  </span>
                </span>
              </div>
            )}
            {contextPercent !== null && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {t("contextHealth.tooltip.windowPercent")}
                </span>
                <span className="font-mono">{contextPercent}%</span>
              </div>
            )}
            {effectiveLastCompacted && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {t("contextHealth.tooltip.lastCompacted")}
                </span>
                <span
                  data-testid="context-health-last-compacted"
                  className="font-mono text-muted-foreground text-right"
                >
                  {formatLastCompacted(effectiveLastCompacted)}
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function healthVariantClass(health: ContextHealthState): string {
  switch (health) {
    case "ok":
      return "border-border/70 bg-muted/50 text-muted-foreground hover:bg-muted/80 hover:text-foreground/90";
    case "amber":
      return "border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20";
    case "red":
      return "border-destructive/40 bg-destructive/15 text-destructive hover:bg-destructive/20";
  }
}

function healthIconClass(health: ContextHealthState): string {
  switch (health) {
    case "ok":
      return "text-muted-foreground/80";
    case "amber":
      return "text-amber-600 dark:text-amber-400";
    case "red":
      return "text-destructive";
  }
}
