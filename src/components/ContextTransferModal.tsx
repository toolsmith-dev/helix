import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowRight,
  ArrowRightLeft,
  ChevronLeft,
  FileText,
  History,
  Loader2,
  Sparkles,
  Sparkle,
  X,
} from "lucide-react";
import type { ContextTransferMode } from "../types";
import type { PendingTurnPreflight } from "../utils/contextTransfer";
import { formatCompactTokens } from "../utils/sessionStats";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

const FULL_CONTEXT_WARNING_TOKENS = 50_000;

export interface ContextTransferModalProps {
  open: boolean;
  switchKind: "agent" | "model";
  fromLabel: string;
  toLabel: string;
  messageCount: number;
  estimatedTokens: number;
  initialMode?: ContextTransferMode;
  /** Pending/failed last turn reported by the session state and message history. */
  pendingTurn?: PendingTurnPreflight | null;
  onGenerateSummary: () => Promise<string>;
  onConfirm: (opts: {
    mode: ContextTransferMode;
    summaryOverride?: string | null;
    rememberAsDefault: boolean;
    replayPendingRequest: boolean;
  }) => Promise<void> | void;
  onClose: () => void;
}

interface ModeOption {
  value: ContextTransferMode;
  title: string;
  description: string;
  icon: typeof Sparkles;
}

const MODE_OPTIONS: ModeOption[] = [
  {
    value: "compacted",
    title: "Compact then transfer",
    description:
      "Summarize the conversation into a structured handoff brief before switching.",
    icon: Sparkles,
  },
  {
    value: "recent",
    title: "Transfer recent context",
    description:
      "Last 30 messages (~24K chars) + active plan & modified files.",
    icon: History,
  },
  {
    value: "full",
    title: "Transfer full context",
    description:
      "Send the entire conversation since the last compaction without truncation.",
    icon: FileText,
  },
  {
    value: "fresh",
    title: "Fresh start",
    description: "Start with zero prior context in this chat.",
    icon: Sparkle,
  },
];

function estimateTokensFromText(text: string): number {
  const len = text.trim().length;
  if (len === 0) return 0;
  return Math.max(1, Math.round(len / 4));
}

export default function ContextTransferModal({
  open,
  switchKind,
  fromLabel,
  toLabel,
  messageCount,
  estimatedTokens,
  initialMode = "compacted",
  pendingTurn = null,
  onGenerateSummary,
  onConfirm,
  onClose,
}: ContextTransferModalProps) {
  const { t } = useTranslation("modals");
  const titleId = useId();
  const preflightHintId = useId();
  const [mode, setMode] = useState<ContextTransferMode>(initialMode);
  const [reviewBeforeSwitch, setReviewBeforeSwitch] = useState(false);
  const [rememberAsDefault, setRememberAsDefault] = useState(false);
  const [replayPendingRequest, setReplayPendingRequest] = useState(true);

  // Review step state
  const [step, setStep] = useState<"select" | "review">("select");
  const [isGeneratingSummary, setIsGeneratingSummary] = useState(false);
  const [summaryText, setSummaryText] = useState("");
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // Confirm submission state
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setReviewBeforeSwitch(false);
    setRememberAsDefault(false);
    setReplayPendingRequest(true);
    setStep("select");
    setIsGeneratingSummary(false);
    setSummaryText("");
    setSummaryError(null);
    setIsSubmitting(false);
    setSubmitError(null);
  }, [open, initialMode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isSubmitting) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, isSubmitting, onClose]);

  if (!open) return null;

  const isBusy = isSubmitting || isGeneratingSummary;
  const showLargeContextWarning = estimatedTokens > FULL_CONTEXT_WARNING_TOKENS;
  const headingText =
    switchKind === "model" ? "Switch Model with Handoff" : "Switch Agent";

  const runSummaryGeneration = async () => {
    setStep("review");
    setIsGeneratingSummary(true);
    setSummaryError(null);
    try {
      const generated = await onGenerateSummary();
      setSummaryText(generated);
    } catch (err) {
      setSummaryError(
        err instanceof Error ? err.message : String(err || "Failed to generate summary"),
      );
    } finally {
      setIsGeneratingSummary(false);
    }
  };

  const executeConfirm = async (
    chosenMode: ContextTransferMode,
    summaryOverride?: string | null,
  ) => {
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      await onConfirm({
        mode: chosenMode,
        summaryOverride: summaryOverride ?? null,
        rememberAsDefault,
        replayPendingRequest,
      });
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : String(err || "Context switch failed"),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePrimaryAction = () => {
    if (step === "select") {
      if (mode === "compacted" && reviewBeforeSwitch) {
        void runSummaryGeneration();
        return;
      }
      void executeConfirm(mode, null);
      return;
    }
    void executeConfirm("compacted", summaryText);
  };

  const handleRadioKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
    currentIndex: number,
  ) => {
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      const next = MODE_OPTIONS[(currentIndex + 1) % MODE_OPTIONS.length];
      setMode(next.value);
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      const prev =
        MODE_OPTIONS[
          (currentIndex - 1 + MODE_OPTIONS.length) % MODE_OPTIONS.length
        ];
      setMode(prev.value);
    }
  };

  const summaryChars = summaryText.length;
  const summaryEstTokens = estimateTokensFromText(summaryText);

  const pendingReasonLabel = ((): string | null => {
    switch (pendingTurn?.failureCategory) {
      case "credits":
        return t("contextTransfer.preflight.reasons.credits");
      case "quota":
        return t("contextTransfer.preflight.reasons.quota");
      case "rate_limit":
        return t("contextTransfer.preflight.reasons.rateLimit");
      case "provider_unavailable":
        return t("contextTransfer.preflight.reasons.providerUnavailable");
      case "auth":
        return t("contextTransfer.preflight.reasons.auth");
      default:
        return null;
    }
  })();

  const pendingReplayPreflight = pendingTurn ? (
    pendingTurn.alreadyReplayed ? (
      <div
        role="note"
        data-testid="context-transfer-preflight-already-replayed"
        className="rounded-lg border border-border/70 bg-muted/30 p-2.5 text-[11px] text-muted-foreground flex items-start gap-2"
      >
        <History className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
        <span>{t("contextTransfer.preflight.alreadyReplayed")}</span>
      </div>
    ) : (
      <div
        role="note"
        data-testid="context-transfer-replay-preflight"
        className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 space-y-1.5"
      >
        <label className="flex items-start gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={replayPendingRequest}
            disabled={isBusy}
            onChange={(e) => setReplayPendingRequest(e.target.checked)}
            aria-describedby={preflightHintId}
            className="mt-0.5 h-3.5 w-3.5 rounded border-border accent-primary shrink-0"
          />
          <span className="text-xs font-medium text-foreground leading-relaxed">
            {pendingReasonLabel
              ? t("contextTransfer.preflight.replayLabel", {
                  reason: pendingReasonLabel,
                })
              : t("contextTransfer.preflight.replayLabelNoReason")}
          </span>
        </label>
        <p
          id={preflightHintId}
          className="pl-5 text-[11px] text-muted-foreground leading-relaxed"
        >
          {replayPendingRequest
            ? t("contextTransfer.preflight.description")
            : mode === "fresh"
              ? t("contextTransfer.preflight.offHintFresh")
              : t("contextTransfer.preflight.offHint")}
        </p>
      </div>
    )
  ) : null;

  const modalContent = (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-lg max-h-[92dvh] sm:max-h-[85dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-start justify-between gap-2 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0 mt-0.5">
              <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 space-y-1">
              <h2
                id={titleId}
                className="text-sm font-semibold leading-tight truncate"
              >
                {headingText}
              </h2>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 font-medium text-foreground/90 max-w-[160px] truncate">
                  {fromLabel}
                </span>
                <ArrowRight
                  className="h-3 w-3 text-muted-foreground shrink-0"
                  aria-hidden="true"
                />
                <span className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-1.5 py-0.5 font-medium text-primary max-w-[160px] truncate">
                  {toLabel}
                </span>
              </div>
              <div
                data-testid="context-transfer-size-badge"
                className="text-[11px] text-muted-foreground font-mono"
              >
                {messageCount} {messageCount === 1 ? "message" : "messages"} • ~
                {formatCompactTokens(estimatedTokens)} tokens est.
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close context transfer dialog"
            disabled={isSubmitting}
            onClick={onClose}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-3">
          {step === "select" ? (
            <>
              <div
                role="radiogroup"
                aria-label="Context transfer mode"
                className="space-y-2"
              >
                {MODE_OPTIONS.map((opt, idx) => {
                  const Icon = opt.icon;
                  const selected = mode === opt.value;
                  return (
                    <div
                      key={opt.value}
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => {
                        if (!isBusy) setMode(opt.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === " " || e.key === "Enter") {
                          e.preventDefault();
                          if (!isBusy) setMode(opt.value);
                          return;
                        }
                        handleRadioKeyDown(e, idx);
                      }}
                      className={cn(
                        "rounded-lg border px-3 py-2.5 cursor-pointer transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary",
                        selected
                          ? "border-primary bg-primary/5"
                          : "border-border hover:border-border/80 hover:bg-muted/30",
                      )}
                    >
                      <div className="flex items-start gap-2.5">
                        <div
                          className={cn(
                            "mt-0.5 h-4 w-4 rounded-full border flex items-center justify-center shrink-0",
                            selected
                              ? "border-primary"
                              : "border-muted-foreground/50",
                          )}
                        >
                          {selected && (
                            <span className="h-2 w-2 rounded-full bg-primary" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5">
                            <Icon
                              className={cn(
                                "h-3.5 w-3.5 shrink-0",
                                selected
                                  ? "text-primary"
                                  : "text-muted-foreground",
                              )}
                              aria-hidden="true"
                            />
                            <span className="text-xs font-semibold text-foreground">
                              {opt.title}
                            </span>
                          </div>
                          <p className="text-[11px] text-muted-foreground leading-relaxed">
                            {opt.description}
                          </p>

                          {opt.value === "compacted" && (
                            <label
                              className="inline-flex items-center gap-1.5 pt-1 text-[11px] text-foreground/90 cursor-pointer select-none"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                checked={reviewBeforeSwitch}
                                disabled={isBusy}
                                onChange={(e) => {
                                  setMode("compacted");
                                  setReviewBeforeSwitch(e.target.checked);
                                }}
                                className="h-3.5 w-3.5 rounded border-border accent-primary"
                              />
                              <span>Review &amp; edit summary before switching</span>
                            </label>
                          )}

                          {opt.value === "full" && showLargeContextWarning && (
                            <div
                              role="note"
                              className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-600 dark:text-amber-400"
                            >
                              <AlertTriangle
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                Large conversation (~
                                {formatCompactTokens(estimatedTokens)} tokens) —
                                may be slow or exceed smaller context windows.
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {pendingReplayPreflight}

              {submitError && (
                <div
                  role="alert"
                  className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive space-y-2"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span className="break-words">{submitError}</span>
                  </div>
                  {mode === "compacted" && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isSubmitting}
                        onClick={() => void executeConfirm("recent", null)}
                      >
                        Fallback to Recent
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isSubmitting}
                        onClick={() => void executeConfirm("full", null)}
                      >
                        Fallback to Full
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    setStep("select");
                    setSummaryError(null);
                    setSubmitError(null);
                  }}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>Back to options</span>
                </button>
                {!isGeneratingSummary && !summaryError && (
                  <span className="text-[11px] font-mono text-muted-foreground">
                    {summaryChars.toLocaleString()} chars • ~
                    {formatCompactTokens(summaryEstTokens)} tokens est.
                  </span>
                )}
              </div>

              {pendingReplayPreflight}

              {isGeneratingSummary ? (
                <div
                  role="status"
                  className="flex flex-col items-center justify-center gap-2.5 rounded-lg border border-border/70 bg-muted/20 py-10 px-4 text-center"
                >
                  <Loader2 className="h-5 w-5 animate-spin text-primary" />
                  <div className="text-xs font-medium text-foreground">
                    Generating handoff summary…
                  </div>
                  <p className="text-[11px] text-muted-foreground max-w-xs">
                    Asking {fromLabel} for a structured brief of goals,
                    decisions, modified files, and next steps.
                  </p>
                </div>
              ) : summaryError ? (
                <div
                  role="alert"
                  className="rounded-lg border border-destructive/40 bg-destructive/10 p-3.5 text-xs text-destructive space-y-2.5"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <div className="space-y-1 min-w-0">
                      <div className="font-medium">
                        Could not generate handoff summary
                      </div>
                      <div className="break-words opacity-90">
                        {summaryError}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isSubmitting}
                      onClick={() => void runSummaryGeneration()}
                    >
                      Retry
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isSubmitting}
                      onClick={() => void executeConfirm("recent", null)}
                    >
                      Fallback to Recent
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={isSubmitting}
                      onClick={() => void executeConfirm("full", null)}
                    >
                      Fallback to Full
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label
                    htmlFor="handoff-summary-editor"
                    className="text-xs font-medium text-foreground block"
                  >
                    Handoff summary
                  </label>
                  <textarea
                    id="handoff-summary-editor"
                    aria-label="Handoff summary"
                    rows={10}
                    value={summaryText}
                    disabled={isSubmitting}
                    onChange={(e) => setSummaryText(e.target.value)}
                    placeholder="Edit the handoff summary before completing the switch…"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring resize-y"
                  />
                </div>
              )}

              {submitError && (
                <div
                  role="alert"
                  className="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive flex items-start gap-2"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span className="break-words">{submitError}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 py-3 border-t border-border bg-muted/20 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <label className="inline-flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground cursor-pointer select-none">
            <input
              type="checkbox"
              checked={rememberAsDefault}
              disabled={isSubmitting}
              onChange={(e) => setRememberAsDefault(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-border accent-primary"
            />
            <span>Remember my choice as default</span>
          </label>
          <div className="flex items-center gap-2 ml-auto">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isSubmitting}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={
                isBusy ||
                (step === "review" &&
                  (Boolean(summaryError) || summaryText.trim().length === 0))
              }
              onClick={handlePrimaryAction}
            >
              {isSubmitting && (
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
              )}
              {step === "review"
                ? "Complete Switch"
                : mode === "compacted" && reviewBeforeSwitch
                  ? "Generate Summary"
                  : "Switch"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
